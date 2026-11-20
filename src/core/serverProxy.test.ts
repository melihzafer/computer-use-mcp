import {describe, expect, it} from 'vitest';
import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import {TOOL_CATALOG} from './catalog.js';
import {toolError} from './errors.js';
import type {ToolInputSchema} from './register.js';
import {createPolicyAwareServer, LEGACY_DEFAULT_POLICY, type ToolRegistrar} from './serverProxy.js';
import {
	TOOL_NAMES, type McpToolAnnotations, type PolicyConfig, type Toolset,
} from './types.js';

/**
 * M2.5 / WS2.5 expectations for the assembly proxy:
 *
 * - denied (toolset/flag) and wrong-platform tools are skipped;
 * - visible tools register with the catalog title/description, the four
 *   merged MCP hints (catalog wins) and the caller's untouched inputSchema;
 * - the handler runs behind the WS2.2 interceptor reused from register.ts
 *   (confirm stub allows; ToolErrors map to isError results);
 * - the legacy default policy keeps all 34 catalogued tools registered;
 * - uncatalogued names fail closed.
 *
 * The server is a recording fake; the catalog and policy modules under
 * test are the real frozen ones. Platform is pinned per test so the
 * expectations hold on every OS.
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

/**
 * The proxy's registerTool with the SDK generics erased: tests pass the
 * permissive handlers the runtime interceptor accepts (plain-object
 * returns), which the SDK callback type deliberately cannot express.
 */
type ErasedRegisterTool = (
	name: string,
	config: {title?: string; description?: string; inputSchema?: ToolInputSchema; annotations?: McpToolAnnotations},
	handler: (args: Record<string, unknown>, extra: unknown) => unknown,
) => unknown;

function registerOn(proxy: ToolRegistrar): ErasedRegisterTool {
	return proxy.registerTool as unknown as ErasedRegisterTool;
}

/** Sentinel schema proving the caller's inputSchema is handed through. */
const INPUT_SCHEMA: ToolInputSchema = {};

/** The single registration a successful proxy call produced. */
function soleRegistration(registrations: FakeRegistration[]): FakeRegistration {
	expect(registrations).toHaveLength(1);
	const [registration] = registrations;
	if (registration === undefined) {
		throw new Error('expected exactly one registration');
	}

	return registration;
}

/** The structuredContent.error payload of an error result. */
function errorPayload(result: CallToolResult): {code: string; message: string} {
	return (result.structuredContent as {error: {code: string; message: string}}).error;
}

/** One entry from the frozen catalog; fails loudly if the name drifts. */
function catalogEntry(name: string): (typeof TOOL_CATALOG)[number] {
	const found = TOOL_CATALOG.find((candidate) => candidate.name === name);
	if (found === undefined) {
		throw new Error(`catalog is missing '${name}'`);
	}

	return found;
}

// ─── Filtering ──────────────────────────────────────────────────────────────────

describe('createPolicyAwareServer filtering', () => {
	it('skips a tool whose toolset the policy denies', () => {
		const {server, registrations} = makeFakeServer();
		const register = registerOn(createPolicyAwareServer(server, {policy: makePolicy({toolsets: ['core']}), platform: 'win32'}));

		register('ocr', {inputSchema: INPUT_SCHEMA}, () => ({content: []}));

		expect(registrations).toHaveLength(0);
	});

	it('skips a tool that does not declare the platform', () => {
		const {server, registrations} = makeFakeServer();
		const register = registerOn(createPolicyAwareServer(server, {policy: makePolicy({toolsets: ['all']}), platform: 'linux'}));

		// ocr is WINDOWS_ONLY per the catalog.
		register('ocr', {inputSchema: INPUT_SCHEMA}, () => ({content: []}));

		expect(registrations).toHaveLength(0);
	});

	it('keeps a flag-gated tool absent until the flag is enabled', () => {
		const {server, registrations} = makeFakeServer();
		const denying = registerOn(createPolicyAwareServer(server, {policy: makePolicy({toolsets: ['all']}), platform: 'win32'}));
		denying('run_powershell', {inputSchema: INPUT_SCHEMA}, () => ({content: []}));
		expect(registrations).toHaveLength(0);

		const enabling = registerOn(createPolicyAwareServer(server, {policy: makePolicy({toolsets: ['all'], enableShell: true}), platform: 'win32'}));
		enabling('run_powershell', {inputSchema: INPUT_SCHEMA}, () => ({content: []}));
		expect(registrations).toHaveLength(1);
	});

	it('fails closed on uncatalogued names instead of forwarding them', () => {
		const {server, registrations} = makeFakeServer();
		const register = registerOn(createPolicyAwareServer(server, {policy: makePolicy({toolsets: ['all']}), platform: 'win32'}));

		// Nothing reaches the server; the returned handle is inert.
		const handle = register('not_a_catalogued_tool', {inputSchema: INPUT_SCHEMA}, () => ({content: []}));
		expect(registrations).toHaveLength(0);
		expect(handle).toBeTypeOf('object');
	});
});

// ─── Metadata merging ───────────────────────────────────────────────────────────

describe('createPolicyAwareServer metadata', () => {
	it('registers allowed tools with the catalog metadata, merged hints and the caller schema', () => {
		const {server, registrations} = makeFakeServer();
		const register = registerOn(createPolicyAwareServer(server, {policy: makePolicy({toolsets: ['core']}), platform: 'win32'}));

		register('clipboard_read', {
			title: 'Caller Title (ignored)',
			description: 'Caller description (ignored)',
			inputSchema: INPUT_SCHEMA,
			// The catalog wins on all four MCP hint keys.
			annotations: {
				readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true,
			},
		}, () => ({content: []}));

		const registration = soleRegistration(registrations);
		expect(registration.name).toBe('clipboard_read');
		expect(registration.config.title).toBe(catalogEntry('clipboard_read').title);
		expect(registration.config.description).toBe(catalogEntry('clipboard_read').description);
		expect(registration.config.annotations).toEqual({
			readOnlyHint: true,
			destructiveHint: false,
			idempotentHint: true,
			openWorldHint: false,
		});
		expect(registration.config.inputSchema).toBe(INPUT_SCHEMA);
	});

	it('keeps all 34 catalogued tools under the legacy default policy on win32', () => {
		const {server, registrations} = makeFakeServer();
		const register = registerOn(createPolicyAwareServer(server, {policy: LEGACY_DEFAULT_POLICY, platform: 'win32'}));

		for (const name of TOOL_NAMES) {
			register(name, {inputSchema: INPUT_SCHEMA}, () => ({content: []}));
		}

		// M2 behaviour-parity: the legacy default keeps the full 34-tool
		// surface (in registration order), not the loader's core default.
		expect(registrations.map((registration) => registration.name)).toEqual([...TOOL_NAMES]);
	});
});

// ─── Handler interception ───────────────────────────────────────────────────────

describe('createPolicyAwareServer handler interception', () => {
	it('runs visible handlers through the reused WS2.2 interceptor', async () => {
		const {server, registrations} = makeFakeServer();
		const register = registerOn(createPolicyAwareServer(server, {policy: makePolicy({toolsets: ['core']}), platform: 'win32'}));

		register('clipboard_read', {inputSchema: INPUT_SCHEMA}, () => ({ok: true, count: 3}));

		const result = await soleRegistration(registrations).handler({}, {});
		expect(result.isError).toBeUndefined();
		expect(result.content).toEqual([{type: 'text', text: '{"ok":true,"count":3}'}]);
		expect(result.structuredContent).toEqual({ok: true, count: 3});
	});

	it('maps a thrown ToolError to a compact isError result', async () => {
		const {server, registrations} = makeFakeServer();
		const register = registerOn(createPolicyAwareServer(server, {policy: makePolicy({toolsets: ['core']}), platform: 'win32'}));

		register('clipboard_read', {inputSchema: INPUT_SCHEMA}, () => {
			// The frozen contract says handlers throw the plain ToolError shape.
			// eslint-disable-next-line @typescript-eslint/only-throw-error
			throw toolError('POLICY_DENIED', 'shell is disabled', {hint: 'set the enable flag'});
		});

		const result = await soleRegistration(registrations).handler({}, {});
		expect(result.isError).toBe(true);
		expect(errorPayload(result)).toEqual({code: 'POLICY_DENIED', message: 'shell is disabled', hint: 'set the enable flag'});
	});

	it('lets the default confirm stub allow every call (v1 parity)', async () => {
		const {server, registrations} = makeFakeServer();
		const register = registerOn(createPolicyAwareServer(server, {policy: makePolicy({toolsets: ['core']}), platform: 'win32'}));

		let calls = 0;
		register('clipboard_read', {inputSchema: INPUT_SCHEMA}, () => {
			calls += 1;
			return {ok: true};
		});

		await soleRegistration(registrations).handler({text: 'hi'}, {requestId: 'r1'});
		expect(calls).toBe(1);
	});
});
