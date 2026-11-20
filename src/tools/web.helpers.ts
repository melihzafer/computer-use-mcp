/**
 * Pure helpers for the web_scrape tool.
 * No network imports — tamamen unit-testable.
 */

import type {Readable} from 'node:stream';

// ─── HTML → text ──────────────────────────────────────────────────────────────

/**
 * Extract the page <title> text from raw HTML. Returns '' when not found.
 */
export function extractTitle(html: string): string {
	const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
	if (!m) {
		return '';
	}

	return decodeEntities(m[1]!).trim().replace(/\s+/g, ' ');
}

/**
 * Convert raw HTML to readable plain text:
 * - Strips <script>, <style>, <noscript>, HTML comments
 * - Block-level tags become newlines
 * - <a href="..."> becomes "text (url)" for absolute links
 * - Common HTML entities decoded
 * - Whitespace collapsed
 */
export function htmlToText(html: string): string {
	// 1. Bütünlük: <html> wrapper yoksa eklemiyoruz, içeriği olduğu gibi işliyoruz

	// 2. Script / style / noscript bloklarını sil
	let text = html
		.replace(/<script[\s\S]*?<\/script>/gi, '')
		.replace(/<style[\s\S]*?<\/style>/gi, '')
		.replace(/<noscript[\s\S]*?<\/noscript>/gi, '');

	// 3. HTML yorumlarını sil
	text = text.replace(/<!--[\s\S]*?-->/g, '');

	// 4. <a href="...">text</a> → "text (url)" — yalnızca mutlak URL'ler için
	text = text.replace(
		/<a\b[^>]*\bhref\s*=\s*["']?(https?:\/\/[^"'\s>]+)["']?[^>]*>([\s\S]*?)<\/a>/gi,
		(_match, href: string, inner: string) => {
			const linkText = stripTags(inner).trim();
			if (!linkText || linkText === href) {
				return href;
			}

			return `${linkText} (${href})`;
		},
	);

	// 5. Block-level tag'ları newline ile değiştir
	text = text.replace(
		/<\/?(p|div|br|h[1-6]|li|tr|td|th|blockquote|pre|hr|article|section|header|footer|nav|aside|main|figure|figcaption|ul|ol|dl|dt|dd)\b[^>]*>/gi,
		'\n',
	);

	// 6. Kalan tag'ları sil
	text = stripTags(text);

	// 7. Entity decode
	text = decodeEntities(text);

	// 8. Whitespace: birden fazla boş satırı en fazla 2'ye düşür; satır içi boşlukları normalleştir
	text = text
		.split('\n')
		.map((line) => line.replace(/[ \t]+/g, ' ').trim())
		.join('\n')
		.replace(/\n{3,}/g, '\n\n')
		.trim();

	return text;
}

/** Tüm HTML tag'larını siler. */
function stripTags(html: string): string {
	return html.replace(/<[^>]+>/g, '');
}

/** Common HTML entity decode. */
export function decodeEntities(str: string): string {
	return str
		.replace(/&amp;/gi, '&')
		.replace(/&lt;/gi, '<')
		.replace(/&gt;/gi, '>')
		.replace(/&quot;/gi, '"')
		.replace(/&#39;/gi, '\'')
		.replace(/&apos;/gi, '\'')
		.replace(/&nbsp;/gi, ' ')
		.replace(/&#(\d+);/g, (_m, code: string) => String.fromCharCode(Number(code)))
		.replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)))
		.replace(/&mdash;/gi, '—')
		.replace(/&ndash;/gi, '–')
		.replace(/&hellip;/gi, '…')
		.replace(/&laquo;/gi, '«')
		.replace(/&raquo;/gi, '»')
		.replace(/&ldquo;/gi, '“')
		.replace(/&rdquo;/gi, '”')
		.replace(/&lsquo;/gi, '‘')
		.replace(/&rsquo;/gi, '’')
		.replace(/&copy;/gi, '©')
		.replace(/&reg;/gi, '®')
		.replace(/&trade;/gi, '™')
		.replace(/&euro;/gi, '€')
		.replace(/&pound;/gi, '£')
		.replace(/&yen;/gi, '¥')
		.replace(/&cent;/gi, '¢')
		.replace(/&middot;/gi, '·')
		.replace(/&bull;/gi, '•')
		.replace(/&times;/gi, '×')
		.replace(/&divide;/gi, '÷');
}

// ─── URL validation ───────────────────────────────────────────────────────────

/**
 * Validate that the given URL is a safe http/https URL.
 * Returns the URL object on success, throws on failure.
 */
export function validateHttpUrl(raw: string): URL {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		throw new Error(`Invalid URL: ${raw}`);
	}

	if (url.protocol !== 'http:' && url.protocol !== 'https:') {
		throw new Error(`Only http:// and https:// URLs are supported. Got: ${url.protocol}//${url.host}`);
	}

	return url;
}

// ─── SSRF protection ──────────────────────────────────────────────────────────

/** IPv4 string → 32-bit sayı; geçersizse null. */
function ipv4ToInt(ip: string): number | null {
	const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
	if (!m) {
		return null;
	}

	const parts = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
	if (parts.some((p) => p > 255)) {
		return null;
	}

	return (parts[0]! * 16_777_216) + (parts[1]! * 65_536) + (parts[2]! * 256) + parts[3]!;
}

/** Is ip inside cidr (e.g. '10.0.0.0/8')? Bitwise yerine aritmetik — lint no-bitwise. */
function inCidr(ipInt: number, cidr: string): boolean {
	const [base, bitsStr] = cidr.split('/');
	const baseInt = ipv4ToInt(base!);
	if (baseInt === null) {
		return false;
	}

	const bits = Number(bitsStr);
	const blockSize = 2 ** (32 - bits);
	return Math.floor(ipInt / blockSize) === Math.floor(baseInt / blockSize);
}

const PRIVATE_V4_RANGES = [
	'127.0.0.0/8', // loopback
	'10.0.0.0/8', // RFC1918
	'172.16.0.0/12', // RFC1918
	'192.168.0.0/16', // RFC1918
	'169.254.0.0/16', // link-local / cloud metadata (169.254.169.254)
	'0.0.0.0/8', // "this network"
	'100.64.0.0/10', // CGNAT
	'192.0.0.0/24', // IETF protocol assignments (SSRF bypass vector)
	'198.18.0.0/15', // RFC 2544 benchmarking (SSRF bypass vector)
	'240.0.0.0/4', // reserved / broadcast (SSRF bypass vector)
];

/** Tek bir IPv6 grubunu (0..0xffff) parse et; geçersizse null. */
function parseIpv6Group(token: string): number | null {
	if (!/^[0-9a-f]{1,4}$/.test(token)) {
		return null;
	}

	return Number.parseInt(token, 16);
}

/** Gömülü 'a.b.c.d' kuyruğunu iki gruba çevir; geçersizse null. */
function parseIpv4Tail(token: string): [number, number] | null {
	const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(token);
	if (!m) {
		return null;
	}

	const parts = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
	if (parts.some((p) => p > 255)) {
		return null;
	}

	return [(parts[0]! * 256) + parts[1]!, (parts[2]! * 256) + parts[3]!];
}

/**
 * Kolonla ayrılmış grup listesini parse et. Gömülü IPv4 kuyruğu yalnızca
 * son parçada olabilir. Boş dize → [] (başta/sonda '::' compression).
 */
function splitIpv6Section(text: string): number[] | null {
	if (text.length === 0) {
		return [];
	}

	const pieces = text.split(':');
	const groups: number[] = [];
	for (let i = 0; i < pieces.length; i += 1) {
		const piece = pieces[i]!;
		if (piece.includes('.')) {
			if (i !== pieces.length - 1) {
				return null; // gömülü IPv4 her zaman sondadır
			}

			const tail = parseIpv4Tail(piece);
			if (tail === null) {
				return null;
			}

			groups.push(tail[0], tail[1]);
			continue;
		}

		const group = parseIpv6Group(piece);
		if (group === null) {
			return null;
		}

		groups.push(group);
	}

	return groups;
}

/**
 * Bir IPv6 adresini 8 grupluk sayı listesine (her biri 0..0xffff) çözümle.
 * '::' compression ve gömülü dotted-IPv4 kuyruklarını destekler.
 * Geçerli bir IPv6 değilse null döner (dotted IPv4 ve hostnameler dahil).
 */
export function parseIpv6Groups(raw: string): number[] | null {
	const addr = raw.trim().toLowerCase();
	if (!addr.includes(':')) {
		return null;
	}

	const halves = addr.split('::');
	if (halves.length > 2) {
		return null; // '::' en fazla bir kez
	}

	const left = splitIpv6Section(halves[0]!);
	if (left === null) {
		return null;
	}

	if (halves.length === 2) {
		const right = splitIpv6Section(halves[1]!);
		if (right === null) {
			return null;
		}

		const total = left.length + right.length;
		if (total > 7) {
			return null; // '::' en az bir grubu temsil etmeli
		}

		return [...left, ...new Array<number>(8 - total).fill(0), ...right];
	}

	return left.length === 8 ? left : null;
}

const IPV4_MAPPED_PREFIX = [0, 0, 0, 0, 0, 0xffff]; // ::ffff:0:0/96
const NAT64_PREFIX = [0x64, 0xff9b, 0, 0, 0, 0]; // 64:ff9b::/96 (well-known NAT64)

function groupsHavePrefix(groups: number[], prefix: number[]): boolean {
	return groups.slice(0, prefix.length).every((g, i) => g === prefix[i]);
}

function groupsToIpv4String(groups: number[]): string {
	const a = Math.floor(groups[6]! / 256);
	const b = groups[6]! % 256;
	const c = Math.floor(groups[7]! / 256);
	const d = groups[7]! % 256;
	return `${a}.${b}.${c}.${d}`;
}

/**
 * Normalize an IP literal for policy checks:
 * - strips IPv6 brackets and zone ids, lowercases
 * - hex/dotted IPv4-mapped IPv6 (::ffff:7f00:1, ::ffff:127.0.0.1) → dotted IPv4
 * - NAT64 (64:ff9b::/96) → embedded dotted IPv4
 * Everything else (public IPv6, hostnames) returns cleaned as-is.
 */
export function normalizeIpAddress(ip: string): string {
	let candidate = ip.trim().toLowerCase();
	// IPv6 köşeli parantezleri ve zone id'yi temizle
	candidate = candidate.replace(/^\[/, '').replace(/\]$/, '').replace(/%.*$/, '');

	if (ipv4ToInt(candidate) !== null) {
		return candidate;
	}

	const groups = parseIpv6Groups(candidate);
	if (groups === null) {
		return candidate;
	}

	if (groupsHavePrefix(groups, IPV4_MAPPED_PREFIX) || groupsHavePrefix(groups, NAT64_PREFIX)) {
		return groupsToIpv4String(groups);
	}

	return candidate;
}

/**
 * True when the IP address (v4 or v6, incl. hex-mapped and NAT64 forms) points
 * at loopback, private, link-local, benchmarking/reserved, or otherwise
 * non-public space. Used to block SSRF in web_scrape.
 */
export function isPrivateIpAddress(ip: string): boolean {
	const candidate = normalizeIpAddress(ip);

	const v4 = ipv4ToInt(candidate);
	if (v4 !== null) {
		return PRIVATE_V4_RANGES.some((cidr) => inCidr(v4, cidr));
	}

	const groups = parseIpv6Groups(candidate);
	if (groups === null) {
		return false;
	}

	// ::/96 ve daha kısa ön ekler: '::', '::1' ve deprecated IPv4-compatible
	// space (::127.0.0.1 gibi) — hiçbiri asla public değildir.
	if (groups.slice(0, 6).every((g) => g === 0)) {
		return true;
	}

	const first = groups[0]!;
	// fc00::/7 unique-local
	if (first >= 0xfc00 && first <= 0xfdff) {
		return true;
	}

	// fe80::/10 link-local
	if (first >= 0xfe80 && first <= 0xfebf) {
		return true;
	}

	return false;
}

/**
 * True for hostnames that must never be scraped regardless of DNS:
 * localhost and *.localhost, *.local, *.internal, and literal private IPs.
 */
export function isBlockedHostname(hostname: string): boolean {
	const h = hostname.trim().toLowerCase().replace(/\.$/, '');
	if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) {
		return true;
	}

	return isPrivateIpAddress(h);
}

/** Maximum redirect hops web_scrape will follow (each hop is re-validated). */
export const MAX_REDIRECTS = 5;

// ─── Truncation ───────────────────────────────────────────────────────────────

export const DEFAULT_MAX_CHARS = 20_000;
export const HARD_CAP_CHARS = 100_000;

/**
 * Enforce max_chars cap. Returns {text, truncated}.
 */
export function applyMaxChars(
	text: string,
	maxChars: number,
): {text: string; truncated: boolean} {
	const capped = Math.min(maxChars, HARD_CAP_CHARS);
	if (text.length <= capped) {
		return {text, truncated: false};
	}

	return {text: text.slice(0, capped), truncated: true};
}

// ─── Charset decoding ─────────────────────────────────────────────────────────

/**
 * Extract the charset label from a Content-Type header value.
 * 'text/html; charset=UTF-8' → 'UTF-8'; none → null.
 */
export function charsetFromContentType(contentType: string): string | null {
	if (!contentType) {
		return null;
	}

	const m = /charset\s*=\s*"?([\w-]+)"?/i.exec(contentType);
	return m ? m[1]! : null;
}

/**
 * Sniff an HTML/XML charset declaration from the first bytes of a document.
 * `head` should be a byte-preserving (latin1) decode of roughly the first 2 KB.
 * Recognizes <meta charset>, <meta http-equiv content> and <?xml encoding?>.
 * Returns null when nothing recognizable is found.
 */
export function sniffHtmlCharset(head: string): string | null {
	const slice = head.length > 2048 ? head.slice(0, 2048) : head;

	const simple = /<meta[^>]+charset\s*=\s*["']?([\w-]+)/i.exec(slice);
	if (simple) {
		return simple[1]!;
	}

	const httpEquiv = /<meta[^>]+content\s*=\s*["'][^"']*charset\s*=\s*([\w-]+)/i.exec(slice);
	if (httpEquiv) {
		return httpEquiv[1]!;
	}

	const xmlDecl = /<\?xml[^>]+encoding\s*=\s*["']([\w-]+)/i.exec(slice);
	if (xmlDecl) {
		return xmlDecl[1]!;
	}

	return null;
}

/**
 * Decide the charset to decode a body with:
 * Content-Type header wins, else the HTML sniff, else UTF-8 (per WHATWG).
 */
export function resolveCharset(contentType: string, head: string): string {
	const fromHeader = charsetFromContentType(contentType);
	if (fromHeader !== null) {
		return fromHeader;
	}

	const sniffed = sniffHtmlCharset(head);
	if (sniffed !== null) {
		return sniffed;
	}

	return 'utf-8';
}

/**
 * Decode body bytes with the given charset label. Unknown/invalid labels
 * fall back to UTF-8 (TextDecoder throws RangeError on bad labels).
 * The BOM is consumed by TextDecoder; invalid sequences become U+FFFD.
 */
export function decodeBodyBytes(bytes: Uint8Array, charset: string): string {
	try {
		return new TextDecoder(charset, {fatal: false}).decode(bytes);
	} catch {
		return new TextDecoder('utf-8', {fatal: false}).decode(bytes);
	}
}

// ─── Byte-capped body reading ──────────────────────────────────────────────────

/** Hard cap on downloaded bytes per page — response streaming never exceeds this. */
export const MAX_DOWNLOAD_BYTES = 2_000_000;

/**
 * Read a response body stream, accumulating at most `cap` bytes.
 * Returns the capped bytes (exactly `cap` when truncated) and whether the
 * stream was cut short. The stream is always destroyed before returning.
 */
export async function readBodyCapped(stream: Readable, cap: number): Promise<{bytes: Uint8Array; truncated: boolean}> {
	return new Promise((resolve, reject) => {
		const chunks: Uint8Array[] = [];
		let total = 0;
		let truncated = false;

		const finish = (err?: Error): void => {
			try {
				stream.destroy();
			} catch {
				// already destroyed — sorun değil
			}

			if (err) {
				reject(err);
				return;
			}

			const all = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks);
			resolve({bytes: truncated ? all.subarray(0, cap) : all, truncated});
		};

		stream.on('data', (chunk: Buffer) => {
			if (truncated) {
				return;
			}

			const piece = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
			chunks.push(piece);
			total += piece.length;
			if (total >= cap) {
				truncated = true;
				finish();
			}
		});
		stream.on('end', () => {
			finish();
		});
		stream.on('error', (err: Error) => {
			finish(err);
		});
	});
}
