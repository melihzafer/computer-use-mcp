import {describe, expect, it} from 'vitest';
import {isProtectedProcess, clampProcessLimit} from './process.helpers.js';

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
		expect(isProtectedProcess(OWN_PID, undefined, 'explorer')).toBe(false);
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
