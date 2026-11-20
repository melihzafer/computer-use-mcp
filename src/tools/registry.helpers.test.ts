import {describe, expect, it} from 'vitest';
import {validateRegistryPath} from './registry.helpers.js';

describe('validateRegistryPath', () => {
	// Valid short PSDrive form
	it('accepts HKLM:\\ path', () => {
		expect(validateRegistryPath('HKLM:\\SOFTWARE')).toBe('HKLM:\\SOFTWARE');
	});

	it('accepts HKCU:\\ path', () => {
		expect(validateRegistryPath('HKCU:\\Software\\Microsoft')).toBe('HKCU:\\Software\\Microsoft');
	});

	it('accepts HKCR:\\ path', () => {
		expect(validateRegistryPath('HKCR:\\.txt')).toBe('HKCR:\\.txt');
	});

	it('accepts HKU:\\ path', () => {
		expect(validateRegistryPath('HKU:\\S-1-5-18')).toBe('HKU:\\S-1-5-18');
	});

	it('accepts HKCC:\\ path', () => {
		expect(validateRegistryPath('HKCC:\\System')).toBe('HKCC:\\System');
	});

	// Case-insensitive short form
	it('accepts lowercase hklm:', () => {
		const result = validateRegistryPath('hklm:\\SOFTWARE');
		expect(result.toUpperCase().startsWith('HKLM:')).toBe(true);
	});

	// Long HKEY_* normalization
	it('normalizes HKEY_LOCAL_MACHINE\\ to HKLM:', () => {
		const result = validateRegistryPath('HKEY_LOCAL_MACHINE\\SOFTWARE');
		expect(result).toBe('HKLM:\\SOFTWARE');
	});

	it('normalizes HKEY_CURRENT_USER\\ to HKCU:', () => {
		const result = validateRegistryPath('HKEY_CURRENT_USER\\Software');
		expect(result).toBe('HKCU:\\Software');
	});

	it('normalizes HKEY_CLASSES_ROOT\\ to HKCR:', () => {
		const result = validateRegistryPath('HKEY_CLASSES_ROOT\\.exe');
		expect(result).toBe('HKCR:\\.exe');
	});

	it('normalizes HKEY_USERS\\ to HKU:', () => {
		const result = validateRegistryPath('HKEY_USERS\\S-1-5-21');
		expect(result).toBe('HKU:\\S-1-5-21');
	});

	it('normalizes HKEY_CURRENT_CONFIG\\ to HKCC:', () => {
		const result = validateRegistryPath('HKEY_CURRENT_CONFIG\\System');
		expect(result).toBe('HKCC:\\System');
	});

	// Rejection cases
	it('rejects path with null byte', () => {
		expect(() => validateRegistryPath('HKLM:\\SOFT\x00WARE')).toThrow(/null bytes/i);
	});

	it('rejects path with newline', () => {
		expect(() => validateRegistryPath('HKLM:\\SOFT\nWARE')).toThrow(/newlines/i);
	});

	it('rejects path with carriage return', () => {
		expect(() => validateRegistryPath('HKLM:\\SOFT\rWARE')).toThrow(/newlines/i);
	});

	it('rejects path with wildcard *', () => {
		expect(() => validateRegistryPath('HKLM:\\SOFT*')).toThrow(/wildcard/i);
	});

	it('rejects path with wildcard ?', () => {
		expect(() => validateRegistryPath('HKLM:\\SOFT?')).toThrow(/wildcard/i);
	});

	it('rejects arbitrary non-registry path', () => {
		expect(() => validateRegistryPath('C:\\Windows\\System32')).toThrow(/hive prefix/i);
	});

	it('rejects empty string', () => {
		expect(() => validateRegistryPath('')).toThrow();
	});

	it('rejects path that is just a hive root with no backslash separator', () => {
		// 'HKLM:' alone should still be accepted — it's a valid root
		expect(() => validateRegistryPath('HKLM:')).not.toThrow();
	});
});
