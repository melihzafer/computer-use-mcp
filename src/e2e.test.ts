import {
	describe, test, expect, beforeEach, afterEach,
} from 'vitest';
import type {
	JSONRPCMessage,
	JSONRPCRequest,
	JSONRPCResponse,
	ListToolsResult,
} from '@modelcontextprotocol/sdk/types.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {execFileSync, spawn} from 'node:child_process';
import {existsSync, mkdirSync, rmSync} from 'node:fs';
import * as path from 'node:path';
import {createServer} from './index.js';

type MCPClient = {
	sendRequest: <T>(message: JSONRPCRequest) => Promise<T>;
	close: () => Promise<void>;
};

/**
 * Creates an MCP client that communicates with a spawned process via stdin/stdout
 */
function createProcessBasedClient(
	serverProcess: ReturnType<typeof spawn>,
	cleanup?: () => void,
): MCPClient {
	let requestId = 1;

	const pendingRequests = new Map<string, {resolve: (value: any) => void; reject: (error: any) => void}>();

	// Handle server responses
	serverProcess.stdout?.on('data', (data) => {
		const lines = data.toString().split('\n').filter((line: string) => line.trim());

		for (const line of lines) {
			try {
				const response = JSON.parse(line);
				if (response.id && pendingRequests.has(response.id)) {
					const {resolve, reject} = pendingRequests.get(response.id)!;
					pendingRequests.delete(response.id);
					if ('result' in response) {
						resolve(response.result);
					} else if ('error' in response) {
						reject(new Error(response.error.message || 'Unknown error'));
					}
				}
			} catch {
				// Ignore non-JSON lines
			}
		}
	});

	const sendRequest = async <T>(message: JSONRPCRequest): Promise<T> => {
		return new Promise((resolve, reject) => {
			// eslint-disable-next-line no-plusplus
			const id = (requestId++).toString();
			const requestWithId = {...message, id};

			pendingRequests.set(id, {resolve: resolve as any, reject: reject as any});

			try {
				serverProcess.stdin?.write(`${JSON.stringify(requestWithId)}\n`);
			} catch (e: unknown) {
				pendingRequests.delete(id);
				reject(e instanceof Error ? e : new Error(String(e)));
			}

			// Timeout
			setTimeout(() => {
				if (pendingRequests.has(id)) {
					pendingRequests.delete(id);
					reject(new Error('Request timeout'));
				}
			}, 10_000);
		});
	};

	return {
		sendRequest,
		async close() {
			try {
				serverProcess.kill();
			} catch {
				// Process might already be dead
			}

			// Run any additional cleanup
			if (cleanup) {
				cleanup();
			}
		},
	};
}

/**
 * Main test suite that runs the same tests across different deployment methods
 */
describe.each([
	{
		name: 'InMemory Transport',
		condition: true,
		async createClient(): Promise<MCPClient> {
			const server = createServer();
			const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
			await server.connect(serverTransport);

			const sendRequest = async <T>(message: JSONRPCRequest): Promise<T> => {
				return new Promise((resolve, reject) => {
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
			};

			return {
				sendRequest,
				close: async () => server.close(),
			};
		},
	},
	{
		name: 'MCP Bundle',
		// unzip-based bundling is only exercised on Unix, and only when explicitly requested
		condition: Boolean(process.env.RUN_MCPB_TEST) && process.platform !== 'win32',
		async createClient(): Promise<MCPClient> {
			// Build MCP Bundle if it doesn't exist
			if (!existsSync('computer-use-mcp.mcpb')) {
				execFileSync('npm', ['run', 'build:mcpb'], {stdio: 'inherit'});
			}

			// Extract MCP Bundle to test directory
			const testDir = 'test-mcpb-client';
			rmSync(testDir, {recursive: true, force: true});
			mkdirSync(testDir, {recursive: true});
			execFileSync('unzip', ['-q', 'computer-use-mcp.mcpb', '-d', testDir]);

			// Start the MCP server from the extracted MCP Bundle
			const serverProcess = spawn('node', [path.join(testDir, 'dist/main.js')], {
				stdio: ['pipe', 'pipe', 'pipe'],
				env: {...process.env},
			});

			return createProcessBasedClient(
				serverProcess,
				() => {
					rmSync(testDir, {recursive: true, force: true});
				},
			);
		},
	},
])('MCP Server Tests - $name', ({name, condition, createClient}) => {
	(condition ? describe : describe.skip)(`${name} Integration`, () => {
		let client: MCPClient;

		beforeEach(async () => {
			client = await createClient();
		}, 60_000);

		afterEach(async () => {
			if (client) {
				await client.close();
			}
		});

		test('should list available tools', async () => {
			const result = await client.sendRequest<ListToolsResult>({
				jsonrpc: '2.0',
				id: '1',
				method: 'tools/list',
				params: {},
			});

			expect(result.tools.map((t) => t.name)).toEqual([
				'computer',
				'list_windows',
				'manage_window',
				'open_application',
				'clipboard_read',
				'clipboard_write',
				'system_info',
				'computer_batch',
				'list_ui_elements',
				'ocr',
				'list_displays',
				'macro_save',
				'macro_list',
				'macro_run',
				'record_start',
				'record_stop',
				'desktop_state',
				'wait_for',
				'annotated_screenshot',
				'fill_form',
				'multi_select',
				'virtual_desktop',
				'run_powershell',
				'manage_process',
				'notify',
				'registry_read',
				'file_system',
				'web_scrape',
				'browser_tabs',
				'browser_navigate',
				'browser_snapshot',
				'browser_click',
				'browser_type',
				'browser_eval',
				'snapshot',
				'act',
				'wait',
				// M7.2: the five consolidated v2 tools, after every v1 tool.
				'window',
				'app',
				'clipboard',
				'system',
				'batch',
				// M8: the four workflow_* tools (cross-platform) then the
				// three cdp_* tools (win32-only), appended after `batch`
				// exactly as TOOL_NAMES / TOOL_CATALOG commit — 49 on win32.
				'workflow_run',
				'workflow_list',
				'workflow_save',
				'workflow_migrate',
				'cdp_snapshot',
				'cdp_act',
				'cdp_wait',
			]);
			expect(result.tools[0]).toMatchObject({
				name: 'computer',
				description: expect.any(String),
				inputSchema: expect.objectContaining({
					type: 'object',
				}),
			});
		}, 30_000);
	});
});
