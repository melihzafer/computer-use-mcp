/**
 * Live wire-contract test against the REAL native sidecar (native/win-sidecar/sidecar.exe).
 *
 * The mocked unit tests in sidecarClient.test.ts can only prove the client
 * agrees with itself; every wire-shape bug found so far (snapshot hwnd under
 * `root`, `bounds:null`, window `hwnd`/`exe`, `key`+`action`, `dx`/`dy`,
 * `modifiers`+`key`) was invisible there. This file drives the typed client
 * through the actual binary, READ-ONLY: it enumerates and inspects but never
 * clicks, types, focuses, closes or moves anything, and the hotkey round trip
 * is released immediately.
 *
 * Skipped off Windows or when the sidecar has not been built
 * (`npm run build:sidecar`).
 */
import {existsSync} from 'node:fs';
import {resolve} from 'node:path';
import {
	afterAll, describe, expect, it,
} from 'vitest';
import {SIDECAR_PATH_ENV_VAR, SidecarClient} from './sidecarClient.js';

const sidecarPath = resolve(process.cwd(), 'native/win-sidecar/sidecar.exe');
const available = process.platform === 'win32' && existsSync(sidecarPath);

describe.skipIf(!available)('real sidecar contract (read-only)', () => {
	const client = new SidecarClient({env: {[SIDECAR_PATH_ENV_VAR]: sidecarPath}});

	afterAll(async () => {
		await client.kill();
	});

	it('answers ping', async () => {
		await expect(client.ping()).resolves.toBeUndefined();
	}, 30_000);

	it('windows.list maps the native {hwnd,title,pid,exe} records', async () => {
		const windows = await client.listWindows();
		expect(windows.length).toBeGreaterThan(0);
		for (const window of windows) {
			expect(Number.isInteger(window.id)).toBe(true);
			expect(typeof window.title).toBe('string');
			if (window.exe !== undefined) {
				expect(window.process).toBe(window.exe.split(/[\\/]/u).at(-1));
			}
		}
	}, 30_000);

	it('uia.snapshot of a real window reports root.hwnd and tolerates null bounds/runtimeId', async () => {
		const [target] = await client.listWindows();
		expect(target).toBeDefined();
		const snapshot = await client.uiaSnapshot({hwnd: target!.id, maxElements: 200});
		expect(snapshot.hwnd).toBe(target!.id);
		expect(snapshot.elements.length).toBeGreaterThan(0);
		for (const element of snapshot.elements) {
			expect(element.runtimeId === null || element.runtimeId.length > 0).toBe(true);
			expect(element.bounds === null || element.bounds.width >= 0).toBe(true);
		}
	}, 30_000);

	it('uia.snapshot accepts a name-substring query (string shorthand) without UIA_ERROR', async () => {
		const [target] = await client.listWindows();
		// Previously the whole snapshot failed with InvalidOperationException
		// as soon as a filter forced every element's properties to be read.
		const snapshot = await client.uiaSnapshot({hwnd: target!.id, maxElements: 50, query: 'e'});
		expect(Array.isArray(snapshot.elements)).toBe(true);
		for (const element of snapshot.elements) {
			expect(element.name.toLowerCase()).toContain('e');
		}
	}, 30_000);

	it('uia.waitFor answers found:false (not UIA_TIMEOUT) inside a scoped window', async () => {
		const [target] = await client.listWindows();
		const started = Date.now();
		const result = await client.uiaWaitFor({nameContains: 'zz-no-such-element-qq-0xC0FFEE'}, 700, {hwnd: target!.id});
		expect(result).toEqual({found: false, matchName: null, hwnd: null});
		expect(Date.now() - started).toBeLessThan(20_000);
	}, 30_000);

	it('uia.waitFor without an hwnd is scoped to the foreground window and answers found:false', async () => {
		const result = await client.uiaWaitFor({nameContains: 'zz-no-such-element-qq-0xC0FFEE'}, 700);
		expect(result.found).toBe(false);
	}, 30_000);

	it('uia.focused returns an element or null, never a protocol error', async () => {
		const focused = await client.uiaFocused();
		expect(focused.element === null || typeof focused.element.hwnd === 'number').toBe(true);
	}, 30_000);

	it('hotkey.register accepts the {modifiers,key} wire shape and unregisters cleanly', async () => {
		const registration = await client.registerHotkey('ctrl+alt+shift+f12');
		expect(Number.isInteger(registration.id)).toBe(true);
		await client.unregisterHotkey(registration.id);
	}, 30_000);
});
