/**
 * Pure helpers for the web_scrape tool.
 * No network imports — tamamen unit-testable.
 */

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
];

/**
 * True when the IP address (v4 or v6) points at loopback, private, link-local,
 * or otherwise non-public space. Used to block SSRF in web_scrape.
 */
export function isPrivateIpAddress(ip: string): boolean {
	let candidate = ip.trim().toLowerCase();
	// IPv6 köşeli parantezleri ve zone id'yi temizle
	candidate = candidate.replace(/^\[|\]$/g, '').replace(/%.*$/, '');

	// IPv4-mapped IPv6 (::ffff:1.2.3.4)
	const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(candidate);
	if (mapped) {
		candidate = mapped[1]!;
	}

	const v4 = ipv4ToInt(candidate);
	if (v4 !== null) {
		return PRIVATE_V4_RANGES.some((cidr) => inCidr(v4, cidr));
	}

	// IPv6: loopback, unspecified, unique-local (fc00::/7), link-local (fe80::/10)
	if (candidate === '::1' || candidate === '::') {
		return true;
	}

	if (/^f[cd]/.test(candidate)) {
		return true;
	}

	if (/^fe[89ab]/.test(candidate)) {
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
