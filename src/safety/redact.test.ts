import {describe, expect, it} from 'vitest';
import {REDACTED_MARKER, redactSecrets} from './redact.js';

describe('redactSecrets — labelled values', () => {
	it('redacts labelled values while keeping the label and separator', () => {
		expect(redactSecrets('Password: hunter2secret')).toBe(`Password: ${REDACTED_MARKER}`);
		expect(redactSecrets('api_key = "abc123xyz456"')).toBe(`api_key = "${REDACTED_MARKER}"`);
		expect(redactSecrets('The token is \'supersecretvalue\'')).toBe(`The token is '${REDACTED_MARKER}'`);
		expect(redactSecrets('secret => topsecret123')).toBe(`secret => ${REDACTED_MARKER}`);
		expect(redactSecrets('otp: 123456')).toBe(`otp: ${REDACTED_MARKER}`);
	});

	it('leaves ordinary prose and near-miss labels alone', () => {
		expect(redactSecrets('author: Jane')).toBe('author: Jane');
		expect(redactSecrets('mypassword: xyzzy')).toBe('mypassword: xyzzy');
		expect(redactSecrets('PIN: 12')).toBe('PIN: 12');
		expect(redactSecrets('secret issue tracker')).toBe('secret issue tracker');
		expect(redactSecrets('a note about a password policy')).toBe('a note about a password policy');
	});
});

describe('redactSecrets — credential shapes', () => {
	it('redacts the value of a Bearer token', () => {
		expect(redactSecrets('Bearer abcdefghijklmnop')).toBe(`Bearer ${REDACTED_MARKER}`);
	});

	it('redacts only the token in an Authorization: Bearer header', () => {
		expect(redactSecrets('Authorization: Bearer abcdefghijklmnop'))
			.toBe(`Authorization: Bearer ${REDACTED_MARKER}`);
		expect(redactSecrets('Authorization:Bearer\tabcdefghijklmnop'))
			.toBe(`Authorization:Bearer\t${REDACTED_MARKER}`);
		expect(redactSecrets('Proxy-Authorization: Bearer abcdefghijklmnop'))
			.toBe(`Proxy-Authorization: Bearer ${REDACTED_MARKER}`);
	});

	it('keeps the Authorization header untouched when no token is present', () => {
		expect(redactSecrets('Authorization: Bearer')).toBe('Authorization: Bearer');
		expect(redactSecrets('Authorization:')).toBe('Authorization:');
	});

	it('redacts well-known service token shapes', () => {
		expect(redactSecrets('sk-abcdefgh123456')).toBe(REDACTED_MARKER);
		expect(redactSecrets('ghp_abcdefghijklmnop')).toBe(REDACTED_MARKER);
		expect(redactSecrets('AKIAIOSFODNN7EXAMPLE')).toBe(REDACTED_MARKER);
		expect(redactSecrets('AIzaSyD-1234567890abcdefghijklmnop')).toBe(REDACTED_MARKER);
		expect(redactSecrets('xoxb-123456789012-abcdefghijkl')).toBe(REDACTED_MARKER);
		expect(redactSecrets('eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc123XYZ')).toBe(REDACTED_MARKER);
	});

	it('redacts whole PEM private-key blocks, including unterminated ones', () => {
		expect(redactSecrets('-----BEGIN RSA PRIVATE KEY-----\nMIIEabc\n-----END RSA PRIVATE KEY-----'))
			.toBe('[redacted private key]');
		expect(redactSecrets('-----BEGIN OPENSSH PRIVATE KEY-----\nssh-rsa AAA'))
			.toBe('[redacted private key]');
		expect(redactSecrets('-----BEGIN PUBLIC KEY-----\nMIIB')).toContain('PUBLIC KEY');
	});

	it('redacts credentials embedded in URLs', () => {
		expect(redactSecrets('https://alice:s3cr3t@example.com/path'))
			.toBe(`https://alice:${REDACTED_MARKER}@example.com/path`);
		expect(redactSecrets('postgres://user:pass@host:5432/db'))
			.toBe(`postgres://user:${REDACTED_MARKER}@host:5432/db`);
		expect(redactSecrets('https://example.com/path')).toBe('https://example.com/path');
	});
});

describe('redactSecrets — purity', () => {
	it('is idempotent for quoted labels, token shapes, PEM blocks and URL credentials', () => {
		const input = [
			'Password: hunter2secret',
			'api_key = "abc123xyz456"',
			'The token is \'supersecretvalue\'',
			'Bearer abcdefghijklmnop',
			'Authorization: Bearer abcdefghijklmnop',
			'sk-abcdefgh123456',
			'https://alice:s3cr3t@example.com/path',
			'-----BEGIN RSA PRIVATE KEY-----\nMIIEabc\n-----END RSA PRIVATE KEY-----',
		].join('\n');

		const once = redactSecrets(input);
		expect(once).not.toContain('hunter2secret');
		expect(once).not.toContain('abc123xyz456');
		expect(once).not.toContain('s3cr3t');
		expect(redactSecrets(once)).toBe(once);
	});

	it('is idempotent for unquoted and quoted labelled values', () => {
		for (const input of [
			'Password: hunter2secret',
			'api_key = "abc123xyz456"',
			'The token is \'supersecretvalue\'',
			'Authorization: Bearer abcdefghijklmnop',
		]) {
			const once = redactSecrets(input);
			expect(redactSecrets(once)).toBe(once);
		}
	});

	it('does not append a bracket to an already redacted unquoted value', () => {
		expect(redactSecrets('Password: [redacted]')).toBe('Password: [redacted]');
		expect(redactSecrets(`Password: ${REDACTED_MARKER}`)).toBe(`Password: ${REDACTED_MARKER}`);
		expect(redactSecrets(`Authorization: Bearer ${REDACTED_MARKER}`))
			.toBe(`Authorization: Bearer ${REDACTED_MARKER}`);
	});

	it('never throws and passes non-strings through unchanged', () => {
		expect(() => redactSecrets('')).not.toThrow();
		expect(redactSecrets('')).toBe('');
		expect(redactSecrets('plain text')).toBe('plain text');
		expect(redactSecrets(null as unknown as string)).toBeNull();
		expect(redactSecrets(42 as unknown as string)).toBe(42);
	});
});
