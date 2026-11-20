import {describe, expect, it} from 'vitest';
import {TOOL_CATALOG} from '../../core/catalog.js';
import {isToolError} from '../../core/errors.js';
import type {CatalogToolHandler} from '../../core/register.js';
import {type ToolRegistrar, LEGACY_DEFAULT_POLICY} from '../../core/serverProxy.js';
import {
	TOOL_NAMES,
	type Platform,
	type PolicyConfig,
	type PolicyProfile,
	type Toolset,
} from '../../core/types.js';
import {
	COMPAT_ENV,
	compatModeFromEnv,
	isV1Alias,
	parseCompatMode,
	registerConsolidatedV2,
	recordHandlers,
	V1_ALIASES,
	visibleV1Aliases,
} from './consolidated.js';
import defaultExport from './consolidated.js';

/**
 * M7.2 / M7.3 expectations for the consolidated v2 surface:
 *
 * - `V1_ALIASES` mirrors the catalog's `[deprecated → x]` prefixes —
 *   the seven replaced v1 names mapped onto the five v2 names, in
 *   catalog key order;
 * - `visibleV1Aliases` applies the same visibility rule the
 *   registration proxy applies (platform declared + isToolEnabled),
 *   restricted to the alias set;
 * - `recordHandlers` forwards every registration untouched while
 *   capturing the handler BEFORE any policy filtering;
 * - `registerConsolidatedV2` registers the five v2 tools with their
 *   catalog metadata and strict flat schemas, and every call routes
 *   onto the captured v1 handler with the exact forwarded arguments —
 *   the v2 layer is pure routing, with the rejections that fail closed;
 * - M8.5: `COMPUTER_USE_COMPAT=off|none|0` suppresses the seven aliases at
 *   the recording seam (handlers still captured, catalog never mutated),
 *   while `v1` (the 2.0.x default) keeps them.
 */

// ─── Fixtures ───────────────────────────────────────────────────────────────────

/** Minimal policy literal; only the fields under test vary. */
function makePolicy({toolsets, profile = 'standard'}: {toolsets: readonly Toolset[]; profile?: PolicyProfile}): PolicyConfig {
	return {
		profile,
		toolsets,
		allowedApps: [],
		blockedActions: [],
		enableShell: false,
		enableFs: false,
		enableBrowserEval: false,
		enableRecording: false,
		auditMode: 'best-effort',
		allowLocalUrls: false,
		allowPrivateHosts: false,
		confirmMode: 'allow',
		warnings: [],
	};
}

/** One registerTool call as the recording fixture saw it. */
type RecordedCall = {
	name: string;
	config: Record<string, unknown>;
	handler: CatalogToolHandler;
};

/** A downstream registrar that records calls instead of serving them. */
function makeFakeRegistrar(): {registrar: ToolRegistrar; calls: RecordedCall[]} {
	const calls: RecordedCall[] = [];
	const registrar = {
		registerTool(name: string, config: Record<string, unknown>, handler: unknown) {
			calls.push({name, config, handler: handler as CatalogToolHandler});
			return {handler: () => ({content: []}), enabled: true};
		},
	};

	return {registrar: registrar as unknown as ToolRegistrar, calls};
}

/**
 * A captured-v1-handler map whose every entry records the arguments it
 * was called with, keyed by the seven alias names.
 */
function capturedHandlers(): {
	handlers: Map<string, CatalogToolHandler>;
	log: {name: string; args: Record<string, unknown>}[];
} {
	const log: {name: string; args: Record<string, unknown>}[] = [];
	const handlers = new Map<string, CatalogToolHandler>();
	for (const alias of Object.keys(V1_ALIASES)) {
		handlers.set(alias, (args) => {
			log.push({name: alias, args});
			return {content: [{type: 'text', text: `${alias} ok`}]};
		});
	}

	return {handlers, log};
}

/** The v2 handlers registerConsolidatedV2 registered, keyed by name. */
function registeredV2Handlers(handlers: ReadonlyMap<string, CatalogToolHandler>): Map<string, CatalogToolHandler> {
	const {registrar, calls} = makeFakeRegistrar();
	registerConsolidatedV2(registrar, handlers);
	return new Map(calls.map((call) => [call.name, call.handler]));
}

/** Calls safeParse on a registered schema without importing its type. */
function parseOk(schema: unknown, data: unknown): boolean {
	return (schema as {safeParse: (value: unknown) => {success: boolean}}).safeParse(data).success;
}

// ─── V1_ALIASES (M7.3) ─────────────────────────────────────────────────────────

describe('V1_ALIASES', () => {
	it('maps the seven replaced v1 names onto the five v2 names', () => {
		expect(Object.keys(V1_ALIASES)).toHaveLength(7);
		const v2Names = new Set<string>(['window', 'app', 'clipboard', 'system', 'batch']);
		for (const [alias, v2Name] of Object.entries(V1_ALIASES)) {
			// Both spellings are catalogued ToolNames — the alias marking
			// and the catalog must agree entry for entry.
			expect(TOOL_CATALOG.some((entry) => entry.name === alias), alias).toBe(true);
			expect(v2Names.has(v2Name), alias).toBe(true);
		}
	});

	it('keeps the key order of the catalog (the v1 registration order)', () => {
		const catalogOrder = TOOL_CATALOG.map((entry) => entry.name as string);
		const positions = Object.keys(V1_ALIASES).map((alias) => catalogOrder.indexOf(alias));
		expect(positions).toEqual([...positions].sort((a, b) => a - b));
	});
});

// ─── COMPUTER_USE_COMPAT (M8.5) ────────────────────────────────────────────────

describe('COMPAT_ENV', () => {
	it('is the documented env var name', () => {
		expect(COMPAT_ENV).toBe('COMPUTER_USE_COMPAT');
	});

	it('defaults to v1 when unset, blank or any other value', () => {
		for (const raw of [undefined, '', '   ', 'v1', 'V1', 'banana']) {
			expect(parseCompatMode(raw), String(raw)).toBe('v1');
		}
	});

	it('maps off/none/0 (trimmed, case-insensitive) to off', () => {
		for (const raw of ['off', 'OFF', ' Off ', 'none', 'NONE', ' None ', '0', ' 0 ']) {
			expect(parseCompatMode(raw), raw).toBe('off');
		}
	});

	it('reads the mode from an injected env, defaulting to process.env', () => {
		expect(compatModeFromEnv({})).toBe('v1');
		expect(compatModeFromEnv({[COMPAT_ENV]: 'v1'})).toBe('v1');
		expect(compatModeFromEnv({[COMPAT_ENV]: 'off'})).toBe('off');
		expect(compatModeFromEnv({[COMPAT_ENV]: 'none'})).toBe('off');
		expect(compatModeFromEnv({[COMPAT_ENV]: '0'})).toBe('off');
		expect(compatModeFromEnv()).toBe(parseCompatMode(process.env[COMPAT_ENV]));
	});

	it('isV1Alias recognises exactly the seven aliases', () => {
		for (const alias of Object.keys(V1_ALIASES)) {
			expect(isV1Alias(alias), alias).toBe(true);
		}

		for (const name of ['computer', 'window', 'app', 'clipboard', 'system', 'batch', 'snapshot', 'ocr']) {
			expect(isV1Alias(name), name).toBe(false);
		}
	});
});

// ─── visibleV1Aliases ──────────────────────────────────────────────────────────

describe('visibleV1Aliases', () => {
	it('shows all seven aliases under the legacy default, on every platform', () => {
		for (const platform of ['win32', 'darwin', 'linux'] as const satisfies readonly Platform[]) {
			expect(visibleV1Aliases(LEGACY_DEFAULT_POLICY, platform)).toEqual(Object.keys(V1_ALIASES));
		}
	});

	it('keeps all seven under a core-only standard policy (they are core tools)', () => {
		expect(visibleV1Aliases(makePolicy({toolsets: ['core']}), 'win32')).toEqual(Object.keys(V1_ALIASES));
	});

	it('shows none when no alias toolset is enabled', () => {
		expect(visibleV1Aliases(makePolicy({toolsets: ['perception']}), 'win32')).toEqual([]);
		expect(visibleV1Aliases(makePolicy({toolsets: []}), 'win32')).toEqual([]);
	});

	it('shows none in off compat mode, regardless of policy or platform', () => {
		for (const platform of ['win32', 'darwin', 'linux'] as const satisfies readonly Platform[]) {
			expect(visibleV1Aliases(LEGACY_DEFAULT_POLICY, platform, 'off')).toEqual([]);
		}

		expect(visibleV1Aliases(makePolicy({toolsets: ['core']}), 'win32', 'off')).toEqual([]);
	});

	it('is the module default export', () => {
		expect(defaultExport).toBe(visibleV1Aliases);
	});
});

// ─── recordHandlers ────────────────────────────────────────────────────────────

describe('recordHandlers', () => {
	it('forwards every registration untouched and captures the handler by name', () => {
		const {registrar, calls} = makeFakeRegistrar();
		const recording = recordHandlers(registrar);
		const config = {title: 'T', description: 'D'};
		const handler = () => ({content: []});

		const returned = recording.registerTool('list_windows', config, handler as never);

		// The call reached the downstream registrar with the exact same
		// name, config and handler — the proxy adds nothing, removes
		// nothing.
		expect(calls).toHaveLength(1);
		expect(calls[0]?.name).toBe('list_windows');
		expect(calls[0]?.config).toBe(config);
		expect(calls[0]?.handler).toBe(handler as unknown as CatalogToolHandler);
		// The downstream return value passes through unchanged.
		expect(returned).toHaveProperty('enabled', true);
		// And the handler is captured, keyed by name, read-only.
		expect(recording.handlers.get('list_windows')).toBe(handler as unknown as CatalogToolHandler);
	});

	it('captures the handler even when the downstream would skip the tool', () => {
		// The capture must happen BEFORE any policy filtering: the v2
		// adapters need the v1 handlers even when the v1 alias itself is
		// not visible under the effective policy. A downstream registrar
		// that swallows the call entirely must not prevent the capture.
		const downstream: ToolRegistrar = {
			registerTool: () => ({handler: () => ({content: []}), enabled: false}) as never,
		};
		const recording = recordHandlers(downstream);

		expect(recording.registerTool('clipboard_write', {}, (() => ({content: []})) as never)).toHaveProperty('enabled', false);
		expect(recording.handlers.has('clipboard_write')).toBe(true);
	});

	it('overwrites the capture when a name registers twice (last wins)', () => {
		const {registrar} = makeFakeRegistrar();
		const recording = recordHandlers(registrar);
		const first = () => ({content: []});
		const second = () => ({content: []});
		recording.registerTool('system_info', {}, first as never);
		recording.registerTool('system_info', {}, second as never);
		expect(recording.handlers.get('system_info')).toBe(second as unknown as CatalogToolHandler);
	});

	it('suppresses alias registration in off mode but still captures the handler', () => {
		const {registrar, calls} = makeFakeRegistrar();
		const recording = recordHandlers(registrar, 'off');
		const handler = () => ({content: []});

		const returned = recording.registerTool('list_windows', {}, handler as never);

		// No downstream registration — the alias is hidden from tools/list.
		expect(calls).toEqual([]);
		// But the capture happened first, so the v2 window adapter still routes.
		expect(recording.handlers.get('list_windows')).toBe(handler as unknown as CatalogToolHandler);
		// An inert handle comes back; registerAll never reads it.
		expect(returned).toHaveProperty('enabled', true);
	});

	it('forwards non-alias names normally in off mode', () => {
		const {registrar, calls} = makeFakeRegistrar();
		const recording = recordHandlers(registrar, 'off');
		const first = () => ({content: []});
		const second = () => ({content: []});

		recording.registerTool('clipboard_read', {}, first as never);
		recording.registerTool('computer', {}, second as never);

		expect(calls.map((call) => call.name)).toEqual(['computer']);
		expect(recording.handlers.has('clipboard_read')).toBe(true);
		expect(recording.handlers.has('computer')).toBe(true);
	});

	it('still forwards every alias in the default v1 mode', () => {
		const {registrar, calls} = makeFakeRegistrar();
		const recording = recordHandlers(registrar);
		for (const alias of Object.keys(V1_ALIASES)) {
			recording.registerTool(alias, {}, (() => ({content: []})) as never);
		}

		expect(calls.map((call) => call.name)).toEqual(Object.keys(V1_ALIASES));
	});
});

// ─── registerConsolidatedV2 ────────────────────────────────────────────────────

describe('registerConsolidatedV2', () => {
	it('registers the five v2 tools in TOOL_NAMES order', () => {
		const {registrar, calls} = makeFakeRegistrar();
		registerConsolidatedV2(registrar, new Map());

		expect(calls.map((call) => call.name)).toEqual(['window', 'app', 'clipboard', 'system', 'batch']);
		// The five names follow every v1 tool in the committed TOOL_NAMES
		// order — the M8 workflow/CDP block now closes the tail.
		expect([...TOOL_NAMES.slice(-12, -7)]).toEqual(['window', 'app', 'clipboard', 'system', 'batch']);
	});

	it('carries the catalog title, description and annotations for each tool', () => {
		const {registrar, calls} = makeFakeRegistrar();
		registerConsolidatedV2(registrar, new Map());

		for (const call of calls) {
			const entry = TOOL_CATALOG.find((candidate) => candidate.name === call.name);
			expect(entry, call.name).toBeDefined();
			expect(call.config.title, call.name).toBe(entry!.title);
			expect(call.config.description, call.name).toBe(entry!.description);
			expect(call.config.annotations, call.name).toBe(entry!.annotations);
		}
	});

	it('registers strict flat schemas (unknown keys rejected, required keys enforced)', () => {
		const {registrar, calls} = makeFakeRegistrar();
		registerConsolidatedV2(registrar, new Map());
		const schemaOf = new Map(calls.map((call) => [call.name, call.config.inputSchema]));

		// window: action required, title/coordinate/size optional.
		expect(parseOk(schemaOf.get('window'), {action: 'list'})).toBe(true);
		expect(parseOk(schemaOf.get('window'), {action: 'focus', title: 'Notepad'})).toBe(true);
		expect(parseOk(schemaOf.get('window'), {action: 'bogus'})).toBe(false);
		expect(parseOk(schemaOf.get('window'), {title: 'Notepad'})).toBe(false);
		expect(parseOk(schemaOf.get('window'), {action: 'list', junk: 1})).toBe(false);
		expect(parseOk(schemaOf.get('window'), {action: 'move', title: 'x', coordinate: [1]})).toBe(false);

		// app: application required.
		expect(parseOk(schemaOf.get('app'), {application: 'notepad'})).toBe(true);
		expect(parseOk(schemaOf.get('app'), {})).toBe(false);
		expect(parseOk(schemaOf.get('app'), {application: 'notepad', extra: true})).toBe(false);

		// clipboard: action required; text optional (write enforces it at
		// the adapter, because read does not need it).
		expect(parseOk(schemaOf.get('clipboard'), {action: 'read'})).toBe(true);
		expect(parseOk(schemaOf.get('clipboard'), {action: 'write', text: 'hi'})).toBe(true);
		expect(parseOk(schemaOf.get('clipboard'), {text: 'hi'})).toBe(false);
		expect(parseOk(schemaOf.get('clipboard'), {action: 'write', text: 'hi', junk: 1})).toBe(false);

		// system: no arguments at all.
		expect(parseOk(schemaOf.get('system'), {})).toBe(true);
		expect(parseOk(schemaOf.get('system'), {junk: 1})).toBe(false);

		// batch: 1–50 actions, strict.
		expect(parseOk(schemaOf.get('batch'), {actions: [{action: 'left_click', coordinate: [1, 2]}]})).toBe(true);
		expect(parseOk(schemaOf.get('batch'), {actions: []})).toBe(false);
		expect(parseOk(schemaOf.get('batch'), {})).toBe(false);
		expect(parseOk(schemaOf.get('batch'), {actions: [{action: 'left_click'}], stop_on_error: 'yes'})).toBe(false);
	});
});

// ─── The v2 adapters route onto the captured v1 handlers ───────────────────────

describe('the v2 adapters (routing over captured v1 handlers)', () => {
	it('window routes list onto list_windows and every other action onto manage_window', async () => {
		const {handlers, log} = capturedHandlers();
		const byName = registeredV2Handlers(handlers);

		await byName.get('window')!({action: 'list'}, {});
		expect(log.at(-1)).toEqual({name: 'list_windows', args: {}});

		await byName.get('window')!({action: 'focus', title: 'Notepad'}, {});
		expect(log.at(-1)).toEqual({name: 'manage_window', args: {action: 'focus', title: 'Notepad'}});

		await byName.get('window')!({action: 'move', title: 'Notepad', coordinate: [10, 20]}, {});
		expect(log.at(-1)).toEqual({name: 'manage_window', args: {action: 'move', title: 'Notepad', coordinate: [10, 20]}});

		await byName.get('window')!({action: 'resize', title: 'Notepad', size: [800, 600]}, {});
		expect(log.at(-1)).toEqual({name: 'manage_window', args: {action: 'resize', title: 'Notepad', size: [800, 600]}});
	});

	it('window fails closed without a title only for non-list actions', async () => {
		const {handlers, log} = capturedHandlers();
		const byName = registeredV2Handlers(handlers);

		await expect(byName.get('window')!({action: 'focus'}, {})).rejects.toSatisfy((error: unknown) => {
			expect(isToolError(error)).toBe(true);
			expect((error as {code: string}).code).toBe('INVALID_INPUT');
			return true;
		});

		// Whitespace-only titles are empty titles.
		await expect(byName.get('window')!({action: 'close', title: '   '}, {})).rejects.toSatisfy((error: unknown) => {
			expect((error as {code: string}).code).toBe('INVALID_INPUT');
			return true;
		});

		// Nothing was forwarded — the v1 handlers never ran.
		expect(log).toEqual([]);
	});

	it('app forwards the application onto open_application', async () => {
		const {handlers, log} = capturedHandlers();
		const byName = registeredV2Handlers(handlers);

		await byName.get('app')!({application: 'notepad'}, {});
		expect(log.at(-1)).toEqual({name: 'open_application', args: {application: 'notepad'}});

		await expect(byName.get('app')!({}, {})).rejects.toMatchObject({code: 'INVALID_INPUT'});
		await expect(byName.get('app')!({application: '  '}, {})).rejects.toMatchObject({code: 'INVALID_INPUT'});
	});

	it('clipboard routes read onto clipboard_read and write onto clipboard_write', async () => {
		const {handlers, log} = capturedHandlers();
		const byName = registeredV2Handlers(handlers);

		await byName.get('clipboard')!({action: 'read'}, {});
		expect(log.at(-1)).toEqual({name: 'clipboard_read', args: {}});

		await byName.get('clipboard')!({action: 'write', text: 'hello'}, {});
		expect(log.at(-1)).toEqual({name: 'clipboard_write', args: {text: 'hello'}});

		// write without text fails closed; read never sees it.
		await expect(byName.get('clipboard')!({action: 'write'}, {})).rejects.toMatchObject({code: 'INVALID_INPUT'});
	});

	it('system forwards onto system_info with no arguments', async () => {
		const {handlers, log} = capturedHandlers();
		const byName = registeredV2Handlers(handlers);

		await byName.get('system')!({}, {});
		expect(log).toEqual([{name: 'system_info', args: {}}]);
	});

	it('batch forwards only the two known keys onto computer_batch', async () => {
		const {handlers, log} = capturedHandlers();
		const byName = registeredV2Handlers(handlers);

		const actions = [{action: 'left_click', coordinate: [1, 2]}, {action: 'type', text: 'hi'}];
		await byName.get('batch')!({actions, stop_on_error: false}, {});
		expect(log.at(-1)).toEqual({name: 'computer_batch', args: {actions, stop_on_error: false}});

		// Junk from a loose caller must never ride along.
		await byName.get('batch')!({actions, stop_on_error: true, junk: 'x'}, {});
		expect(log.at(-1)).toEqual({name: 'computer_batch', args: {actions, stop_on_error: true}});
	});

	it('returns the v1 handler result unchanged', async () => {
		const result = {content: [{type: 'text', text: 'system ok'}]};
		const handlers = new Map<string, CatalogToolHandler>([['system_info', () => result]]);
		const byName = registeredV2Handlers(handlers);

		const got = await byName.get('system')!({}, {});
		expect(got).toBe(result);
	});

	it('fails closed with INTERNAL when the v1 handler was never captured', async () => {
		const byName = registeredV2Handlers(new Map());

		for (const v2Name of ['window', 'app', 'clipboard', 'system', 'batch']) {
			const args = v2Name === 'window'
				? {action: 'list'}
				: v2Name === 'clipboard'
					? {action: 'read'}
					: v2Name === 'app'
						? {application: 'notepad'}
						: v2Name === 'batch'
							? {actions: [{action: 'type', text: 'x'}]}
							: {};
			// eslint-disable-next-line no-await-in-loop
			await expect(byName.get(v2Name)!(args, {}), v2Name).rejects.toMatchObject({code: 'INTERNAL'});
		}
	});
});
