/**
 * Stage-1 error mapping: the v1 browser/uia tools throw typed ToolErrors
 * (BACKEND_UNAVAILABLE) instead of plain Errors, so the registration wrapper
 * surfaces a stable code and actionable copy rather than a bare INTERNAL.
 */
import {
	afterEach, beforeEach, describe, expect, it, vi,
} from 'vitest';
import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import type * as PerceptionModule from '../platform/win/perceptionClient.js';
import {SidecarError} from '../platform/win/sidecarClient.js';
import {isToolError} from '../core/errors.js';
import {registerUia} from './uia.js';
import {registerBrowser} from './browser.js';

const mocks = vi.hoisted(() => ({
	tryWindowSnapshot: vi.fn(),
	runPowerShellJson: vi.fn(),
	fetch: vi.fn(),
	assertActionAllowed: vi.fn(),
}));

vi.mock('../utils/guard.js', () => ({
	assertActionAllowed: mocks.assertActionAllowed,
	assertActiveAppAllowed: vi.fn(),
	auditLog: vi.fn(),
	hasAppAllowlist: vi.fn(() => false),
}));

vi.mock('../platform/win/perceptionClient.js', async (importOriginal) => {
	const actual = await importOriginal<typeof PerceptionModule>();
	return {...actual, perception: {tryWindowSnapshot: mocks.tryWindowSnapshot, tryOcrRecognize: vi.fn()}};
});

vi.mock('../platform/win/ps.js', async (importOriginal) => {
	const actual = await importOriginal<Record<string, unknown>>();
	return {...actual, runPowerShellJson: mocks.runPowerShellJson};
});

vi.mock('@nut-tree-fork/nut-js', () => ({
	screen: {width: vi.fn(async () => 1920), height: vi.fn(async () => 1080), grab: vi.fn()},
	imageToJimp: vi.fn(),
}));

type ToolHandler = (args: Record<string, unknown>) => Promise<unknown>;

function captureTool(register: (server: McpServer) => void, name: string): ToolHandler {
	let handler: ToolHandler | undefined;
	const server = {
		registerTool(toolName: string, _config: unknown, registered: ToolHandler) {
			if (toolName === name) {
				handler = registered;
			}
		},
	};
	register(server as unknown as McpServer);
	if (handler === undefined) {
		throw new Error(`${name} was never registered`);
	}

	return handler;
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
	try {
		await promise;
	} catch (error: unknown) {
		return error;
	}

	throw new Error('expected the call to reject');
}

const uiaTool = captureTool(registerUia, 'list_ui_elements');
const browserTabsTool = captureTool(registerBrowser, 'browser_tabs');

beforeEach(() => {
	vi.stubGlobal('fetch', mocks.fetch);
});

afterEach(() => {
	vi.unstubAllGlobals();
	vi.clearAllMocks();
});

describe('browser tools — CDP unavailable', () => {
	it('maps a refused CDP connection to BACKEND_UNAVAILABLE with launch guidance', async () => {
		mocks.fetch.mockRejectedValue(new Error('fetch failed'));

		const error = await rejection(browserTabsTool({action: 'list'}));
		expect(isToolError(error)).toBe(true);
		expect(error).toMatchObject({code: 'BACKEND_UNAVAILABLE'});
		expect((error as {message: string}).message).toContain('remote-debugging-port');
	});

	it('maps an unexpected fetch failure to BACKEND_UNAVAILABLE and keeps the cause', async () => {
		mocks.fetch.mockRejectedValue(new Error('socket hang up'));

		const error = await rejection(browserTabsTool({action: 'list'}));
		expect(error).toMatchObject({code: 'BACKEND_UNAVAILABLE'});
		expect((error as {message: string}).message).toContain('socket hang up');
	});
});

describe('list_ui_elements — sidecar data failure', () => {
	const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;

	beforeEach(() => {
		Object.defineProperty(process, 'platform', {value: 'win32', configurable: true});
	});

	afterEach(() => {
		Object.defineProperty(process, 'platform', realPlatform);
	});

	it('maps a remote sidecar failure to BACKEND_UNAVAILABLE carrying the sidecar code', async () => {
		mocks.tryWindowSnapshot.mockResolvedValue({
			ok: false,
			error: new SidecarError('remote', 'UIA_FAILED', 'tree walk exploded'),
		});

		const error = await rejection(uiaTool({}));
		expect(isToolError(error)).toBe(true);
		expect(error).toMatchObject({code: 'BACKEND_UNAVAILABLE'});
		expect((error as {message: string}).message).toContain('UIA_FAILED');
		expect((error as {message: string}).message).toContain('tree walk exploded');
		expect(mocks.runPowerShellJson).not.toHaveBeenCalled();
	});
});
