import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import type {IncomingMessage} from 'node:http';
import type {Readable} from 'node:stream';
import {lookup} from 'node:dns/promises';
import {request as httpRequest} from 'node:http';
import {request as httpsRequest} from 'node:https';
import {z} from 'zod';
import {assertActionAllowed, auditLog} from '../utils/guard.js';
import {fencedJsonResult, sanitizeUntrustedField, sanitizeUntrustedText} from '../safety/untrusted.js';
import {
	applyMaxChars,
	decodeBodyBytes,
	extractTitle,
	htmlToText,
	isBlockedHostname,
	isPrivateIpAddress,
	MAX_DOWNLOAD_BYTES,
	readBodyCapped,
	resolveCharset,
	validateHttpUrl,
	DEFAULT_MAX_CHARS,
	HARD_CAP_CHARS,
	MAX_REDIRECTS,
} from './web.helpers.js';

/** HTTP yanıt header'ından tek string değer çıkar (string[] ise ilkini). */
function firstHeaderValue(value: string | string[] | undefined): string | undefined {
	if (Array.isArray(value)) {
		return value[0];
	}

	return value;
}

/**
 * SSRF koruması: hostname blocklist + DNS çözümlemesindeki TÜM adreslerin
 * public olduğunu doğrula. Validasyonu geçen adresleri döndürür — istek
 * doğrudan bu IP'lere GÖNDERİLİR (DNS rebinding TOCTOU fix: fetch'in ikinci
 * DNS çözümlemesi asla yapılmaz; Host/SNI header'ı orijinal hostname'de kalır).
 */
async function resolvePublicAddresses(url: URL): Promise<string[]> {
	if (isBlockedHostname(url.hostname)) {
		throw new Error(`Refusing to fetch ${url.hostname}: localhost/private/internal addresses are blocked to prevent SSRF.`);
	}

	let addresses: {address: string}[];
	try {
		addresses = await lookup(url.hostname, {all: true});
	} catch {
		throw new Error(`Could not resolve host: ${url.hostname}`);
	}

	if (addresses.length === 0) {
		throw new Error(`Could not resolve host: ${url.hostname}`);
	}

	for (const {address} of addresses) {
		if (isPrivateIpAddress(address)) {
			throw new Error(`Refusing to fetch ${url.hostname}: it resolves to a private/internal address (${address}); blocked to prevent SSRF.`);
		}
	}

	return addresses.map((a) => a.address);
}

type PinnedResponse = {
	status: number;
	statusText: string;
	contentType: string;
	location: string | undefined;
	body: Readable;
};

/**
 * Send a GET to the pinned IP instead of the hostname.
 * - Host header stays the original hostname (virtual hosting)
 * - for https, servername keeps SNI + certificate validation on the hostname
 * - redirects are NOT followed by node — the caller hops hop-by-hop
 */
async function requestPinned(url: URL, ip: string): Promise<PinnedResponse> {
	const isHttps = url.protocol === 'https:';
	const port = url.port ? Number(url.port) : (isHttps ? 443 : 80);
	const hostHeader = url.port ? `${url.hostname}:${url.port}` : url.hostname;
	const path = `${url.pathname}${url.search}`;
	const headers = {
		Host: hostHeader,
		'User-Agent': 'computer-use-mcp',
		Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.5,*/*;q=0.4',
	};

	return new Promise((resolve, reject) => {
		const onResponse = (res: IncomingMessage): void => {
			resolve({
				status: res.statusCode ?? 0,
				statusText: res.statusMessage ?? '',
				contentType: firstHeaderValue(res.headers['content-type']) ?? '',
				location: firstHeaderValue(res.headers.location),
				body: res,
			});
		};

		// https: servername ile SNI + sertifika kontrolü hostname üzerinden,
		// bağlantı ise doğrulanmış IP'ye kurulur.
		const req = isHttps
			? httpsRequest({
				host: ip,
				port,
				path,
				method: 'GET',
				servername: url.hostname,
				headers,
				timeout: 15_000,
			}, onResponse)
			: httpRequest({
				host: ip,
				port,
				path,
				method: 'GET',
				headers,
				timeout: 15_000,
			}, onResponse);

		req.on('timeout', () => {
			req.destroy(new Error('Request timed out after 15s'));
		});
		req.on('error', reject);
		req.end();
	});
}

/**
 * Try the pinned addresses in order; only network-level failures (connect
 * refused/unreachable) fall through to the next address. HTTP errors are
 * real responses and must NOT be retried against another IP.
 */
async function requestFirstReachable(url: URL, addresses: string[]): Promise<PinnedResponse> {
	let lastError: unknown;
	for (const ip of addresses) {
		try {
			// eslint-disable-next-line no-await-in-loop
			return await requestPinned(url, ip);
		} catch (err) {
			lastError = err;
		}
	}

	throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

/**
 * Fetch with manual redirect following — every hop is SSRF-validated AND
 * pinned to the validated IP, so a public URL cannot 302 into the internal
 * network and DNS cannot rebind between validation and connect.
 */
async function fetchPinnedWithRedirects(startUrl: URL): Promise<{response: PinnedResponse; url: string}> {
	let current = startUrl;
	for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
		// eslint-disable-next-line no-await-in-loop
		const addresses = await resolvePublicAddresses(current);

		// eslint-disable-next-line no-await-in-loop
		const response = await requestFirstReachable(current, addresses);

		if (response.status >= 300 && response.status < 400) {
			response.body.destroy(); // 3xx gövdesi ilginç değil — soketi serbest bırak

			const {location} = response;
			if (!location) {
				return {response, url: current.toString()};
			}

			const next = new URL(location, current);
			if (next.protocol !== 'http:' && next.protocol !== 'https:') {
				throw new Error(`Redirect to unsupported protocol: ${next.protocol}`);
			}

			current = next;
			continue;
		}

		return {response, url: current.toString()};
	}

	throw new Error(`Too many redirects (more than ${MAX_REDIRECTS}) for ${startUrl.toString()}`);
}

export function registerWebScrape(server: McpServer): void {
	server.registerTool(
		'web_scrape',
		{
			title: 'Web Scrape',
			description:
				'Fetch a web page and return its readable text content. '
				+ 'Supports HTML (converted to clean text), JSON, and plain text responses. '
				+ 'Only http:// and https:// URLs are accepted. '
				+ 'Responses are streamed with a byte cap and decoded per declared charset.',
			inputSchema: z.object({
				url: z.string().describe('The URL to fetch (http:// or https:// only)'),
				max_chars: z
					.number()
					.int()
					.min(1)
					.max(HARD_CAP_CHARS)
					.optional()
					.describe(`Maximum characters to return (default ${DEFAULT_MAX_CHARS}, cap ${HARD_CAP_CHARS})`),
			}).strict(),
			annotations: {readOnlyHint: true},
		},
		async (args) => {
			const {url: rawUrl, max_chars} = args as {url: string; max_chars?: number};
			const maxChars = max_chars ?? DEFAULT_MAX_CHARS;

			assertActionAllowed('web_scrape');

			// URL doğrulama
			const parsedUrl = validateHttpUrl(rawUrl);

			// Fetch — her redirect adımı SSRF kontrolünden geçer ve IP'ye sabitlenir
			let response: PinnedResponse;
			let finalUrl: string;
			try {
				({response, url: finalUrl} = await fetchPinnedWithRedirects(parsedUrl));
			} catch (err: unknown) {
				const msg = err instanceof Error ? err.message : String(err);
				throw new Error(`Failed to fetch ${rawUrl}: ${msg}`);
			}

			if (response.status < 200 || response.status >= 300) {
				response.body.destroy();
				throw new Error(`HTTP ${response.status} ${response.statusText} for ${rawUrl}`);
			}

			// Gövdeyi byte cap ile akıt (bellek taşmasına karşı)
			let rawBody: string;
			let byteTruncated = false;
			try {
				const {bytes, truncated} = await readBodyCapped(response.body, MAX_DOWNLOAD_BYTES);
				byteTruncated = truncated;
				// İlk 2 KB'ı byte-koruyucu (latin1) olarak charset koklamak için çöz
				const head = Buffer.from(bytes.subarray(0, 2048)).toString('latin1');
				const charset = resolveCharset(response.contentType, head);
				rawBody = decodeBodyBytes(bytes, charset);
			} catch (err: unknown) {
				const msg = err instanceof Error ? err.message : String(err);
				throw new Error(`Failed to read response body from ${rawUrl}: ${msg}`);
			}

			if (byteTruncated) {
				rawBody += '\n…[download truncated at 2 MB byte cap]';
			}

			const {contentType} = response;
			let title = '';
			let bodyText: string;

			if (contentType.includes('text/html') || contentType.includes('application/xhtml')) {
				title = extractTitle(rawBody);
				bodyText = htmlToText(rawBody);
			} else {
				// JSON, plain text, ya da bilinmeyen — olduğu gibi geçir
				bodyText = rawBody;
			}

			const {text, truncated} = applyMaxChars(bodyText, maxChars);

			auditLog({tool: 'web_scrape', outcome: 'allowed', detail: finalUrl});

			// M6: kazınmış sayfa metni saldırgan kontrollüdür — fence içinde döner,
			// gizli kalıntılar redakte edilir, başlık tek satırlık alan olarak
			// sanitise edilir. structuredContent şeması aynı kalır.
			return fencedJsonResult({
				url: finalUrl,
				title: sanitizeUntrustedField(title),
				text: sanitizeUntrustedText(text),
				truncated,
			}, 'web_scrape');
		},
	);
}
