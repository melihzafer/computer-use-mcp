import {
	describe, it, expect, beforeEach, afterEach,
} from 'vitest';
import {
	buildSnapshotScript,
	formatSnapshot,
	buildClickScript,
	buildTypeScript,
	validateBrowserUrl,
	isFileUrlAllowed,
	isPrivateBrowserHostAllowed,
	DEFAULT_MAX_ELEMENTS,
	HARD_CAP_MAX_ELEMENTS,
	type SnapshotResult,
} from './browser.helpers.js';

// validateBrowserUrl env anahtarları
const BROWSER_URL_ENV_KEYS = [
	'COMPUTER_USE_ALLOW_FILE_URLS',
	'COMPUTER_USE_ALLOW_PRIVATE_HOSTS',
] as const;

type BrowserUrlEnv = Partial<Record<(typeof BROWSER_URL_ENV_KEYS)[number], string | undefined>>;

function snapshotBrowserUrlEnv(): BrowserUrlEnv {
	const snap: BrowserUrlEnv = {};
	for (const key of BROWSER_URL_ENV_KEYS) {
		snap[key] = process.env[key];
	}

	return snap;
}

function restoreBrowserUrlEnv(snap: BrowserUrlEnv): void {
	for (const key of BROWSER_URL_ENV_KEYS) {
		const val = snap[key];
		if (val === undefined) {
			// eslint-disable-next-line @typescript-eslint/no-dynamic-delete
			delete process.env[key];
		} else {
			process.env[key] = val;
		}
	}
}

// ─── buildSnapshotScript ──────────────────────────────────────────────────────

describe('buildSnapshotScript', () => {
	it('contains key selectors', () => {
		const script = buildSnapshotScript(DEFAULT_MAX_ELEMENTS);
		expect(script).toContain('a[href]');
		expect(script).toContain('button');
		expect(script).toContain('input');
		expect(script).toContain('select');
		expect(script).toContain('textarea');
	});

	it('contains ARIA role selectors', () => {
		const script = buildSnapshotScript(DEFAULT_MAX_ELEMENTS);
		expect(script).toContain('[role="button"]');
		expect(script).toContain('[role="link"]');
		expect(script).toContain('[role="tab"]');
		expect(script).toContain('[role="menuitem"]');
		expect(script).toContain('[role="checkbox"]');
		expect(script).toContain('[role="combobox"]');
	});

	it('includes onclick and contenteditable selectors', () => {
		const script = buildSnapshotScript(DEFAULT_MAX_ELEMENTS);
		expect(script).toContain('[onclick]');
		expect(script).toContain('contenteditable');
	});

	it('stashes references in window.__cumcpEls', () => {
		const script = buildSnapshotScript(DEFAULT_MAX_ELEMENTS);
		expect(script).toContain('window.__cumcpEls');
	});

	it('embeds the maxElements limit', () => {
		const script = buildSnapshotScript(50);
		expect(script).toContain('var MAX = 50');
	});

	it('caps at HARD_CAP_MAX_ELEMENTS', () => {
		const script = buildSnapshotScript(9999);
		expect(script).toContain(`var MAX = ${HARD_CAP_MAX_ELEMENTS}`);
	});

	it('returns JSON with title and url and elements', () => {
		const script = buildSnapshotScript(DEFAULT_MAX_ELEMENTS);
		// The script produces JS object literals — keys are unquoted identifiers
		expect(script).toContain('title:');
		expect(script).toContain('url:');
		expect(script).toContain('elements:');
	});

	it('wraps in try/catch and returns error key on failure', () => {
		const script = buildSnapshotScript(DEFAULT_MAX_ELEMENTS);
		expect(script).toContain('try {');
		expect(script).toContain('error');
	});

	it('returns a non-empty string', () => {
		const script = buildSnapshotScript(DEFAULT_MAX_ELEMENTS);
		expect(typeof script).toBe('string');
		expect(script.length).toBeGreaterThan(0);
	});
});

// ─── formatSnapshot ───────────────────────────────────────────────────────────

describe('formatSnapshot', () => {
	const snapshot: SnapshotResult = {
		title: 'Test Page',
		url: 'https://example.com',
		elements: [
			{
				index: 0, tag: 'a', text: 'Home', href: 'https://example.com/',
			},
			{
				index: 1, tag: 'button', text: 'Submit', role: 'button',
			},
			{
				index: 2, tag: 'input', text: '', type: 'text', value: 'hello',
			},
			{
				index: 3, tag: 'button', text: 'Disabled', disabled: true,
			},
		],
	};

	it('includes page title and URL', () => {
		const out = formatSnapshot(snapshot);
		expect(out).toContain('Test Page');
		expect(out).toContain('https://example.com');
	});

	it('numbers elements with [index]', () => {
		const out = formatSnapshot(snapshot);
		expect(out).toContain('[0]');
		expect(out).toContain('[1]');
		expect(out).toContain('[2]');
	});

	it('includes element tag names in uppercase', () => {
		const out = formatSnapshot(snapshot);
		expect(out).toContain('A');
		expect(out).toContain('BUTTON');
		expect(out).toContain('INPUT');
	});

	it('includes element text', () => {
		const out = formatSnapshot(snapshot);
		expect(out).toContain('"Home"');
		expect(out).toContain('"Submit"');
	});

	it('includes href for links', () => {
		const out = formatSnapshot(snapshot);
		expect(out).toContain('https://example.com/');
	});

	it('includes role when present', () => {
		const out = formatSnapshot(snapshot);
		expect(out).toContain('role=button');
	});

	it('includes type when present', () => {
		const out = formatSnapshot(snapshot);
		expect(out).toContain('type=text');
	});

	it('includes value when present', () => {
		const out = formatSnapshot(snapshot);
		expect(out).toContain('value="hello"');
	});

	it('shows (disabled) for disabled elements', () => {
		const out = formatSnapshot(snapshot);
		expect(out).toContain('(disabled)');
	});

	it('mentions index validity until navigation', () => {
		const out = formatSnapshot(snapshot);
		expect(out.toLowerCase()).toContain('valid until');
	});

	it('handles empty elements list', () => {
		const empty: SnapshotResult = {title: 'Empty', url: 'https://x.com', elements: []};
		const out = formatSnapshot(empty);
		expect(out).toContain('no interactive elements');
	});

	it('shows element count', () => {
		const out = formatSnapshot(snapshot);
		expect(out).toContain('4');
	});
});

// ─── buildClickScript ─────────────────────────────────────────────────────────

describe('buildClickScript', () => {
	it('references window.__cumcpEls', () => {
		expect(buildClickScript(0)).toContain('window.__cumcpEls');
	});

	it('uses the provided index', () => {
		expect(buildClickScript(5)).toContain('[5]');
	});

	it('calls scrollIntoView with block center', () => {
		const script = buildClickScript(0);
		expect(script).toContain('scrollIntoView');
		expect(script).toContain('center');
	});

	it('calls el.click()', () => {
		expect(buildClickScript(0)).toContain('.click()');
	});

	it('returns stale-snapshot error when __cumcpEls missing', () => {
		const script = buildClickScript(0);
		expect(script).toContain('Snapshot stale');
	});

	it('wraps in try/catch', () => {
		const script = buildClickScript(0);
		expect(script).toContain('try {');
		expect(script).toContain('catch');
	});
});

// ─── buildTypeScript ──────────────────────────────────────────────────────────

describe('buildTypeScript', () => {
	it('JSON-encodes the text argument', () => {
		const script = buildTypeScript(0, 'hello "world"', true, false);
		// JSON.stringify would produce "hello \"world\""
		expect(script).toContain('"hello \\"world\\""');
	});

	it('does not use naive string concatenation for text', () => {
		const dangerous = '"; alert(1); "';
		const script = buildTypeScript(0, dangerous, true, false);
		// Must not appear raw; JSON.stringify escapes it
		expect(script).not.toContain('"; alert(1); "');
		expect(script).toContain(JSON.stringify(dangerous));
	});

	it('uses the provided index', () => {
		expect(buildTypeScript(3, 'x', true, false)).toContain('[3]');
	});

	it('references window.__cumcpEls', () => {
		expect(buildTypeScript(0, 'x', true, false)).toContain('window.__cumcpEls');
	});

	it('dispatches input and change events', () => {
		const script = buildTypeScript(0, 'x', true, false);
		expect(script).toContain('\'input\'');
		expect(script).toContain('\'change\'');
	});

	it('dispatches Enter key events when submit=true', () => {
		const script = buildTypeScript(0, 'x', true, true);
		expect(script).toContain('Enter');
		expect(script).toContain('requestSubmit');
	});

	it('does not include submit logic when submit=false', () => {
		const script = buildTypeScript(0, 'x', true, false);
		// The submit block is guarded by `if (false)` — the text still appears but is dead code.
		// Verify the guard is `if (false)` so the browser never executes it.
		expect(script).toContain('if (false)');
	});

	it('handles contenteditable element', () => {
		const script = buildTypeScript(0, 'text', true, false);
		expect(script).toContain('isContentEditable');
	});

	it('returns stale-snapshot error message', () => {
		const script = buildTypeScript(0, 'x', true, false);
		expect(script).toContain('Snapshot stale');
	});

	it('wraps in try/catch', () => {
		const script = buildTypeScript(0, 'x', true, false);
		expect(script).toContain('try {');
	});

	it('handles empty string text', () => {
		const script = buildTypeScript(0, '', true, false);
		expect(script).toContain('""');
	});

	it('handles text with unicode', () => {
		const script = buildTypeScript(0, 'мир 世界 🌍', true, false);
		expect(script).toContain(JSON.stringify('мир 世界 🌍'));
	});
});

// ─── buildSnapshotScript: secret redaction ───────────────────────────────────

describe('buildSnapshotScript secret redaction', () => {
	it('marks password fields as secret', () => {
		const script = buildSnapshotScript(DEFAULT_MAX_ELEMENTS);
		expect(script).toContain('type === \'password\'');
		expect(script).toContain('obj.redacted = true');
	});

	it('redacts autocomplete=cc-* credit card fields', () => {
		const script = buildSnapshotScript(DEFAULT_MAX_ELEMENTS);
		expect(script).toContain('ac.indexOf(\'cc-\') === 0');
	});

	it('redacts one-time-code / OTP fields', () => {
		const script = buildSnapshotScript(DEFAULT_MAX_ELEMENTS);
		expect(script).toContain('ac === \'one-time-code\'');
		expect(script).toContain('otp');
		expect(script).toContain('one[\\s_-]?time[\\s_-]?code');
	});

	it('redacts secret-looking names (token / api key / credential / private key)', () => {
		const script = buildSnapshotScript(DEFAULT_MAX_ELEMENTS);
		expect(script).toContain('secret');
		expect(script).toContain('token');
		expect(script).toContain('api[\\s_-]?key');
		expect(script).toContain('credential');
		expect(script).toContain('private[\\s_-]?key');
	});

	it('the secret branch never reads the value — only static label attributes', () => {
		const script = buildSnapshotScript(DEFAULT_MAX_ELEMENTS);
		const secretStart = script.indexOf('if (secret) {');
		const secretEnd = script.indexOf('} else {', secretStart);
		expect(secretStart).toBeGreaterThan(-1);
		expect(secretEnd).toBeGreaterThan(secretStart);
		const branch = script.slice(secretStart, secretEnd);
		expect(branch).toContain('aria-label');
		expect(branch).not.toContain('el.value');
		expect(branch).not.toContain('innerText');
		expect(branch).not.toContain('textContent');
	});

	it('value reading only happens on the non-secret branch', () => {
		const script = buildSnapshotScript(DEFAULT_MAX_ELEMENTS);
		const secretBranch = script.indexOf('if (secret) {');
		const valueRead = script.indexOf('var val = el.value;');
		expect(valueRead).toBeGreaterThan(-1);
		expect(valueRead).toBeGreaterThan(secretBranch);
	});
});

// ─── buildSnapshotScript: visibility filter ──────────────────────────────────

describe('buildSnapshotScript visibility filter', () => {
	it('skips elements disconnected from the DOM', () => {
		const script = buildSnapshotScript(DEFAULT_MAX_ELEMENTS);
		expect(script).toContain('el.isConnected');
	});

	it('still filters zero-size and hidden elements', () => {
		const script = buildSnapshotScript(DEFAULT_MAX_ELEMENTS);
		expect(script).toContain('r.width === 0 && r.height === 0');
		expect(script).toContain('style.display === \'none\'');
		expect(script).toContain('style.visibility === \'hidden\'');
	});
});

// ─── buildTypeScript: textarea setter fix ────────────────────────────────────

describe('buildTypeScript textarea setter', () => {
	it('chooses the value setter prototype by tag', () => {
		const script = buildTypeScript(0, 'x', true, false);
		expect(script).toContain('tag === \'textarea\'');
		expect(script).toContain('window.HTMLTextAreaElement.prototype');
		expect(script).toContain('window.HTMLInputElement.prototype');
	});

	it('falls back to el.value = when the native setter is missing or throws', () => {
		const script = buildTypeScript(0, 'x', true, false);
		expect(script).toContain('if (!applied) {');
		expect(script).toContain('el.value = clear ? text : el.value + text;');
		expect(script).toContain('catch (setterErr)');
	});

	it('uses the native setter first so React-style pages see the change', () => {
		const script = buildTypeScript(0, 'x', true, false);
		expect(script).toContain('desc.set.call(el, clear ? text : el.value + text)');
	});

	it('appends instead of replacing when clear=false', () => {
		const script = buildTypeScript(0, 'x', false, false);
		expect(script).toContain('var clear = false');
	});
});

// ─── formatSnapshot: redaction marker ────────────────────────────────────────

describe('formatSnapshot redaction', () => {
	it('marks redacted fields and never prints a value', () => {
		const snap: SnapshotResult = {
			title: 'Login',
			url: 'https://example.com/login',
			elements: [
				{
					index: 0, tag: 'input', type: 'password', text: 'Password', redacted: true,
				},
			],
		};
		const out = formatSnapshot(snap);
		expect(out).toContain('[secret — value redacted]');
		expect(out).not.toContain('value=');
	});

	it('still shows type=password so browser_type can target the field', () => {
		const snap: SnapshotResult = {
			title: 'Login',
			url: 'https://example.com/login',
			elements: [
				{
					index: 0, tag: 'input', type: 'password', text: 'Password', redacted: true,
				},
			],
		};
		const out = formatSnapshot(snap);
		expect(out).toContain('type=password');
		expect(out).toContain('[0]');
	});
});

// ─── validateBrowserUrl ───────────────────────────────────────────────────────

describe('validateBrowserUrl', () => {
	let envSnap: BrowserUrlEnv;

	beforeEach(() => {
		envSnap = snapshotBrowserUrlEnv();
		delete process.env.COMPUTER_USE_ALLOW_FILE_URLS;
		delete process.env.COMPUTER_USE_ALLOW_PRIVATE_HOSTS;
	});

	afterEach(() => {
		restoreBrowserUrlEnv(envSnap);
	});

	it('accepts http and https URLs', () => {
		expect(validateBrowserUrl('https://example.com/page?q=1').hostname).toBe('example.com');
		expect(validateBrowserUrl('http://example.com').protocol).toBe('http:');
	});

	it('accepts about:blank (inert page, browser_tabs new default)', () => {
		expect(validateBrowserUrl('about:blank').protocol).toBe('about:');
	});

	it('blocks loopback/private/internal hosts by default', () => {
		expect(() => validateBrowserUrl('http://127.0.0.1:9222/json/list')).toThrow(/private|blocked/i);
		expect(() => validateBrowserUrl('http://localhost:3000')).toThrow();
		expect(() => validateBrowserUrl('http://192.168.1.1/admin')).toThrow();
		expect(() => validateBrowserUrl('http://[::1]/')).toThrow();
		expect(() => validateBrowserUrl('http://metadata.internal/')).toThrow();
		expect(() => validateBrowserUrl('http://169.254.169.254/latest/meta-data')).toThrow();
	});

	it('allows private hosts when COMPUTER_USE_ALLOW_PRIVATE_HOSTS=1', () => {
		process.env.COMPUTER_USE_ALLOW_PRIVATE_HOSTS = '1';
		expect(isPrivateBrowserHostAllowed()).toBe(true);
		expect(validateBrowserUrl('http://127.0.0.1:9222/json/list').hostname).toBe('127.0.0.1');
	});

	it('blocks file:// by default', () => {
		expect(isFileUrlAllowed()).toBe(false);
		expect(() => validateBrowserUrl('file:///C:/temp/doc.html')).toThrow(/file:\/\//);
	});

	it('allows file:// when COMPUTER_USE_ALLOW_FILE_URLS=1', () => {
		process.env.COMPUTER_USE_ALLOW_FILE_URLS = '1';
		expect(validateBrowserUrl('file:///C:/temp/doc.html').protocol).toBe('file:');
	});

	it('file:// opt-in does not unlock private http hosts', () => {
		process.env.COMPUTER_USE_ALLOW_FILE_URLS = '1';
		expect(() => validateBrowserUrl('http://169.254.169.254/latest/meta-data')).toThrow();
	});

	it('blocks javascript:, data:, chrome: and other schemes', () => {
		// Test fixture: verify the validator rejects script URLs (not executable code).
		// eslint-disable-next-line no-script-url
		expect(() => validateBrowserUrl('javascript:alert(1)')).toThrow(/Unsupported URL/);
		expect(() => validateBrowserUrl('data:text/html,<h1>x</h1>')).toThrow(/Unsupported URL/);
		expect(() => validateBrowserUrl('chrome://settings')).toThrow(/Unsupported URL/);
		expect(() => validateBrowserUrl('about:config')).toThrow(/Unsupported URL/);
	});

	it('throws on invalid URLs', () => {
		expect(() => validateBrowserUrl('not a url')).toThrow(/Invalid URL/);
		expect(() => validateBrowserUrl('')).toThrow(/Invalid URL/);
	});
});
