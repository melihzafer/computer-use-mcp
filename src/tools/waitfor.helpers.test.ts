import {describe, it, expect} from 'vitest';
import {
	clampTimeout,
	clampInterval,
	clampWaitParams,
	titleMatchesPredicate,
	anyTitleMatches,
} from './waitfor.helpers.js';

describe('clampTimeout', () => {
	it('returns 10 for undefined', () => {
		expect(clampTimeout(undefined)).toBe(10);
	});

	it('returns 10 for NaN', () => {
		expect(clampTimeout(NaN)).toBe(10);
	});

	it('clamps to 0 for negative values', () => {
		expect(clampTimeout(-1)).toBe(0);
	});

	it('clamps to 30 for values above max', () => {
		expect(clampTimeout(31)).toBe(30);
		expect(clampTimeout(9999)).toBe(30);
	});

	it('passes through valid values', () => {
		expect(clampTimeout(0)).toBe(0);
		expect(clampTimeout(10)).toBe(10);
		expect(clampTimeout(30)).toBe(30);
	});

	it('accepts fractional seconds', () => {
		expect(clampTimeout(5.5)).toBe(5.5);
	});
});

describe('clampInterval', () => {
	it('returns 500 for undefined', () => {
		expect(clampInterval(undefined)).toBe(500);
	});

	it('returns 500 for NaN', () => {
		expect(clampInterval(NaN)).toBe(500);
	});

	it('clamps to 100 for values below minimum', () => {
		expect(clampInterval(0)).toBe(100);
		expect(clampInterval(50)).toBe(100);
		expect(clampInterval(99)).toBe(100);
	});

	it('passes through values at or above 100', () => {
		expect(clampInterval(100)).toBe(100);
		expect(clampInterval(500)).toBe(500);
		expect(clampInterval(2000)).toBe(2000);
	});
});

describe('clampWaitParams', () => {
	it('returns defaults when no arguments', () => {
		const result = clampWaitParams();
		expect(result.timeout_s).toBe(10);
		expect(result.interval_ms).toBe(500);
	});

	it('clamps both values together', () => {
		const result = clampWaitParams(100, 50);
		expect(result.timeout_s).toBe(30);
		expect(result.interval_ms).toBe(100);
	});
});

describe('titleMatchesPredicate', () => {
	it('matches an exact title', () => {
		expect(titleMatchesPredicate('Notepad', 'Notepad')).toBe(true);
	});

	it('matches a substring', () => {
		expect(titleMatchesPredicate('Untitled - Notepad', 'Notepad')).toBe(true);
	});

	it('is case-insensitive', () => {
		expect(titleMatchesPredicate('NOTEPAD', 'notepad')).toBe(true);
		expect(titleMatchesPredicate('notepad', 'NOTEPAD')).toBe(true);
		expect(titleMatchesPredicate('My App Window', 'my app')).toBe(true);
	});

	it('returns false when query is empty', () => {
		expect(titleMatchesPredicate('Notepad', '')).toBe(false);
	});

	it('returns false when title is empty', () => {
		expect(titleMatchesPredicate('', 'Notepad')).toBe(false);
	});

	it('returns false on no match', () => {
		expect(titleMatchesPredicate('Calculator', 'Notepad')).toBe(false);
	});
});

describe('anyTitleMatches', () => {
	it('returns true when at least one title matches', () => {
		expect(anyTitleMatches(['Calculator', 'Untitled - Notepad', 'Task Manager'], 'Notepad')).toBe(true);
	});

	it('returns false when no title matches', () => {
		expect(anyTitleMatches(['Calculator', 'Settings'], 'Notepad')).toBe(false);
	});

	it('returns false for empty list', () => {
		expect(anyTitleMatches([], 'Notepad')).toBe(false);
	});

	it('is case-insensitive', () => {
		expect(anyTitleMatches(['NOTEPAD'], 'notepad')).toBe(true);
	});
});
