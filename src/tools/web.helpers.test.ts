import {Readable} from 'node:stream';
import {describe, it, expect} from 'vitest';
import {
	extractTitle,
	htmlToText,
	decodeEntities,
	validateHttpUrl,
	applyMaxChars,
	isPrivateIpAddress,
	isBlockedHostname,
	normalizeIpAddress,
	parseIpv6Groups,
	charsetFromContentType,
	sniffHtmlCharset,
	resolveCharset,
	decodeBodyBytes,
	readBodyCapped,
	DEFAULT_MAX_CHARS,
	HARD_CAP_CHARS,
} from './web.helpers.js';

// ─── SSRF helpers ─────────────────────────────────────────────────────────────

describe('isPrivateIpAddress', () => {
	it('blocks loopback and unspecified', () => {
		expect(isPrivateIpAddress('127.0.0.1')).toBe(true);
		expect(isPrivateIpAddress('127.255.255.255')).toBe(true);
		expect(isPrivateIpAddress('0.0.0.0')).toBe(true);
		expect(isPrivateIpAddress('::1')).toBe(true);
		expect(isPrivateIpAddress('::')).toBe(true);
	});

	it('blocks RFC1918 private ranges', () => {
		expect(isPrivateIpAddress('10.0.0.1')).toBe(true);
		expect(isPrivateIpAddress('10.255.255.254')).toBe(true);
		expect(isPrivateIpAddress('172.16.0.1')).toBe(true);
		expect(isPrivateIpAddress('172.31.255.255')).toBe(true);
		expect(isPrivateIpAddress('192.168.1.1')).toBe(true);
	});

	it('blocks link-local incl. cloud metadata IP', () => {
		expect(isPrivateIpAddress('169.254.169.254')).toBe(true);
		expect(isPrivateIpAddress('169.254.0.1')).toBe(true);
	});

	it('blocks CGNAT range', () => {
		expect(isPrivateIpAddress('100.64.0.1')).toBe(true);
		expect(isPrivateIpAddress('100.127.255.255')).toBe(true);
	});

	it('blocks IPv6 unique-local and link-local', () => {
		expect(isPrivateIpAddress('fc00::1')).toBe(true);
		expect(isPrivateIpAddress('fd12:3456::1')).toBe(true);
		expect(isPrivateIpAddress('fe80::1')).toBe(true);
	});

	it('blocks IPv4-mapped IPv6 private addresses', () => {
		expect(isPrivateIpAddress('::ffff:127.0.0.1')).toBe(true);
		expect(isPrivateIpAddress('::ffff:192.168.1.1')).toBe(true);
	});

	it('strips brackets and zone ids', () => {
		expect(isPrivateIpAddress('[::1]')).toBe(true);
		expect(isPrivateIpAddress('fe80::1%eth0')).toBe(true);
	});

	it('allows public addresses', () => {
		expect(isPrivateIpAddress('8.8.8.8')).toBe(false);
		expect(isPrivateIpAddress('1.1.1.1')).toBe(false);
		expect(isPrivateIpAddress('93.184.216.34')).toBe(false);
		expect(isPrivateIpAddress('172.32.0.1')).toBe(false); // 172.16/12 hemen dışı
		expect(isPrivateIpAddress('100.128.0.1')).toBe(false); // CGNAT hemen dışı
		expect(isPrivateIpAddress('2606:4700::1111')).toBe(false);
	});
});

// ─── parseIpv6Groups / normalizeIpAddress ────────────────────────────────────

describe('parseIpv6Groups', () => {
	it('parses full 8-group addresses case-insensitively', () => {
		expect(parseIpv6Groups('2001:0db8:85a3:0000:0000:8a2e:0370:7334'))
			.toEqual([0x2001, 0x0db8, 0x85a3, 0, 0, 0x8a2e, 0x0370, 0x7334]);
	});

	it('expands :: compression', () => {
		expect(parseIpv6Groups('::1')).toEqual([0, 0, 0, 0, 0, 0, 0, 1]);
		expect(parseIpv6Groups('::')).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
		expect(parseIpv6Groups('2606:4700::1111')).toEqual([0x2606, 0x4700, 0, 0, 0, 0, 0, 0x1111]);
		expect(parseIpv6Groups('1:2:3:4::8')).toEqual([1, 2, 3, 4, 0, 0, 0, 8]);
	});

	it('parses embedded dotted-quad tails', () => {
		expect(parseIpv6Groups('::ffff:127.0.0.1')).toEqual([0, 0, 0, 0, 0, 0xffff, 0x7f00, 1]);
		expect(parseIpv6Groups('64:ff9b::192.0.2.1')).toEqual([0x64, 0xff9b, 0, 0, 0, 0, 0xc000, 0x0201]);
	});

	it('rejects invalid forms', () => {
		expect(parseIpv6Groups('1.2.3.4')).toBeNull();
		expect(parseIpv6Groups('example.com')).toBeNull();
		expect(parseIpv6Groups(':::1')).toBeNull();
		expect(parseIpv6Groups('1:2:3:4:5:6:7:8:9')).toBeNull();
		expect(parseIpv6Groups('1:2:3:4:5:6:7::8')).toBeNull(); // compression must stand for ≥1 group
		expect(parseIpv6Groups('gg::1')).toBeNull();
	});

	it('trims surrounding whitespace', () => {
		expect(parseIpv6Groups('  FE80::1  ')).toEqual([0xfe80, 0, 0, 0, 0, 0, 0, 1]);
	});
});

describe('normalizeIpAddress', () => {
	it('maps hex-form IPv4-mapped IPv6 to dotted IPv4', () => {
		expect(normalizeIpAddress('::ffff:7f00:1')).toBe('127.0.0.1');
		expect(normalizeIpAddress('::ffff:0a00:0001')).toBe('10.0.0.1');
		expect(normalizeIpAddress('::FFFF:192.0.2.33')).toBe('192.0.2.33');
	});

	it('maps NAT64 addresses to their embedded IPv4', () => {
		expect(normalizeIpAddress('64:ff9b::7f00:1')).toBe('127.0.0.1');
		expect(normalizeIpAddress('64:ff9b::192.0.2.33')).toBe('192.0.2.33');
	});

	it('strips brackets and zone ids and lowercases', () => {
		expect(normalizeIpAddress('[::1]')).toBe('::1');
		expect(normalizeIpAddress('[FE80::1%25]')).toBe('fe80::1');
	});

	it('passes plain IPv4 and public IPv6 through (cleaned)', () => {
		expect(normalizeIpAddress('8.8.8.8')).toBe('8.8.8.8');
		expect(normalizeIpAddress('2606:4700::1111')).toBe('2606:4700::1111');
	});

	it('leaves hostnames untouched', () => {
		expect(normalizeIpAddress('example.com')).toBe('example.com');
	});
});

// ─── isPrivateIpAddress (extended ranges) ──────────────────────────────────────

describe('isPrivateIpAddress (SSRF range extensions)', () => {
	it('blocks hex-form IPv4-mapped IPv6 private addresses', () => {
		expect(isPrivateIpAddress('::ffff:7f00:1')).toBe(true); // 127.0.0.1
		expect(isPrivateIpAddress('::ffff:c0a8:0101')).toBe(true); // 192.168.1.1
		expect(isPrivateIpAddress('::ffff:a00:1')).toBe(true); // 10.0.0.1
	});

	it('blocks NAT64 forms of private IPv4', () => {
		expect(isPrivateIpAddress('64:ff9b::7f00:1')).toBe(true); // 127.0.0.1
		expect(isPrivateIpAddress('64:ff9b::a00:1')).toBe(true); // 10.0.0.1
	});

	it('allows NAT64 forms of public IPv4', () => {
		expect(isPrivateIpAddress('64:ff9b::808:808')).toBe(false); // 8.8.8.8
	});

	it('blocks IETF protocol assignments 192.0.0.0/24', () => {
		expect(isPrivateIpAddress('192.0.0.8')).toBe(true);
		expect(isPrivateIpAddress('192.0.0.255')).toBe(true);
		expect(isPrivateIpAddress('192.0.1.1')).toBe(false); // /24 hemen dışı
	});

	it('blocks benchmarking range 198.18.0.0/15', () => {
		expect(isPrivateIpAddress('198.18.0.1')).toBe(true);
		expect(isPrivateIpAddress('198.19.255.255')).toBe(true);
		expect(isPrivateIpAddress('198.17.255.255')).toBe(false);
		expect(isPrivateIpAddress('198.20.0.1')).toBe(false);
	});

	it('blocks reserved 240.0.0.0/4 including broadcast', () => {
		expect(isPrivateIpAddress('240.0.0.1')).toBe(true);
		expect(isPrivateIpAddress('255.255.255.255')).toBe(true);
		expect(isPrivateIpAddress('239.255.255.255')).toBe(false); // multicast kapsam dışı bırakıldı
	});

	it('blocks deprecated IPv4-compatible ::x:x forms', () => {
		expect(isPrivateIpAddress('::127.0.0.1')).toBe(true);
		expect(isPrivateIpAddress('::7f00:1')).toBe(true);
	});
});

describe('isBlockedHostname', () => {
	it('blocks localhost variants', () => {
		expect(isBlockedHostname('localhost')).toBe(true);
		expect(isBlockedHostname('LOCALHOST')).toBe(true);
		expect(isBlockedHostname('foo.localhost')).toBe(true);
		expect(isBlockedHostname('localhost.')).toBe(true);
	});

	it('blocks .local and .internal suffixes', () => {
		expect(isBlockedHostname('printer.local')).toBe(true);
		expect(isBlockedHostname('metadata.internal')).toBe(true);
	});

	it('blocks literal private IPs as hostnames', () => {
		expect(isBlockedHostname('127.0.0.1')).toBe(true);
		expect(isBlockedHostname('169.254.169.254')).toBe(true);
		expect(isBlockedHostname('[::1]')).toBe(true);
	});

	it('allows normal public hostnames', () => {
		expect(isBlockedHostname('example.com')).toBe(false);
		expect(isBlockedHostname('github.com')).toBe(false);
		expect(isBlockedHostname('my-localhost.example.com')).toBe(false);
	});
});

// ─── extractTitle ─────────────────────────────────────────────────────────────

describe('extractTitle', () => {
	it('extracts a simple title', () => {
		expect(extractTitle('<html><head><title>Hello World</title></head></html>')).toBe('Hello World');
	});

	it('returns empty string when no title tag', () => {
		expect(extractTitle('<html><body>No title here</body></html>')).toBe('');
	});

	it('decodes entities in title', () => {
		expect(extractTitle('<title>AT&amp;T &mdash; News</title>')).toBe('AT&T — News');
	});

	it('collapses whitespace in title', () => {
		expect(extractTitle('<title>  Hello   World  </title>')).toBe('Hello World');
	});

	it('handles multiline title', () => {
		expect(extractTitle('<title>\n  My Page\n</title>')).toBe('My Page');
	});

	it('is case-insensitive', () => {
		expect(extractTitle('<TITLE>Caps Title</TITLE>')).toBe('Caps Title');
	});

	it('handles title with attributes on tag', () => {
		expect(extractTitle('<title lang="en">With Attr</title>')).toBe('With Attr');
	});
});

// ─── decodeEntities ───────────────────────────────────────────────────────────

describe('decodeEntities', () => {
	it('decodes &amp;', () => {
		expect(decodeEntities('a &amp; b')).toBe('a & b');
	});
	it('decodes &lt; and &gt;', () => {
		expect(decodeEntities('&lt;div&gt;')).toBe('<div>');
	});
	it('decodes &quot;', () => {
		expect(decodeEntities('&quot;hi&quot;')).toBe('"hi"');
	});
	it('decodes &#39;', () => {
		expect(decodeEntities('it&#39;s')).toBe('it\'s');
	});
	it('decodes &nbsp;', () => {
		expect(decodeEntities('a&nbsp;b')).toBe('a b');
	});
	it('decodes decimal numeric entity', () => {
		expect(decodeEntities('&#65;')).toBe('A');
	});
	it('decodes hex numeric entity', () => {
		expect(decodeEntities('&#x41;')).toBe('A');
	});
	it('passes through plain text unchanged', () => {
		expect(decodeEntities('hello')).toBe('hello');
	});
});

// ─── htmlToText ───────────────────────────────────────────────────────────────

describe('htmlToText', () => {
	it('strips script and style blocks entirely', () => {
		const html = '<html><head><style>body{color:red}</style><script>alert(1)</script></head><body>Hello</body></html>';
		const out = htmlToText(html);
		expect(out).not.toContain('color:red');
		expect(out).not.toContain('alert');
		expect(out).toContain('Hello');
	});

	it('strips noscript blocks', () => {
		const out = htmlToText('<body><noscript>Enable JS</noscript>Content</body>');
		expect(out).not.toContain('Enable JS');
		expect(out).toContain('Content');
	});

	it('strips HTML comments', () => {
		const out = htmlToText('<!-- secret -->Hello<!-- end -->');
		expect(out).not.toContain('secret');
		expect(out).toContain('Hello');
	});

	it('inserts newlines for block-level tags', () => {
		const out = htmlToText('<p>Para one</p><p>Para two</p>');
		expect(out).toContain('Para one');
		expect(out).toContain('Para two');
		// Should have a blank line or newline between them
		expect(out.includes('\n')).toBe(true);
	});

	it('converts absolute links to "text (url)" form', () => {
		const out = htmlToText('<a href="https://example.com">Click here</a>');
		expect(out).toContain('Click here (https://example.com)');
	});

	it('leaves relative links as text only (no url appended)', () => {
		const out = htmlToText('<a href="/relative/path">Rel link</a>');
		expect(out).toContain('Rel link');
		expect(out).not.toContain('relative/path');
	});

	it('decodes entities in body text', () => {
		const out = htmlToText('<p>AT&amp;T &lt;3</p>');
		expect(out).toContain('AT&T <3');
	});

	it('collapses multiple spaces within a line', () => {
		const out = htmlToText('<p>word1   word2</p>');
		expect(out).not.toMatch(/\w {2,}\w/);
	});

	it('does not produce more than 2 consecutive newlines', () => {
		const html = '<p>A</p><p></p><p></p><p>B</p>';
		const out = htmlToText(html);
		expect(out).not.toMatch(/\n{3,}/);
	});

	it('strips remaining tags', () => {
		const out = htmlToText('<span class="foo"><strong>Bold</strong></span>');
		expect(out).toBe('Bold');
	});

	it('handles empty HTML', () => {
		expect(htmlToText('')).toBe('');
	});

	it('handles plain text input (no tags)', () => {
		expect(htmlToText('just text')).toBe('just text');
	});

	it('renders br as newline', () => {
		const out = htmlToText('line1<br>line2');
		expect(out).toContain('line1');
		expect(out).toContain('line2');
	});
});

// ─── validateHttpUrl ──────────────────────────────────────────────────────────

describe('validateHttpUrl', () => {
	it('accepts http URL', () => {
		const url = validateHttpUrl('http://example.com/path');
		expect(url.hostname).toBe('example.com');
	});

	it('accepts https URL', () => {
		const url = validateHttpUrl('https://example.com');
		expect(url.protocol).toBe('https:');
	});

	it('throws on ftp:// URL', () => {
		expect(() => validateHttpUrl('ftp://example.com')).toThrow(/http/i);
	});

	it('throws on file:// URL', () => {
		expect(() => validateHttpUrl('file:///etc/passwd')).toThrow(/http/i);
	});

	it('throws on data: URL', () => {
		expect(() => validateHttpUrl('data:text/html,<h1>hi</h1>')).toThrow();
	});

	it('throws on completely invalid URL', () => {
		expect(() => validateHttpUrl('not a url')).toThrow(/Invalid URL/);
	});

	it('throws on empty string', () => {
		expect(() => validateHttpUrl('')).toThrow();
	});
});

// ─── applyMaxChars ────────────────────────────────────────────────────────────

describe('applyMaxChars', () => {
	it('does not truncate when text is shorter', () => {
		const {text, truncated} = applyMaxChars('hello', 100);
		expect(text).toBe('hello');
		expect(truncated).toBe(false);
	});

	it('truncates to maxChars', () => {
		const {text, truncated} = applyMaxChars('abcdefgh', 5);
		expect(text).toBe('abcde');
		expect(truncated).toBe(true);
	});

	it('enforces hard cap regardless of requested maxChars', () => {
		const longText = 'x'.repeat(HARD_CAP_CHARS + 500);
		const {text, truncated} = applyMaxChars(longText, HARD_CAP_CHARS + 500);
		expect(text.length).toBe(HARD_CAP_CHARS);
		expect(truncated).toBe(true);
	});

	it('uses DEFAULT_MAX_CHARS as the default value', () => {
		expect(DEFAULT_MAX_CHARS).toBe(20_000);
	});

	it('returns truncated=false when text exactly equals maxChars', () => {
		const s = 'a'.repeat(10);
		const {truncated} = applyMaxChars(s, 10);
		expect(truncated).toBe(false);
	});
});

// ─── charset decoding ─────────────────────────────────────────────────────────

describe('charsetFromContentType', () => {
	it('extracts the charset label', () => {
		expect(charsetFromContentType('text/html; charset=UTF-8')).toBe('UTF-8');
		expect(charsetFromContentType('text/html; charset="iso-8859-9"')).toBe('iso-8859-9');
	});

	it('is case-insensitive', () => {
		expect(charsetFromContentType('TEXT/HTML; CHARSET=Windows-1254')).toBe('Windows-1254');
	});

	it('returns null when absent or empty', () => {
		expect(charsetFromContentType('text/html')).toBeNull();
		expect(charsetFromContentType('')).toBeNull();
	});
});

describe('sniffHtmlCharset', () => {
	it('sniffs <meta charset=...>', () => {
		expect(sniffHtmlCharset('<html><head><meta charset="utf-8"><title>t')).toBe('utf-8');
	});

	it('sniffs <meta http-equiv content-type>', () => {
		expect(sniffHtmlCharset('<meta http-equiv="Content-Type" content="text/html; charset=iso-8859-9">')).toBe('iso-8859-9');
	});

	it('sniffs the xml declaration', () => {
		expect(sniffHtmlCharset('<?xml version="1.0" encoding="utf-8"?>')).toBe('utf-8');
	});

	it('returns null when nothing recognizable is present', () => {
		expect(sniffHtmlCharset('<html><body>plain</body>')).toBeNull();
		expect(sniffHtmlCharset('')).toBeNull();
	});

	it('only looks at the first 2 KB', () => {
		const pad = 'a'.repeat(3000);
		expect(sniffHtmlCharset(`${pad}<meta charset="utf-8">`)).toBeNull();
	});
});

describe('resolveCharset', () => {
	it('the header wins over the sniffed declaration', () => {
		expect(resolveCharset('text/html; charset=utf-8', '<meta charset="windows-1254">')).toBe('utf-8');
	});

	it('falls back to sniffing when the header lacks a charset', () => {
		expect(resolveCharset('text/html', '<meta charset="windows-1254">')).toBe('windows-1254');
	});

	it('defaults to utf-8', () => {
		expect(resolveCharset('text/html', '<html>')).toBe('utf-8');
		expect(resolveCharset('', '')).toBe('utf-8');
	});
});

describe('decodeBodyBytes', () => {
	it('decodes utf-8', () => {
		expect(decodeBodyBytes(new TextEncoder().encode('héllo wörld'), 'utf-8')).toBe('héllo wörld');
	});

	it('decodes legacy single-byte charsets', () => {
		// iso-8859-9 (latin5) 0xFD = ı (dotless i)
		expect(decodeBodyBytes(new Uint8Array([0xfd]), 'iso-8859-9')).toBe('ı');
	});

	it('strips the UTF-8 BOM', () => {
		expect(decodeBodyBytes(new Uint8Array([0xef, 0xbb, 0xbf, 0x41]), 'utf-8')).toBe('A');
	});

	it('replaces invalid sequences with U+FFFD instead of throwing', () => {
		const out = decodeBodyBytes(new Uint8Array([0xff, 0xfe, 0xfd]), 'utf-8');
		expect(out).toContain('\uFFFD');
	});

	it('falls back to utf-8 on unknown labels', () => {
		expect(decodeBodyBytes(new Uint8Array([0x41]), 'not-a-real-charset')).toBe('A');
	});
});

// ─── readBodyCapped (streaming byte cap) ──────────────────────────────────────

describe('readBodyCapped', () => {
	it('reads a small body fully', async () => {
		const stream = Readable.from([Buffer.from('hello')]);
		const {bytes, truncated} = await readBodyCapped(stream, 1024);
		expect(truncated).toBe(false);
		expect(Buffer.from(bytes).toString('utf8')).toBe('hello');
	});

	it('handles multi-chunk streams', async () => {
		const stream = Readable.from([Buffer.from('ab'), Buffer.from('cd')]);
		const {bytes, truncated} = await readBodyCapped(stream, 100);
		expect(truncated).toBe(false);
		expect(Buffer.from(bytes).toString('utf8')).toBe('abcd');
	});

	it('caps at exactly `cap` bytes and reports truncation', async () => {
		const big = Buffer.alloc(3000, 0x61);
		const stream = Readable.from([big]);
		const {bytes, truncated} = await readBodyCapped(stream, 1024);
		expect(truncated).toBe(true);
		expect(bytes.length).toBe(1024);
	});

	it('caps across multiple chunks', async () => {
		const stream = Readable.from([
			Buffer.alloc(700, 0x62),
			Buffer.alloc(700, 0x63),
			Buffer.alloc(700, 0x64),
		]);
		const {bytes, truncated} = await readBodyCapped(stream, 1024);
		expect(truncated).toBe(true);
		expect(bytes.length).toBe(1024);
	});

	it('rejects when the stream errors', async () => {
		const stream = new Readable({
			read() {
				this.destroy(new Error('boom'));
			},
		});
		await expect(readBodyCapped(stream, 100)).rejects.toThrow('boom');
	});
});
