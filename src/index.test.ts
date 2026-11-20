import {describe, expect, it} from 'vitest';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {type McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import type {
	InitializeResult,
	JSONRPCMessage,
	JSONRPCRequest,
	JSONRPCResponse,
	ListResourcesResult,
	ListToolsResult,
	ReadResourceResult,
} from '@modelcontextprotocol/sdk/types.js';
import {TOOL_CATALOG} from './core/catalog.js';
import {type Platform, type PolicyConfig, type Toolset} from './core/types.js';
import {SERVER_INSTRUCTIONS} from './instructions.js';
import {createServer} from './index.js';

/**
 * M2.5 / WS2.5 assembly expectations for `createServer`:
 *
 * - builds without a policy and serves the legacy M2 surface (every
 *   catalogued tool for the current platform — all 37 on win32, which is
 *   what the e2e tools/list test commits to);
 * - an EXPLICIT policy filters the surface (the documented policy-gated
 *   path — the default deliberately does not shrink to the loader's
 *   core-only standard surface);
 * - sends the routing instructions in InitializeResult;
 * - registers the policy://effective and status resources as JSON.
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
			// On win32 this is exactly the committed 37-tool surface in
			// TOOL_NAMES order that the e2e tools/list test pins.
			expect(result.tools.map((tool) => tool.name)).toEqual(expected);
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
			// shrinks tools/list to the core toolset — the 11
			// everywhere-platform core tools plus, on win32, the M5b
			// sidecar trio (snapshot/act/wait, declared win32-only). The
			// no-policy default deliberately does NOT do this (M2 parity).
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
			]);
		} finally {
			await client.close();
		}
	});
});

// ─── Resources ──────────────────────────────────────────────────────────────────

describe('createServer resources', () => {
	it('lists policy://effective and the status resource', async () => {
		const client = await connect();
		try {
			const result = await client.sendRequest<ListResourcesResult>(RESOURCES_LIST);
			const uris = result.resources.map((resource) => resource.uri);

			expect(uris).toContain('policy://effective');
			expect(uris).toContain('status://current');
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
});
