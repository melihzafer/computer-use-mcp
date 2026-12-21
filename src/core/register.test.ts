import {describe, expect, it} from 'vitest';
import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import type {ElicitationSurface} from '../safety/confirm.js';
import {createRateLimiter} from '../safety/rateLimit.js';
import {TOOL_CATALOG} from './catalog.js';
import {isToolError, toToolErrorResult, toolError} from './errors.js';
import type {ConfirmFn, ConfirmRequest, ToolInputSchema} from './register.js';
import {allowAllConfirm, registerCataloguedTool, visibleCatalogEntries} from './register.js';
import type {
	McpToolAnnotations,
	PolicyConfig,
	ToolCatalogEntry,
	ToolName,
	Toolset,
} from './types.js';

/**
 * M2.2 / WS2.2 expectations: the error layer maps failures to compact
 * isError results without ever leaking internals, and the registration
 * layer filters by platform and policy, merges the four MCP hints with the
 * catalog winning, and passes everything else through untouched. The M6
 * block locks the call-time guards: the default confirm broker fails
 * closed without an elicitation surface, POLICY_DENIED verdicts map to the
 * policy-denied result, and a shared per-tier limiter throttles across
 * tools.
 *
 * The server is a recording fake — no SDK instance is spun up, and the
 * catalog/policy under test are the real frozen modules.
 */

// ─── Fixtures ───────────────────────────────────────────────────────────────────

/** Minimal policy literal; only the fields under test vary. */
function makePolicy({toolsets, enableShell = false, confirmMode = 'elicit'}: {toolsets: readonly Toolset[]; enableShell?: boolean; confirmMode?: PolicyConfig['confirmMode']}): PolicyConfig {
	return {
		profile: 'standard',
		toolsets,
		allowedApps: [],
		blockedActions: [],
		enableShell,
		enableFs: false,
		enableBrowserEval: false,
		enableRecording: false,
		auditMode: 'best-effort',
		allowLocalUrls: false,
		allowPrivateHosts: false,
		confirmMode,
		warnings: [],
	};
}

/** One catalog row by name; fails loudly if the catalog drifts. */
function catalogEntry(name: ToolName): ToolCatalogEntry {
	const entry = TOOL_CATALOG.find((candidate) => candidate.name === name);
	if (entry === undefined) {
		throw new Error(`catalog is missing '${name}'`);
	}

	return entry;
}

/** Sentinel schema proving the caller's inputSchema is handed through. */
const INPUT_SCHEMA: ToolInputSchema = {};

/** One recorded handler invocation. */
type RecordedCall = {
	args: Record<string, unknown>;
	extra: unknown;
};

/** A handler that records calls and returns plain data. */
function recordingHandler() {
	const calls: RecordedCall[] = [];
	const handler = (args: Record<string, unknown>, extra: unknown): Record<string, unknown> => {
		calls.push({args, extra});
		return {ok: true};
	};

	return {handler, calls};
}

/** What the fake server records per registerTool call. */
type FakeRegistration = {
	name: string;
	config: {
		title?: string;
		description?: string;
		annotations?: McpToolAnnotations;
		inputSchema?: ToolInputSchema;
	};
	handler: (args: Record<string, unknown>, extra: unknown) => Promise<CallToolResult>;
};

/**
 * A server that just records registrations instead of serving them. The
 * optional `surface` is exposed as the McpServer-shaped `.server` inner
 * object, so the M6 default broker finds an elicitation surface when one
 * is given — and provably fails closed when none is.
 */
function makeFakeServer(surface?: ElicitationSurface): {server: McpServer; registrations: FakeRegistration[]} {
	const registrations: FakeRegistration[] = [];
	const server = {
		registerTool(name: string, config: FakeRegistration['config'], handler: FakeRegistration['handler']) {
			registrations.push({name, config, handler});
		},
		...(surface === undefined ? {} : {server: surface}),
	};

	return {server: server as unknown as McpServer, registrations};
}

/** An elicitation-capable surface that records and accepts every ask. */
function acceptingSurface(): {surface: ElicitationSurface; count: () => number} {
	let asks = 0;
	const surface: ElicitationSurface = {
		async elicitInput() {
			asks += 1;
			return {action: 'accept', content: {approve: true}};
		},
		getClientCapabilities: () => ({elicitation: {}}),
	};

	return {surface, count: () => asks};
}

/** The single registration a successful registerCataloguedTool produced. */
function soleRegistration(registrations: FakeRegistration[]): FakeRegistration {
	expect(registrations).toHaveLength(1);
	const [registration] = registrations;
	if (registration === undefined) {
		throw new Error('expected exactly one registration');
	}

	return registration;
}

/** The recorded registration for one tool name; fails loudly on drift. */
function registrationByName(registrations: FakeRegistration[], name: string): FakeRegistration {
	const registration = registrations.find((candidate) => candidate.name === name);
	if (registration === undefined) {
		throw new Error(`no registration recorded for '${name}'`);
	}

	return registration;
}

/** The structuredContent.error payload of an error result. */
function errorPayload(result: CallToolResult): {code: string; message: string; hint?: string; suggestedNext?: string} {
	return (result.structuredContent as {error: {code: string; message: string; hint?: string; suggestedNext?: string}}).error;
}

// ─── errors.ts ──────────────────────────────────────────────────────────────────

describe('toolError / isToolError / toToolErrorResult', () => {
	it('builds a frozen ToolError carrying the optional extras', () => {
		const error = toolError('STALE_REF', 'the ref is gone', {hint: 'the window re-rendered', suggestedNext: 'take a fresh snapshot'});
		expect(Object.isFrozen(error)).toBe(true);
		expect(isToolError(error)).toBe(true);
		expect(error.code).toBe('STALE_REF');
		expect(error.message).toBe('the ref is gone');
		expect(error.hint).toBe('the window re-rendered');
		expect(error.suggestedNext).toBe('take a fresh snapshot');
	});

	it('keeps absent extras absent instead of writing undefined', () => {
		const error = toolError('INVALID_INPUT', 'bad');
		expect(isToolError(error)).toBe(true);
		expect('hint' in error).toBe(false);
		expect('suggestedNext' in error).toBe(false);
	});

	it('rejects values that are not ToolErrors', () => {
		expect(isToolError(new Error('boom'))).toBe(false);
		expect(isToolError(null)).toBe(false);
		expect(isToolError('STALE_REF')).toBe(false);
		expect(isToolError({code: 'NOT_A_CODE', message: 'junk'})).toBe(false);
		expect(isToolError({code: 'INTERNAL'})).toBe(false);
	});

	it('maps a ToolError to isError + structuredContent.error', () => {
		const result = toToolErrorResult(toolError('POLICY_DENIED', 'shell is disabled', {hint: 'set the enable flag'}));
		expect(result.isError).toBe(true);
		expect(errorPayload(result)).toEqual({code: 'POLICY_DENIED', message: 'shell is disabled', hint: 'set the enable flag'});
		expect(result.content).toEqual([{type: 'text', text: 'shell is disabled\nHint: set the enable flag'}]);
	});

	it('maps an unknown error to INTERNAL, surfacing its message but redacting secrets', () => {
		const result = toToolErrorResult(new Error('spawn failed at src/private.ts:9 password=hunter2hunter2 token: abcd1234efgh'));
		expect(result.isError).toBe(true);
		const payload = errorPayload(result);
		expect(payload.code).toBe('INTERNAL');
		// The real failure reason is now visible to the model…
		expect(payload.message).toContain('spawn failed');
		expect(JSON.stringify(result)).toContain('spawn failed');
		// …but credential-shaped values never are.
		expect(JSON.stringify(result)).not.toContain('hunter2hunter2');
		expect(JSON.stringify(result)).not.toContain('abcd1234efgh');
		expect(JSON.stringify(result)).toContain('[redacted]');
	});

	it('caps the surfaced message length of an unknown error', () => {
		const result = toToolErrorResult(new Error(`boom ${'x'.repeat(2000)}`));
		const payload = errorPayload(result);
		expect(payload.code).toBe('INTERNAL');
		expect(String(payload.message).length).toBeLessThan(600);
		expect(JSON.stringify(result).length).toBeLessThan(1500);
		expect(payload.message).toContain('boom');
	});

	it('keeps the fixed copy when an unknown error has no usable message', () => {
		for (const thrown of [new Error(''), {weird: true}, 42, null, undefined]) {
			const result = toToolErrorResult(thrown);
			expect(errorPayload(result).code).toBe('INTERNAL');
			expect(errorPayload(result).message).toBe('The tool failed with an unexpected internal error.');
		}
	});

	it('does not surface a non-Error throw (string) verbatim, no stack leakage', () => {
		const result = toToolErrorResult('at Object.<anonymous> (secret.js:1:2)');
		expect(errorPayload(result).code).toBe('INTERNAL');
		expect(JSON.stringify(result)).not.toContain('secret.js');
	});

	it('never surfaces the stack of an unknown error', () => {
		const error = new Error('plain failure');
		error.stack = 'Error: plain failure\n    at Object.<anonymous> (D:\\secret\\stack.js:1:2)';
		const result = toToolErrorResult(error);
		expect(JSON.stringify(result)).toContain('plain failure');
		expect(JSON.stringify(result)).not.toContain('stack.js');
	});
});

// ─── visibleCatalogEntries ─────────────────────────────────────────────────────

describe('visibleCatalogEntries', () => {
	it('skips tools that do not declare the platform', () => {
		const visible = visibleCatalogEntries(TOOL_CATALOG, makePolicy({toolsets: ['all']}), 'linux');
		// WINDOWS_ONLY tools are absent on linux…
		expect(visible.some((entry) => entry.name === 'ocr')).toBe(false);
		expect(visible.some((entry) => entry.name === 'registry_read')).toBe(false);
		// …while everywhere-platform tools stay visible.
		expect(visible.some((entry) => entry.name === 'clipboard_read')).toBe(true);
		for (const entry of visible) {
			expect(entry.platforms.includes('linux')).toBe(true);
		}
	});

	it('skips tools whose toolset is not enabled', () => {
		const visible = visibleCatalogEntries(TOOL_CATALOG, makePolicy({toolsets: ['perception']}), 'win32');
		// core is not in the enabled toolsets…
		expect(visible.some((entry) => entry.name === 'clipboard_read')).toBe(false);
		// …but perception is.
		expect(visible.some((entry) => entry.name === 'ocr')).toBe(true);
	});
});

// ─── registerCataloguedTool ────────────────────────────────────────────────────

describe('registerCataloguedTool', () => {
	it('skips a tool that does not run on this platform', () => {
		const {server, registrations} = makeFakeServer();
		const {handler} = recordingHandler();
		registerCataloguedTool(server, catalogEntry('ocr'), handler, {
			policy: makePolicy({toolsets: ['all']}),
			platform: 'linux',
			inputSchema: INPUT_SCHEMA,
		});
		expect(registrations).toHaveLength(0);
	});

	it('skips a tool whose toolset is denied', () => {
		const {server, registrations} = makeFakeServer();
		const {handler} = recordingHandler();
		registerCataloguedTool(server, catalogEntry('clipboard_read'), handler, {
			policy: makePolicy({toolsets: ['perception']}),
			platform: 'win32',
			inputSchema: INPUT_SCHEMA,
		});
		expect(registrations).toHaveLength(0);
	});

	it('keeps a flag-gated tool absent until its flag is enabled', () => {
		const {server, registrations} = makeFakeServer();
		const {handler} = recordingHandler();
		registerCataloguedTool(server, catalogEntry('run_powershell'), handler, {
			policy: makePolicy({toolsets: ['all']}),
			platform: 'win32',
			inputSchema: INPUT_SCHEMA,
		});
		expect(registrations).toHaveLength(0);

		registerCataloguedTool(server, catalogEntry('run_powershell'), handler, {
			policy: makePolicy({toolsets: ['all'], enableShell: true}),
			platform: 'win32',
			inputSchema: INPUT_SCHEMA,
		});
		expect(registrations).toHaveLength(1);
	});

	it('registers an allowed tool with all four hints, catalog title/description and the caller schema', () => {
		const {server, registrations} = makeFakeServer();
		const {handler} = recordingHandler();
		registerCataloguedTool(server, catalogEntry('clipboard_read'), handler, {
			policy: makePolicy({toolsets: ['core']}),
			platform: 'win32',
			inputSchema: INPUT_SCHEMA,
		});

		const registration = soleRegistration(registrations);
		expect(registration.name).toBe('clipboard_read');
		expect(registration.config.title).toBe('Clipboard Read');
		// M7.3 alias marking: the v1 core tools keep registering, but
		// their catalog descriptions carry the [deprecated → v2] prefix
		// that steers the model to the consolidated spelling.
		expect(registration.config.description).toBe('[deprecated → clipboard] Read the current text content of the clipboard. Prefer the v2 clipboard tool with action "read".');
		expect(registration.config.annotations).toEqual({
			readOnlyHint: true,
			destructiveHint: false,
			idempotentHint: true,
			openWorldHint: false,
		});
		expect(registration.config.inputSchema).toBe(INPUT_SCHEMA);
	});

	it('lets the catalog win over caller hints on the four MCP keys', () => {
		const {server, registrations} = makeFakeServer();
		const {handler} = recordingHandler();
		const callerHints: McpToolAnnotations = {
			readOnlyHint: false,
			destructiveHint: true,
			idempotentHint: false,
			openWorldHint: true,
		};
		registerCataloguedTool(server, catalogEntry('clipboard_read'), handler, {
			policy: makePolicy({toolsets: ['core']}),
			platform: 'win32',
			inputSchema: INPUT_SCHEMA,
			annotations: callerHints,
		});

		expect(soleRegistration(registrations).config.annotations).toEqual({
			readOnlyHint: true,
			destructiveHint: false,
			idempotentHint: true,
			openWorldHint: false,
		});
	});

	it('maps a thrown ToolError to isError + structuredContent.error.code', async () => {
		const {server, registrations} = makeFakeServer();
		registerCataloguedTool(server, catalogEntry('clipboard_read'), () => {
			// The frozen contract says handlers throw the plain ToolError shape.
			// eslint-disable-next-line @typescript-eslint/only-throw-error
			throw toolError('STALE_REF', 'Element e12 is gone', {hint: 'the window re-rendered', suggestedNext: 'take a fresh snapshot and re-select'});
		}, {
			policy: makePolicy({toolsets: ['core']}),
			platform: 'win32',
			inputSchema: INPUT_SCHEMA,
		});

		const result = await soleRegistration(registrations).handler({}, {});
		expect(result.isError).toBe(true);
		expect(errorPayload(result)).toEqual({
			code: 'STALE_REF',
			message: 'Element e12 is gone',
			hint: 'the window re-rendered',
			suggestedNext: 'take a fresh snapshot and re-select',
		});
		expect(result.content).toEqual([{type: 'text', text: 'Element e12 is gone\nHint: the window re-rendered\nNext step: take a fresh snapshot and re-select'}]);
	});

	it('maps a returned (not thrown) ToolError the same way', async () => {
		const {server, registrations} = makeFakeServer();
		registerCataloguedTool(server, catalogEntry('clipboard_read'), () => toolError('AMBIGUOUS', 'two elements match'), {
			policy: makePolicy({toolsets: ['core']}),
			platform: 'win32',
			inputSchema: INPUT_SCHEMA,
		});

		const result = await soleRegistration(registrations).handler({}, {});
		expect(result.isError).toBe(true);
		expect(errorPayload(result).code).toBe('AMBIGUOUS');
	});

	it('maps an unknown handler error to INTERNAL, surfacing the message but redacting secrets', async () => {
		const {server, registrations} = makeFakeServer();
		registerCataloguedTool(server, catalogEntry('clipboard_read'), () => {
			throw new Error('clipboard backend exploded: api_key=SECRETVALUE12345');
		}, {
			policy: makePolicy({toolsets: ['core']}),
			platform: 'win32',
			inputSchema: INPUT_SCHEMA,
		});

		const result = await soleRegistration(registrations).handler({}, {});
		expect(result.isError).toBe(true);
		expect(errorPayload(result).code).toBe('INTERNAL');
		expect(JSON.stringify(result)).toContain('clipboard backend exploded');
		expect(JSON.stringify(result)).not.toContain('SECRETVALUE12345');
		expect(JSON.stringify(result)).toContain('[redacted]');
	});

	it('passes a full CallToolResult through untouched', async () => {
		const {server, registrations} = makeFakeServer();
		const built: CallToolResult = {
			content: [{type: 'text', text: 'kept as-is'}],
			structuredContent: {ok: 1},
		};
		registerCataloguedTool(server, catalogEntry('clipboard_read'), () => built, {
			policy: makePolicy({toolsets: ['core']}),
			platform: 'win32',
			inputSchema: INPUT_SCHEMA,
		});

		const result = await soleRegistration(registrations).handler({}, {});
		expect(result).toEqual(built);
		// No double encoding: the text block was not re-stringified.
		expect(result.content).toEqual([{type: 'text', text: 'kept as-is'}]);
	});

	it('returns compact JSON for a plain-object result', async () => {
		const {server, registrations} = makeFakeServer();
		registerCataloguedTool(server, catalogEntry('clipboard_read'), () => ({ok: true, count: 3}), {
			policy: makePolicy({toolsets: ['core']}),
			platform: 'win32',
			inputSchema: INPUT_SCHEMA,
		});

		const result = await soleRegistration(registrations).handler({}, {});
		expect(result.isError).toBeUndefined();
		expect(result.content).toEqual([{type: 'text', text: '{"ok":true,"count":3}'}]);
		expect(result.structuredContent).toEqual({ok: true, count: 3});
	});

	it('lets the default confirm stub allow every call (v1 parity)', async () => {
		const {server, registrations} = makeFakeServer();
		const {handler, calls} = recordingHandler();
		registerCataloguedTool(server, catalogEntry('clipboard_read'), handler, {
			policy: makePolicy({toolsets: ['core']}),
			platform: 'win32',
			inputSchema: INPUT_SCHEMA,
		});

		await soleRegistration(registrations).handler({text: 'hi'}, {requestId: 'r1'});
		expect(calls).toHaveLength(1);
	});

	it('turns a denied confirm verdict into CONFIRM_REQUIRED without running the handler', async () => {
		const {server, registrations} = makeFakeServer();
		const {handler, calls} = recordingHandler();
		const deny: ConfirmFn = async () => ({allow: false, reason: 'user said no'});
		registerCataloguedTool(server, catalogEntry('manage_window'), handler, {
			policy: makePolicy({toolsets: ['core']}),
			platform: 'win32',
			inputSchema: INPUT_SCHEMA,
			confirm: deny,
		});

		const result = await soleRegistration(registrations).handler({action: 'close'}, {});
		expect(calls).toHaveLength(0);
		expect(result.isError).toBe(true);
		expect(errorPayload(result)).toEqual({
			code: 'CONFIRM_REQUIRED',
			message: '\'manage_window:close\' needs user confirmation, which was not granted.',
			hint: 'user said no',
		});
	});

	it('asks the confirm broker for the tool and action', async () => {
		const {server, registrations} = makeFakeServer();
		const {handler} = recordingHandler();
		const requests: ConfirmRequest[] = [];
		const confirm: ConfirmFn = async (request) => {
			requests.push(request);
			return {allow: true};
		};

		registerCataloguedTool(server, catalogEntry('manage_window'), handler, {
			policy: makePolicy({toolsets: ['core']}),
			platform: 'win32',
			inputSchema: INPUT_SCHEMA,
			confirm,
		});

		await soleRegistration(registrations).handler({action: 'close'}, {});
		expect(requests).toEqual([{tool: 'manage_window', action: 'close', args: {action: 'close'}}]);
	});
});

// ─── registerCataloguedTool: M6 call-time guards ────────────────────────────────

describe('registerCataloguedTool M6 call-time guards', () => {
	it('fails closed through the default broker when the server cannot elicit', async () => {
		// The recording fake has no elicitation surface: the M6 default
		// broker must deny the confirm set instead of assuming consent.
		const {server, registrations} = makeFakeServer();
		const {handler, calls} = recordingHandler();
		registerCataloguedTool(server, catalogEntry('run_powershell'), handler, {
			policy: makePolicy({toolsets: ['all'], enableShell: true}),
			platform: 'win32',
			inputSchema: INPUT_SCHEMA,
		});

		const result = await soleRegistration(registrations).handler({command: 'Get-Process'}, {});
		expect(calls).toHaveLength(0);
		expect(result.isError).toBe(true);
		expect(errorPayload(result)).toEqual({
			code: 'CONFIRM_REQUIRED',
			message: '\'run_powershell\' needs user confirmation, which was not granted.',
			hint: 'the connected client cannot be asked for confirmation (no elicitation support), and confirmMode \'elicit\' denies instead of assuming consent.'
				+ ' Use an elicitation-capable client, or set confirmMode \'allow\' only if unattended destructive actions are acceptable.',
		});
	});

	it('allows through the default broker when the elicited user accepts', async () => {
		const {surface, count} = acceptingSurface();
		const {server, registrations} = makeFakeServer(surface);
		const {handler, calls} = recordingHandler();
		registerCataloguedTool(server, catalogEntry('run_powershell'), handler, {
			policy: makePolicy({toolsets: ['all'], enableShell: true}),
			platform: 'win32',
			inputSchema: INPUT_SCHEMA,
		});

		const result = await soleRegistration(registrations).handler({command: 'Get-Process'}, {});
		expect(result.isError).toBeUndefined();
		expect(calls).toHaveLength(1);
		// The broker really elicited; the allow is not a v1 stub.
		expect(count()).toBe(1);
	});

	it('maps a scripted POLICY_DENIED verdict to the policy-denied result', async () => {
		const {server, registrations} = makeFakeServer();
		const {handler, calls} = recordingHandler();
		const refuse: ConfirmFn = async () => ({allow: false, code: 'POLICY_DENIED', reason: 'the profile forbids shell'});
		registerCataloguedTool(server, catalogEntry('run_powershell'), handler, {
			policy: makePolicy({toolsets: ['all'], enableShell: true}),
			platform: 'win32',
			inputSchema: INPUT_SCHEMA,
			confirm: refuse,
		});

		const result = await soleRegistration(registrations).handler({command: 'Get-Process'}, {});
		expect(calls).toHaveLength(0);
		expect(errorPayload(result)).toEqual({
			code: 'POLICY_DENIED',
			message: '\'run_powershell\' was denied by the effective policy.',
			hint: 'the profile forbids shell',
		});
	});

	it('denies the confirm set through the default broker under confirmMode deny', async () => {
		const {server, registrations} = makeFakeServer();
		const {handler, calls} = recordingHandler();
		registerCataloguedTool(server, catalogEntry('run_powershell'), handler, {
			policy: makePolicy({toolsets: ['all'], enableShell: true, confirmMode: 'deny'}),
			platform: 'win32',
			inputSchema: INPUT_SCHEMA,
		});

		const result = await soleRegistration(registrations).handler({command: 'Get-Process'}, {});
		expect(calls).toHaveLength(0);
		expect(errorPayload(result)).toEqual({
			code: 'POLICY_DENIED',
			message: '\'run_powershell\' was denied by the effective policy.',
			hint: 'the effective policy sets confirmMode \'deny\', which refuses this destructive action without asking.'
				+ ' Enable it via the policy file (confirmMode elicit on an elicitation-capable client), or run a profile that permits it.',
		});
	});

	it('throttles behind a shared per-tier limiter across tools (the proxy wiring)', async () => {
		const {server, registrations} = makeFakeServer();
		const now = 0;
		const limiter = createRateLimiter({config: {write: {capacity: 1, refillIntervalMs: 60_000}}, now: () => now});
		const policy = makePolicy({toolsets: ['all']});
		registerCataloguedTool(server, catalogEntry('clipboard_write'), () => ({ok: 'clipboard'}), {
			policy, platform: 'win32', inputSchema: INPUT_SCHEMA, rateLimiter: limiter,
		});
		registerCataloguedTool(server, catalogEntry('notify'), () => ({ok: 'notify'}), {
			policy, platform: 'win32', inputSchema: INPUT_SCHEMA, rateLimiter: limiter,
		});
		expect(registrations).toHaveLength(2);

		// The single 'write' token goes to whichever tool calls first…
		const first = await registrationByName(registrations, 'clipboard_write').handler({text: 'hi'}, {});
		expect(first.isError).toBeUndefined();

		// …so the OTHER tool is over the shared budget, not its own.
		const second = await registrationByName(registrations, 'notify').handler({title: 'hi', message: 'done'}, {});
		expect(second.isError).toBe(true);
		expect(errorPayload(second)).toEqual({
			code: 'POLICY_DENIED',
			message: '\'notify\' is over the \'write\' action-tier rate budget for this server.',
			hint: 'Wait about 60s and retry, or continue with actions in other tiers; the budget refills over time.',
		});
	});

	it('still lets a test inject the v1 all-allow stub', async () => {
		const {server, registrations} = makeFakeServer();
		const {handler, calls} = recordingHandler();
		registerCataloguedTool(server, catalogEntry('run_powershell'), handler, {
			policy: makePolicy({toolsets: ['all'], enableShell: true}),
			platform: 'win32',
			inputSchema: INPUT_SCHEMA,
			confirm: allowAllConfirm,
		});

		const result = await soleRegistration(registrations).handler({command: 'Get-Process'}, {});
		expect(calls).toHaveLength(1);
		expect(result.isError).toBeUndefined();
	});
});
