import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {lookup} from 'node:dns/promises';
import {z} from 'zod';
import {assertActionAllowed, auditLog} from '../utils/guard.js';
import {jsonResult} from '../utils/response.js';
import {
	validateHttpUrl,
	htmlToText,
	extractTitle,
	applyMaxChars,
	isBlockedHostname,
	isPrivateIpAddress,
	DEFAULT_MAX_CHARS,
	HARD_CAP_CHARS,
	MAX_REDIRECTS,
} from './web.helpers.js';

/**
 * SSRF koruması: hostname blocklist + DNS çözümlemesindeki TÜM adreslerin
 * public olduğunu doğrula. (Best effort — DNS rebinding tamamen engellenemez.)
 */
async function assertPublicHost(url: URL): Promise<void> {
	if (isBlockedHostname(url.hostname)) {
		throw new Error(`Refusing to fetch ${url.hostname}: localhost/private/internal addresses are blocked to prevent SSRF.`);
	}

	let addresses: {address: string}[];
	try {
		addresses = await lookup(url.hostname, {all: true});
	} catch {
		throw new Error(`Could not resolve host: ${url.hostname}`);
	}

	for (const {address} of addresses) {
		if (isPrivateIpAddress(address)) {
			throw new Error(`Refusing to fetch ${url.hostname}: it resolves to a private/internal address (${address}); blocked to prevent SSRF.`);
		}
	}
}

/**
 * Fetch with manual redirect following — every hop is SSRF-validated so a
 * public URL cannot 302 into the internal network.
 */
async function fetchWithValidatedRedirects(startUrl: URL): Promise<Response> {
	let current = startUrl;
	for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
		// eslint-disable-next-line no-await-in-loop
		await assertPublicHost(current);

		// eslint-disable-next-line no-await-in-loop
		const response = await fetch(current.toString(), {
			signal: AbortSignal.timeout(15_000),
			redirect: 'manual',
			headers: {
				'User-Agent': 'computer-use-mcp',
				Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.5,*/*;q=0.4',
			},
		});

		if (response.status >= 300 && response.status < 400) {
			const location = response.headers.get('location');
			if (!location) {
				return response;
			}

			const next = new URL(location, current);
			if (next.protocol !== 'http:' && next.protocol !== 'https:') {
				throw new Error(`Redirect to unsupported protocol: ${next.protocol}`);
			}

			current = next;
			continue;
		}

		return response;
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
				+ 'Only http:// and https:// URLs are accepted.',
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

			// Fetch — her redirect adımı SSRF kontrolünden geçer
			let response: Response;
			try {
				response = await fetchWithValidatedRedirects(parsedUrl);
			} catch (err: unknown) {
				const msg = err instanceof Error ? err.message : String(err);
				throw new Error(`Failed to fetch ${rawUrl}: ${msg}`);
			}

			if (!response.ok) {
				throw new Error(`HTTP ${response.status} ${response.statusText} for ${rawUrl}`);
			}

			const finalUrl = response.url || rawUrl;
			const contentType = response.headers.get('content-type') ?? '';
			const rawBody = await response.text();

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

			return jsonResult({
				url: finalUrl,
				title,
				text,
				truncated,
			});
		},
	);
}
