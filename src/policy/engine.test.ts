import {
	mkdirSync, mkdtempSync, rmSync, writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {
	afterEach, beforeEach, describe, expect, it,
} from 'vitest';
import {
	defaultPolicyFilePath, loadPolicy, POLICY_FILE_ENV, resetPolicyCache,
} from './engine.js';
import {isActionAllowed} from './target.js';

let tmpRoot: string;

/** Env pointing APPDATA at the per-test temp dir (no real %APPDATA% touched). */
function appdataEnv(extra: Record<string, string> = {}): Record<string, string> {
	return {APPDATA: tmpRoot, ...extra};
}

/** Write the default policy file (the %APPDATA% location). */
function writeDefaultFile(content: string): void {
	writeFileSync(join(tmpRoot, 'computer-use-mcp', 'policy.json'), content, 'utf8');
}

beforeEach(() => {
	resetPolicyCache();
	tmpRoot = mkdtempSync(join(tmpdir(), 'policy-engine-'));
	mkdirSync(join(tmpRoot, 'computer-use-mcp'), {recursive: true});
});

afterEach(() => {
	rmSync(tmpRoot, {recursive: true, force: true});
	resetPolicyCache();
});

describe('loadPolicy — precedence', () => {
	it('empty env resolves to the standard profile with clean warnings', () => {
		const {policy, errors} = loadPolicy(appdataEnv());
		expect(errors).toEqual([]);
		expect(policy.profile).toBe('standard');
		expect(policy.toolsets).toEqual(['core']);
		expect(policy.confirmMode).toBe('elicit');
		expect(policy.warnings).toEqual([]);
		expect('fsRoot' in policy).toBe(false);
	});

	it('legacy env beats profile defaults', () => {
		const {policy} = loadPolicy(appdataEnv({
			COMPUTER_USE_ENABLE_SHELL: '1',
			COMPUTER_USE_TOOLSETS: 'core,shell',
			COMPUTER_USE_CDP_PORT: '9333',
		}));
		expect(policy.enableShell).toBe(true);
		expect(policy.toolsets).toEqual(['core', 'shell']);
		expect(policy.cdpPort).toBe(9333);
	});

	it('COMPUTER_USE_PROFILE selects the profile (manifest enum values)', () => {
		for (const profile of ['observe', 'standard', 'power', 'unrestricted'] as const) {
			resetPolicyCache();
			const {policy} = loadPolicy(appdataEnv({COMPUTER_USE_PROFILE: profile}));
			expect(policy.profile, profile).toBe(profile);
		}
	});

	it('an unknown COMPUTER_USE_PROFILE is ignored with a warning (standard applies)', () => {
		const {policy} = loadPolicy(appdataEnv({COMPUTER_USE_PROFILE: 'root'}));
		expect(policy.profile).toBe('standard');
		expect(policy.warnings.map((w) => w.code)).toContain('UNRECOGNISED_PROFILE');
	});

	it('READONLY beats COMPUTER_USE_PROFILE; the policy file beats both', () => {
		const ro = loadPolicy(appdataEnv({COMPUTER_USE_PROFILE: 'unrestricted', COMPUTER_USE_READONLY: '1'}));
		expect(ro.policy.profile).toBe('observe');
	});

	/* eslint-disable no-template-curly-in-string -- literal MCPB placeholders are the point of this test */
	it('ignores unresolved ${user_config.*} placeholders the MCPB host may leave in env', () => {
		const clean = loadPolicy(appdataEnv({}));
		resetPolicyCache();
		const placeholder = '${user_config.COMPUTER_USE_ALLOWED_APPS}';
		const dirty = loadPolicy(appdataEnv({COMPUTER_USE_ALLOWED_APPS: placeholder, COMPUTER_USE_PROFILE: '${user_config.COMPUTER_USE_PROFILE}'}));
		expect(dirty.policy.allowedApps).toEqual(clean.policy.allowedApps);
		expect(dirty.policy.profile).toBe('standard');
		expect(dirty.policy.warnings.map((w) => w.code)).not.toContain('UNRECOGNISED_PROFILE');
	});

	/* eslint-enable no-template-curly-in-string */

	it('a COMPUTER_USE_PROFILE change is not served from the memoized policy', () => {
		const a = loadPolicy(appdataEnv({}));
		const b = loadPolicy(appdataEnv({COMPUTER_USE_PROFILE: 'power'}));
		expect(a.policy.profile).toBe('standard');
		expect(b.policy.profile).toBe('power');
	});

	it('READONLY maps to the observe profile', () => {
		const {policy, errors} = loadPolicy(appdataEnv({COMPUTER_USE_READONLY: '1'}));
		expect(errors).toEqual([]);
		expect(policy.profile).toBe('observe');
		expect(policy.toolsets).toEqual(['core', 'perception']);
	});

	it('the default %APPDATA% file beats the env layer, field by field', () => {
		writeDefaultFile(JSON.stringify({profile: 'power', enableShell: true}));
		const {policy, errors} = loadPolicy(appdataEnv({
			COMPUTER_USE_ENABLE_SHELL: '0',
			COMPUTER_USE_READONLY: '1',
		}));
		expect(errors).toEqual([]);
		expect(policy.profile).toBe('power'); // file profile wins over READONLY
		expect(policy.enableShell).toBe(true); // file field wins over env
		expect(policy.warnings.map((w) => w.code)).toContain('READONLY_OVERRIDDEN');
	});

	it('the env layer fills fields the file does not set', () => {
		writeDefaultFile(JSON.stringify({profile: 'standard'}));
		const {policy} = loadPolicy(appdataEnv({COMPUTER_USE_ENABLE_FS: '1'}));
		expect(policy.profile).toBe('standard');
		expect(policy.enableFs).toBe(true);
	});

	it('uses the documented default policy file path under %APPDATA%', () => {
		expect(defaultPolicyFilePath({APPDATA: 'D:/ad'})).toBe(join('D:/ad', 'computer-use-mcp', 'policy.json'));

		writeDefaultFile(JSON.stringify({profile: 'unrestricted'}));
		const {policy} = loadPolicy(appdataEnv());
		expect(policy.profile).toBe('unrestricted');
	});

	it('an explicit COMPUTER_USE_POLICY_FILE wins over the default path', () => {
		writeFileSync(join(tmpRoot, 'custom.json'), '{"profile": "power"}', 'utf8');
		writeDefaultFile(JSON.stringify({profile: 'observe'}));
		const {policy} = loadPolicy(appdataEnv({[POLICY_FILE_ENV]: join(tmpRoot, 'custom.json')}));
		expect(policy.profile).toBe('power');
	});
});

describe('loadPolicy — invalid config fails closed to observe', () => {
	it('invalid JSON pins observe, surfaces POLICY_FILE_INVALID_JSON, still honours env for non-permission fields', () => {
		writeDefaultFile('{not json');
		const {policy, errors} = loadPolicy(appdataEnv({
			COMPUTER_USE_ENABLE_SHELL: '1',
			COMPUTER_USE_AUDIT_LOG: 'D:/logs/audit.jsonl',
		}));
		expect(policy.profile).toBe('observe');
		expect(errors.map((e) => e.code)).toEqual(['POLICY_FILE_INVALID_JSON']);
		// The env layer still fills non-permission fields on the observe base…
		expect(policy.auditLog).toBe('D:/logs/audit.jsonl');
		expect(policy.enableShell).toBe(true);
		// …but observe's tier gate dominates any permission the env raised.
		expect(isActionAllowed(policy, 'run_powershell', undefined, 'shell')).toBe(false);
	});

	it('schema-invalid file (unknown key) pins observe and surfaces POLICY_SCHEMA_INVALID', () => {
		writeDefaultFile(JSON.stringify({profile: 'unrestricted', nope: 1}));
		const {policy, errors} = loadPolicy(appdataEnv());
		expect(policy.profile).toBe('observe');
		expect(errors).toHaveLength(1);
		expect(errors[0]?.code).toBe('POLICY_SCHEMA_INVALID');
		expect(errors[0]?.message).toContain('nope');
		expect(errors[0]?.source).toBe('file');
	});

	it('an unreadable file (path is a directory) pins observe and surfaces POLICY_FILE_UNREADABLE', () => {
		const {policy, errors} = loadPolicy(appdataEnv({[POLICY_FILE_ENV]: tmpRoot}));
		expect(policy.profile).toBe('observe');
		expect(errors.map((e) => e.code)).toEqual(['POLICY_FILE_UNREADABLE']);
	});

	it('a missing EXPLICIT file warns (POLICY_FILE_MISSING) and continues with env/standard', () => {
		const {policy, errors} = loadPolicy(appdataEnv({
			[POLICY_FILE_ENV]: join(tmpRoot, 'nope.json'),
			COMPUTER_USE_ENABLE_FS: '1',
		}));
		expect(errors).toEqual([]);
		expect(policy.profile).toBe('standard');
		expect(policy.enableFs).toBe(true);
		expect(policy.warnings.map((w) => w.code)).toEqual(['POLICY_FILE_MISSING']);
	});

	it('a missing DEFAULT file is the normal case and stays silent', () => {
		const {policy, errors} = loadPolicy(appdataEnv());
		expect(errors).toEqual([]);
		expect(policy.warnings).toEqual([]);
	});

	it('a PowerShell-style UTF-8 BOM file parses', () => {
		writeDefaultFile('\uFEFF{"profile": "power"}');
		const {policy, errors} = loadPolicy(appdataEnv());
		expect(errors).toEqual([]);
		expect(policy.profile).toBe('power');
	});

	it('never throws on a file full of junk', () => {
		writeDefaultFile('{"profile": "power", "toolsets": "not-a-list", "enableShell": "yes", "extra": [1,2,3]}');
		const {policy, errors} = loadPolicy(appdataEnv());
		expect(policy.profile).toBe('observe');
		expect(errors).toHaveLength(1);
		expect(policy.warnings).toEqual([]);
	});
});

describe('loadPolicy — memoization on the env hash', () => {
	it('the same env returns the same cached result object', () => {
		const env = appdataEnv({COMPUTER_USE_ENABLE_SHELL: '1'});
		expect(loadPolicy(env)).toBe(loadPolicy(env));
	});

	it('a file edit alone does not invalidate the cache (documented); resetPolicyCache reloads', () => {
		writeDefaultFile(JSON.stringify({profile: 'standard'}));
		const env = appdataEnv();
		expect(loadPolicy(env).policy.profile).toBe('standard');

		writeDefaultFile(JSON.stringify({profile: 'power'}));
		expect(loadPolicy(env).policy.profile).toBe('standard'); // stale by design

		resetPolicyCache();
		expect(loadPolicy(env).policy.profile).toBe('power');
	});

	it('a changed env var invalidates the cache without an explicit reset', () => {
		writeDefaultFile(JSON.stringify({profile: 'observe'}));
		expect(loadPolicy(appdataEnv()).policy.profile).toBe('observe');
		const {policy} = loadPolicy(appdataEnv({COMPUTER_USE_ENABLE_SHELL: '1'}));
		expect(policy.profile).toBe('observe');
		expect(policy.enableShell).toBe(true);
	});

	it('different envs never cross-contaminate', () => {
		const a = loadPolicy(appdataEnv({COMPUTER_USE_ENABLE_SHELL: '1'}));
		const b = loadPolicy(appdataEnv({COMPUTER_USE_READONLY: '1'}));
		expect(a.policy.profile).toBe('standard');
		expect(a.policy.enableShell).toBe(true);
		expect(b.policy.profile).toBe('observe');
		expect(b.policy.enableShell).toBe(false);
	});

	it('defaults to process.env when no env is passed', () => {
		const saved = {
			APPDATA: process.env.APPDATA,
			[POLICY_FILE_ENV]: process.env[POLICY_FILE_ENV],
			COMPUTER_USE_READONLY: process.env.COMPUTER_USE_READONLY,
		};
		process.env.APPDATA = tmpRoot;
		// eslint-disable-next-line @typescript-eslint/no-dynamic-delete
		delete process.env[POLICY_FILE_ENV];
		delete process.env.COMPUTER_USE_READONLY;
		resetPolicyCache();
		try {
			const {policy, errors} = loadPolicy();
			expect(errors).toEqual([]);
			expect(policy.profile).toBe('standard');
			expect(policy.toolsets).toEqual(['core']);
		} finally {
			if (saved.APPDATA === undefined) {
				delete process.env.APPDATA;
			} else {
				process.env.APPDATA = saved.APPDATA;
			}

			if (saved[POLICY_FILE_ENV] === undefined) {
				// eslint-disable-next-line @typescript-eslint/no-dynamic-delete
				delete process.env[POLICY_FILE_ENV];
			} else {
				process.env[POLICY_FILE_ENV] = saved[POLICY_FILE_ENV]!;
			}

			if (saved.COMPUTER_USE_READONLY === undefined) {
				delete process.env.COMPUTER_USE_READONLY;
			} else {
				process.env.COMPUTER_USE_READONLY = saved.COMPUTER_USE_READONLY;
			}

			resetPolicyCache();
		}
	});
});

describe('loadPolicy — warning propagation', () => {
	it('collects warnings from both the file and env layers', () => {
		writeDefaultFile(JSON.stringify({blockedActions: ['file_tool'], profile: 'standard'}));
		const {policy} = loadPolicy(appdataEnv({COMPUTER_USE_BLOCKED_ACTIONS: 'computer:type,env_bogus'}));
		const codes = policy.warnings.map((w) => w.code);
		expect(codes).toContain('UNKNOWN_BLOCKED_ACTION'); // from the file (kept)
		expect(codes.filter((c) => c === 'UNKNOWN_BLOCKED_ACTION')).toHaveLength(2); // + from the env (dropped by the guard parser)
		// blockedActions compose (env first, then file): a file can never
		// lift an operator's env-level block.
		expect(policy.blockedActions).toEqual(['computer:type', 'file_tool']);
		expect(policy.warnings.every((w) => w.source === 'file' || w.source === 'env')).toBe(true);
	});
});
