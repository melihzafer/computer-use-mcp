/**
 * system_info's e-stop block (M6 / WS6.2): the `estop` key of the tool
 * result and {@link estopStatus} itself, read through the PROCESS
 * singleton — clear, engaged, disabled-hotkey and the out-of-band stop
 * file.
 *
 * nut-js is mocked away (screen dims + the active window), every
 * installed estop runs on `signals: null` plus a fake clock (no SIGBREAK
 * listener and no real timers on the test process), and the stop files
 * live in a per-test temp dir (D:\dev\Temp\opencode when present, else
 * the OS temp dir) that the afterEach removes.
 */

import {
	existsSync, mkdtempSync, rmSync, writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {
	afterEach, beforeEach, describe, expect, it, vi,
} from 'vitest';
import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {
	DEFAULT_ESTOP_HOTKEY,
	ESTOP_HOTKEY_ENV,
	type EstopClock,
	EstopError,
	installProcessEstop,
	resetProcessEstop,
} from '../safety/estop.js';
import {estopStatus, registerSystem, type EstopStatus} from './system.js';

const nut = vi.hoisted(() => ({
	screenWidth: vi.fn(async () => 1920),
	screenHeight: vi.fn(async () => 1080),
	activeWindowTitle: vi.fn(async () => 'Mocked Editor'),
}));

vi.mock('@nut-tree-fork/nut-js', () => ({
	screen: {
		width: nut.screenWidth,
		height: nut.screenHeight,
	},
	getActiveWindow: async () => ({
		getTitle: nut.activeWindowTitle,
	}),
}));

// ─── Scaffolding ────────────────────────────────────────────────────────────────

/** Injectable clock that schedules nothing: no real timers in these tests. */
const silentClock: EstopClock = {
	now: () => 1_000,
	setTimeout(callback, ms) {
		return {callback, ms};
	},
	clearTimeout() {
		// Nothing was ever scheduled.
	},
};

/** Prefer the approved scratch root; fall back to the OS temp dir (CI/Linux). */
const scratchRoot: string = existsSync('D:\\dev\\Temp\\opencode') ? 'D:\\dev\\Temp\\opencode' : tmpdir();

let tmpRoot: string;

beforeEach(() => {
	resetProcessEstop();
	tmpRoot = mkdtempSync(join(scratchRoot, 'system-estop-'));
});

afterEach(() => {
	resetProcessEstop();
	rmSync(tmpRoot, {recursive: true, force: true});
});

type ToolResult = {structuredContent: Record<string, unknown>};
type ToolHandler = () => Promise<ToolResult>;

/** Capture the registered `system_info` handler from a fake server. */
function captureSystemInfo(): ToolHandler {
	let handler: ToolHandler | undefined;
	const server = {
		registerTool(name: string, _config: unknown, registered: ToolHandler) {
			if (name === 'system_info') {
				handler = registered;
			}
		},
	};
	registerSystem(server as unknown as McpServer);
	if (handler === undefined) {
		throw new Error('system_info was never registered');
	}

	return handler;
}

/** The estop block off one system_info result. */
async function estopBlockOf(handler: ToolHandler): Promise<EstopStatus> {
	const result = await handler();
	const {estop} = result.structuredContent;
	expect(estop).toBeDefined();
	return estop as EstopStatus;
}

/** Install the armed process estop the way serve's install seam would, minus the triggers. */
function installTestEstop(env: NodeJS.ProcessEnv = {}): ReturnType<typeof installProcessEstop> {
	return installProcessEstop({
		env,
		signals: null,
		clock: silentClock,
		stopFile: join(tmpRoot, 'STOP'),
	});
}

// ─── The estop block ────────────────────────────────────────────────────────────

describe('system_info estop block (M6)', () => {
	it('reports a clear armed estop: default hotkey, configured stop file absent', async () => {
		const estop = installTestEstop();
		const handler = captureSystemInfo();
		const stopFile = join(tmpRoot, 'STOP');

		const block = await estopBlockOf(handler);
		expect(block).toEqual({
			stopped: false,
			stopped_source: null,
			hotkey: DEFAULT_ESTOP_HOTKEY,
			hotkey_registered: true,
			stop_file: stopFile,
			stop_file_present: false,
		});

		// the direct read agrees, and the mock surfaced the screen dims
		expect(estopStatus()).toEqual(block);
		expect(estop.isEngaged()).toBe(false);
	});

	it('reports ENGAGED with the trigger source after the hotkey engages', async () => {
		const estop = installTestEstop();
		estop.engage('hotkey', DEFAULT_ESTOP_HOTKEY);
		const handler = captureSystemInfo();

		const block = await estopBlockOf(handler);
		expect(block.stopped).toBe(true);
		expect(block.stopped_source).toBe('hotkey');
		expect(block.stop_file).toBe(join(tmpRoot, 'STOP'));
		// the engage persisted the stop file: the probe sees it
		expect(block.stop_file_present).toBe(true);
		expect(estopStatus().stopped_source).toBe('hotkey');
	});

	it('reports a disabled hotkey when the env turns it off', async () => {
		installTestEstop({[ESTOP_HOTKEY_ENV]: 'off'});
		const handler = captureSystemInfo();

		const block = await estopBlockOf(handler);
		expect(block.hotkey).toBeNull();
		expect(block.hotkey_registered).toBe(false);
		expect(block.stopped).toBe(false);
	});

	it('shows an out-of-band stop file WITHOUT latching it until a checkpoint runs', async () => {
		const estop = installTestEstop();
		const stopFile = join(tmpRoot, 'STOP');
		writeFileSync(stopFile, 'the human dropped this file out of band\n', 'utf8');
		const handler = captureSystemInfo();

		// reading status never engages anything on its own
		const before = await estopBlockOf(handler);
		expect(before.stopped).toBe(false);
		expect(before.stopped_source).toBeNull();
		expect(before.stop_file_present).toBe(true);
		expect(estopStatus().stopped).toBe(false);

		// the next real checkpoint is what latches the out-of-band file —
		// and refuses it in the same breath
		expect(() => {
			estop.checkpoint();
		}).toThrow(EstopError);
		const after = await estopBlockOf(handler);
		expect(after.stopped).toBe(true);
		expect(after.stopped_source).toBe('stop-file');
	});
});
