import {describe, expect, it} from 'vitest';
import {isShellEnabled, clampShellTimeout, truncateOutput} from './shell.helpers.js';

describe('isShellEnabled', () => {
	it('returns true when COMPUTER_USE_ENABLE_SHELL is "1"', () => {
		expect(isShellEnabled({COMPUTER_USE_ENABLE_SHELL: '1'})).toBe(true);
	});

	it('returns false when variable is absent', () => {
		expect(isShellEnabled({})).toBe(false);
	});

	it('returns false when variable is "0"', () => {
		expect(isShellEnabled({COMPUTER_USE_ENABLE_SHELL: '0'})).toBe(false);
	});

	it('returns true when variable is "true" (MCPB manifest checkbox value)', () => {
		expect(isShellEnabled({COMPUTER_USE_ENABLE_SHELL: 'true'})).toBe(true);
	});

	it('returns false for other spellings like "yes"', () => {
		expect(isShellEnabled({COMPUTER_USE_ENABLE_SHELL: 'yes'})).toBe(false);
	});
});

describe('clampShellTimeout', () => {
	it('defaults to 30 when undefined', () => {
		expect(clampShellTimeout(undefined)).toBe(30);
	});

	it('clamps below 1 to 1', () => {
		expect(clampShellTimeout(0)).toBe(1);
		expect(clampShellTimeout(-5)).toBe(1);
	});

	it('clamps above 120 to 120', () => {
		expect(clampShellTimeout(121)).toBe(120);
		expect(clampShellTimeout(9999)).toBe(120);
	});

	it('passes through valid values', () => {
		expect(clampShellTimeout(30)).toBe(30);
		expect(clampShellTimeout(1)).toBe(1);
		expect(clampShellTimeout(120)).toBe(120);
		expect(clampShellTimeout(60)).toBe(60);
	});
});

describe('truncateOutput', () => {
	it('returns full text when under limit', () => {
		const result = truncateOutput('hello', 100);
		expect(result).toEqual({text: 'hello', truncated: false});
	});

	it('returns full text when exactly at limit', () => {
		const text = 'a'.repeat(50_000);
		const result = truncateOutput(text);
		expect(result.truncated).toBe(false);
		expect(result.text.length).toBe(50_000);
	});

	it('truncates when over limit', () => {
		const text = 'a'.repeat(50_001);
		const result = truncateOutput(text);
		expect(result.truncated).toBe(true);
		expect(result.text.length).toBe(50_000);
	});

	it('respects custom maxChars', () => {
		const result = truncateOutput('hello world', 5);
		expect(result).toEqual({text: 'hello', truncated: true});
	});

	it('handles empty string', () => {
		const result = truncateOutput('');
		expect(result).toEqual({text: '', truncated: false});
	});
});
