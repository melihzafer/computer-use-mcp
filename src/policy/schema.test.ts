import {describe, expect, it} from 'vitest';
import {profileConfig} from './profiles.js';
import {applyPolicyOverrides, parsePolicyConfig} from './schema.js';

describe('parsePolicyConfig — strictness', () => {
	it('rejects an unknown key with a PolicyError instead of throwing', () => {
		const result = parsePolicyConfig({profile: 'standard', enable_extra: true});
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors).toHaveLength(1);
			expect(result.errors[0]?.code).toBe('POLICY_SCHEMA_INVALID');
			expect(result.errors[0]?.source).toBe('file');
			expect(result.errors[0]?.message).toContain('enable_extra');
			expect(result.errors[0]?.hint).toBeTruthy();
		}
	});

	it('rejects a user-supplied warnings key — warnings are loader-minted, never input', () => {
		const result = parsePolicyConfig({warnings: [{code: 'X', message: 'spoofed', source: 'env'}]});
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0]?.message).toContain('warnings');
		}
	});

	it('rejects non-object input without throwing', () => {
		for (const input of [null, 'standard', 42, true, [], undefined]) {
			const result = parsePolicyConfig(input);
			expect(result.ok, `input=${String(input)}`).toBe(false);
			if (!result.ok) {
				expect(result.errors[0]?.code).toBe('POLICY_SCHEMA_INVALID');
			}
		}
	});

	it('rejects malformed field values', () => {
		const bad = [
			{enableShell: 'yes'},
			{toolsets: []},
			{toolsets: ['junk']},
			{toolsets: ['CORE']},
			{allowedApps: ['notepad', '']},
			{blockedActions: ['computer:type', '']},
			{cdpPort: 1.5},
			{cdpPort: 0},
			{cdpPort: 70000},
			{cdpPort: '9222'},
			{dpiScale: -1},
			{dpiScale: 0},
			{dpiScale: Number.POSITIVE_INFINITY},
			{fsRoot: ''},
			{fsRoot: '   '},
			{auditLog: ''},
			{profile: 'turbo'},
			{auditMode: 'always'},
			{confirmMode: 'maybe'},
		];
		for (const input of bad) {
			const result = parsePolicyConfig(input);
			expect(result.ok, JSON.stringify(input)).toBe(false);
		}
	});
});

describe('parsePolicyConfig — defaults and field handling', () => {
	it('fills defaults for every missing field (empty object = standard profile)', () => {
		const result = parsePolicyConfig({});
		expect(result.ok).toBe(true);
		if (!result.ok) {
			return;
		}

		expect(result.config).toEqual({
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
			warnings: [],
		});
		// Optional fields stay ABSENT (exactOptionalPropertyTypes contract),
		// not set to a sentinel value.
		expect('fsRoot' in result.config).toBe(false);
		expect('cdpPort' in result.config).toBe(false);
		expect('dpiScale' in result.config).toBe(false);
		expect('auditLog' in result.config).toBe(false);
		expect('allowedOrigins' in result.config).toBe(false);
	});

	it('defaults follow the chosen profile', () => {
		const power = parsePolicyConfig({profile: 'power'});
		expect(power.ok).toBe(true);
		if (power.ok) {
			expect(power.config.toolsets).toEqual(['core', 'web', 'browser']);
			expect(power.config.confirmMode).toBe('allow');
		}

		const observe = parsePolicyConfig({profile: 'observe'});
		expect(observe.ok).toBe(true);
		if (observe.ok) {
			expect(observe.config.toolsets).toEqual(['core', 'perception']);
			expect(observe.config.confirmMode).toBe('deny');
		}
	});

	it('carries every valid field through, trimming list entries but never paths', () => {
		const result = parsePolicyConfig({
			profile: 'unrestricted',
			toolsets: ['core', 'fs'],
			allowedApps: [' Notepad ', 'exe:VSCode'],
			blockedActions: ['Computer:Type'],
			enableShell: true,
			enableFs: true,
			enableBrowserEval: true,
			enableRecording: true,
			fsRoot: 'D:\\safe root',
			cdpPort: 9333,
			dpiScale: 1.5,
			auditLog: 'D:\\logs\\audit.jsonl',
			auditMode: 'required',
			allowedOrigins: [' https://example.com '],
			allowLocalUrls: true,
			allowPrivateHosts: true,
			confirmMode: 'deny',
		});
		expect(result.ok).toBe(true);
		if (!result.ok) {
			return;
		}

		expect(result.config.profile).toBe('unrestricted');
		expect(result.config.toolsets).toEqual(['core', 'fs']);
		expect(result.config.allowedApps).toEqual(['Notepad', 'exe:VSCode']);
		expect(result.config.blockedActions).toEqual(['Computer:Type']);
		expect(result.config.fsRoot).toBe('D:\\safe root');
		expect(result.config.cdpPort).toBe(9333);
		expect(result.config.dpiScale).toBe(1.5);
		expect(result.config.auditLog).toBe('D:\\logs\\audit.jsonl');
		expect(result.config.auditMode).toBe('required');
		expect(result.config.allowedOrigins).toEqual(['https://example.com']);
		expect(result.config.allowLocalUrls).toBe(true);
		expect(result.config.allowPrivateHosts).toBe(true);
		expect(result.config.confirmMode).toBe('deny');
	});

	it('warns (never errors) on an unknown blockedActions entry and keeps it', () => {
		const result = parsePolicyConfig({blockedActions: ['computer:type', 'bogus_tool']});
		expect(result.ok).toBe(true);
		if (!result.ok) {
			return;
		}

		// Kept, not dropped: a listed entry can only ever block. Divergence
		// from the legacy env layer (which drops, for guard parity) is
		// documented in schema.ts.
		expect(result.config.blockedActions).toEqual(['computer:type', 'bogus_tool']);
		expect(result.config.warnings).toHaveLength(1);
		expect(result.config.warnings[0]?.code).toBe('UNKNOWN_BLOCKED_ACTION');
		expect(result.config.warnings[0]?.message).toContain('bogus_tool');
		expect(result.config.warnings[0]?.source).toBe('file');
	});

	it('caps the reported zod issues so huge files stay readable', () => {
		// One type error per typed field, plus one aggregated
		// unknown-keys issue from zod: 18 issues → capped at 5 (+13 more).
		const result = parsePolicyConfig({
			profile: 1,
			toolsets: 'nope',
			allowedApps: 1,
			blockedActions: 1,
			enableShell: 'yes',
			enableFs: 'yes',
			fsRoot: 1,
			enableBrowserEval: 'yes',
			enableRecording: 'yes',
			cdpPort: 'nope',
			dpiScale: 'nope',
			auditLog: 1,
			auditMode: 1,
			allowedOrigins: 1,
			allowLocalUrls: 'yes',
			allowPrivateHosts: 'yes',
			confirmMode: 1,
			extra_a: 1,
			extra_b: 2,
		});
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors).toHaveLength(1);
			expect(result.errors[0]?.message).toContain('Invalid policy config');
			// 18 issues total, capped at 5 — the suffix must appear and the
			// message must stay bounded (well under listing all 18).
			expect(result.errors[0]?.message).toContain('more issues)');
			expect(result.errors[0]?.message.length).toBeLessThan(600);
		}
	});
});

describe('applyPolicyOverrides', () => {
	it('overrides only the keys the source set; the base is never mutated', () => {
		const base = profileConfig('standard');
		const merged = applyPolicyOverrides(base, {enableShell: true, toolsets: ['core', 'web']});
		expect(merged.enableShell).toBe(true);
		expect(merged.toolsets).toEqual(['core', 'web']);
		expect(merged.enableFs).toBe(false);
		expect(merged.profile).toBe('standard');
		expect(base.enableShell).toBe(false);
		expect(base.toolsets).toEqual(['core']);
	});

	it('a later overlay wins (the engine layers env first, then the file)', () => {
		const base = profileConfig('standard');
		const envLayer = applyPolicyOverrides(base, {enableShell: true});
		const fileLayer = applyPolicyOverrides(envLayer, {enableShell: false});
		expect(fileLayer.enableShell).toBe(false);
	});

	it('never lets a source override warnings', () => {
		const merged = applyPolicyOverrides(profileConfig('standard'), {});
		expect(merged.warnings).toEqual([]);
	});
});
