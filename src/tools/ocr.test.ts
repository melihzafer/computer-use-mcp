/**
 * Handler-level tests for the ocr tool's engine wiring (deep OCR).
 *
 * Everything runs against module mocks — no GUI, no child process, no real
 * fs, no native nut-js: the capture is a fake 800x600 Jimp image, the
 * Windows sidecar is a mocked perception client, the deep engine is a
 * mocked recognizeOcr facade, and the PowerShell fallback is a mocked
 * runPowerShellJson. The pins cover:
 *
 * - the default windows engine (the deep facade is never called, lines
 *   carry confidence:null, the fenced shape is unchanged),
 * - explicit chrome success carrying per-line confidences,
 * - the chrome→windows fallback note (engine_used:'windows' plus the
 *   npm install hint),
 * - allow_fallback:false surfacing deep unavailability instead of
 *   falling back,
 * - the DEFAULT_OCR_ENGINE env resolution (default chrome; an invalid
 *   value degrading to windows with a visible note; an explicit argument
 *   winning over the env),
 * - the schema layer rejecting unknown engine values,
 * - deep DATA errors never falling back, and a dead sidecar during the
 *   chrome fallback degrading to the PowerShell path.
 *
 * process.platform is stubbed to win32 so the handler runs everywhere.
 */
import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import type * as FsModule from 'node:fs';
import {
	afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi,
} from 'vitest';
import {SidecarError} from '../platform/win/sidecarClient.js';
import {DeepOcrError} from '../platform/ocr/deepOcrClient.js';
import type {SidecarOcrResult} from '../platform/win/sidecarClient.js';
import type {NormalizedOcrResult} from '../platform/ocr/types.js';
import type * as EngineModule from '../platform/ocr/engine.js';
import type * as PerceptionModule from '../platform/win/perceptionClient.js';
import {registerOcr} from './ocr.js';

// ─── Hoisted mocks ─────────────────────────────────────────────────────────────

const mocks = vi.hoisted(() => ({
	tryOcrRecognize: vi.fn(),
	recognizeOcr: vi.fn(),
	runPowerShellJson: vi.fn(),
	writeFileSync: vi.fn(),
	unlinkSync: vi.fn(),
	assertActionAllowed: vi.fn(),
	auditLog: vi.fn(),
	grab: vi.fn(),
}));

vi.mock('../utils/guard.js', () => ({
	assertActionAllowed: mocks.assertActionAllowed,
	auditLog: mocks.auditLog,
}));

vi.mock('../platform/win/perceptionClient.js', async (importOriginal) => {
	const actual = await importOriginal<typeof PerceptionModule>();
	return {
		...actual,
		perception: {tryOcrRecognize: mocks.tryOcrRecognize},
	};
});

vi.mock('../platform/ocr/engine.js', async (importOriginal) => {
	const actual = await importOriginal<typeof EngineModule>();
	return {...actual, recognizeOcr: mocks.recognizeOcr};
});

vi.mock('../platform/win/ps.js', async (importOriginal) => {
	const actual = await importOriginal<{runPowerShellJson: unknown}>();
	return {...actual, runPowerShellJson: mocks.runPowerShellJson};
});

vi.mock('node:fs', async (importOriginal) => {
	const actual = await importOriginal<typeof FsModule>();
	return {...actual, writeFileSync: mocks.writeFileSync, unlinkSync: mocks.unlinkSync};
});

/** 800x600 capture; the fake Jimp image never touches a native module. */
vi.mock('@nut-tree-fork/nut-js', () => {
	const makeImage = () => {
		const image = {
			getWidth: () => 800,
			getHeight: () => 600,
			clone: () => ({crop: () => image}),
			getBufferAsync: vi.fn(async () => Buffer.from('fake-png')),
		};
		return image;
	};

	return {
		screen: {grab: mocks.grab},
		imageToJimp: () => makeImage(),
	};
});

// ─── Test plumbing ─────────────────────────────────────────────────────────────

type ToolHandler = (args: Record<string, unknown>) => Promise<
	CallToolResult & {structuredContent: Record<string, unknown>}
>;

type RegisteredTool = {
	name: string;
	config: {title?: string; description: string; inputSchema: unknown};
	handler: ToolHandler;
};

/** Register the ocr tool on a fake server and capture its config + handler. */
function captureOcrTool(): RegisteredTool {
	const tools: RegisteredTool[] = [];
	const server = {
		registerTool(name: string, config: {title?: string; description: string; inputSchema: unknown}, handler: ToolHandler) {
			tools.push({name, config, handler});
		},
	};
	registerOcr(server as unknown as McpServer);

	const ocr = tools.find((tool) => tool.name === 'ocr');
	if (ocr === undefined) {
		throw new Error('the ocr tool was never registered');
	}

	return ocr;
}

const ocrTool = captureOcrTool();

function textOf(result: CallToolResult): string {
	const block = result.content[0];
	if (block?.type !== 'text' || typeof block.text !== 'string') {
		throw new Error(`expected a text content block, received ${String(block?.type)}`);
	}

	return block.text;
}

/** The fenced success shape: one <untrusted source="ocr"> fence, JSON inside. */
function expectFenced(result: CallToolResult): Record<string, unknown> {
	const text = textOf(result);
	expect(text.startsWith('<untrusted source="ocr">\n')).toBe(true);
	expect(text.endsWith('\n</untrusted>')).toBe(true);
	const lines = text.split('\n');
	return JSON.parse(lines.slice(2, -1).join('\n')) as Record<string, unknown>;
}

/** Note-only outcomes stay plain jsonResult text — no fence at all. */
function expectUnfenced(result: CallToolResult): Record<string, unknown> {
	const text = textOf(result);
	expect(text.startsWith('<untrusted')).toBe(false);
	return JSON.parse(text) as Record<string, unknown>;
}

function scLines(result: CallToolResult & {structuredContent: Record<string, unknown>}): Record<string, unknown>[] {
	return (result.structuredContent.lines as Record<string, unknown>[]) ?? [];
}

// ─── Fixtures ─────────────────────────────────────────────────────────────────

/** The PNG the fake nut-js capture produces, as the engines receive it. */
const FAKE_PNG_BASE64 = Buffer.from('fake-png').toString('base64');

/** A healthy windows sidecar answer (no confidences — the engine reports none). */
function sidecarOcr(): SidecarOcrResult {
	return {
		text: 'Windows line one',
		language_used: 'en-US',
		available_languages: ['en-US'],
		lines: [{
			text: 'Windows line one', x: 10, y: 20, width: 100, height: 12, words: [],
		}],
	};
}

/** A deep (chrome) answer with per-line and per-word confidences. */
function deepNormalized(): NormalizedOcrResult {
	return {
		engine: 'chrome',
		text: 'Dense tiny caption',
		language_used: null,
		available_languages: [],
		lines: [{
			text: 'Dense tiny caption', x: 10, y: 20, width: 100, height: 12, confidence: 0.87,
			words: [{
				text: 'Dense', x: 10, y: 20, width: 30, height: 12, confidence: 0.91,
			}],
		}],
	};
}

/** recognizeOcr's internal-fallback answer: windows result + fallback_reason. */
function deepFallbackNormalized(): NormalizedOcrResult {
	return {
		...deepNormalized(),
		engine: 'windows',
		text: 'Windows line one',
		lines: [{
			text: 'Windows line one', x: 10, y: 20, width: 100, height: 12, confidence: null,
			words: [{
				text: 'Windows line one', x: 10, y: 20, width: 100, height: 12, confidence: null,
			}],
		}],
		fallback_reason: 'Chrome Screen AI OCR unavailable (SCREEN_AI_MISSING: the Screen AI component was not found); used the built-in Windows OCR engine instead.',
	};
}

let originalPlatform: PropertyDescriptor | undefined;
let originalEnvEngine: string | undefined;

beforeAll(() => {
	// Handler tests hermetic çalışsın: platform win32, env motor değişkeni temiz.
	originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
	Object.defineProperty(process, 'platform', {value: 'win32', configurable: true});
	originalEnvEngine = process.env.DEFAULT_OCR_ENGINE;
	delete process.env.DEFAULT_OCR_ENGINE;
});

afterAll(() => {
	if (originalPlatform !== undefined) {
		Object.defineProperty(process, 'platform', originalPlatform);
	}

	if (originalEnvEngine !== undefined) {
		process.env.DEFAULT_OCR_ENGINE = originalEnvEngine;
	}
});

beforeEach(() => {
	vi.clearAllMocks();
	mocks.grab.mockResolvedValue({width: 800, height: 600});
});

afterEach(() => {
	vi.unstubAllEnvs();
});

// ─── Engine selection ──────────────────────────────────────────────────────────

describe('ocr engine selection (default windows)', () => {
	it('defaults to the windows engine without ever touching the deep facade', async () => {
		mocks.tryOcrRecognize.mockResolvedValue({ok: true, value: sidecarOcr()});

		const result = await ocrTool.handler({});

		// Deep facade hiç çağrılmaz; sidecar'a tek tur, PNG tek seferde üretilir.
		expect(mocks.recognizeOcr).not.toHaveBeenCalled();
		expect(mocks.tryOcrRecognize).toHaveBeenCalledTimes(1);
		expect(mocks.tryOcrRecognize).toHaveBeenCalledWith({pngBase64: FAKE_PNG_BASE64, language: undefined});

		const payload = expectFenced(result);
		const sc = result.structuredContent;
		expect(sc.engine_used).toBe('windows');
		expect(sc.fallback_reason).toBeUndefined();
		expect(sc.line_count).toBe(1);
		// Windows satırı güven bildirmez — şema yine de null taşır.
		expect(scLines(result)[0]).toEqual({
			text: 'Windows line one',
			coordinate: [60, 26],
			box: [10, 20, 100, 12],
			confidence: null,
		});
		expect(payload).toEqual(sc);
	});

	it('passes an explicit language through to the sidecar call', async () => {
		mocks.tryOcrRecognize.mockResolvedValue({ok: true, value: sidecarOcr()});

		await ocrTool.handler({language: 'tr-TR'});

		expect(mocks.tryOcrRecognize).toHaveBeenCalledWith({pngBase64: FAKE_PNG_BASE64, language: 'tr-TR'});
	});
});

describe('ocr engine selection (explicit chrome)', () => {
	it('runs the deep engine and surfaces per-line confidences', async () => {
		mocks.recognizeOcr.mockResolvedValue(deepNormalized());

		const result = await ocrTool.handler({engine: 'chrome', language: 'en-US'});

		// Windows sidecar bu yolda hiç kullanılmaz.
		expect(mocks.tryOcrRecognize).not.toHaveBeenCalled();
		expect(mocks.recognizeOcr).toHaveBeenCalledTimes(1);
		expect(mocks.recognizeOcr).toHaveBeenCalledWith({
			pngBase64: FAKE_PNG_BASE64,
			language: 'en-US',
			engine: 'chrome',
			allowFallback: true,
		});

		const payload = expectFenced(result);
		const sc = result.structuredContent;
		expect(sc.engine_used).toBe('chrome');
		expect(sc.fallback_reason).toBeUndefined();
		expect(scLines(result)[0]).toEqual({
			text: 'Dense tiny caption',
			coordinate: [60, 26],
			box: [10, 20, 100, 12],
			confidence: 0.87,
		});
		expect(payload).toEqual(sc);
	});

	it('reports the chrome→windows fallback with the install hint', async () => {
		mocks.recognizeOcr.mockResolvedValue(deepFallbackNormalized());

		const result = await ocrTool.handler({engine: 'chrome'});

		const payload = expectFenced(result);
		const sc = result.structuredContent;
		expect(sc.engine_used).toBe('windows');
		expect(String(sc.fallback_reason)).toContain('SCREEN_AI_MISSING');
		expect(String(sc.fallback_reason)).toContain('npm run ocr:deep:install');
		// Fallback windows satırları güven bildirmez.
		expect(scLines(result)[0]?.confidence).toBeNull();
		expect(payload).toEqual(sc);
	});

	it('allow_fallback:false surfaces deep unavailability instead of falling back', async () => {
		mocks.recognizeOcr.mockRejectedValue(new DeepOcrError('unavailable', 'SCREEN_AI_MISSING', 'the Screen AI component was not found'));

		const result = await ocrTool.handler({engine: 'chrome', allow_fallback: false});

		expect(mocks.recognizeOcr).toHaveBeenCalledWith({
			pngBase64: FAKE_PNG_BASE64,
			language: undefined,
			engine: 'chrome',
			allowFallback: false,
		});

		const payload = expectUnfenced(result);
		expect(payload.note).toContain('SCREEN_AI_MISSING');
		expect(payload.note).toContain('allow_fallback is false');
		expect(payload.note).toContain('npm run ocr:deep:install');
		expect(payload.engine_used).toBe('chrome');
		// Windows motoru denenmedi — ne sidecar ne PowerShell.
		expect(mocks.tryOcrRecognize).not.toHaveBeenCalled();
		expect(mocks.runPowerShellJson).not.toHaveBeenCalled();
	});

	it('never falls back on a deep DATA error, regardless of allow_fallback', async () => {
		mocks.recognizeOcr.mockRejectedValue(new DeepOcrError('remote-data', 'OCR_FAILED', 'the deep engine answered with a failure'));

		const result = await ocrTool.handler({engine: 'chrome'});

		const payload = expectUnfenced(result);
		expect(payload.note).toContain('OCR_FAILED');
		expect(payload.note).toContain('not an availability problem');
		expect(payload.engine_used).toBe('chrome');
		expect(mocks.tryOcrRecognize).not.toHaveBeenCalled();
		expect(mocks.runPowerShellJson).not.toHaveBeenCalled();
	});

	it('degrades to the PowerShell path when the internal windows fallback loses the sidecar', async () => {
		// Deep yığın kullanılamadı + allowFallback → sidecar da taşıma hatası
		// verdi: windows zinciri PS fallback'ine kadar aynı şekilde devam eder.
		mocks.recognizeOcr.mockRejectedValue(new SidecarError('spawn', 'BACKEND_UNAVAILABLE', 'the sidecar failed to start'));
		mocks.runPowerShellJson.mockResolvedValue({
			text: 'PS line one',
			language_used: 'en-US',
			lines: [{
				text: 'PS line one', x: 0, y: 0, width: 50, height: 10,
			}],
		});

		const result = await ocrTool.handler({engine: 'chrome'});

		expect(mocks.writeFileSync).toHaveBeenCalledTimes(1);
		expect(mocks.unlinkSync).toHaveBeenCalledTimes(1);

		const payload = expectFenced(result);
		const sc = result.structuredContent;
		expect(sc.engine_used).toBe('windows');
		expect(sc.text).toBe('PS line one');
		expect(String(sc.fallback_reason)).toContain('sidecar failed to answer');
		expect(String(sc.fallback_reason)).toContain('npm run ocr:deep:install');
		expect(payload).toEqual(sc);
	});
});

// ─── DEFAULT_OCR_ENGINE resolution ─────────────────────────────────────────────

describe('ocr DEFAULT_OCR_ENGINE resolution', () => {
	it('routes the default call through the deep engine when the env var says chrome', async () => {
		vi.stubEnv('DEFAULT_OCR_ENGINE', 'chrome');
		mocks.recognizeOcr.mockResolvedValue(deepNormalized());

		const result = await ocrTool.handler({});

		expect(mocks.tryOcrRecognize).not.toHaveBeenCalled();
		expect(mocks.recognizeOcr).toHaveBeenCalledWith({
			pngBase64: FAKE_PNG_BASE64,
			language: undefined,
			engine: 'chrome',
			allowFallback: true,
		});
		expect(result.structuredContent.engine_used).toBe('chrome');
	});

	it('an explicit engine argument wins over the env var', async () => {
		vi.stubEnv('DEFAULT_OCR_ENGINE', 'chrome');
		mocks.tryOcrRecognize.mockResolvedValue({ok: true, value: sidecarOcr()});

		const result = await ocrTool.handler({engine: 'windows'});

		expect(mocks.recognizeOcr).not.toHaveBeenCalled();
		expect(result.structuredContent.engine_used).toBe('windows');
		expect(result.structuredContent.note).toBeUndefined();
	});

	it('an invalid env value degrades to windows with a visible note', async () => {
		vi.stubEnv('DEFAULT_OCR_ENGINE', 'deepai');
		mocks.tryOcrRecognize.mockResolvedValue({ok: true, value: sidecarOcr()});

		const result = await ocrTool.handler({});

		expect(mocks.recognizeOcr).not.toHaveBeenCalled();
		const payload = expectFenced(result);
		const sc = result.structuredContent;
		expect(sc.engine_used).toBe('windows');
		expect(String(sc.note)).toContain('DEFAULT_OCR_ENGINE');
		expect(String(sc.note)).toContain('not a valid engine');
		expect(payload).toEqual(sc);
	});
});

// ─── Schema layer ──────────────────────────────────────────────────────────────

describe('ocr input schema', () => {
	type SafeParseResult = {success: boolean; error?: {issues?: {message: string}[]}};

	it('accepts both engines and boolean allow_fallback, and nothing else for engine', () => {
		const schema = ocrTool.config.inputSchema as {safeParse: (data: unknown) => SafeParseResult};

		expect(schema.safeParse({}).success).toBe(true);
		expect(schema.safeParse({engine: 'windows'}).success).toBe(true);
		expect(schema.safeParse({engine: 'chrome'}).success).toBe(true);
		expect(schema.safeParse({engine: 'chrome', allow_fallback: false}).success).toBe(true);

		// Bilinmeyen motor zod enum'ında reddedilir — handler'a hiç gelmez.
		expect(schema.safeParse({engine: 'tesseract'}).success).toBe(false);
		expect(schema.safeParse({engine: 'CHROME'}).success).toBe(false);
		// allow_fallback yalnızca boolean kabul eder.
		expect(schema.safeParse({allow_fallback: 'no'}).success).toBe(false);
		expect(schema.safeParse({allow_fallback: 1}).success).toBe(false);
	});
});
