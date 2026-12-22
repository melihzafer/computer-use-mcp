import {describe, expect, it} from 'vitest';
import {
	isFsEnabled, validateAbsolutePath, clampMaxBytes, isWithinRoot,
} from './fs.helpers.js';

/** Drive letters and backslashes only have meaning in Windows path rules. */
const onWindows = process.platform === 'win32';

describe('isWithinRoot', () => {
	it('accepts the root itself and children', () => {
		expect(isWithinRoot('C:\\data', 'C:\\data')).toBe(true);
		expect(isWithinRoot('C:\\data\\sub\\file.txt', 'C:\\data')).toBe(true);
	});

	it('is case-insensitive (Windows semantics)', () => {
		expect(isWithinRoot('c:\\DATA\\file.txt', 'C:\\data')).toBe(true);
	});

	it('rejects siblings with a shared prefix', () => {
		expect(isWithinRoot('C:\\database\\file.txt', 'C:\\data')).toBe(false);
	});

	it('rejects paths outside the root', () => {
		expect(isWithinRoot('D:\\other\\file.txt', 'C:\\data')).toBe(false);
		expect(isWithinRoot('C:\\', 'C:\\data')).toBe(false);
	});

	it.runIf(onWindows)('normalizes .. segments before comparing', () => {
		expect(isWithinRoot('C:\\data\\sub\\..\\..\\windows', 'C:\\data')).toBe(false);
	});

	it('handles trailing slashes on the root', () => {
		expect(isWithinRoot('C:\\data\\file.txt', 'C:\\data\\')).toBe(true);
	});

	it('rejects an empty root', () => {
		expect(isWithinRoot('C:\\data', '')).toBe(false);
	});
});

describe('isFsEnabled', () => {
	it('returns true when COMPUTER_USE_ENABLE_FS is "1"', () => {
		expect(isFsEnabled({COMPUTER_USE_ENABLE_FS: '1'})).toBe(true);
	});

	it('returns false when absent', () => {
		expect(isFsEnabled({})).toBe(false);
	});

	it('returns false when "0"', () => {
		expect(isFsEnabled({COMPUTER_USE_ENABLE_FS: '0'})).toBe(false);
	});

	it('returns true when "true" (MCPB manifest checkbox value)', () => {
		expect(isFsEnabled({COMPUTER_USE_ENABLE_FS: 'true'})).toBe(true);
	});

	it('returns false for other spellings like "yes"', () => {
		expect(isFsEnabled({COMPUTER_USE_ENABLE_FS: 'yes'})).toBe(false);
	});
});

describe('validateAbsolutePath', () => {
	it.runIf(onWindows)('accepts an absolute Windows path', () => {
		const result = validateAbsolutePath('C:\\Users\\test\\file.txt');
		expect(result).toBeTruthy();
	});

	it('accepts an absolute POSIX path', () => {
		const result = validateAbsolutePath('/home/user/file.txt');
		expect(result).toBeTruthy();
	});

	it('rejects relative path', () => {
		expect(() => validateAbsolutePath('relative/path')).toThrow(/absolute/i);
	});

	it('rejects empty string', () => {
		expect(() => validateAbsolutePath('')).toThrow();
	});

	it('rejects path with null byte', () => {
		expect(() => validateAbsolutePath('C:\\Users\x00evil')).toThrow(/null bytes/i);
	});

	it('normalizes .. segments', () => {
		const [input, expected] = onWindows
			? ['C:\\Users\\..\\Users\\test', 'C:\\Users\\test']
			: ['/home/../home/test', '/home/test'];
		expect(validateAbsolutePath(input)).toBe(expected);
	});
});

describe('clampMaxBytes', () => {
	it('defaults to 100_000 when undefined', () => {
		expect(clampMaxBytes(undefined)).toBe(100_000);
	});

	it('clamps below 1 to 1', () => {
		expect(clampMaxBytes(0)).toBe(1);
		expect(clampMaxBytes(-100)).toBe(1);
	});

	it('clamps above 1_000_000 to 1_000_000', () => {
		expect(clampMaxBytes(2_000_000)).toBe(1_000_000);
	});

	it('passes through valid values', () => {
		expect(clampMaxBytes(100_000)).toBe(100_000);
		expect(clampMaxBytes(1)).toBe(1);
		expect(clampMaxBytes(1_000_000)).toBe(1_000_000);
		expect(clampMaxBytes(512)).toBe(512);
	});
});
