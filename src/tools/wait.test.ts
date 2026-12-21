/**
 * Unit tests for the wait tool (M5b).
 *
 * Everything runs against a fake sidecar client with an injectable clock —
 * no child process, no GUI, no real timers. The pins cover: the ref
 * condition (poll until the registry re-match succeeds; found carries the
 * snapshot_id, deadline carries a hint), the name condition through the
 * sidecar's server-side waitFor, the value condition through polled
 * value scanning, the immediate not-found fast paths (no snapshot yet, a
 * ref never minted), the "backend failure is not not-found" separation
 * (BACKEND_UNAVAILABLE), INVALID_INPUT for malformed combinations, and
 * the registration seam.
 */
import {describe, expect, it} from 'vitest';
import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {
	SidecarError,
	type SidecarUiaElement,
	type SidecarUiaQuery,
	type SidecarUiaSnapshotOptions,
	type SidecarUiaSnapshotResult,
	type SidecarUiaWaitForResult,
} from '../platform/win/sidecarClient.js';
import {isToolError} from '../core/errors.js';
import {SnapshotStore} from '../perception/registry.js';
import {runSnapshot} from './snapshot.js';
import type {DeadlineClock} from './waitfor.helpers.js';
import {
	registerWait, runWait, type WaitSidecarClient, type WaitToolInput, type WaitToolResult,
} from './wait.js';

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

type FakeConfig = {
	elements?: SidecarUiaElement[];
	/** Per-call element sequence (sticky on the last entry); wins over `elements` when set. */
	snapshotPlan?: SidecarUiaElement[][];
	snapshotFailure?: Error;
	waitFor?: (query: string | SidecarUiaQuery, timeoutMs: number) => Promise<SidecarUiaWaitForResult>;
	/** Foreground-first window list; `null` removes listWindows from the fake entirely (older clients). */
	windows?: {id: number; title: string}[] | null;
	windowsFailure?: Error;
};

/** Fake sidecar client: records calls, reads `config` at call time so tests can mutate it. */
function makeFakeSidecar(config: FakeConfig = {}) {
	const calls: {method: string; args: unknown[]}[] = [];
	let planIndex = 0;
	const client = {
		async uiaSnapshot(options: SidecarUiaSnapshotOptions = {}): Promise<SidecarUiaSnapshotResult> {
			calls.push({method: 'uiaSnapshot', args: [options]});
			if (config.snapshotFailure !== undefined) {
				throw config.snapshotFailure;
			}

			const plan = config.snapshotPlan;
			if (plan !== undefined) {
				const elements = plan[Math.min(planIndex, plan.length - 1)] ?? [];
				planIndex += 1;
				return {elements, hwnd: 4242, truncated: false};
			}

			return {elements: config.elements ?? [], hwnd: 4242, truncated: false};
		},
		async uiaWaitFor(query: string | SidecarUiaQuery, timeoutMs: number, options?: {hwnd?: number}): Promise<SidecarUiaWaitForResult> {
			calls.push({method: 'uiaWaitFor', args: options === undefined ? [query, timeoutMs] : [query, timeoutMs, options]});
			if (config.waitFor !== undefined) {
				return config.waitFor(query, timeoutMs);
			}

			return {found: false, matchName: null, hwnd: null};
		},
		async listWindows(): Promise<{id: number; title: string}[]> {
			calls.push({method: 'listWindows', args: []});
			if (config.windowsFailure !== undefined) {
				throw config.windowsFailure;
			}

			return config.windows ?? [{id: 4242, title: 'Untitled - Notepad'}, {id: 505, title: 'Terminal'}];
		},
	};
	if (config.windows === null) {
		delete (client as {listWindows?: unknown}).listWindows;
	}

	return {client: client as unknown as WaitSidecarClient, calls, config};
}

/** Deterministic clock: sleeps advance `now` by the requested amount, instantly. */
function makeFakeClock(startMs = 0) {
	let now = startMs;
	const sleeps: number[] = [];
	const clock: DeadlineClock = {
		now: () => now,
		async sleep(ms: number) {
			sleeps.push(ms);
			now += ms;
		},
	};
	return {clock, sleeps};
}

/** Take one snapshot through the same fake (the realistic loop), then return the harness. */
async function setupWait(elements: readonly SidecarUiaElement[], config: FakeConfig = {}) {
	const sidecar = makeFakeSidecar({...config, elements: [...elements]});
	const store = new SnapshotStore();
	const snapshot = await runSnapshot({}, {client: sidecar.client, store});
	return {...sidecar, store, snapshotId: snapshot.structuredContent.snapshot_id};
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

// ─── The ref condition (exists) ───────────────────────────────────────────────

describe('runWait ref condition (exists)', () => {
	it('polls until the registry re-match succeeds and reports the snapshot_id', async () => {
		const {client, store, config, calls, snapshotId} = await setupWait([save]);
		const {clock, sleeps} = makeFakeClock();
		const snapshotCallsBefore = callsFor(calls, 'uiaSnapshot').length;

		// İlk yoklama boş pencere, ikincisi elemanı geri getirir.
		config.snapshotPlan = [[], [save]];
		const result = await runWait({ref: 'e1', timeout_ms: 5_000}, {client, store, clock});

		expect(result.structuredContent).toEqual({found: true, snapshot_id: snapshotId});
		// Kurulum snapshot'ı dışında tam 2 sayım: bir kaçırma, bir bulma.
		expect(callsFor(calls, 'uiaSnapshot')).toHaveLength(snapshotCallsBefore + 2);
		expect(sleeps).toEqual([500]);
		expect(callsFor(calls, 'uiaWaitFor')).toEqual([]);
	});

	it('returns found:false with a hint when the deadline passes first', async () => {
		const {client, store, config} = await setupWait([save]);
		const {clock, sleeps} = makeFakeClock();

		// Eleman hiç geri gelmez (plan son elemanda yapışkan).
		config.snapshotPlan = [[]];
		const result = await runWait({ref: 'e1', timeout_ms: 500}, {client, store, clock});

		expect(result.structuredContent).toEqual({
			found: false,
			hint: expect.stringContaining('did not re-match any live element'),
		});
		expect(result.structuredContent.snapshot_id).toBeUndefined();
		expect(sleeps).toEqual([500]);
	});

	it('answers not-found immediately when the ref was never minted', async () => {
		const {client, store, calls} = await setupWait([save]);

		const result = await runWait({ref: 'e99', timeout_ms: 5_000}, {client, store, clock: makeFakeClock().clock});

		expect(result.structuredContent).toEqual({
			found: false,
			hint: expect.stringContaining('not part of snapshot'),
		});
		// Hiç yoklama yapılmaz: ref kimliği kayıtta yok, beklemek anlamsız.
		expect(callsFor(calls, 'uiaSnapshot')).toHaveLength(1);
	});

	it('answers not-found immediately when no snapshot has been taken yet', async () => {
		const {client, calls} = await setupWait([save]);

		const result = await runWait({ref: 'e1', timeout_ms: 5_000}, {client, store: new SnapshotStore(), clock: makeFakeClock().clock});

		expect(result.structuredContent).toEqual({
			found: false,
			hint: expect.stringContaining('No snapshot has been taken yet'),
		});
		// Kurulum snapshot'ı dışında hiç yoklama yapılmaz.
		expect(callsFor(calls, 'uiaSnapshot')).toHaveLength(1);
	});

	it('treats a vanished element as not-found, never as an error', async () => {
		const {client, store, config} = await setupWait([save]);
		const {clock} = makeFakeClock();
		config.snapshotPlan = [[]];

		const result = await runWait({ref: 'e1', condition: 'exists', timeout_ms: 300}, {client, store, clock});
		expect(result.structuredContent.found).toBe(false);
	});
});

// ─── The name condition ──────────────────────────────────────────────────────

describe('runWait name condition', () => {
	it('waits server-side via uiaWaitFor and reports the match (also the default without a ref)', async () => {
		const {client, store, calls} = await setupWait([save], {
			waitFor: async () => ({found: true, matchName: 'Save dialog', hwnd: 4242}),
		});

		// condition verilmedi: yalnızca value → 'name' varsayılanı.
		const result = await runWait({value: 'Save', timeout_ms: 5_000}, {client, store, clock: makeFakeClock().clock});

		expect(result.structuredContent).toEqual({found: true, matched: 'Save dialog'});
		// 'name containing value' → native nameContains sorgusu gider; hwnd VERİLMEZ:
		// sidecar her yoklamada gerçek ön plan penceresini + üst düzey pencereleri izler.
		expect(callsFor(calls, 'uiaWaitFor')).toEqual([{method: 'uiaWaitFor', args: [{nameContains: 'Save'}, 5_000]}]);
		// Koşul sunucu taraflı bekler: kurulum dışında hiçbir sayım yok.
		expect(callsFor(calls, 'uiaSnapshot')).toHaveLength(1);
	});

	it('leaves hwnd unset so the sidecar follows the real foreground window on every poll', async () => {
		const {client, store, calls} = await setupWait([save], {windows: [{id: 987_904, title: 'Always on top overlay'}]});
		await runWait({condition: 'name', value: 'Save', timeout_ms: 1_000}, {client, store, clock: makeFakeClock().clock});
		expect(callsFor(calls, 'uiaWaitFor')).toEqual([{method: 'uiaWaitFor', args: [{nameContains: 'Save'}, 1_000]}]);
	});

	it('returns found:false with a hint when the name never appears', async () => {
		const {client, store} = await setupWait([save]);

		const result = await runWait({condition: 'name', value: 'Save', timeout_ms: 2_000}, {client, store, clock: makeFakeClock().clock});

		expect(result.structuredContent).toEqual({
			found: false,
			hint: expect.stringContaining('No element name containing "Save"'),
		});
	});

	it('maps a backend failure to BACKEND_UNAVAILABLE, not to found:false', async () => {
		const failing = makeFakeSidecar({
			async waitFor() {
				throw new SidecarError('timeout', 'BACKEND_UNAVAILABLE', 'request timed out');
			},
		});

		await expectToolError(
			runWait({condition: 'name', value: 'Save', timeout_ms: 100}, {client: failing.client, store: new SnapshotStore(), clock: makeFakeClock().clock}),
			{code: 'BACKEND_UNAVAILABLE', message: expect.stringContaining('no PowerShell fallback')},
		);
	});
});

// ─── The value condition ─────────────────────────────────────────────────────

describe('runWait value condition', () => {
	it('polls live enumerations until an element value matches', async () => {
		const progress = uia({
			runtimeId: [42, 30], name: 'Progress', controlType: 'ControlType.Edit', localizedControlType: 'edit',
			value: 'Download completed', bounds: {
				x: 0, y: 10, width: 200, height: 25,
			},
		});
		const {client, store, calls} = await setupWait([progress]);
		const {clock} = makeFakeClock();

		const result = await runWait({condition: 'value', value: 'completed', timeout_ms: 5_000}, {client, store, clock});

		expect(result.structuredContent).toEqual({found: true, matched: 'Progress'});
		expect(callsFor(calls, 'uiaSnapshot')).toHaveLength(2); // kurulum + tek isabetli yoklama
		expect(callsFor(calls, 'uiaWaitFor')).toEqual([]);
	});

	it('returns found:false when no element ever carries the value', async () => {
		const {client, store} = await setupWait([save]);
		const {clock, sleeps} = makeFakeClock();

		const result = await runWait({condition: 'value', value: 'Done', timeout_ms: 400}, {client, store, clock});

		expect(result.structuredContent).toEqual({
			found: false,
			hint: expect.stringContaining('No element value containing "Done"'),
		});
		expect(sleeps.length).toBeGreaterThanOrEqual(1);
	});
});

// ─── Input validation ─────────────────────────────────────────────────────────

describe('runWait input validation', () => {
	it('rejects malformed or mismatched combinations with INVALID_INPUT', async () => {
		const {client, store} = await setupWait([save]);
		const {clock} = makeFakeClock();

		// Ne ref ne value.
		await expectToolError(runWait({}, {client, store, clock}), {code: 'INVALID_INPUT'});
		// exists, refsiz.
		await expectToolError(runWait({condition: 'exists'}, {client, store, clock}), {code: 'INVALID_INPUT'});
		// ref, name koşuluyla.
		await expectToolError(runWait({ref: 'e1', condition: 'name', value: 'x'}, {client, store, clock}), {code: 'INVALID_INPUT'});
		// ref + value (exists koşuluyla value geçersiz).
		await expectToolError(runWait({ref: 'e1', value: 'x'}, {client, store, clock}), {code: 'INVALID_INPUT'});
		// bozuk ref.
		await expectToolError(runWait({ref: 'button'}, {client, store, clock}), {code: 'INVALID_INPUT'});
		// boş value.
		await expectToolError(runWait({condition: 'name', value: ''}, {client, store, clock}), {code: 'INVALID_INPUT'});
		// geçersiz timeout.
		await expectToolError(runWait({ref: 'e1', timeout_ms: -1}, {client, store, clock}), {code: 'INVALID_INPUT'});
		// geçersiz koşul.
		await expectToolError(runWait({condition: 'gone'} as unknown as WaitToolInput, {client, store, clock}), {code: 'INVALID_INPUT'});
	});
});

// ─── Backend failures during the ref poll ────────────────────────────────────

describe('runWait backend failures during polling', () => {
	it('maps a transport failure mid-poll to BACKEND_UNAVAILABLE', async () => {
		// Ref'in kayıtlı olduğu bir snapshot gerekir; boş store'da beklemek
		// hata değil, "snapshot yok" hızlı cevabıydı. Arıça ilk yeniden
		// sayımda düşürülür.
		const seeded = await setupWait([save]);
		seeded.config.snapshotFailure = new SidecarError('spawn', 'BACKEND_UNAVAILABLE', 'the sidecar failed to start');

		await expectToolError(
			runWait({ref: 'e1', timeout_ms: 1_000}, {client: seeded.client, store: seeded.store, clock: makeFakeClock().clock}),
			{code: 'BACKEND_UNAVAILABLE'},
		);
	});
});

// ─── Registration seam ───────────────────────────────────────────────────────

describe('registerWait', () => {
	it('registers the wait tool and routes its handler through the injected deps', async () => {
		const {server, tools} = makeFakeServer();
		const {client, store, snapshotId} = await setupWait([save]);
		const {clock} = makeFakeClock();

		registerWait(server, {client, store, clock});

		expect(tools.map((tool) => tool.name)).toEqual(['wait']);
		expect(tools[0]?.description).toContain('found');

		const result = await tools[0]?.handler({ref: 'e1', timeout_ms: 100}) as WaitToolResult;
		expect(result.structuredContent).toEqual({found: true, snapshot_id: snapshotId});
	});
});
