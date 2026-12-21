/**
 * Handler-level tests for virtual_desktop (keyboard mocked).
 *
 * libnut zaten bırakma sırasını kendisi tersine çevirir; bu yüzden
 * releaseKey, pressKey ile AYNI sırada çağrılmalıdır. Ters sıra, eylem
 * başarılı olduktan sonra "Invalid key flag" hatası üretiyordu.
 */
import {
	afterEach, beforeEach, describe, expect, it, vi,
} from 'vitest';
import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';

const calls: {op: 'press' | 'release'; keys: unknown[]}[] = [];
const keyboardMock = {
	pressKey: vi.fn(async (...keys: unknown[]) => {
		calls.push({op: 'press', keys});
	}),
	releaseKey: vi.fn(async (...keys: unknown[]) => {
		calls.push({op: 'release', keys});
	}),
};

vi.mock('@nut-tree-fork/nut-js', () => ({
	keyboard: keyboardMock,
	Key: {
		LeftWin: 101, LeftControl: 102, D: 103, F4: 104, Right: 105, Left: 106,
	},
}));

vi.mock('../utils/guard.js', () => ({
	assertActionAllowed: vi.fn(),
	auditLog: vi.fn(),
}));

const {registerVirtualDesktop} = await import('./vdesktop.js');

type Handler = (args: unknown) => Promise<{structuredContent?: Record<string, unknown>}>;

function getHandler(): Handler {
	let handler: Handler | undefined;
	const server = {
		registerTool(_name: string, _config: unknown, h: Handler) {
			handler = h;
		},
	} as unknown as McpServer;
	registerVirtualDesktop(server);
	if (handler === undefined) {
		throw new Error('virtual_desktop handler was not registered');
	}

	return handler;
}

const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform');

describe('virtual_desktop handler', () => {
	beforeEach(() => {
		calls.length = 0;
		keyboardMock.pressKey.mockClear();
		keyboardMock.releaseKey.mockClear();
		Object.defineProperty(process, 'platform', {value: 'win32', configurable: true});
	});

	afterEach(() => {
		if (realPlatform !== undefined) {
			Object.defineProperty(process, 'platform', realPlatform);
		}
	});

	it('releases the keys in the SAME order they were pressed (libnut reverses internally)', async () => {
		const result = await getHandler()({action: 'create'});

		expect(result.structuredContent).toMatchObject({ok: true, action: 'create', keys: 'LeftWin+LeftControl+D'});
		expect(calls.map((c) => c.op)).toEqual(['press', 'release']);
		expect(calls[0]!.keys).toEqual([101, 102, 103]);
		expect(calls[1]!.keys).toEqual(calls[0]!.keys);
	});

	it('still releases the keys when pressKey throws midway', async () => {
		keyboardMock.pressKey.mockImplementationOnce(async (...keys: unknown[]) => {
			calls.push({op: 'press', keys});
			throw new Error('press failed');
		});

		await expect(getHandler()({action: 'next'})).rejects.toThrow('press failed');
		expect(calls.map((c) => c.op)).toEqual(['press', 'release']);
		expect(calls[1]!.keys).toEqual(calls[0]!.keys);
	});

	it('still releases the keys when the settle wait throws', async () => {
		const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementationOnce((() => {
			throw new Error('timer failed');
		}) as unknown as typeof setTimeout);
		try {
			await expect(getHandler()({action: 'previous'})).rejects.toThrow('timer failed');
		} finally {
			spy.mockRestore();
		}

		expect(calls.map((c) => c.op)).toEqual(['press', 'release']);
		expect(calls[1]!.keys).toEqual(calls[0]!.keys);
	});
});
