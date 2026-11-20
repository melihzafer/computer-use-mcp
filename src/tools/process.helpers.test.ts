import {describe, expect, it} from 'vitest';
import {
	isProtectedProcess,
	clampProcessLimit,
	hasWildcardChars,
	validateKillName,
	capKillTargets,
	getProtectedNames,
	MAX_KILLS_PER_CALL,
} from './process.helpers.js';
import {validateApplicationInput} from './apps.js';
import {attributedTitle, NOTIFY_ATTRIBUTION} from './notify.js';

const OWN_PID = 1234;

describe('isProtectedProcess', () => {
	it('protects own pid', () => {
		expect(isProtectedProcess(OWN_PID, OWN_PID)).toBe(true);
	});

	it('protects pid 0 (Idle)', () => {
		expect(isProtectedProcess(OWN_PID, 0)).toBe(true);
	});

	it('protects pid 4 (System)', () => {
		expect(isProtectedProcess(OWN_PID, 4)).toBe(true);
	});

	it('protects pid 1', () => {
		expect(isProtectedProcess(OWN_PID, 1)).toBe(true);
	});

	it('does not protect pid 5', () => {
		expect(isProtectedProcess(OWN_PID, 5)).toBe(false);
	});

	it('does not protect arbitrary pid without name', () => {
		expect(isProtectedProcess(OWN_PID, 9999)).toBe(false);
	});

	// Protected names
	const protectedNames = [
		'system',
		'idle',
		'registry',
		'memory compression',
		'csrss',
		'wininit',
		'winlogon',
		'services',
		'lsass',
		'smss',
		'svchost',
		'dwm',
		'fontdrvhost',
	];

	for (const name of protectedNames) {
		it(`protects name "${name}" (lowercase)`, () => {
			expect(isProtectedProcess(OWN_PID, undefined, name)).toBe(true);
		});

		it(`protects name "${name.toUpperCase()}" (uppercase)`, () => {
			expect(isProtectedProcess(OWN_PID, undefined, name.toUpperCase())).toBe(true);
		});
	}

	it('does not protect ordinary process by name', () => {
		expect(isProtectedProcess(OWN_PID, undefined, 'notepad')).toBe(false);
		expect(isProtectedProcess(OWN_PID, undefined, 'chrome')).toBe(false);
	});

	it('protects explorer (the user shell)', () => {
		expect(isProtectedProcess(OWN_PID, undefined, 'explorer')).toBe(true);
		expect(isProtectedProcess(OWN_PID, undefined, 'EXPLORER.EXE')).toBe(true);
		expect(isProtectedProcess(OWN_PID, 9999, 'explorer.exe')).toBe(true);
	});

	it('protects ancestors of the MCP server process', () => {
		expect(isProtectedProcess(OWN_PID, 2222, undefined, [1111, 2222, 3333])).toBe(true);
		expect(isProtectedProcess(OWN_PID, 4444, undefined, [1111, 2222, 3333])).toBe(false);
	});

	it('protects an ancestor even when its name looks ordinary', () => {
		expect(isProtectedProcess(OWN_PID, 2222, 'cmd.exe', [2222])).toBe(true);
	});

	it('protects when both pid <= 4 and non-protected name supplied', () => {
		expect(isProtectedProcess(OWN_PID, 4, 'notepad')).toBe(true);
	});

	it('protects when pid is fine but name is protected', () => {
		expect(isProtectedProcess(OWN_PID, 9999, 'lsass')).toBe(true);
	});

	it('handles no pid or name gracefully', () => {
		expect(isProtectedProcess(OWN_PID, undefined, undefined)).toBe(false);
	});
});

describe('clampProcessLimit', () => {
	it('defaults to 30 when undefined', () => {
		expect(clampProcessLimit(undefined)).toBe(30);
	});

	it('clamps below 1 to 1', () => {
		expect(clampProcessLimit(0)).toBe(1);
		expect(clampProcessLimit(-10)).toBe(1);
	});

	it('clamps above 100 to 100', () => {
		expect(clampProcessLimit(101)).toBe(100);
		expect(clampProcessLimit(9999)).toBe(100);
	});

	it('passes through valid values', () => {
		expect(clampProcessLimit(1)).toBe(1);
		expect(clampProcessLimit(30)).toBe(30);
		expect(clampProcessLimit(100)).toBe(100);
		expect(clampProcessLimit(50)).toBe(50);
	});

	it('floors fractional values (PowerShell expects integers)', () => {
		expect(clampProcessLimit(2.5)).toBe(2);
		expect(clampProcessLimit(99.9)).toBe(99);
	});

	it('falls back to default for non-finite values', () => {
		expect(clampProcessLimit(Number.NaN)).toBe(30);
		expect(clampProcessLimit(Number.POSITIVE_INFINITY)).toBe(30);
	});
});

// ─── kill policy: wildcards / names / cap ─────────────────────────────────────

describe('kill name policy', () => {
	it('detects PowerShell wildcard and glob characters', () => {
		expect(hasWildcardChars('*')).toBe(true);
		expect(hasWildcardChars('note*')).toBe(true);
		expect(hasWildcardChars('no?epad')).toBe(true);
		expect(hasWildcardChars('[abc]')).toBe(true);
		expect(hasWildcardChars('notepad')).toBe(false);
	});

	it('rejects wildcard kill names (no -Name glob expansion)', () => {
		expect(() => validateKillName('*')).toThrow(/wildcard|glob/i);
		expect(() => validateKillName('notepad*')).toThrow(/wildcard|glob/i);
		expect(() => validateKillName('note?ad')).toThrow(/wildcard|glob/i);
		expect(() => validateKillName('[n]otepad')).toThrow(/wildcard|glob/i);
	});

	it('rejects empty, path-like and control-character names', () => {
		expect(() => validateKillName('   ')).toThrow(/non-empty/);
		expect(() => validateKillName('C:\\Windows\\notepad.exe')).toThrow(/path/);
		expect(() => validateKillName('..')).toThrow(/path/);
		expect(() => validateKillName('note\npad')).toThrow(/control/);
	});

	it('accepts exact plain names (with or without .exe)', () => {
		expect(validateKillName(' notepad ')).toBe('notepad');
		expect(validateKillName('notepad.exe')).toBe('notepad.exe');
	});
});

describe('capKillTargets', () => {
	it('caps at 10 and reports skipped pids', () => {
		const pids = Array.from({length: 14}, (_, i) => i + 100);
		const result = capKillTargets(pids);
		expect(result.pids).toHaveLength(MAX_KILLS_PER_CALL);
		expect(result.capped).toBe(true);
		expect(result.skipped).toEqual([110, 111, 112, 113]);
	});

	it('does not cap small or duplicate lists', () => {
		const result = capKillTargets([101, 101, 102]);
		expect(result).toEqual({pids: [101, 102], capped: false, skipped: []});
	});

	it('drops non-positive and non-integer pids', () => {
		expect(capKillTargets([0, -1, 1.5, 200]).pids).toEqual([200]);
	});
});

describe('protected process list', () => {
	it('includes explorer and the core Windows processes', () => {
		const names = getProtectedNames();
		expect(names).toContain('explorer');
		expect(names).toContain('lsass');
		expect(names).toContain('svchost');
	});
});

// ─── open_application input validation (owned by apps.ts) ─────────────────────

describe('validateApplicationInput', () => {
	it('accepts plain app names, local paths and http(s) URLs', () => {
		expect(validateApplicationInput('notepad')).toBe('notepad');
		expect(validateApplicationInput('C:\\Windows\\notepad.exe')).toBe('C:\\Windows\\notepad.exe');
		expect(validateApplicationInput('https://example.com/x')).toBe('https://example.com/x');
	});

	it('rejects UNC and network paths', () => {
		expect(() => validateApplicationInput('\\\\server\\share\\evil.exe')).toThrow(/UNC|network/i);
		expect(() => validateApplicationInput('//server/share')).toThrow(/UNC|network/i);
	});

	it('rejects dangerous URI schemes and shell handlers', () => {
		for (const input of [
			'shell:appsfolder',
			'file:///C:/Windows/notepad.exe',
			// eslint-disable-next-line no-script-url
			'javascript:alert(1)',
			'data:text/plain,hi',
			'cmd:/c calc',
			'powershell:-enc AAA',
			'vbscript:msgbox',
		]) {
			expect(() => validateApplicationInput(input), input).toThrow(/scheme|blocked/i);
		}
	});

	it('rejects empty, argument-injection and control-character input', () => {
		expect(() => validateApplicationInput('   ')).toThrow(/empty/);
		expect(() => validateApplicationInput('-a')).toThrow(/argument injection/i);
		expect(() => validateApplicationInput('note\npad')).toThrow(/control/);
	});
});

// ─── notify attribution (owned by notify.ts) ──────────────────────────────────

describe('attributedTitle', () => {
	it('prefixes titles with the attribution string', () => {
		expect(attributedTitle('Task complete')).toBe(`${NOTIFY_ATTRIBUTION} Task complete`);
		expect(attributedTitle('Recording active')).toContain('Computer Use MCP:');
	});

	it('handles empty titles safely', () => {
		expect(attributedTitle('')).toBe(NOTIFY_ATTRIBUTION);
	});
});
