/**
 * Unit tests for the act tool (M5b).
 *
 * Everything runs against a fake sidecar client — no child process, no
 * GUI, no real timers. The pins cover the full action ladder: pattern
 * success with the right UIA pattern per action, the PATTERN_UNAVAILABLE
 * fallback (coordinate click, or focus + Enter/Space without bounds),
 * the strict set_value readback contract (mismatch and unreadable both
 * fail), the stale-ref contract (unknown snapshot, vanished element,
 * missing store — all STALE_REF with the suggestedNext), action→sidecar
 * call mapping, verification failures (focus landing elsewhere, click
 * without bounds), the sidecar-only failure mapping, and the
 * registration seam.
 */
import {describe, expect, it} from 'vitest';
import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {
	SidecarError,
	type SidecarUiaElement,
	type SidecarUiaFocusedResult,
	type SidecarUiaGetPropertyResult,
	type SidecarUiaInvokeResult,
	type SidecarUiaPattern,
	type SidecarUiaPropertyName,
	type SidecarUiaSetValueResult,
	type SidecarUiaSnapshotOptions,
	type SidecarUiaSnapshotResult,
} from '../platform/win/sidecarClient.js';
import type {MouseButton} from '../platform/backend.js';
import {isToolError} from '../core/errors.js';
import {SnapshotStore} from '../perception/registry.js';
import {runSnapshot} from './snapshot.js';
import {
	registerAct, runAct, type ActSidecarClient, type ActToolInput, type ActToolResult,
} from './act.js';

// ─── Fixtures ─────────────────────────────────────────────────────────────────

/** Sidecar-shaped element row; overrides may carry extra fields (value, isPassword). */
function uia(overrides: Record<string, unknown> = {}): SidecarUiaElement {
	const base = {
		runtimeId: [42, 1],
		name: 'Untitled',
		controlType: 'ControlType.Button',
		localizedControlType: 'button',
		automationId: '',
		bounds: {
			x: 0, y: 0, width: 80, height: 30,
		},
		enabled: true,
		hwnd: 4242,
	};
	return {...base, ...overrides} as SidecarUiaElement;
}

const save = uia({
	runtimeId: [42, 10], automationId: 'btnSave', name: 'Save', bounds: {
		x: 10, y: 10, width: 80, height: 30,
	},
});

/** Bounds center of the fixture above: (10 + 40, 10 + 15) = (50, 25). */
const SAVE_CENTER = {x: 50, y: 25};

type FakeConfig = {
	elements?: SidecarUiaElement[];
	snapshotFailure?: Error;
	invoke?: (runtimeId: readonly number[], pattern: SidecarUiaPattern) => Promise<SidecarUiaInvokeResult>;
	/** What uia.focus reports as the focused runtimeId; defaults to the requested one. */
	focusResult?: number[];
	/** What uia.focused returns; defaults to the first configured element. */
	focused?: SidecarUiaElement;
	/** What uia.getProperty('value') returns; defaults to the last set value. */
	propertyValue?: string | null;
};

/** Fake sidecar client with the full act surface; reads `config` at call time. */
function makeFakeSidecar(config: FakeConfig = {}) {
	const calls: {method: string; args: unknown[]}[] = [];
	let lastSetValue: string | undefined;
	const client = {
		async uiaSnapshot(options: SidecarUiaSnapshotOptions = {}): Promise<SidecarUiaSnapshotResult> {
			calls.push({method: 'uiaSnapshot', args: [options]});
			if (config.snapshotFailure !== undefined) {
				throw config.snapshotFailure;
			}

			return {elements: config.elements ?? [], hwnd: 4242, truncated: false};
		},
		async uiaInvoke(runtimeId: readonly number[], pattern: SidecarUiaPattern): Promise<SidecarUiaInvokeResult> {
			calls.push({method: 'uiaInvoke', args: [[...runtimeId], pattern]});
			if (config.invoke !== undefined) {
				return config.invoke(runtimeId, pattern);
			}

			// act hiçbir zaman ExpandCollapse kullanmaz; yankı daraltılmış birleşime uyar.
			return {invoked: true, pattern: pattern === 'ExpandCollapse' ? 'Invoke' : pattern};
		},
		async uiaSetValue(runtimeId: readonly number[], value: string): Promise<SidecarUiaSetValueResult> {
			calls.push({method: 'uiaSetValue', args: [[...runtimeId], value]});
			lastSetValue = value;
			return {value};
		},
		async uiaGetProperty(runtimeId: readonly number[], property: SidecarUiaPropertyName): Promise<SidecarUiaGetPropertyResult> {
			calls.push({method: 'uiaGetProperty', args: [[...runtimeId], property]});
			if (property !== 'value') {
				throw new Error(`fake: property ${property} not implemented`);
			}

			if (config.propertyValue !== undefined) {
				return {property: 'value', value: config.propertyValue};
			}

			return {property: 'value', value: lastSetValue ?? ''};
		},
		async uiaFocus(runtimeId: readonly number[]): Promise<{runtimeId: number[]}> {
			calls.push({method: 'uiaFocus', args: [[...runtimeId]]});
			return {runtimeId: config.focusResult !== undefined ? [...config.focusResult] : [...runtimeId]};
		},
		async uiaFocused(): Promise<SidecarUiaFocusedResult> {
			calls.push({method: 'uiaFocused', args: []});
			return {element: config.focused ?? (config.elements ?? [])[0] ?? save};
		},
		async move(x: number, y: number): Promise<void> {
			calls.push({method: 'move', args: [x, y]});
		},
		async click(button?: MouseButton): Promise<void> {
			calls.push({method: 'click', args: [button ?? 'left']});
		},
		async typeText(text: string): Promise<void> {
			calls.push({method: 'typeText', args: [text]});
		},
		async pressKey(keys: readonly string[]): Promise<void> {
			calls.push({method: 'pressKey', args: [[...keys]]});
		},
	};
	return {client: client as unknown as ActSidecarClient, calls, config};
}

/** Take one snapshot through the same fake (the realistic loop), then return the harness. */
async function setupAct(elements: readonly SidecarUiaElement[], config: FakeConfig = {}) {
	const sidecar = makeFakeSidecar({...config, elements: [...elements]});
	const store = new SnapshotStore();
	const snapshot = await runSnapshot({}, {client: sidecar.client, store});
	const deps = {client: sidecar.client, store};
	return {
		...sidecar, store, snapshot, deps,
	};
}

/** The calls of one method after the setup snapshot, as a shallow array copy. */
function callsFor(calls: readonly {method: string; args: unknown[]}[], method: string): {method: string; args: unknown[]}[] {
	return calls.filter((call) => call.method === method);
}

/** Await a rejection and pin it as a well-formed ToolError matching `match`. */
async function expectToolError(promise: Promise<unknown>, match: Record<string, unknown>): Promise<void> {
	try {
		await promise;
	} catch (error) {
		expect(isToolError(error)).toBe(true);
		expect(error).toMatchObject(match);
		return;
	}

	expect.unreachable('expected the call to throw a ToolError');
}

/** A server that records registerTool calls instead of serving them. */
function makeFakeServer(): {server: McpServer; tools: {name: string; description: string; handler: (args: unknown) => Promise<unknown>}[]} {
	const tools: {name: string; description: string; handler: (args: unknown) => Promise<unknown>}[] = [];
	const server = {
		registerTool(name: string, config: {description: string}, handler: (args: unknown) => Promise<unknown>) {
			tools.push({name, description: config.description, handler});
		},
	};
	return {server: server as unknown as McpServer, tools};
}

// ─── Pattern success and action mapping ───────────────────────────────────────

describe('runAct pattern success', () => {
	it('drives invoke through the UIA pattern and reports the re-match rung', async () => {
		const {client, store, snapshot, calls} = await setupAct([save]);

		const result = await runAct({ref: 'e1', action: 'invoke'}, {client, store});

		expect(result.structuredContent).toEqual({
			ok: true,
			action: 'invoke',
			ref: 'e1',
			snapshot_id: snapshot.structuredContent.snapshot_id,
			matched_by: 'runtimeId',
		});

		// Desen çağrısı KAYITLI runtimeId ile gider; koordinat tıklaması yok.
		expect(callsFor(calls, 'uiaInvoke')).toEqual([{method: 'uiaInvoke', args: [[42, 10], 'Invoke']}]);
		expect(callsFor(calls, 'move')).toEqual([]);
		expect(callsFor(calls, 'click')).toEqual([]);
	});

	it('maps select and toggle to their UIA patterns', async () => {
		for (const [action, pattern] of [['select', 'Select'], ['toggle', 'Toggle']] as const) {
			// eslint-disable-next-line no-await-in-loop
			const {client, store, calls} = await setupAct([save]);
			// eslint-disable-next-line no-await-in-loop
			await runAct({ref: 'e1', action}, {client, store});
			expect(callsFor(calls, 'uiaInvoke')).toEqual([{method: 'uiaInvoke', args: [[42, 10], pattern]}]);
		}
	});

	it('re-enumerates with the recorded control-type filter', async () => {
		const {client, calls} = await setupAct([save]);
		const store2 = new SnapshotStore();
		// Filtreli bir snapshot: act yeniden sayarken aynı filtreyi göndermeli.
		await runSnapshot({control_types: ['Button']}, {client, store: store2});
		await runAct({ref: 'e1', action: 'invoke'}, {client, store: store2});

		const snapshots = callsFor(calls, 'uiaSnapshot');
		expect(snapshots[snapshots.length - 1]?.args[0]).toMatchObject({controlTypes: ['Button']});
	});

	it('set_value writes and verifies through a value readback', async () => {
		const {client, store, calls} = await setupAct([save]);

		const result = await runAct({ref: 'e1', action: 'set_value', value: 'hello'}, {client, store});

		expect(result.structuredContent).toEqual({
			ok: true,
			action: 'set_value',
			ref: 'e1',
			snapshot_id: expect.any(String),
			matched_by: 'runtimeId',
			value: 'hello',
		});
		expect(callsFor(calls, 'uiaSetValue')).toEqual([{method: 'uiaSetValue', args: [[42, 10], 'hello']}]);
		expect(callsFor(calls, 'uiaGetProperty')).toEqual([{method: 'uiaGetProperty', args: [[42, 10], 'value']}]);
	});

	it('focus drives uiaFocus and click drives move+click at the bounds center', async () => {
		const focused = await setupAct([save]);
		await runAct({ref: 'e1', action: 'focus'}, {client: focused.client, store: focused.store});
		expect(callsFor(focused.calls, 'uiaFocus')).toEqual([{method: 'uiaFocus', args: [[42, 10]]}]);

		const clicked = await setupAct([save]);
		const clickResult = await runAct({ref: 'e1', action: 'click'}, {client: clicked.client, store: clicked.store});
		expect(clickResult.structuredContent.action).toBe('click');
		expect(callsFor(clicked.calls, 'move')).toEqual([{method: 'move', args: [SAVE_CENTER.x, SAVE_CENTER.y]}]);
		expect(callsFor(clicked.calls, 'click')).toHaveLength(1);
		expect(callsFor(clicked.calls, 'uiaInvoke')).toEqual([]);
	});

	it('type focuses the element first, then types into it', async () => {
		const {client, store, calls} = await setupAct([save]);

		const result = await runAct({ref: 'e1', action: 'type', value: 'hi there'}, {client, store});

		expect(result.structuredContent).toMatchObject({ok: true, action: 'type', value: 'hi there'});
		expect('fallback' in result.structuredContent).toBe(false);
		expect(callsFor(calls, 'uiaFocus')).toEqual([{method: 'uiaFocus', args: [[42, 10]]}]);
		expect(callsFor(calls, 'typeText')).toEqual([{method: 'typeText', args: ['hi there']}]);
	});
});

// ─── Pattern-unavailable fallback ─────────────────────────────────────────────

describe('runAct pattern-unavailable fallback', () => {
	it('falls back to a coordinate click at the bounds center and preserves the attempt', async () => {
		const {client, store, calls} = await setupAct([save], {
			async invoke() {
				throw new SidecarError('remote', 'PATTERN_UNAVAILABLE', 'the element does not support the requested pattern');
			},
		});

		const result = await runAct({ref: 'e1', action: 'invoke'}, {client, store});

		expect(result.structuredContent).toMatchObject({
			ok: true,
			action: 'invoke',
			matched_by: 'runtimeId',
			fallback: {
				reason: expect.stringContaining('PATTERN_UNAVAILABLE'),
				method: 'click',
				detail: `clicked the element bounds center (${SAVE_CENTER.x}, ${SAVE_CENTER.y})`,
			},
		});
		expect(callsFor(calls, 'uiaInvoke')).toHaveLength(1);
		expect(callsFor(calls, 'move')).toEqual([{method: 'move', args: [SAVE_CENTER.x, SAVE_CENTER.y]}]);
		expect(callsFor(calls, 'click')).toHaveLength(1);
		expect(callsFor(calls, 'pressKey')).toEqual([]);
	});

	it('falls back to focus + Enter/Space when the element has no on-screen bounds', async () => {
		const boundsless = uia({
			runtimeId: [42, 10], automationId: 'btnSave', name: 'Save', bounds: {
				x: 0, y: 0, width: 0, height: 0,
			},
		});
		const invoke = async () => {
			throw new SidecarError('remote', 'PATTERN_UNAVAILABLE', 'the element does not support the requested pattern');
		};

		const invoked = await setupAct([boundsless], {invoke});
		const invokeResult = await runAct({ref: 'e1', action: 'invoke'}, {client: invoked.client, store: invoked.store});
		expect(invokeResult.structuredContent).toMatchObject({
			fallback: {method: 'focus_key', detail: 'focused the element and pressed enter'},
		});
		expect(callsFor(invoked.calls, 'pressKey')).toEqual([{method: 'pressKey', args: [['enter']]}]);
		expect(callsFor(invoked.calls, 'click')).toEqual([]);

		const toggled = await setupAct([boundsless], {invoke});
		const toggleResult = await runAct({ref: 'e1', action: 'toggle'}, {client: toggled.client, store: toggled.store});
		expect(toggleResult.structuredContent).toMatchObject({fallback: {method: 'focus_key'}});
		expect(callsFor(toggled.calls, 'pressKey')).toEqual([{method: 'pressKey', args: [['space']]}]);
	});

	it('falls back to click-and-verify when direct focus does not land for typing', async () => {
		const {client, store, calls} = await setupAct([save], {
			focusResult: [99, 9],
			focused: save,
		});

		const result = await runAct({ref: 'e1', action: 'type', value: 'hi'}, {client, store});

		expect(result.structuredContent).toMatchObject({
			ok: true,
			action: 'type',
			value: 'hi',
			fallback: {method: 'click', detail: expect.stringContaining('verified focus')},
		});
		// Odak doğrulandıktan SONRA yazılır: yanlış elemana yazma riski yok.
		expect(callsFor(calls, 'uiaFocused')).toHaveLength(1);
		expect(callsFor(calls, 'typeText')).toEqual([{method: 'typeText', args: ['hi']}]);
	});
});

// ─── set_value readback contract ─────────────────────────────────────────────

describe('runAct set_value readback contract', () => {
	it('fails when the readback differs from the requested value', async () => {
		const {client, store} = await setupAct([save], {propertyValue: 'COERCED'});

		await expectToolError(
			runAct({ref: 'e1', action: 'set_value', value: 'hello'}, {client, store}),
			{
				code: 'INVALID_INPUT',
				message: expect.stringContaining('reports "COERCED"'),
				hint: expect.stringContaining('act type'),
			},
		);
	});

	it('fails when the element reports no value after the set', async () => {
		const {client, store} = await setupAct([save], {propertyValue: null});

		await expectToolError(
			runAct({ref: 'e1', action: 'set_value', value: 'hello'}, {client, store}),
			{code: 'INVALID_INPUT', message: expect.stringContaining('no value')},
		);
	});

	it('succeeds when the readback matches exactly', async () => {
		const {client, store} = await setupAct([save], {propertyValue: 'hello'});
		const result = await runAct({ref: 'e1', action: 'set_value', value: 'hello'}, {client, store});
		expect(result.structuredContent).toMatchObject({ok: true, value: 'hello'});
	});
});

// ─── Stale refs ───────────────────────────────────────────────────────────────

describe('runAct stale-ref contract', () => {
	it('fails an unknown snapshot_id fast, without spending an enumeration', async () => {
		const {client, store, calls} = await setupAct([save]);

		await expectToolError(
			runAct({ref: 'e1', action: 'invoke', snapshot_id: 'snap-999'}, {client, store}),
			{
				code: 'STALE_REF',
				message: expect.stringContaining('not in the ref registry'),
				suggestedNext: expect.stringContaining('fresh snapshot'),
			},
		);

		// Kurulum snapshot'ı dışında yeni sayım yapılmaz.
		expect(callsFor(calls, 'uiaSnapshot')).toHaveLength(1);
	});

	it('fails when the element vanished from the live window', async () => {
		const {client, store, config, calls} = await setupAct([save]);
		config.elements = [uia({
			runtimeId: [42, 77], name: 'Other', bounds: {
				x: 0, y: 10, width: 10, height: 10,
			},
		})];

		await expectToolError(
			runAct({ref: 'e1', action: 'invoke'}, {client, store}),
			{
				code: 'STALE_REF',
				message: expect.stringContaining('no longer present'),
				suggestedNext: expect.stringContaining('fresh snapshot'),
			},
		);
		expect(callsFor(calls, 'uiaInvoke')).toEqual([]);
	});

	it('fails when no snapshot has been taken at all', async () => {
		const {client} = await setupAct([save]);
		await expectToolError(
			runAct({ref: 'e1', action: 'invoke'}, {client, store: new SnapshotStore()}),
			{code: 'STALE_REF', message: expect.stringContaining('No snapshot has been taken yet')},
		);
	});

	it('resolves against the LATEST snapshot when snapshot_id is omitted', async () => {
		const first = uia({
			runtimeId: [42, 1], name: 'Old', bounds: {
				x: 0, y: 10, width: 10, height: 10,
			},
		});
		const second = uia({
			runtimeId: [42, 2], name: 'New', bounds: {
				x: 0, y: 50, width: 10, height: 10,
			},
		});
		const {client, store, config, calls} = await setupAct([first]);

		// Pencere değişti; yeni snapshot en son kayıt oldu.
		config.elements = [second];
		await runSnapshot({}, {client, store});

		const result = await runAct({ref: 'e1', action: 'invoke'}, {client, store});
		expect(result.structuredContent).toMatchObject({ok: true, ref: 'e1'});
		// En son kayıttaki e1 artık 'New': desen çağrısı onun runtimeId'siyle gider.
		expect(callsFor(calls, 'uiaInvoke').at(-1)).toEqual({method: 'uiaInvoke', args: [[42, 2], 'Invoke']});
	});
});

// ─── Verification failures ────────────────────────────────────────────────────

describe('runAct verification failures', () => {
	it('fails the focus action when focus lands on another element', async () => {
		const {client, store} = await setupAct([save], {focusResult: [99, 9]});

		await expectToolError(
			runAct({ref: 'e1', action: 'focus'}, {client, store}),
			{code: 'INVALID_INPUT', message: expect.stringContaining('did not land on the requested element')},
		);
	});

	it('skips typing when focus lands elsewhere and the element has no bounds', async () => {
		const boundsless = uia({
			runtimeId: [42, 10], name: 'Save', bounds: {
				x: 0, y: 0, width: 0, height: 0,
			},
		});
		const {client, store, calls} = await setupAct([boundsless], {focusResult: [99, 9]});

		await expectToolError(
			runAct({ref: 'e1', action: 'type', value: 'hi'}, {client, store}),
			{code: 'INVALID_INPUT', message: expect.stringContaining('typing was skipped')},
		);
		expect(callsFor(calls, 'typeText')).toEqual([]);
	});

	it('fails the click action when the element has no on-screen bounds', async () => {
		const boundsless = uia({
			runtimeId: [42, 10], name: 'Save', bounds: {
				x: 0, y: 0, width: 0, height: 0,
			},
		});
		const {client, store} = await setupAct([boundsless]);

		await expectToolError(
			runAct({ref: 'e1', action: 'click'}, {client, store}),
			{code: 'INVALID_INPUT', message: expect.stringContaining('no on-screen bounds')},
		);
	});
});

// ─── Input validation and sidecar failure mapping ─────────────────────────────

describe('runAct input validation', () => {
	it('rejects malformed refs, actions and missing values', async () => {
		const {client, store} = await setupAct([save]);
		await expectToolError(runAct({ref: 'btnSave', action: 'invoke'}, {client, store}), {code: 'INVALID_INPUT'});
		await expectToolError(runAct({ref: 'e1', action: 'expand'} as unknown as ActToolInput, {client, store}), {code: 'INVALID_INPUT'});
		await expectToolError(runAct({ref: 'e1', action: 'set_value'}, {client, store}), {code: 'INVALID_INPUT'});
		await expectToolError(runAct({ref: 'e1', action: 'type'}, {client, store}), {code: 'INVALID_INPUT'});
		await expectToolError(runAct({ref: 'e1', action: 'invoke', snapshot_id: ' '}, {client, store}), {code: 'INVALID_INPUT'});
	});
});

describe('runAct sidecar failure mapping', () => {
	it('maps an enumeration transport failure to BACKEND_UNAVAILABLE', async () => {
		// Kurulum snapshot'ı başarılı; arıça yeniden sayım sırasında düşer
		// (setup sırasında set edilirse setup'un kendisi fırlardı).
		const {client, store, config} = await setupAct([save]);
		config.snapshotFailure = new SidecarError('timeout', 'BACKEND_UNAVAILABLE', 'request timed out');

		await expectToolError(
			runAct({ref: 'e1', action: 'invoke'}, {client, store}),
			{code: 'BACKEND_UNAVAILABLE', message: expect.stringContaining('no PowerShell fallback')},
		);
	});

	it('maps a post-rematch ELEMENT_NOT_FOUND to STALE_REF', async () => {
		const {client, store} = await setupAct([save], {
			async invoke() {
				throw new SidecarError('remote', 'ELEMENT_NOT_FOUND', 'no live element with that runtimeId');
			},
		});

		await expectToolError(
			runAct({ref: 'e1', action: 'invoke'}, {client, store}),
			{
				code: 'STALE_REF',
				message: expect.stringContaining('disappeared from the live window'),
				suggestedNext: expect.stringContaining('fresh snapshot'),
			},
		);
	});
});

// ─── Registration seam ───────────────────────────────────────────────────────

describe('registerAct', () => {
	it('registers the act tool and routes its handler through the injected deps', async () => {
		const {server, tools} = makeFakeServer();
		const {client, store, snapshot} = await setupAct([save]);

		registerAct(server, {client, store});

		expect(tools.map((tool) => tool.name)).toEqual(['act']);
		expect(tools[0]?.description).toContain('STALE_REF');

		const result = await tools[0]?.handler({ref: 'e1', action: 'invoke'}) as ActToolResult;
		expect(result.structuredContent).toMatchObject({ok: true, ref: 'e1', snapshot_id: snapshot.structuredContent.snapshot_id});
	});
});
