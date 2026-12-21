import {
	afterEach, describe, expect, it,
} from 'vitest';
import {getAllowedApps, parseBlockedActions} from '../utils/guard.js';
import {LEGACY_ENV_VARS, LEGACY_TRANSPORT_VARS, readLegacyEnv} from './legacyEnv.js';

const EMPTY: Record<string, string> = {};

describe('readLegacyEnv — no vars set', () => {
	it('produces no overrides, no warnings, no readonly, no macroDir', () => {
		const result = readLegacyEnv(EMPTY);
		expect(result.overrides).toEqual({});
		expect(result.warnings).toEqual([]);
		expect(result.readonlyProfile).toBe(false);
		expect(result.macroDir).toBeUndefined();
	});
});

describe('COMPUTER_USE_READONLY — shared strict parser, fail closed', () => {
	it('maps every truthy spelling (1/true/yes/on, any case, padded) to the observe profile', () => {
		for (const raw of ['1', 'true', 'TRUE', 'yes', 'on', ' 1 ', 'On']) {
			const result = readLegacyEnv({COMPUTER_USE_READONLY: raw});
			expect(result.readonlyProfile, raw).toBe(true);
			expect(result.warnings, raw).toEqual([]);
		}
	});

	it('maps every canonical off-spelling (incl. the empty string) to no readonly', () => {
		for (const raw of ['0', 'false', 'no', 'off', '']) {
			const result = readLegacyEnv({COMPUTER_USE_READONLY: raw});
			expect(result.readonlyProfile, raw).toBe(false);
			expect(result.warnings, raw).toEqual([]);
		}
	});

	it('fails closed on an unknown value and warns (migration-table parity)', () => {
		const result = readLegacyEnv({COMPUTER_USE_READONLY: 'junk'});
		expect(result.readonlyProfile).toBe(true);
		expect(result.warnings).toHaveLength(1);
		expect(result.warnings[0]?.code).toBe('UNRECOGNISED_FLAG');
		expect(result.warnings[0]?.message).toContain('junk');
	});
});

describe('ENABLE_* hard gates — v1 `=== \'1\'` parity', () => {
	const flagVars = [
		{envName: 'COMPUTER_USE_ENABLE_SHELL', key: 'enableShell'},
		{envName: 'COMPUTER_USE_ENABLE_FS', key: 'enableFs'},
		{envName: 'COMPUTER_USE_ENABLE_BROWSER_EVAL', key: 'enableBrowserEval'},
		{envName: 'COMPUTER_USE_ENABLE_RECORDING', key: 'enableRecording'},
		// v1 browser.helpers read ALLOW_PRIVATE_HOSTS as `=== '1'`;
		// ALLOW_LOCAL_URLS was never read in v1 — same treatment for coherence.
		{envName: 'COMPUTER_USE_ALLOW_LOCAL_URLS', key: 'allowLocalUrls'},
		{envName: 'COMPUTER_USE_ALLOW_PRIVATE_HOSTS', key: 'allowPrivateHosts'},
	] as const;

	for (const {envName, key} of flagVars) {
		describe(envName, () => {
			it('enables on exactly the value 1 (v1 parity)', () => {
				const result = readLegacyEnv({[envName]: '1'});
				expect(result.overrides[key]).toBe(true);
				expect(result.warnings).toEqual([]);
			});

			it('unset leaves the key absent so the profile default applies', () => {
				expect(readLegacyEnv(EMPTY).overrides[key]).toBeUndefined();
			});

			it('canonical off-spellings disable silently (v1 parity)', () => {
				for (const raw of ['0', 'false', 'no', 'off', '']) {
					const result = readLegacyEnv({[envName]: raw});
					expect(result.overrides[key], raw).toBe(false);
					expect(result.warnings, raw).toEqual([]);
				}
			});

			it('anything else fails closed with an UNRECOGNISED_FLAG warning (v1 silently kept these off)', () => {
				for (const raw of ['yes', 'on', ' 1', 'TRUE', 'JUNK']) {
					const result = readLegacyEnv({[envName]: raw});
					expect(result.overrides[key], raw).toBe(false);
					expect(result.warnings, raw).toHaveLength(1);
					expect(result.warnings[0]?.code, raw).toBe('UNRECOGNISED_FLAG');
					expect(result.warnings[0]?.message, raw).toContain(envName);
				}
			});
		});
	}
});

describe('COMPUTER_USE_BLOCKED_ACTIONS — guard parser parity', () => {
	const cases = [
		'computer:type',
		'Computer:Type',
		' computer:type , open_application ',
		'computer:type,computer:key',
		'bogus_tool',
		'computer:type,bogus',
		'',
		undefined,
	];

	for (const raw of cases) {
		it(`parity with guard.parseBlockedActions for ${JSON.stringify(raw)}`, () => {
			const result = readLegacyEnv(raw === undefined ? EMPTY : {COMPUTER_USE_BLOCKED_ACTIONS: raw});
			const guardResult = parseBlockedActions(raw);
			expect(result.overrides.blockedActions ?? []).toEqual([...guardResult.entries]);
			expect(result.warnings.map((w) => w.message)).toEqual(guardResult.warnings);
			expect(result.warnings.every((w) => w.code === 'UNKNOWN_BLOCKED_ACTION' && w.source === 'env')).toBe(true);
		});
	}
});

describe('COMPUTER_USE_ALLOWED_APPS — guard.getAllowedApps parity', () => {
	const cases = ['', '   ,  ,  ', 'Notepad', 'notepad, Chrome , VSCODE', 'notepad,,chrome,', ' title:untitled , exe:VSCode '];
	const saved = process.env.COMPUTER_USE_ALLOWED_APPS;

	afterEach(() => {
		if (saved === undefined) {
			delete process.env.COMPUTER_USE_ALLOWED_APPS;
		} else {
			process.env.COMPUTER_USE_ALLOWED_APPS = saved;
		}
	});

	for (const raw of cases) {
		it(`parity with guard.getAllowedApps for ${JSON.stringify(raw)}`, () => {
			process.env.COMPUTER_USE_ALLOWED_APPS = raw;
			const result = readLegacyEnv({COMPUTER_USE_ALLOWED_APPS: raw});
			expect(result.overrides.allowedApps ?? []).toEqual(getAllowedApps());
			expect(result.warnings).toEqual([]);
		});
	}

	it('getAllowedApps ignores an unresolved MCPB placeholder (matches the policy engine)', () => {
		/* eslint-disable-next-line no-template-curly-in-string -- literal MCPB placeholder is the point */
		process.env.COMPUTER_USE_ALLOWED_APPS = '${user_config.COMPUTER_USE_ALLOWED_APPS}';
		expect(getAllowedApps()).toEqual([]);
	});
});

describe('raw passthrough vars', () => {
	it('FS_ROOT: raw value through, untrimmed; empty means no confinement (v1 parity)', () => {
		expect(readLegacyEnv({COMPUTER_USE_FS_ROOT: 'D:/safe'}).overrides.fsRoot).toBe('D:/safe');
		expect(readLegacyEnv({COMPUTER_USE_FS_ROOT: ' D:/x '}).overrides.fsRoot).toBe(' D:/x ');
		expect(readLegacyEnv({COMPUTER_USE_FS_ROOT: ''}).overrides.fsRoot).toBeUndefined();
		expect(readLegacyEnv(EMPTY).overrides.fsRoot).toBeUndefined();
	});

	it('AUDIT_LOG: raw path; empty means no audit log (v1 parity)', () => {
		expect(readLegacyEnv({COMPUTER_USE_AUDIT_LOG: 'D:/logs/audit.jsonl'}).overrides.auditLog)
			.toBe('D:/logs/audit.jsonl');
		expect(readLegacyEnv({COMPUTER_USE_AUDIT_LOG: ''}).overrides.auditLog).toBeUndefined();
		expect(readLegacyEnv(EMPTY).overrides.auditLog).toBeUndefined();
	});

	it('MACRO_DIR: passthrough including the empty string (v1 `??` only fires on unset)', () => {
		expect(readLegacyEnv({COMPUTER_USE_MACRO_DIR: 'D:/macros'}).macroDir).toBe('D:/macros');
		expect(readLegacyEnv({COMPUTER_USE_MACRO_DIR: ''}).macroDir).toBe('');
		expect(readLegacyEnv(EMPTY).macroDir).toBeUndefined();
		expect(readLegacyEnv({COMPUTER_USE_MACRO_DIR: 'D:/macros'}).overrides).toEqual({});
	});
});

describe('COMPUTER_USE_CDP_PORT', () => {
	it('maps a valid integer port (v1 passed the raw string; V2 validates)', () => {
		expect(readLegacyEnv({COMPUTER_USE_CDP_PORT: '9333'}).overrides.cdpPort).toBe(9333);
		expect(readLegacyEnv({COMPUTER_USE_CDP_PORT: ' 9333 '}).overrides.cdpPort).toBe(9333);
		expect(readLegacyEnv({COMPUTER_USE_CDP_PORT: '1'}).overrides.cdpPort).toBe(1);
		expect(readLegacyEnv({COMPUTER_USE_CDP_PORT: '65535'}).overrides.cdpPort).toBe(65535);
	});

	it('junk or out-of-range warns (INVALID_CDP_PORT) and stays unset so the 9222 default applies', () => {
		for (const raw of ['abc', '0', '70000', '-1', '1.5']) {
			const result = readLegacyEnv({COMPUTER_USE_CDP_PORT: raw});
			expect(result.overrides.cdpPort, raw).toBeUndefined();
			expect(result.warnings[0]?.code, raw).toBe('INVALID_CDP_PORT');
		}
	});

	it('an empty value is treated as unset, silently', () => {
		const result = readLegacyEnv({COMPUTER_USE_CDP_PORT: ''});
		expect(result.overrides.cdpPort).toBeUndefined();
		expect(result.warnings).toEqual([]);
	});
});

describe('COMPUTER_USE_DPI_SCALE — v1 resolveDpiScale acceptance', () => {
	it('maps finite positive values', () => {
		expect(readLegacyEnv({COMPUTER_USE_DPI_SCALE: '1.5'}).overrides.dpiScale).toBe(1.5);
		expect(readLegacyEnv({COMPUTER_USE_DPI_SCALE: ' 2 '}).overrides.dpiScale).toBe(2);
		expect(readLegacyEnv({COMPUTER_USE_DPI_SCALE: '0.75'}).overrides.dpiScale).toBe(0.75);
	});

	it('blank falls through silently (v1 parity: fallback to the display scale)', () => {
		const result = readLegacyEnv({COMPUTER_USE_DPI_SCALE: ''});
		expect(result.overrides.dpiScale).toBeUndefined();
		expect(result.warnings).toEqual([]);
	});

	it('set-but-invalid warns and stays unset (outcome matches v1: fallback)', () => {
		for (const raw of ['abc', '0', '-2']) {
			const result = readLegacyEnv({COMPUTER_USE_DPI_SCALE: raw});
			expect(result.overrides.dpiScale, raw).toBeUndefined();
			expect(result.warnings[0]?.code, raw).toBe('INVALID_DPI_SCALE');
		}
	});
});

describe('COMPUTER_USE_TOOLSETS (V2 semantics — v1 never read this var)', () => {
	it('maps a valid list with trim + lowercase + dedupe', () => {
		expect(readLegacyEnv({COMPUTER_USE_TOOLSETS: ' core , WEB ,core'}).overrides.toolsets).toEqual(['core', 'web']);
		expect(readLegacyEnv({COMPUTER_USE_TOOLSETS: 'all'}).overrides.toolsets).toEqual(['all']);
		expect(readLegacyEnv({COMPUTER_USE_TOOLSETS: ''}).overrides.toolsets).toBeUndefined();
	});

	it('warns on unknown entries and keeps the valid ones', () => {
		const result = readLegacyEnv({COMPUTER_USE_TOOLSETS: 'core,junk'});
		expect(result.overrides.toolsets).toEqual(['core']);
		expect(result.warnings).toHaveLength(1);
		expect(result.warnings[0]?.code).toBe('UNKNOWN_TOOLSET');
		expect(result.warnings[0]?.message).toContain('junk');
	});

	it('ignores the var when nothing valid remains, so the profile default survives (fail closed)', () => {
		const result = readLegacyEnv({COMPUTER_USE_TOOLSETS: 'junk,,  '});
		expect(result.overrides.toolsets).toBeUndefined();
		expect(result.warnings.map((w) => w.code)).toContain('UNKNOWN_TOOLSET');
	});
});

describe('COMPUTER_USE_ALLOWED_ORIGINS', () => {
	it('maps split/trimmed entries; blank or all-empty stays unset', () => {
		expect(readLegacyEnv({COMPUTER_USE_ALLOWED_ORIGINS: ' https://a.com ,https://b.com '}).overrides.allowedOrigins)
			.toEqual(['https://a.com', 'https://b.com']);
		expect(readLegacyEnv({COMPUTER_USE_ALLOWED_ORIGINS: ' , '}).overrides.allowedOrigins).toBeUndefined();
		expect(readLegacyEnv({COMPUTER_USE_ALLOWED_ORIGINS: ''}).overrides.allowedOrigins).toBeUndefined();
	});
});

describe('transport vars are deliberately not policy', () => {
	it('none of the transport vars appear in LEGACY_ENV_VARS', () => {
		for (const name of LEGACY_TRANSPORT_VARS) {
			expect(LEGACY_ENV_VARS, name).not.toContain(name);
		}
	});

	it('setting transport vars produces no policy overrides or warnings', () => {
		const result = readLegacyEnv({
			MCP_TRANSPORT: 'http',
			MCP_HOST: '0.0.0.0',
			MCP_PORT: '3000',
			MCP_HTTP_TOKEN: 'a'.repeat(32),
			MCP_HTTP_ALLOWED_HOSTS: 'x.example',
		});
		expect(result.overrides).toEqual({});
		expect(result.warnings).toEqual([]);
		expect(result.readonlyProfile).toBe(false);
	});
});
