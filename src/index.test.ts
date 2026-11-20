import {describe, expect, it} from 'vitest';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {type McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import type {
	InitializeResult,
	JSONRPCMessage,
	JSONRPCRequest,
	JSONRPCResponse,
	ListPromptsResult,
	ListResourcesResult,
	ListToolsResult,
	ReadResourceResult,
} from '@modelcontextprotocol/sdk/types.js';
import {TOOL_CATALOG} from './core/catalog.js';
import {
	TOOL_NAMES,
	type Platform,
	type PolicyConfig,
	type Toolset,
} from './core/types.js';
import {SERVER_INSTRUCTIONS} from './instructions.js';
import {createServer} from './index.js';

/**
 * M2.5 / WS2.5 assembly expectations for `createServer`:
 *
 * - builds without a policy and serves the legacy M2+M7+M8 surface (every
 *   catalogued tool for the current platform — all 49 on win32, which is
 *   what the e2e tools/list test commits to);
 * - an EXPLICIT policy filters the surface (the documented policy-gated
 *   path — the default deliberately does not shrink to the loader's
 *   core-only standard surface);
 * - sends the routing instructions in InitializeResult;
 * - registers the policy://effective, status, catalog://tools,
 *   workflows://list and cdp://status resources as JSON, and serves the
 *   computer-use and workflows prompts.
 *
 * Runs against a real McpServer over an in-memory transport pair — the
 * same wiring the stdio/HTTP transports use.
 */

/** Minimal policy literal; only the fields under test vary. */
function makePolicy({toolsets}: {toolsets: readonly Toolset[]}): PolicyConfig {
	return {
		profile: 'standard',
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
		confirmMode: 'elicit',
		warnings: [],
	};
}

/** A client paired with a createServer-built server over in-memory transport. */
async function connect(options?: Parameters<typeof createServer>[0]): Promise<{
	sendRequest: <T>(message: JSONRPCRequest) => Promise<T>;
	close: () => Promise<void>;
}> {
	const server: McpServer = createServer(options);
	const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
	await server.connect(serverTransport);

	const sendRequest = async <T>(message: JSONRPCRequest): Promise<T> => new Promise((resolve, reject) => {
		clientTransport.onmessage = (response: JSONRPCMessage) => {
			const typedResponse = response as JSONRPCResponse;
			if ('result' in typedResponse) {
				resolve(typedResponse.result as T);
				return;
			}

			reject(new Error('No result in response'));
		};

		clientTransport.onerror = (err: Error) => {
			reject(err);
		};

		clientTransport.send(message).catch((err: unknown) => {
			reject(err instanceof Error ? err : new Error(String(err)));
		});
	});

	return {
		sendRequest,
		async close() {
			await clientTransport.close();
			await server.close();
		},
	};
}

const TOOLS_LIST: JSONRPCRequest = {
	jsonrpc: '2.0',
	id: '1',
	method: 'tools/list',
	params: {},
};

const RESOURCES_LIST: JSONRPCRequest = {
	jsonrpc: '2.0',
	id: '2',
	method: 'resources/list',
	params: {},
};

/** The text of the first resource content (every server resource serves text). */
function firstText(result: ReadResourceResult): string | undefined {
	const content = result.contents[0];
	if (content === undefined || !('text' in content)) {
		return undefined;
	}

	return content.text;
}

describe('createServer without a policy (legacy default)', () => {
	it('builds and lists every catalogued tool for the current platform', async () => {
		const client = await connect();
		try {
			const result = await client.sendRequest<ListToolsResult>(TOOLS_LIST);

			const expected = TOOL_CATALOG
				.filter((entry) => entry.platforms.includes(process.platform as Platform))
				.map((entry) => entry.name);
			// On win32 this is exactly the committed 49-tool surface in
			// TOOL_NAMES order that the e2e tools/list test pins (the four
			// workflow_* tools are cross-platform, the three cdp_* win32-only).
			expect(result.tools.map((tool) => tool.name)).toEqual(expected);
			expect(result.tools).toHaveLength(expected.length);
			if (process.platform === 'win32') {
				expect(result.tools).toHaveLength(49);
			}

			expect(result.tools[0]?.name).toBe('computer');
			expect(result.tools[0]?.description).toEqual(expect.any(String));
		} finally {
			await client.close();
		}
	});

	it('serves the routing guide as the initialize instructions', async () => {
		const client = await connect();
		try {
			const result = await client.sendRequest<InitializeResult>({
				jsonrpc: '2.0',
				id: '3',
				method: 'initialize',
				params: {
					protocolVersion: '2025-06-18',
					capabilities: {},
					clientInfo: {name: 'test-client', version: '0.0.0'},
				},
			});

			expect(result.instructions).toBe(SERVER_INSTRUCTIONS);
		} finally {
			await client.close();
		}
	});
});

// ─── The documented explicit-policy path ────────────────────────────────────────

describe('createServer with an explicit policy', () => {
	it('filters the surface to the policy (core-only keeps the core toolset)', async () => {
		const client = await connect({policy: makePolicy({toolsets: ['core']})});
		try {
			const result = await client.sendRequest<ListToolsResult>(TOOLS_LIST);

			// The explicit-policy surface: the loader's standard default
			// shrinks tools/list to the core toolset — the 14 everywhere-
			// platform v1 core tools (the 11 originals plus, on win32,
			// the M5b sidecar trio snapshot/act/wait, declared win32-only),
			// followed by the five M7.2 consolidated v2 tools, which are
			// cross-platform core (19 on win32). The no-policy default
			// deliberately does NOT do this (M2 parity).
			expect(result.tools.map((tool) => tool.name)).toEqual([
				'computer',
				'list_windows',
				'manage_window',
				'open_application',
				'clipboard_read',
				'clipboard_write',
				'system_info',
				'computer_batch',
				'list_displays',
				'fill_form',
				'multi_select',
				...(process.platform === 'win32' ? (['snapshot', 'act', 'wait'] as const) : []),
				'window',
				'app',
				'clipboard',
				'system',
				'batch',
			]);
		} finally {
			await client.close();
		}
	});
});

// ─── Resources ──────────────────────────────────────────────────────────────────

describe('createServer resources', () => {
	it('lists policy, status, catalog, workflows and cdp status resources', async () => {
		const client = await connect();
		try {
			const result = await client.sendRequest<ListResourcesResult>(RESOURCES_LIST);
			const uris = result.resources.map((resource) => resource.uri);

			expect(uris).toContain('policy://effective');
			expect(uris).toContain('status://current');
			expect(uris).toContain('catalog://tools');
			expect(uris).toContain('workflows://list');
			expect(uris).toContain('cdp://status');
		} finally {
			await client.close();
		}
	});

	it('serves policy://effective as JSON with the policy and its warnings', async () => {
		const client = await connect();
		try {
			const result = await client.sendRequest<ReadResourceResult>({
				jsonrpc: '2.0',
				id: '4',
				method: 'resources/read',
				params: {uri: 'policy://effective'},
			});

			const text = firstText(result);
			expect(text).toEqual(expect.any(String));
			const payload = JSON.parse(text ?? '') as {
				policy: {profile: string; toolsets: string[]; warnings: unknown[]};
				errors: unknown[];
			};
			expect(payload.policy.profile).toEqual(expect.any(String));
			expect(payload.policy.toolsets).toEqual(expect.any(Array));
			expect(Array.isArray(payload.errors)).toBe(true);
		} finally {
			await client.close();
		}
	});

	it('serves status as JSON with platform, auth mode and the effective policy', async () => {
		const client = await connect();
		try {
			const result = await client.sendRequest<ReadResourceResult>({
				jsonrpc: '2.0',
				id: '5',
				method: 'resources/read',
				params: {uri: 'status://current'},
			});

			const text = firstText(result);
			expect(text).toEqual(expect.any(String));
			const payload = JSON.parse(text ?? '') as {
				platform: string;
				authMode: string;
				registrationSurface: string;
				policy: {warnings: unknown[]};
				policyErrors: unknown[];
			};
			expect(payload.platform).toBe(process.platform);
			expect(payload.authMode).toBe('stdio');
			// No explicit policy was supplied: the legacy M2 surface governs
			// registration, and the resource says so.
			expect(payload.registrationSurface).toBe('legacy-default');
			expect(Array.isArray(payload.policy.warnings)).toBe(true);
			expect(Array.isArray(payload.policyErrors)).toBe(true);
		} finally {
			await client.close();
		}
	});

	it('reports the policy surface when an explicit policy governs registration', async () => {
		const client = await connect({policy: makePolicy({toolsets: ['core']})});
		try {
			const result = await client.sendRequest<ReadResourceResult>({
				jsonrpc: '2.0',
				id: '6',
				method: 'resources/read',
				params: {uri: 'status://current'},
			});

			const payload = JSON.parse(firstText(result) ?? '') as {registrationSurface: string};
			expect(payload.registrationSurface).toBe('policy');
		} finally {
			await client.close();
		}
	});

	it('serves catalog://tools with every catalogued name (49) in registration order', async () => {
		const client = await connect();
		try {
			const result = await client.sendRequest<ReadResourceResult>({
				jsonrpc: '2.0',
				id: '7',
				method: 'resources/read',
				params: {uri: 'catalog://tools'},
			});

			// M7.4 / M8: the FULL catalog — the whole 49-entry surface before
			// platform/policy filtering, in registration order. The
			// difference between this list and tools/list is exactly what
			// the effective policy disabled.
			const payload = JSON.parse(firstText(result) ?? '') as {
				count: number;
				tools: {name: string; toolset: string; readOnly: boolean}[];
			};
			expect(payload.count).toBe(49);
			expect(payload.tools.map((tool) => tool.name)).toEqual([...TOOL_NAMES]);
			// Every row is a well-formed catalog summary.
			for (const tool of payload.tools) {
				expect(tool.toolset).toEqual(expect.any(String));
				expect(typeof tool.readOnly).toBe('boolean');
			}
		} finally {
			await client.close();
		}
	});

	it('serves workflows://list as the workflow_list JSON payload', async () => {
		const client = await connect();
		try {
			const result = await client.sendRequest<ReadResourceResult>({
				jsonrpc: '2.0',
				id: '10',
				method: 'resources/read',
				params: {uri: 'workflows://list'},
			});

			const payload = JSON.parse(firstText(result) ?? '') as {
				ok: boolean;
				dir: string;
				workflows: unknown[];
				count: number;
				invalid: unknown[];
			};
			expect(typeof payload.ok).toBe('boolean');
			expect(payload.dir).toEqual(expect.any(String));
			expect(Array.isArray(payload.workflows)).toBe(true);
			expect(Array.isArray(payload.invalid)).toBe(true);
			expect(payload.count).toBe(payload.workflows.length);
		} finally {
			await client.close();
		}
	});

	it('serves cdp://status with the debug endpoint, allowlist and session state', async () => {
		const client = await connect();
		try {
			const result = await client.sendRequest<ReadResourceResult>({
				jsonrpc: '2.0',
				id: '11',
				method: 'resources/read',
				params: {uri: 'cdp://status'},
			});

			const payload = JSON.parse(firstText(result) ?? '') as {
				debugEndpoint: string;
				allowedOrigins: string[];
				session: object;
			};
			expect(payload.debugEndpoint).toBe(`http://127.0.0.1:${process.env.COMPUTER_USE_CDP_PORT ?? '9222'}`);
			expect(Array.isArray(payload.allowedOrigins)).toBe(true);
			expect(payload.session).toEqual(expect.any(Object));
		} finally {
			await client.close();
		}
	});
});

// ─── Prompts ──────────────────────────────────────────────────────────────────────

describe('createServer prompts', () => {
	it('lists the computer-use and workflows prompts', async () => {
		const client = await connect();
		try {
			const result = await client.sendRequest<ListPromptsResult>({
				jsonrpc: '2.0',
				id: '8',
				method: 'prompts/list',
				params: {},
			});

			expect(result.prompts).toHaveLength(2);
			expect(result.prompts[0]).toMatchObject({
				name: 'computer-use',
				title: 'Computer use',
				description: expect.any(String),
			});
			expect(result.prompts[1]).toMatchObject({
				name: 'workflows',
				title: 'Workflows',
				description: expect.any(String),
			});
		} finally {
			await client.close();
		}
	});

	it('serves computer-use as a user-role bootstrap message', async () => {
		const client = await connect();
		try {
			const result = await client.sendRequest<{messages: {role: string; content: {type: string; text: string}}[]}>({
				jsonrpc: '2.0',
				id: '9',
				method: 'prompts/get',
				params: {name: 'computer-use'},
			});

			// M7.4: the session bootstrap — a user message a client can
			// paste as the first task, routed to the v2 names (system,
			// window, app, clipboard, batch) like SERVER_INSTRUCTIONS.
			expect(result.messages).toHaveLength(1);
			const message = result.messages[0]!;
			expect(message.role).toBe('user');
			expect(message.content.type).toBe('text');
			expect(message.content.text).toContain('Call system (v1 alias system_info) first');
			expect(message.content.text).toContain('window with action "list"');
			expect(message.content.text).toContain('policy://effective');
		} finally {
			await client.close();
		}
	});

	it('serves workflows as a user-role list/migrate/save/run guide', async () => {
		const client = await connect();
		try {
			const result = await client.sendRequest<{messages: {role: string; content: {type: string; text: string}}[]}>({
				jsonrpc: '2.0',
				id: '12',
				method: 'prompts/get',
				params: {name: 'workflows'},
			});

			expect(result.messages).toHaveLength(1);
			const message = result.messages[0]!;
			expect(message.role).toBe('user');
			expect(message.content.type).toBe('text');
			for (const tool of ['workflow_list', 'workflow_migrate', 'workflow_save', 'workflow_run']) {
				expect(message.content.text).toContain(tool);
			}

			expect(message.content.text).toContain('FINGERPRINT_MISMATCH');
			expect(message.content.text).toContain('.bak');
		} finally {
			await client.close();
		}
	});
});
