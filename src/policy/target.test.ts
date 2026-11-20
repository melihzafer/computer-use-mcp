import {describe, expect, it} from 'vitest';
import {type ActionTier, type PolicyConfig, type PolicyProfile} from '../core/types.js';
import {profileConfig} from './profiles.js';
import {applyPolicyOverrides, type PolicyOverrides} from './schema.js';
import {isActionAllowed, isToolEnabled} from './target.js';

function config(profile: PolicyProfile, overrides: PolicyOverrides = {}): PolicyConfig {
	return applyPolicyOverrides(profileConfig(profile), overrides);
}

describe('isActionAllowed — blockedActions', () => {
	it('\'tool\' blocks every action of the tool', () => {
		const policy = config('standard', {blockedActions: ['open_application']});
		expect(isActionAllowed(policy, 'open_application', 'run', 'write')).toBe(false);
		expect(isActionAllowed(policy, 'open_application', undefined, 'write')).toBe(false);
		expect(isActionAllowed(policy, 'other_tool', undefined, 'write')).toBe(true);
	});

	it('\'tool:action\' blocks only that action', () => {
		const policy = config('standard', {blockedActions: ['computer:type']});
		expect(isActionAllowed(policy, 'computer', 'type', 'write')).toBe(false);
		expect(isActionAllowed(policy, 'computer', 'left_click', 'write')).toBe(true);
	});

	it('matching is case-insensitive on both sides (v1 parity)', () => {
		const policy = config('standard', {blockedActions: ['Computer:Type', 'List_Windows']});
		expect(isActionAllowed(policy, 'COMPUTER', 'TYPE', 'write')).toBe(false);
		expect(isActionAllowed(policy, 'list_windows', undefined, 'read')).toBe(false);
	});

	it('a \'tool:action\' entry does not block an actionless call (v1 parity)', () => {
		const policy = config('standard', {blockedActions: ['computer:type']});
		expect(isActionAllowed(policy, 'computer', undefined, 'write')).toBe(true);
	});

	it('blockedActions deny reads too — they outrank every other gate', () => {
		const policy = config('standard', {blockedActions: ['computer:get_screenshot']});
		expect(isActionAllowed(policy, 'computer', 'get_screenshot', 'read')).toBe(false);
	});
});

describe('isActionAllowed — observe blocks every non-read tier', () => {
	const policy = config('observe');

	it('the full non-read tier table is denied', () => {
		const denied: readonly (readonly [string | undefined, ActionTier])[] = [
			['left_click', 'write'],
			['kill', 'destructive'],
			['scrape', 'network'],
			[undefined, 'shell'],
			['read', 'filesystem'],
			['navigate', 'browser'],
			[undefined, 'registry'],
			['list', 'process'],
			[undefined, 'recording'],
		];
		for (const [action, tier] of denied) {
			expect(isActionAllowed(policy, 'any_tool', action, tier), `${action ?? ''}:${tier}`).toBe(false);
		}
	});

	it('read-tier actions pass', () => {
		expect(isActionAllowed(policy, 'computer', 'get_screenshot', 'read')).toBe(true);
		expect(isActionAllowed(policy, 'ocr', undefined, 'read')).toBe(true);
	});

	it('observe dominates flags raised by hand (defense in depth)', () => {
		const forced = config('observe', {
			enableShell: true, enableFs: true, enableRecording: true, toolsets: ['all'],
		});
		expect(isActionAllowed(forced, 'run_powershell', undefined, 'shell')).toBe(false);
		expect(isActionAllowed(forced, 'record_start', undefined, 'recording')).toBe(false);
		// Documented V2 divergence: v1 read-only allowed file_system:read;
		// V2 observe blocks the whole filesystem domain (the domain tier wins).
		expect(isActionAllowed(forced, 'file_system', 'read', 'filesystem')).toBe(false);
	});

	it('browser_eval stays denied under observe even with its flag set', () => {
		const forced = config('observe', {enableBrowserEval: true});
		expect(isActionAllowed(forced, 'browser_eval', undefined, 'browser')).toBe(false);
	});
});

describe('isActionAllowed — tier gates per profile', () => {
	it('read/write/destructive pass in every non-observe profile', () => {
		for (const profile of ['standard', 'power', 'unrestricted'] as const) {
			const policy = config(profile);
			expect(isActionAllowed(policy, 'x', 'a', 'read'), profile).toBe(true);
			expect(isActionAllowed(policy, 'x', 'a', 'write'), profile).toBe(true);
			// Destructive consent is confirmMode/M6's job, not a surface matter.
			expect(isActionAllowed(policy, 'x', 'a', 'destructive'), profile).toBe(true);
		}
	});

	it('network egress: standard no; power and unrestricted yes', () => {
		expect(isActionAllowed(config('standard'), 'web_scrape', undefined, 'network')).toBe(false);
		expect(isActionAllowed(config('power'), 'web_scrape', undefined, 'network')).toBe(true);
		expect(isActionAllowed(config('unrestricted'), 'web_scrape', undefined, 'network')).toBe(true);
	});

	it('shell tier needs enableShell in every non-observe profile', () => {
		expect(isActionAllowed(config('standard'), 'run_powershell', undefined, 'shell')).toBe(false);
		expect(isActionAllowed(config('unrestricted'), 'run_powershell', undefined, 'shell')).toBe(false);
		expect(isActionAllowed(config('unrestricted', {enableShell: true}), 'run_powershell', undefined, 'shell')).toBe(true);
	});

	it('filesystem tier needs enableFs', () => {
		expect(isActionAllowed(config('unrestricted'), 'file_system', 'write', 'filesystem')).toBe(false);
		expect(isActionAllowed(config('unrestricted', {enableFs: true}), 'file_system', 'write', 'filesystem')).toBe(true);
	});

	it('recording tier needs enableRecording (v1 listed record_* but gated calls)', () => {
		expect(isActionAllowed(config('unrestricted'), 'record_start', undefined, 'recording')).toBe(false);
		expect(isActionAllowed(config('unrestricted', {enableRecording: true}), 'record_start', undefined, 'recording')).toBe(true);
	});

	it('registry and process tiers pass outside observe — toolset gating is registration-level', () => {
		expect(isActionAllowed(config('standard'), 'registry_read', undefined, 'registry')).toBe(true);
		expect(isActionAllowed(config('standard'), 'manage_process', 'list', 'process')).toBe(true);
	});

	it('browser CDP control is unrestricted-only; standard/power keep browser reads', () => {
		expect(isActionAllowed(config('standard'), 'browser_click', undefined, 'browser')).toBe(false);
		expect(isActionAllowed(config('power'), 'browser_navigate', undefined, 'browser')).toBe(false);
		expect(isActionAllowed(config('unrestricted'), 'browser_click', undefined, 'browser')).toBe(true);
		expect(isActionAllowed(config('power'), 'browser_snapshot', undefined, 'read')).toBe(true);
	});

	it('browser_eval needs its explicit flag AND a permissive profile (v1 hard gate)', () => {
		// Unrestricted without the flag: denied (v1 parity).
		expect(isActionAllowed(config('unrestricted'), 'browser_eval', undefined, 'browser')).toBe(false);
		// Unrestricted with the flag: allowed.
		expect(isActionAllowed(config('unrestricted', {enableBrowserEval: true}), 'browser_eval', undefined, 'browser')).toBe(true);
		// The flag alone is not enough in standard/power.
		expect(isActionAllowed(config('standard', {enableBrowserEval: true}), 'browser_eval', undefined, 'browser')).toBe(false);
		expect(isActionAllowed(config('power', {enableBrowserEval: true}), 'browser_eval', undefined, 'browser')).toBe(false);
	});

	it('an unknown tier fails closed (catalog drift / bad cast)', () => {
		expect(isActionAllowed(config('unrestricted'), 'x', 'y', 'junk' as ActionTier)).toBe(false);
	});
});

describe('isToolEnabled', () => {
	it('membership follows policy.toolsets', () => {
		const policy = config('standard', {toolsets: ['core', 'web']});
		expect(isToolEnabled(policy, 'computer', 'core')).toBe(true);
		expect(isToolEnabled(policy, 'web_scrape', 'web')).toBe(true);
		expect(isToolEnabled(policy, 'ocr', 'perception')).toBe(false);
	});

	it('\'all\' is a wildcard for every toolset', () => {
		const policy = config('unrestricted');
		expect(isToolEnabled(policy, 'ocr', 'perception')).toBe(true);
		expect(isToolEnabled(policy, 'registry_read', 'registry')).toBe(true);
	});

	it('flag-gated tools stay absent until their flag is set (plan exit criterion)', () => {
		const policy = config('standard', {toolsets: ['shell', 'fs', 'browser']});
		expect(isToolEnabled(policy, 'run_powershell', 'shell')).toBe(false);
		expect(isToolEnabled(policy, 'file_system', 'fs')).toBe(false);
		expect(isToolEnabled(policy, 'browser_eval', 'browser')).toBe(false);
		// Non-eval browser tools are listed; the tier gate denies their calls.
		expect(isToolEnabled(policy, 'browser_click', 'browser')).toBe(true);

		const on = config('standard', {
			toolsets: ['shell', 'fs', 'browser'], enableShell: true, enableFs: true, enableBrowserEval: true,
		});
		expect(isToolEnabled(on, 'run_powershell', 'shell')).toBe(true);
		expect(isToolEnabled(on, 'file_system', 'fs')).toBe(true);
		expect(isToolEnabled(on, 'browser_eval', 'browser')).toBe(true);
	});

	it('record_* are NOT registration-gated (v1 parity: listed, call-gated)', () => {
		const policy = config('standard', {toolsets: ['workflow']});
		expect(isToolEnabled(policy, 'record_start', 'workflow')).toBe(true);
		expect(isToolEnabled(policy, 'record_stop', 'workflow')).toBe(true);
		expect(isActionAllowed(policy, 'record_start', undefined, 'recording')).toBe(false);
	});

	it('observe cannot widen registration beyond core+perception even with toolsets: all (defense in depth)', () => {
		const policy = config('observe', {toolsets: ['all']});
		expect(isToolEnabled(policy, 'computer', 'core')).toBe(true);
		expect(isToolEnabled(policy, 'ocr', 'perception')).toBe(true);
		expect(isToolEnabled(policy, 'run_powershell', 'shell')).toBe(false);
		expect(isToolEnabled(policy, 'web_scrape', 'web')).toBe(false);
		expect(isToolEnabled(policy, 'browser_snapshot', 'browser')).toBe(false);
	});

	it('the flag gates match tool names case-insensitively', () => {
		const policy = config('standard', {toolsets: ['shell'], enableShell: true});
		expect(isToolEnabled(policy, 'RUN_POWERSHELL', 'shell')).toBe(true);
	});
});
