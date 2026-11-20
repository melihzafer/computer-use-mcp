import {describe, it, expect} from 'vitest';
import {
	buildSnapshotScript,
	formatSnapshot,
	buildClickScript,
	buildTypeScript,
	DEFAULT_MAX_ELEMENTS,
	HARD_CAP_MAX_ELEMENTS,
	type SnapshotResult,
} from './browser.helpers.js';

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
