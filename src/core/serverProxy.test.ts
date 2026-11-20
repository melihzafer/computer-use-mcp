import {describe, expect, it} from 'vitest';
import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import {createConfirmGrants, type ElicitationSurface} from '../safety/confirm.js';
import {createRateLimiter} from '../safety/rateLimit.js';
import {TOOL_CATALOG} from './catalog.js';
import {toolError} from './errors.js';
import {allowAllConfirm, type ToolInputSchema} from './register.js';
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
 * The M6 block locks the shared wiring: one confirm-grant store and one
 * optional rate limiter reach EVERY registration through the proxy, and
 * an injected confirm override still wins over the default broker.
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

/** The recorded registration for one tool name; fails loudly on drift. */
function registrationByName(registrations: FakeRegistration[], name: string): FakeRegistration {
	const registration = registrations.find((candidate) => candidate.name === name);
	if (registration === undefined) {
		throw new Error(`no registration recorded for '${name}'`);
	}

	return registration;
}

/** The nth recorded registration; fails loudly on drift. */
function registrationAt(registrations: FakeRegistration[], index: number): FakeRegistration {
	const registration = registrations.at(index);
	if (registration === undefined) {
		throw new Error(`no registration recorded at index ${index}`);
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

// ─── M6 wiring: shared grants, shared limiter, confirm override ──────────────────

describe('createPolicyAwareServer M6 wiring', () => {
	it('fails closed through the default broker when the server cannot elicit', async () => {
		// The recording fake has no elicitation surface, and the policy's
		// confirmMode is 'elicit': the confirm set must be refused.
		const {server, registrations} = makeFakeServer();
		const register = registerOn(createPolicyAwareServer(server, {policy: makePolicy({toolsets: ['all'], enableShell: true}), platform: 'win32'}));

		let calls = 0;
		register('run_powershell', {inputSchema: INPUT_SCHEMA}, () => {
			calls += 1;
			return {ok: true};
		});

		const result = await soleRegistration(registrations).handler({command: 'Get-Process'}, {});
		expect(calls).toBe(0);
		expect(result.isError).toBe(true);
		expect(errorPayload(result).code).toBe('CONFIRM_REQUIRED');
	});

	it('allows a confirm-set call when the inner-server fake elicits an accept', async () => {
		const {surface, count} = acceptingSurface();
		const {server, registrations} = makeFakeServer(surface);
		const register = registerOn(createPolicyAwareServer(server, {policy: makePolicy({toolsets: ['all'], enableShell: true}), platform: 'win32'}));

		register('run_powershell', {inputSchema: INPUT_SCHEMA}, () => ({ok: true}));

		const result = await soleRegistration(registrations).handler({command: 'Get-Process'}, {});
		expect(result.isError).toBeUndefined();
		// The broker really elicited through the unwrapped inner server.
		expect(count()).toBe(1);
	});

	it('passes one shared grant store to every registration', async () => {
		const {surface, count} = acceptingSurface();
		const {server, registrations} = makeFakeServer(surface);
		const register = registerOn(createPolicyAwareServer(server, {policy: makePolicy({toolsets: ['all'], enableShell: true}), platform: 'win32'}));

		// The same name registered twice is fine for the fake: what
		// matters is that both registrations consult ONE store.
		register('run_powershell', {inputSchema: INPUT_SCHEMA}, () => ({ok: 1}));
		register('run_powershell', {inputSchema: INPUT_SCHEMA}, () => ({ok: 2}));
		expect(registrations).toHaveLength(2);

		const first = await registrationAt(registrations, 0).handler({command: 'Get-Process', remember: true}, {});
		expect(first.isError).toBeUndefined();
		expect(count()).toBe(1);

		// The grant the first call earned is visible to the second
		// registration's broker — no fresh store, no second question.
		const second = await registrationAt(registrations, 1).handler({command: 'Get-Process'}, {});
		expect(second.isError).toBeUndefined();
		expect(count()).toBe(1);
	});

	it('honors an explicitly provided grant store', async () => {
		const {surface, count} = acceptingSurface();
		const {server, registrations} = makeFakeServer(surface);
		const grants = createConfirmGrants();
		grants.remember('run_powershell', undefined, 'Get-Process');
		const register = registerOn(createPolicyAwareServer(server, {
			policy: makePolicy({toolsets: ['all'], enableShell: true}),
			platform: 'win32',
			grants,
		}));

		register('run_powershell', {inputSchema: INPUT_SCHEMA}, () => ({ok: true}));

		const result = await soleRegistration(registrations).handler({command: 'Get-Process'}, {});
		expect(result.isError).toBeUndefined();
		// The pre-remembered grant short-circuits the elicitation.
		expect(count()).toBe(0);
	});

	it('shares one rate limiter across tools via the proxy', async () => {
		const {server, registrations} = makeFakeServer();
		const now = 0;
		const limiter = createRateLimiter({config: {write: {capacity: 1, refillIntervalMs: 60_000}}, now: () => now});
		const register = registerOn(createPolicyAwareServer(server, {
			policy: makePolicy({toolsets: ['all']}),
			platform: 'win32',
			rateLimiter: limiter,
		}));

		register('clipboard_write', {inputSchema: INPUT_SCHEMA}, () => ({ok: 'clipboard'}));
		register('notify', {inputSchema: INPUT_SCHEMA}, () => ({ok: 'notify'}));
		expect(registrations).toHaveLength(2);

		// The single 'write' token goes to the first tool…
		const first = await registrationByName(registrations, 'clipboard_write').handler({text: 'hi'}, {});
		expect(first.isError).toBeUndefined();

		// …so the OTHER tool is over the shared per-server budget.
		const second = await registrationByName(registrations, 'notify').handler({title: 'hi', message: 'done'}, {});
		expect(second.isError).toBe(true);
		expect(errorPayload(second)).toEqual({
			code: 'POLICY_DENIED',
			message: '\'notify\' is over the \'write\' action-tier rate budget for this server.',
			hint: 'Wait about 60s and retry, or continue with actions in other tiers; the budget refills over time.',
		});
	});

	it('still lets a caller inject the v1 all-allow stub through the proxy', async () => {
		// Without the override this exact setup fails closed (no elicitation
		// surface, confirmMode 'elicit'); the injected stub must win.
		const {server, registrations} = makeFakeServer();
		const register = registerOn(createPolicyAwareServer(server, {
			policy: makePolicy({toolsets: ['all'], enableShell: true}),
			platform: 'win32',
			confirm: allowAllConfirm,
		}));

		let calls = 0;
		register('run_powershell', {inputSchema: INPUT_SCHEMA}, () => {
			calls += 1;
			return {ok: true};
		});

		const result = await soleRegistration(registrations).handler({command: 'Get-Process'}, {});
		expect(result.isError).toBeUndefined();
		expect(calls).toBe(1);
	});
});
