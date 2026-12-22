/**
 * WS1.6 security regression table.
 * Locks in fail-closed policy parsing, path-escape rejection and the
 * token-boundary application allowlist introduced in M1.
 */

import {
	afterEach, beforeEach, describe, expect, it,
} from 'vitest';
import {
	assertActionAllowed, assertActiveAppAllowed, getPolicyWarnings, isAppAllowed, isReadOnlyEnabled,
	parseBlockedActions, parseReadOnlyPolicy,
} from './utils/guard.js';
import {
	getWriteDenylist, hasAdsSegment, isUncOrDevicePath, isWithinRoot, isWriteDenied, validateAbsolutePath,
} from './tools/fs.helpers.js';

const ENV_KEYS = [
	'COMPUTER_USE_READONLY',
	'COMPUTER_USE_BLOCKED_ACTIONS',
	'COMPUTER_USE_ALLOWED_APPS',
	'COMPUTER_USE_AUDIT_LOG',
] as const;

type EnvSnapshot = Partial<Record<(typeof ENV_KEYS)[number], string | undefined>>;

function snapshotEnv(): EnvSnapshot {
	const snap: EnvSnapshot = {};
	for (const key of ENV_KEYS) {
		snap[key] = process.env[key];
	}

	return snap;
}

function restoreEnv(snap: EnvSnapshot): void {
	for (const key of ENV_KEYS) {
		const val = snap[key];
		if (val === undefined) {
			// eslint-disable-next-line @typescript-eslint/no-dynamic-delete
			delete process.env[key];
		} else {
			process.env[key] = val;
		}
	}
}

let envSnap: EnvSnapshot;
beforeEach(() => {
	envSnap = snapshotEnv();
	for (const key of ENV_KEYS) {
		// eslint-disable-next-line @typescript-eslint/no-dynamic-delete
		delete process.env[key];
	}
});

afterEach(() => {
	restoreEnv(envSnap);
});

// ────────────────────────────────────────────────────────────────────────────
// 1. READONLY — strict shared parser, fail-closed on unknown values
// ────────────────────────────────────────────────────────────────────────────
/** Drive letters and backslashes only have meaning in Windows path rules. */
const onWindows = process.platform === 'win32';

describe('READONLY policy', () => {
	const TRUE_CASES: [string, boolean][] = [
		['1', true],
		['true', true],
		['yes', true],
		['on', true],
	];
	const FALSE_CASES: [string, boolean][] = [
		['0', false],
		['false', false],
		['no', false],
		['off', false],
		['', false],
	];

	it.each([...TRUE_CASES, ...FALSE_CASES])('raw=%j enables read-only=%s', (raw, expected) => {
		const parsed = parseReadOnlyPolicy(raw);
		expect(parsed.enabled).toBe(expected);
		expect(parsed.warning).toBeUndefined();
		expect(isReadOnlyEnabled(raw)).toBe(expected);
	});

	it('accepts mixed case and surrounding whitespace', () => {
		expect(parseReadOnlyPolicy('  TRUE  ').enabled).toBe(true);
		expect(parseReadOnlyPolicy(' Off ').enabled).toBe(false);
	});

	it('treats an unset flag as not read-only', () => {
		expect(parseReadOnlyPolicy(undefined).enabled).toBe(false);
		expect(isReadOnlyEnabled(undefined)).toBe(false);
	});

	it.each(['maybe', '2', 'enabled', 'yes please'])('unknown raw=%j fails closed to read-only', (raw) => {
		const parsed = parseReadOnlyPolicy(raw);
		expect(parsed.enabled).toBe(true);
		expect(parsed.warning).toContain('COMPUTER_USE_READONLY');
		expect(parsed.warning).toContain('unrecognised');
		expect(parsed.warning).toContain('Failing closed');
		expect(isReadOnlyEnabled(raw)).toBe(true);
	});

	it('blocks a write action and surfaces a warning when the env value is unknown', () => {
		process.env.COMPUTER_USE_READONLY = 'maybe';
		expect(() => {
			assertActionAllowed('computer', 'left_click');
		}).toThrow(/read-only/i);
		expect(getPolicyWarnings().some((warning) => warning.includes('COMPUTER_USE_READONLY'))).toBe(true);
	});
});

// ────────────────────────────────────────────────────────────────────────────
// 2. COMPUTER_USE_BLOCKED_ACTIONS — unknown entries warn, never crash
// ────────────────────────────────────────────────────────────────────────────
describe('COMPUTER_USE_BLOCKED_ACTIONS', () => {
	it.each([
		'not_a_tool',
		'foo:bar',
		'computer:type:extra',
		'bad tool',
	])('unknown entry %j produces a warning and no entry', (raw) => {
		const parsed = parseBlockedActions(raw);
		expect(parsed.entries.size).toBe(0);
		expect(parsed.warnings).toHaveLength(1);
		expect(parsed.warnings[0]).toContain('ignoring unknown or malformed entry');
	});

	it('does not crash enforcement and keeps valid entries when mixed with an unknown one', () => {
		process.env.COMPUTER_USE_BLOCKED_ACTIONS = 'computer:type, not_a_tool';
		const parsed = parseBlockedActions(process.env.COMPUTER_USE_BLOCKED_ACTIONS);
		expect([...parsed.entries]).toEqual(['computer:type']);
		expect(parsed.warnings).toHaveLength(1);
		expect(() => {
			assertActionAllowed('computer', 'type');
		}).toThrow(/COMPUTER_USE_BLOCKED_ACTIONS/);
		expect(() => {
			assertActionAllowed('computer', 'left_click');
		}).not.toThrow();
	});

	it('surfaces unknown entries through getPolicyWarnings without breaking actions', () => {
		process.env.COMPUTER_USE_BLOCKED_ACTIONS = 'totally_unknown';
		expect(getPolicyWarnings().some((warning) => warning.includes('totally_unknown'))).toBe(true);
		expect(() => {
			assertActionAllowed('computer', 'left_click');
		}).not.toThrow();
	});
});

// ────────────────────────────────────────────────────────────────────────────
// 3. Path escapes — UNC / device / ADS / null byte / traversal / denylist
// ────────────────────────────────────────────────────────────────────────────
describe('path escape protections', () => {
	const ESCAPE_CASES: [string, string][] = [
		['UNC share', '\\\\server\\share\\file.txt'],
		['Win32 device path', '\\\\?\\C:\\Windows\\file.txt'],
		['Win32 UNC device path', '\\\\.\\C:\\file.txt'],
	];

	it.each(ESCAPE_CASES)('%s is rejected before any filesystem access', (_label, path) => {
		expect(isUncOrDevicePath(path)).toBe(true);
		expect(() => {
			validateAbsolutePath(path);
		}).toThrow(/UNC/i);
	});

	const ADS_CASES: [string][] = [
		['C:\\Users\\file.txt:stream'],
		['C:\\Users\\file.txt:secret:$DATA'],
	];

	it.each(ADS_CASES)('ADS path %j is rejected', (path) => {
		expect(hasAdsSegment(path)).toBe(true);
		expect(() => {
			validateAbsolutePath(path);
		}).toThrow(/Alternate Data Stream/i);
	});

	it.runIf(onWindows)('does not mistake the drive-letter colon for an ADS', () => {
		expect(hasAdsSegment('C:\\Users\\file.txt')).toBe(false);
		expect(() => {
			validateAbsolutePath('C:\\Users\\file.txt');
		}).not.toThrow();
	});

	it('rejects null bytes and relative paths', () => {
		expect(() => {
			validateAbsolutePath('C:\\Users\\file\x00.txt');
		}).toThrow(/null bytes/i);
		expect(() => {
			validateAbsolutePath('..\\file.txt');
		}).toThrow(/absolute/i);
	});

	it.skipIf(onWindows)('rejects .. traversal that leaves the allowed root (POSIX)', () => {
		expect(isWithinRoot('/data/sub/../../etc/passwd', '/data')).toBe(false);
		expect(isWithinRoot('/data/../secrets.txt', '/data')).toBe(false);
		expect(isWithinRoot('/database/file.txt', '/data')).toBe(false);
		expect(isWithinRoot('/data/sub/../keep.txt', '/data')).toBe(true);
	});

	it.runIf(onWindows)('rejects .. traversal that leaves the allowed root', () => {
		expect(isWithinRoot('C:\\data\\sub\\..\\..\\windows\\win.ini', 'C:\\data')).toBe(false);
		expect(isWithinRoot('C:\\data\\..\\secrets.txt', 'C:\\data')).toBe(false);
		expect(isWithinRoot('C:\\data\\sub\\..\\keep.txt', 'C:\\data')).toBe(true);
	});
});

describe.skipIf(onWindows)('write denylist (POSIX)', () => {
	const DENYLIST = getWriteDenylist({COMPUTER_USE_AUDIT_LOG: '/var/log/cu/audit.jsonl'}, '/home/test', 'linux', '/srv/app');

	it.each([
		'/var/log/cu/audit.jsonl',
		'/home/test/.computer-use-mcp/macros/m1.json',
		'/home/test/.claude/settings.json',
		'/home/test/.claude.json',
		'/home/test/.cursor/mcp.json',
		'/srv/app/.mcp.json',
		'/home/test/.config/autostart/evil.desktop',
		'/home/test/.config/systemd/user/evil.service',
		'/etc/systemd/system/evil.service',
		'/home/test/Documents/../.claude/settings.json',
	])('blocks writes to %s', (target) => {
		expect(isWriteDenied(target, DENYLIST)).toBe(true);
	});

	it('does not deny an ordinary user document', () => {
		expect(isWriteDenied('/home/test/Documents/notes.txt', DENYLIST)).toBe(false);
	});
});

describe.runIf(onWindows)('write denylist', () => {
	const HOME = 'C:\\Users\\test';
	const CWD = 'D:\\Projects\\app';
	const ENV = {
		COMPUTER_USE_AUDIT_LOG: 'C:\\logs\\audit.jsonl',
		COMPUTER_USE_MACRO_DIR: 'C:\\Users\\test\\.computer-use-mcp\\macros',
		APPDATA: 'C:\\Users\\test\\AppData\\Roaming',
		PROGRAMDATA: 'C:\\ProgramData',
	};
	const DENYLIST = getWriteDenylist(ENV, HOME, 'win32', CWD);

	const DENIED_CASES: [string, string][] = [
		['audit log', 'C:\\logs\\audit.jsonl\\forged.jsonl'],
		['macro dir', 'C:\\Users\\test\\.computer-use-mcp\\macros\\m1.json'],
		['user .claude', 'C:\\Users\\test\\.claude\\settings.json'],
		['user .claude.json', 'C:\\Users\\test\\.claude.json'],
		['user .cursor', 'C:\\Users\\test\\.cursor\\mcp.json'],
		['project .mcp.json', 'D:\\Projects\\app\\.mcp.json'],
		['per-user Startup', 'C:\\Users\\test\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\evil.bat'],
		['system Startup', 'C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\evil.bat'],
	];

	it.each(DENIED_CASES)('blocks writes to %s', (_label, target) => {
		expect(isWriteDenied(target, DENYLIST)).toBe(true);
	});

	it('normalizes .. segments before matching a denied root', () => {
		expect(isWriteDenied('C:\\Users\\test\\.claude\\..\\.claude\\settings.json', DENYLIST)).toBe(true);
	});

	it('does not deny an ordinary user document', () => {
		expect(isWriteDenied('C:\\Users\\test\\Documents\\notes.txt', DENYLIST)).toBe(false);
	});
});

// ────────────────────────────────────────────────────────────────────────────
// 4. Allowlist — token boundaries, explicit prefixes, spoof rejection
// ────────────────────────────────────────────────────────────────────────────
describe('application allowlist', () => {
	const EXE_CASES: [string, string, string, boolean][] = [
		// Bare entry matches a known process executable at token boundaries.
		['notepad', 'Unrelated title', 'C:\\Windows\\System32\\notepad', true],
		['notepad', 'Unrelated title', 'notepadish', false],
		// A spoofed title cannot grant access when the real exe is not allowed.
		['notepad', 'Notepad - Fake', 'chrome', false],
	];

	it.each(EXE_CASES)('bare entry %j, title %j, exe %j -> allowed=%s', (allowed, title, exe, expected) => {
		process.env.COMPUTER_USE_ALLOWED_APPS = allowed;
		expect(isAppAllowed(title, exe)).toBe(expected);
	});

	const TITLE_CASES: [string, string, boolean][] = [
		['notepad', 'Untitled - Notepad', true],
		['notepad', 'Notepadish', false],
		['notepad', 'NOTEPAD', true],
	];

	it.each(TITLE_CASES)('title fallback %j vs %j -> allowed=%s', (allowed, title, expected) => {
		process.env.COMPUTER_USE_ALLOWED_APPS = allowed;
		expect(isAppAllowed(title)).toBe(expected);
		expect(isAppAllowed(title, null)).toBe(expected);
	});

	const PREFIXED_TITLE_CASES: [string, string, string, boolean][] = [
		['title:untitled', 'Untitled - Notepad', 'C:\\Windows\\System32\\notepad', true],
		['title:untitled', 'Google Chrome', 'chrome', false],
	];

	it.each(PREFIXED_TITLE_CASES)('title: entry %j, title %j, exe %j -> allowed=%s', (allowed, title, exe, expected) => {
		process.env.COMPUTER_USE_ALLOWED_APPS = allowed;
		expect(isAppAllowed(title, exe)).toBe(expected);
	});

	it('exe: entry matches the process executable and requires one', () => {
		process.env.COMPUTER_USE_ALLOWED_APPS = 'exe:notepad.exe';
		expect(isAppAllowed('Unrelated title', 'C:\\Windows\\System32\\notepad.exe')).toBe(true);
		expect(isAppAllowed('Untitled - Notepad', 'chrome.exe')).toBe(false);
		expect(isAppAllowed('Untitled - Notepad', undefined)).toBe(false);
	});

	it('exe: entry without .exe matches a .exe process and rejects look-alikes', () => {
		process.env.COMPUTER_USE_ALLOWED_APPS = 'exe:notepad';
		// Trailing '.exe' is optional on either side.
		expect(isAppAllowed('Unrelated title', 'notepad.exe')).toBe(true);
		// A different stem never matches.
		expect(isAppAllowed('Untitled - Notepad', 'notepadish.exe')).toBe(false);
		// A different extension never matches either.
		expect(isAppAllowed('Untitled - Notepad', 'notepad.dll')).toBe(false);
		// Unknown executable fails closed.
		expect(isAppAllowed('Untitled - Notepad', null)).toBe(false);
	});

	it('assertActiveAppAllowed permits a real exe match and rejects a spoofed title', () => {
		process.env.COMPUTER_USE_ALLOWED_APPS = 'notepad';
		expect(() => {
			assertActiveAppAllowed('computer', 'left_click', 'Unrelated title', 'C:\\Windows\\System32\\notepad');
		}).not.toThrow();
		expect(() => {
			assertActiveAppAllowed('computer', 'left_click', 'Notepad - Fake', 'chrome');
		}).toThrow(/COMPUTER_USE_ALLOWED_APPS/);
	});
});
