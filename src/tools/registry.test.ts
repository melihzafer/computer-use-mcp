import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {
	beforeEach, describe, expect, it, vi,
} from 'vitest';
import type * as PowerShellModule from '../platform/win/ps.js';
import {PS_JSON_BEGIN, PS_JSON_END} from '../platform/win/ps.js';
import {
	registerRegistry,
	REGISTRY_READ_VALUE_SCRIPT,
	REGISTRY_READ_ALL_SCRIPT,
	REGISTRY_LIST_SCRIPT,
} from './registry.js';

const {runPowerShellJsonMock, assertActionAllowedMock, auditLogMock} = vi.hoisted(() => ({
	runPowerShellJsonMock: vi.fn(),
	assertActionAllowedMock: vi.fn(),
	auditLogMock: vi.fn(),
}));

vi.mock('../platform/win/ps.js', async (importOriginal) => {
	const actual = await importOriginal<typeof PowerShellModule>();
	return {...actual, runPowerShellJson: runPowerShellJsonMock};
});

vi.mock('../utils/guard.js', () => ({
	assertActionAllowed: assertActionAllowedMock,
	auditLog: auditLogMock,
}));

type ToolResult = {structuredContent: Record<string, unknown>};
type ToolHandler = (args: Record<string, unknown>) => Promise<ToolResult>;
type RunCall = [script: string, args: [path: string, valueName: string | null, maxEntries: number]];

function setupTool(): ToolHandler {
	let handler: ToolHandler | undefined;
	const server = {
		registerTool(_name: string, _config: unknown, registeredHandler: ToolHandler) {
			handler = registeredHandler;
		},
	};
	registerRegistry(server as unknown as McpServer);
	if (handler === undefined) {
		throw new Error('registerTool was never called');
	}

	return handler;
}

function lastRunCall(): RunCall {
	const call = runPowerShellJsonMock.mock.calls.at(-1);
	if (call === undefined) {
		throw new Error('runPowerShellJson was never called');
	}

	return call as unknown as RunCall;
}

const SCRIPTS = [
	['read-value', REGISTRY_READ_VALUE_SCRIPT],
	['read-all', REGISTRY_READ_ALL_SCRIPT],
	['list', REGISTRY_LIST_SCRIPT],
] as const;

// eslint-disable-next-line no-template-curly-in-string
const ALLOWED_TOKENS = ['${PS_JSON_BEGIN}', '${PS_JSON_END}'];

describe('registry PowerShell scripts (static contract)', () => {
	it.each(SCRIPTS)('%s script contains no runtime interpolation tokens', (_name, script) => {
		const tokens = script.match(/\$\{[^}]*\}/g) ?? [];
		for (const token of tokens) {
			expect(ALLOWED_TOKENS).toContain(token);
		}
	});

	it.each(SCRIPTS)('%s decodes CU_ARGS with the two-step form', (_name, script) => {
		expect(script).toContain('CU_ARGS');
		expect(script).toContain('$cuArgs');
		expect(script).toContain('$env:CU_ARGS');
		expect(script).toContain('$parsed = [System.Text.Encoding]::UTF8.GetString('
			+ '[System.Convert]::FromBase64String($env:CU_ARGS)) | ConvertFrom-Json');
		expect(script).toContain('$cuArgs = @($parsed)');
	});

	it.each(SCRIPTS)('%s is sentinel-framed', (_name, script) => {
		expect(script).toContain(`Write-Output '${PS_JSON_BEGIN}'`);
		expect(script).toContain(`Write-Output '${PS_JSON_END}'`);
	});
});

describe('registry_read handler', () => {
	let handler: ToolHandler;

	beforeEach(() => {
		runPowerShellJsonMock.mockReset();
		assertActionAllowedMock.mockReset();
		auditLogMock.mockReset();
		handler = setupTool();
	});

	it('carries a hostile path and a quoted value name as JSON args, never in script text', async () => {
		const hostilePath = 'HKLM:\\Soft’ware; Write-Output PWNED ; #';
		const hostileName = 'a\'b"c‘d’';
		runPowerShellJsonMock.mockResolvedValue({values: {}});

		await handler({action: 'read', path: hostilePath, value_name: hostileName});

		const [script, args] = lastRunCall();
		expect(script).toBe(REGISTRY_READ_VALUE_SCRIPT);
		expect(args).toEqual([hostilePath, hostileName, 200]);
		for (const scriptText of SCRIPTS.map((entry) => entry[1])) {
			expect(scriptText).not.toContain(hostilePath);
			expect(scriptText).not.toContain(hostileName);
			expect(scriptText).not.toContain('PWNED');
		}
	});

	it('surfaces a framed {error} payload as a tool error', async () => {
		runPowerShellJsonMock.mockResolvedValue({error: 'Access denied'});

		await expect(handler({action: 'list', path: 'HKLM:\\SOFTWARE'}))
			.rejects.toThrow(/registry_read error: Access denied/);
	});

	it('uses the read-all script and returns the values/count shape', async () => {
		runPowerShellJsonMock.mockResolvedValue({values: {A: 1, B: 'x'}, count: 2});

		const result = await handler({action: 'read', path: 'HKLM:\\SOFTWARE'});
		const [script, args] = lastRunCall();
		expect(script).toBe(REGISTRY_READ_ALL_SCRIPT);
		expect(args).toEqual(['HKLM:\\SOFTWARE', null, 200]);
		expect(result.structuredContent).toEqual({
			path: 'HKLM:\\SOFTWARE',
			values: {A: 1, B: 'x'},
			count: 2,
		});
		expect(assertActionAllowedMock).toHaveBeenCalledWith('registry_read', 'read');
		expect(auditLogMock).toHaveBeenCalledWith(expect.objectContaining({tool: 'registry_read', action: 'read'}));
	});

	it('uses the list script and returns the subkeys/value_names shape', async () => {
		runPowerShellJsonMock.mockResolvedValue({subkeys: ['Sub'], value_names: ['Name']});

		const result = await handler({action: 'list', path: 'HKLM:\\SOFTWARE'});
		const [script] = lastRunCall();
		expect(script).toBe(REGISTRY_LIST_SCRIPT);
		expect(result.structuredContent).toEqual({
			path: 'HKLM:\\SOFTWARE',
			subkeys: ['Sub'],
			value_names: ['Name'],
		});
	});
});
