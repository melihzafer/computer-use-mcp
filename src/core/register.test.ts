import {describe, expect, it} from 'vitest';
import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import {TOOL_CATALOG} from './catalog.js';
import {isToolError, toToolErrorResult, toolError} from './errors.js';
import type {ConfirmFn, ConfirmRequest, ToolInputSchema} from './register.js';
import {registerCataloguedTool, visibleCatalogEntries} from './register.js';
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
 * catalog winning, and passes everything else through untouched.
 *
 * The server is a recording fake — no SDK instance is spun up, and the
 * catalog/policy under test are the real frozen modules.
 */

// ─── Fixtures ───────────────────────────────────────────────────────────────────

/** Minimal policy literal; only the fields under test vary. */
function makePolicy({toolsets, enableShell = false}: {toolsets: readonly Toolset[]; enableShell?: boolean}): PolicyConfig {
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
		confirmMode: 'elicit',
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

/** A server that just records registrations instead of serving them. */
function makeFakeServer(): {server: McpServer; registrations: FakeRegistration[]} {
	const registrations: FakeRegistration[] = [];
	const server = {
		registerTool(name: string, config: FakeRegistration['config'], handler: FakeRegistration['handler']) {
			registrations.push({name, config, handler});
		},
	};

	return {server: server as unknown as McpServer, registrations};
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

	it('maps an unknown error to INTERNAL without leaking it', () => {
		const result = toToolErrorResult(new Error('SECRET detail from src/private.ts:9'));
		expect(result.isError).toBe(true);
		expect(errorPayload(result).code).toBe('INTERNAL');
		expect(JSON.stringify(result)).not.toContain('SECRET');
		expect(JSON.stringify(result)).not.toContain('private.ts');
	});

	it('maps a non-object throw to INTERNAL with no stack leakage', () => {
		const result = toToolErrorResult('at Object.<anonymous> (secret.js:1:2)');
		expect(errorPayload(result).code).toBe('INTERNAL');
		expect(JSON.stringify(result)).not.toContain('secret.js');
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
		expect(registration.config.description).toBe('Read the current text content of the clipboard.');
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

	it('maps an unknown handler error to INTERNAL without leaking it', async () => {
		const {server, registrations} = makeFakeServer();
		registerCataloguedTool(server, catalogEntry('clipboard_read'), () => {
			throw new Error('SECRET stack fragment from src/private.ts:9');
		}, {
			policy: makePolicy({toolsets: ['core']}),
			platform: 'win32',
			inputSchema: INPUT_SCHEMA,
		});

		const result = await soleRegistration(registrations).handler({}, {});
		expect(result.isError).toBe(true);
		expect(errorPayload(result).code).toBe('INTERNAL');
		expect(JSON.stringify(result)).not.toContain('SECRET');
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
		expect(requests).toEqual([{tool: 'manage_window', action: 'close'}]);
	});
});
