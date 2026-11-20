import {pathToFileURL} from 'node:url';
import {describe, expect, it} from 'vitest';
import type {PolicyConfig, PolicyError, PolicyWarning} from './core/types.js';
import {
	formatPolicyCheck, formatPolicyPrint, isMainModule, policyCheckOk,
} from './main.js';
import type {PolicyLoadResult} from './policy/engine.js';

/**
 * M2.5 / WS2.5 CLI expectations — the pure helpers behind `policy print`
 * and `policy check`, plus the entry-module guard that lets these tests
 * import main.ts without starting a server.
 *
 * The helpers are formatting-only; loadPolicy() owns resolution and has
 * its own exhaustive parity tests (policy/engine.test.ts).
 */

// ─── Fixtures ───────────────────────────────────────────────────────────────────

/** Minimal policy literal; only the fields under test vary. */
function makePolicy(warnings: readonly PolicyWarning[] = []): PolicyConfig {
	return {
		profile: 'standard',
		toolsets: ['core'],
		allowedApps: [],
		blockedActions: [],
		enableShell: false,
		enableFs: false,
		enableBrowserEval: false,
		enableRecording: false,
		auditMode: 'best-effort',
		allowLocalUrls: false,
		allowPrivateHosts: false,
		confirmMode: 'elicit',
		warnings,
	};
}

function makeWarning(): PolicyWarning {
	return {
		code: 'UNKNOWN_BLOCKED_ACTION',
		message: 'Unrecognised entry in COMPUTER_USE_BLOCKED_ACTIONS: junk.',
		source: 'env',
		hint: 'Use tool or tool:action names from tools/list.',
	};
}

function makeError(): PolicyError {
	return {
		code: 'POLICY_FILE_INVALID_JSON',
		message: 'Policy file is not valid JSON: policy.json (Unexpected token). Falling back to the observe profile.',
		source: 'file',
		hint: 'Fix the JSON syntax, or remove the file.',
	};
}

// ─── policy print ───────────────────────────────────────────────────────────────

describe('formatPolicyPrint', () => {
	it('prints the effective policy JSON plus the fatal errors', () => {
		const result: PolicyLoadResult = {policy: makePolicy(), errors: [makeError()]};

		const payload = JSON.parse(formatPolicyPrint(result)) as {
			policy: {profile: string; toolsets: string[]; warnings: unknown[]};
			errors: {code: string}[];
		};

		expect(payload.policy.profile).toBe('standard');
		expect(payload.policy.toolsets).toEqual(['core']);
		expect(payload.policy.warnings).toEqual([]);
		expect(payload.errors).toEqual([expect.objectContaining({code: 'POLICY_FILE_INVALID_JSON'})]);
	});

	it('round-trips the whole policy without losing fields', () => {
		const result: PolicyLoadResult = {policy: makePolicy([makeWarning()]), errors: []};
		const payload = JSON.parse(formatPolicyPrint(result)) as {policy: PolicyConfig; errors: unknown[]};

		// Every PolicyConfig field survives the JSON round-trip.
		expect(payload.policy).toEqual(makePolicy([makeWarning()]));
		expect(payload.errors).toEqual([]);
	});
});

// ─── policy check ───────────────────────────────────────────────────────────────

describe('formatPolicyCheck and policyCheckOk', () => {
	it('reports OK with zero issues', () => {
		const result: PolicyLoadResult = {policy: makePolicy(), errors: []};

		expect(formatPolicyCheck(result)).toBe('Policy check: OK (0 warnings, 0 fatal errors)');
		expect(policyCheckOk(result)).toBe(true);
	});

	it('reports warnings without failing the check', () => {
		const result: PolicyLoadResult = {policy: makePolicy([makeWarning()]), errors: []};

		const text = formatPolicyCheck(result);
		expect(text).toContain('Policy check: OK (1 warning, 0 fatal errors)');
		expect(text).toContain('warning [UNKNOWN_BLOCKED_ACTION] (env)');
		expect(text).toContain('Unrecognised entry in COMPUTER_USE_BLOCKED_ACTIONS: junk.');
		expect(text).toContain('hint: Use tool or tool:action names from tools/list.');
		expect(policyCheckOk(result)).toBe(true);
	});

	it('reports fatal errors and fails the check (CLI exit 1)', () => {
		const result: PolicyLoadResult = {policy: makePolicy([makeWarning()]), errors: [makeError()]};

		const text = formatPolicyCheck(result);
		expect(text).toContain('Policy check: FAILED (1 warning, 1 fatal error)');
		expect(text).toContain('error [POLICY_FILE_INVALID_JSON] (file)');
		expect(policyCheckOk(result)).toBe(false);
	});
});

// ─── The entry-module guard ─────────────────────────────────────────────────────

describe('isMainModule', () => {
	// An entry path in the current OS's native form; deliberately NOT on
	// disk so the literal-compare fallback is exercised too.
	const entryPath = process.platform === 'win32'
		? 'D:\\definitely\\not\\on\\disk\\dist\\main.js'
		: '/definitely/not/on/disk/dist/main.js';

	it('detects the module as the process entry by argv[1]', () => {
		expect(isMainModule(['node', entryPath], pathToFileURL(entryPath).href)).toBe(true);
	});

	it('rejects a different entry module (tests, bundlers, require chains)', () => {
		const otherPath = process.platform === 'win32'
			? 'D:\\other\\dist\\main.js'
			: '/other/dist/main.js';
		expect(isMainModule(['node', otherPath], pathToFileURL(entryPath).href)).toBe(false);
	});

	it('rejects an empty or missing argv[1]', () => {
		const selfUrl = pathToFileURL(entryPath).href;
		expect(isMainModule(['node'], selfUrl)).toBe(false);
		expect(isMainModule([], selfUrl)).toBe(false);
	});
});
