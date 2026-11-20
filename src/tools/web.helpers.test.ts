import {describe, it, expect} from 'vitest';
import {
	extractTitle,
	htmlToText,
	decodeEntities,
	validateHttpUrl,
	applyMaxChars,
	isPrivateIpAddress,
	isBlockedHostname,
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
