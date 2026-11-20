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
import {DeepOcrError} from '../platform/ocr/deepOcrClient.js';
import type {DeepCapabilities} from '../platform/ocr/types.js';
import type {PlatformCapabilities} from '../platform/capabilities.js';
import {resetOcrEngineDiagnosticsCache, type OcrEngineDiagnostics} from '../platform/ocr/engine.js';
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

/** The M8.4 probe is replaced with a fixed report — no real platform probing. */
const capabilities = vi.hoisted(() => ({
	getPlatformCapabilities: vi.fn<() => Promise<PlatformCapabilities>>(async () => ({
		platform: 'win32',
		supports: {
			uia: true,
			ocr: true,
			sidecar: true,
			capture: true,
			input: true,
		},
		limitations: [],
		permissions: {},
	})),
}));

vi.mock('../platform/capabilities.js', () => capabilities);

import type * as DeepOcrClientModule from '../platform/ocr/deepOcrClient.js';

/**
 * The deep client is replaced with a fake `capabilities()` — the only path
 * `system_info` touches. No Python child is ever spawned in these tests.
 */
const deep = vi.hoisted(() => ({
	capabilities: vi.fn<() => Promise<DeepCapabilities>>(async () => ({
		available: true,
		python: '3.14.3',
		locro_version: '1.2.3',
		screen_ai_dll: 'C:\\ScreenAI\\chrome_screen_ai.dll',
		max_image_dimension: 2048,
	})),
}));

vi.mock('../platform/ocr/deepOcrClient.js', async (importOriginal) => {
	const actual = await importOriginal<typeof DeepOcrClientModule>();
	return {
		...actual,
		getDeepOcrClient: () => ({capabilities: deep.capabilities}),
	};
});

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
	resetOcrEngineDiagnosticsCache();
	deep.capabilities.mockClear();
	capabilities.getPlatformCapabilities.mockClear();
	tmpRoot = mkdtempSync(join(scratchRoot, 'system-estop-'));
});

afterEach(() => {
	resetProcessEstop();
	resetOcrEngineDiagnosticsCache();
	vi.unstubAllEnvs();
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

/** The ocr diagnostics block off one system_info result. */
async function ocrBlockOf(handler: ToolHandler): Promise<OcrEngineDiagnostics> {
	const result = await handler();
	const {ocr} = result.structuredContent;
	expect(ocr).toBeDefined();
	return ocr as OcrEngineDiagnostics;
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

// ─── The ocr diagnostics block ─────────────────────────────────────────────────

describe('system_info ocr block', () => {
	it('reports the windows default when DEFAULT_OCR_ENGINE is unset', async () => {
		vi.stubEnv('DEFAULT_OCR_ENGINE', undefined);
		const handler = captureSystemInfo();

		const block = await ocrBlockOf(handler);
		expect(block.default_engine).toBe('windows');
		expect(block.chrome).toEqual({
			available: true,
			python: '3.14.3',
			locro_version: '1.2.3',
			screen_ai_dll: 'C:\\ScreenAI\\chrome_screen_ai.dll',
		});
		// The fake capabilities answered — no real client, hence no Python spawn.
		expect(deep.capabilities).toHaveBeenCalledTimes(1);
	});

	it('falls back to windows for an invalid DEFAULT_OCR_ENGINE', async () => {
		vi.stubEnv('DEFAULT_OCR_ENGINE', 'deepai');
		const handler = captureSystemInfo();

		const block = await ocrBlockOf(handler);
		expect(block.default_engine).toBe('windows');
	});

	it('reports chrome as the default and surfaces a healthy deep stack', async () => {
		vi.stubEnv('DEFAULT_OCR_ENGINE', 'chrome');
		deep.capabilities.mockResolvedValue({
			available: true,
			python: '3.12.9',
			locro_version: '0.4.0',
			screen_ai_dll: null,
			max_image_dimension: 2048,
		});
		const handler = captureSystemInfo();

		const block = await ocrBlockOf(handler);
		expect(block).toEqual({
			default_engine: 'chrome',
			chrome: {
				available: true,
				python: '3.12.9',
				locro_version: '0.4.0',
			},
		});
		expect(deep.capabilities).toHaveBeenCalledTimes(1);
	});

	it('reports chrome unavailable with the server reason', async () => {
		vi.stubEnv('DEFAULT_OCR_ENGINE', 'chrome');
		deep.capabilities.mockResolvedValue({
			available: false,
			python: '3.10.11',
			locro_version: null,
			screen_ai_dll: null,
			max_image_dimension: null,
			reason: 'SCREEN_AI_MISSING',
			message: 'Chrome Screen AI component not found',
		});
		const handler = captureSystemInfo();

		const block = await ocrBlockOf(handler);
		expect(block).toEqual({
			default_engine: 'chrome',
			chrome: {
				available: false,
				reason: 'SCREEN_AI_MISSING',
				python: '3.10.11',
			},
		});
	});

	it('never throws when the deep probe rejects: the code becomes the reason', async () => {
		vi.stubEnv('DEFAULT_OCR_ENGINE', 'chrome');
		deep.capabilities.mockRejectedValue(new DeepOcrError('unavailable', 'LOCRO_MISSING', 'clv-locro missing'));
		const handler = captureSystemInfo();

		const block = await ocrBlockOf(handler);
		expect(block).toEqual({
			default_engine: 'chrome',
			chrome: {available: false, reason: 'LOCRO_MISSING'},
		});
	});

	it('reuses the cached snapshot for repeated system_info reads', async () => {
		const handler = captureSystemInfo();
		await ocrBlockOf(handler);
		await ocrBlockOf(handler);
		expect(deep.capabilities).toHaveBeenCalledTimes(1);
	});
});

// ─── The capabilities block ────────────────────────────────────────────────────

describe('system_info capabilities block (M8.4)', () => {
	it('serves the platform capability report without changing the existing fields', async () => {
		const handler = captureSystemInfo();
		const result = await handler();

		expect(result.structuredContent.capabilities).toEqual({
			platform: 'win32',
			supports: {
				uia: true,
				ocr: true,
				sidecar: true,
				capture: true,
				input: true,
			},
			limitations: [],
			permissions: {},
		});
		expect(result.structuredContent.platform).toBe(process.platform);
		expect(result.structuredContent.screen).toEqual({width: 1920, height: 1080});
		expect(result.structuredContent.estop).toBeDefined();
		expect(result.structuredContent.ocr).toBeDefined();
		expect(capabilities.getPlatformCapabilities).toHaveBeenCalledTimes(1);
	});
});
