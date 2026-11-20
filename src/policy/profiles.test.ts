import {describe, expect, it} from 'vitest';
import {
	DEFAULT_TOOLSET, type Toolset,
} from '../core/types.js';
import {
	isPolicyProfile, PROFILE_NAMES, PROFILES, profileConfig,
} from './profiles.js';

describe('PROFILES registry', () => {
	it('defines exactly the four profiles, keyed by name', () => {
		expect(PROFILE_NAMES).toEqual(['observe', 'standard', 'power', 'unrestricted']);
		expect(Object.keys(PROFILES).sort()).toEqual([...PROFILE_NAMES].sort());
		for (const name of PROFILE_NAMES) {
			expect(PROFILES[name]?.profile, name).toBe(name);
			expect(PROFILES[name]?.toolsets.length, name).toBeGreaterThan(0);
			expect(PROFILES[name]?.description.length, name).toBeGreaterThan(0);
		}
	});

	it('isPolicyProfile guards untyped values', () => {
		for (const name of PROFILE_NAMES) {
			expect(isPolicyProfile(name), name).toBe(true);
		}

		for (const junk of ['turbo', '', undefined, 1, null, {}]) {
			expect(isPolicyProfile(junk), JSON.stringify(junk)).toBe(false);
		}
	});
});

describe('profileConfig', () => {
	it('observe: read-only surface — core+perception, every gate off, deny confirmations', () => {
		expect(profileConfig('observe')).toEqual({
			profile: 'observe',
			toolsets: ['core', 'perception'],
			allowedApps: [],
			blockedActions: [],
			enableShell: false,
			enableFs: false,
			enableBrowserEval: false,
			enableRecording: false,
			auditMode: 'best-effort',
			allowLocalUrls: false,
			allowPrivateHosts: false,
			confirmMode: 'deny',
			warnings: [],
		});
	});

	it('standard: the default core surface, elicit confirmations, no egress', () => {
		const config = profileConfig('standard');
		expect(config.profile).toBe('standard');
		expect(config.toolsets).toEqual([DEFAULT_TOOLSET]);
		expect(config.confirmMode).toBe('elicit');
		expect([config.enableShell, config.enableFs, config.enableBrowserEval, config.enableRecording])
			.toEqual([false, false, false, false]);
		expect(config.allowLocalUrls).toBe(false);
		expect(config.allowPrivateHosts).toBe(false);
	});

	it('power: standard plus web + browser toolsets (reads), confirm-free, gates still off', () => {
		const config = profileConfig('power');
		expect(config.toolsets).toEqual([DEFAULT_TOOLSET, 'web', 'browser']);
		expect(config.confirmMode).toBe('allow');
		// "still no shell/fs/recording unless enabled" (task spec).
		expect([config.enableShell, config.enableFs, config.enableRecording]).toEqual([false, false, false]);
	});

	it('unrestricted: v1 behaviour — every toolset, no confirmations, flags still off', () => {
		const config = profileConfig('unrestricted');
		expect(config.toolsets).toEqual(['all']);
		expect(config.confirmMode).toBe('allow');
		// "all toolsets available SUBJECT TO the explicit enable flags".
		expect([config.enableShell, config.enableFs, config.enableBrowserEval, config.enableRecording])
			.toEqual([false, false, false, false]);
	});

	it('builds a fresh object on every call — callers cannot poison each other', () => {
		const a = profileConfig('observe');
		const b = profileConfig('observe');
		expect(a).not.toBe(b);
		expect(a.toolsets).not.toBe(b.toolsets);
		expect(a.toolsets).not.toBe(PROFILES.observe?.toolsets);

		// The arrays are fresh at runtime; the readonly type just guards consumers.
		(a.toolsets as Toolset[]).push('shell');
		expect(profileConfig('observe').toolsets).toEqual(['core', 'perception']);
	});

	it('fails closed on an unrecognised profile name (reachable only via a bad cast)', () => {
		// Conservative choice, documented in profiles.ts: unknown → observe,
		// never the more permissive standard surface.
		expect(profileConfig('turbo' as never).profile).toBe('observe');
	});
});
