/**
 * Unit tests for the engine-agnostic OCR facade (engine.ts).
 *
 * Both engines run against plain fakes — no sidecar, no Python child. The
 * suite pins the two normalizations (the chrome response's 2048→3840 page
 * rescale contract, confidence mapping, crop-independent parity) and the
 * full fallback matrix: chrome-unavailable degrades to windows with a
 * fallback_reason, data/protocol errors never do.
 */
import {
	afterEach, beforeEach, describe, expect, it, vi,
} from 'vitest';
import type {SidecarAttempt} from '../win/perceptionClient.js';
import type {SidecarOcrResult} from '../win/sidecarClient.js';
import {SidecarError} from '../win/sidecarClient.js';
import {DeepOcrError} from './deepOcrClient.js';
import {
	deepFallbackReason, effectiveDefaultOcrEngine, normalizeDeepResult, normalizeWindowsResult,
	ocrEngineDiagnostics, recognizeOcr, resetOcrEngineDiagnosticsCache,
} from './engine.js';
import type {OcrEngineDeps, RecognizeOcrInput} from './engine.js';
import type {DeepCapabilities, DeepOcrResult, OcrLine} from './types.js';

// ─── Fakes ────────────────────────────────────────────────────────────────────

/** Scripted windows engine; records every call. */
class FakeWindowsOcr {
	readonly calls: {pngBase64: string; language: string | undefined}[] = [];
	result: SidecarOcrResult = WINDOWS_OK;
	failure: SidecarError | null = null;

	readonly fn = async (input: {pngBase64: string; language?: string | undefined}): Promise<SidecarAttempt<SidecarOcrResult>> => {
		this.calls.push({pngBase64: input.pngBase64, language: input.language});
		if (this.failure !== null) {
			return {ok: false, error: this.failure};
		}

		return {ok: true, value: this.result};
	};
}

/** Scripted deep (chrome) engine; records every call. */
class FakeDeepOcr {
	readonly calls: {pngBase64: string; language: string | undefined}[] = [];
	result: DeepOcrResult = DEEP_OK;
	error: Error | null = null;

	readonly fn = async (input: {pngBase64: string; language?: string | undefined}): Promise<DeepOcrResult> => {
		this.calls.push({pngBase64: input.pngBase64, language: input.language});
		if (this.error !== null) {
			throw this.error;
		}

		return this.result;
	};
}

const WINDOWS_OK: SidecarOcrResult = {
	text: 'Hello 42',
	language_used: 'en-US',
	available_languages: ['en-US', 'tr-TR'],
	lines: [{
		text: 'Hello 42',
		x: 10,
		y: 20,
		width: 300,
		height: 40,
		words: [{
			text: 'Hello 42', x: 10, y: 20, width: 300, height: 40,
		}],
	}],
};

const DEEP_OK: DeepOcrResult = {
	text: 'Hello 42',
	language_used: null,
	lines: [],
	page_width: 2048,
	page_height: 1280,
	orig_width: 2048,
	orig_height: 1280,
};

function createDeps(): {deps: OcrEngineDeps; windows: FakeWindowsOcr; deep: FakeDeepOcr} {
	const windows = new FakeWindowsOcr();
	const deep = new FakeDeepOcr();
	return {deps: {windowsOcr: windows.fn, deepOcr: deep.fn}, windows, deep};
}

function input(engine: 'windows' | 'chrome', overrides: Partial<RecognizeOcrInput> = {}): RecognizeOcrInput {
	return {pngBase64: 'PNG', engine, ...overrides};
}

/** Compare lines ignoring confidence (engine-specific), keeping geometry. */
function geometryOf(lines: readonly OcrLine[]): unknown[] {
	return lines.map((line) => ({
		text: line.text,
		x: line.x,
		y: line.y,
		width: line.width,
		height: line.height,
		words: line.words.map((word) => ({
			text: word.text, x: word.x, y: word.y, width: word.width, height: word.height,
		})),
	}));
}

// ─── windows engine ───────────────────────────────────────────────────────────

describe('recognizeOcr (windows engine)', () => {
	it('normalizes the sidecar result: language passthrough, confidences all null', async () => {
		const {deps, windows} = createDeps();
		const result = await recognizeOcr(input('windows'), deps);
		expect(result).toEqual({
			engine: 'windows',
			text: 'Hello 42',
			lines: [{
				text: 'Hello 42',
				x: 10,
				y: 20,
				width: 300,
				height: 40,
				confidence: null,
				words: [{
					text: 'Hello 42', x: 10, y: 20, width: 300, height: 40, confidence: null,
				}],
			}],
			language_used: 'en-US',
			available_languages: ['en-US', 'tr-TR'],
		});
		expect(windows.calls.length).toBe(1);
	});

	it('surfaces a sidecar failure as-is (no chrome attempt, no coercion)', async () => {
		const {deps, windows, deep} = createDeps();
		windows.failure = new SidecarError('remote', 'OCR_ENGINE_MISSING', 'no recognizer');
		await expect(recognizeOcr(input('windows'), deps)).rejects.toBe(windows.failure);
		expect(deep.calls.length).toBe(0);
	});
});

// ─── chrome engine: normalization contracts ────────────────────────────────────

describe('recognizeOcr (chrome engine) normalization', () => {
	it('delivers boxes already rescaled from the 2048px OCR page into 3840px original space', async () => {
		// Server contract (scripts/ocr-deep/server.py): Screen AI downscaled a
		// 3840x2400 screen to a 2048x1280 page (scale 1.875); the server
		// rescaled every box by orig/page BEFORE responding:
		//   line   (512, 341, 800, 64)  -> (960, 639, 1500, 120)
		//   word 1 (512, 341, 384, 64) -> (960, 639, 720, 120)   conf 0.9
		//   word 2 (896, 341, 416, 64) -> (1680, 639, 780, 120)  conf 0.8
		//   line confidence = mean(0.9, 0.8) = 0.85
		//   line 2 (100, 600, 512, 64) -> (188, 1125, 960, 120), no confidences
		const deepResult: DeepOcrResult = {
			text: 'Hello 42',
			language_used: null,
			lines: [
				{
					text: 'Hello 42',
					x: 960,
					y: 639,
					width: 1500,
					height: 120,
					confidence: 0.85,
					words: [
						{
							text: 'Hello', x: 960, y: 639, width: 720, height: 120, confidence: 0.9,
						},
						{
							text: '42', x: 1680, y: 639, width: 780, height: 120, confidence: 0.8,
						},
					],
				},
				{
					text: 'no confidences',
					x: 188,
					y: 1125,
					width: 960,
					height: 120,
					confidence: null,
					words: [{
						text: 'no', x: 188, y: 1125, width: 480, height: 120, confidence: null,
					}],
				},
			],
			page_width: 2048,
			page_height: 1280,
			orig_width: 3840,
			orig_height: 2400,
		};

		const normalized = normalizeDeepResult(deepResult);
		expect(normalized.engine).toBe('chrome');
		expect(normalized.language_used).toBeNull();
		expect(normalized.available_languages).toEqual([]);
		expect(normalized.lines[0]).toEqual(deepResult.lines[0]);
		expect(normalized.lines[1]).toEqual(deepResult.lines[1]);
	});

	it('maps confidences: numbers pass through, missing ones stay null', async () => {
		const {deps, deep} = createDeps();
		deep.result = {
			text: 'mixed',
			language_used: null,
			lines: [{
				text: 'mixed',
				x: 1,
				y: 2,
				width: 3,
				height: 4,
				confidence: 0.5,
				words: [
					{
						text: 'a', x: 1, y: 2, width: 1, height: 2, confidence: 1,
					},
					{
						text: 'b', x: 2, y: 2, width: 1, height: 2, confidence: null,
					},
				],
			}],
			page_width: 100,
			page_height: 50,
			orig_width: 100,
			orig_height: 50,
		};

		const result = await recognizeOcr(input('chrome'), deps);
		expect(result.lines[0]!.confidence).toBe(0.5);
		expect(result.lines[0]!.words.map((word) => word.confidence)).toEqual([1, null]);
	});

	it('is crop-independent: identical raw boxes through both engines normalize identically', async () => {
		// The caller crops the screen itself; both engines describe only the
		// submitted image, so the same raw geometry must normalize to the
		// same boxes (the caller then maps crop origins once, itself).
		const {deps, windows, deep} = createDeps();
		const rawLine = {
			text: 'Hello 42', x: 10, y: 20, width: 300, height: 40,
		};
		windows.result = {
			text: 'Hello 42',
			language_used: 'en-US',
			available_languages: [],
			lines: [{...rawLine, words: [{...rawLine}]}],
		};
		deep.result = {
			text: 'Hello 42',
			language_used: null,
			lines: [{...rawLine, confidence: 0.99, words: [{...rawLine, confidence: 0.99}]}],
			page_width: 640,
			page_height: 480,
			orig_width: 640,
			orig_height: 480,
		};

		const viaWindows = await recognizeOcr(input('windows'), deps);
		const viaChrome = await recognizeOcr(input('chrome'), deps);
		expect(geometryOf(viaChrome.lines)).toEqual(geometryOf(viaWindows.lines));

		// And the engine never injects screen/crop offsets of its own.
		expect(viaChrome.lines[0]!.x).toBe(10);
		expect(viaChrome.lines[0]!.y).toBe(20);
	});
});

// ─── fallback matrix ──────────────────────────────────────────────────────────

describe('recognizeOcr fallback matrix', () => {
	it('a healthy chrome engine answers directly: windows is never called', async () => {
		const {deps, windows, deep} = createDeps();
		deep.result = {
			...DEEP_OK, lines: [{
				text: 'Hello 42', x: 0, y: 0, width: 10, height: 10, confidence: null, words: [],
			}],
		};
		const result = await recognizeOcr(input('chrome', {language: '  tr-TR  '}), deps);
		expect(result.engine).toBe('chrome');
		expect(result.fallback_reason).toBeUndefined();
		expect(windows.calls.length).toBe(0);
		expect(deep.calls[0]).toEqual({pngBase64: 'PNG', language: 'tr-TR'});
	});

	it('an unavailable chrome engine (SCREEN_AI_MISSING) falls back to windows with a reason', async () => {
		const {deps, windows, deep} = createDeps();
		deep.error = new DeepOcrError('unavailable', 'SCREEN_AI_MISSING', 'Chrome\'s Screen AI component was not found');
		const result = await recognizeOcr(input('chrome', {language: 'tr-TR'}), deps);
		expect(result.engine).toBe('windows');
		expect(result.fallback_reason).toContain('SCREEN_AI_MISSING');
		expect(result.fallback_reason).toContain('used the built-in Windows OCR engine instead');
		expect(result.language_used).toBe('en-US');
		expect(deep.calls.length).toBe(1);
		expect(windows.calls.length).toBe(1);
		expect(windows.calls[0]!.language).toBe('tr-TR');
	});

	it('PYTHON_TOO_OLD, LOCRO_MISSING and OCR_INIT_FAILED are unavailable and fall back too', async () => {
		for (const code of ['PYTHON_TOO_OLD', 'LOCRO_MISSING', 'OCR_INIT_FAILED']) {
			const {deps, deep} = createDeps();
			deep.error = new DeepOcrError('unavailable', code, 'stack missing');
			// eslint-disable-next-line no-await-in-loop -- her kod izole fake ile sırayla
			const result = await recognizeOcr(input('chrome'), deps);
			expect(result.engine).toBe('windows');
			expect(result.fallback_reason).toContain(code);
		}
	});

	it('transport failures (spawn/timeout/exit) fall back when allowed', async () => {
		for (const kind of ['spawn', 'timeout', 'exit'] as const) {
			const {deps, deep} = createDeps();
			deep.error = new DeepOcrError(kind, 'BACKEND_UNAVAILABLE', `deep ${kind}`);
			// eslint-disable-next-line no-await-in-loop
			const result = await recognizeOcr(input('chrome'), deps);
			expect(result.engine).toBe('windows');
			expect(result.fallback_reason).toContain('BACKEND_UNAVAILABLE');
		}
	});

	it('allowFallback=false surfaces the unavailable error instead of retrying', async () => {
		const {deps, windows, deep} = createDeps();
		deep.error = new DeepOcrError('unavailable', 'SCREEN_AI_MISSING', 'missing');
		const error = await recognizeOcr(input('chrome', {allowFallback: false}), deps).then(
			() => {
				throw new Error('expected a rejection');
			},
			(reason: unknown) => reason,
		);
		expect(error).toBe(deep.error);
		expect(windows.calls.length).toBe(0);
	});

	it('a chrome DATA error never falls back, even when fallback is allowed', async () => {
		const {deps, windows, deep} = createDeps();
		deep.error = new DeepOcrError('remote-data', 'OCR_FAILED', 'screen-ai inference failed');
		await expect(recognizeOcr(input('chrome'), deps)).rejects.toBe(deep.error);
		expect(windows.calls.length).toBe(0);
	});

	it('a chrome PROTOCOL error never falls back', async () => {
		const {deps, windows, deep} = createDeps();
		deep.error = new DeepOcrError('protocol', 'BACKEND_UNAVAILABLE', 'malformed response');
		await expect(recognizeOcr(input('chrome'), deps)).rejects.toBe(deep.error);
		expect(windows.calls.length).toBe(0);
	});

	it('when the windows fallback also fails, its error surfaces', async () => {
		const {deps, windows, deep} = createDeps();
		deep.error = new DeepOcrError('unavailable', 'LOCRO_MISSING', 'missing');
		windows.failure = new SidecarError('spawn', 'BACKEND_UNAVAILABLE', 'sidecar spawn failed');
		await expect(recognizeOcr(input('chrome'), deps)).rejects.toBe(windows.failure);
	});

	it('the default is allowFallback=true', async () => {
		const {deps, deep} = createDeps();
		deep.error = new DeepOcrError('unavailable', 'LOCRO_MISSING', 'missing');
		const result = await recognizeOcr(input('chrome'), deps);
		expect(result.engine).toBe('windows');
	});
});

// ─── language plumbing ────────────────────────────────────────────────────────

describe('recognizeOcr language plumbing', () => {
	it('trims the tag and forwards it to whichever engine runs', async () => {
		const {deps, windows, deep} = createDeps();
		await recognizeOcr(input('windows', {language: ' tr-TR '}), deps);
		expect(windows.calls[0]!.language).toBe('tr-TR');

		await recognizeOcr(input('chrome', {language: ' tr-TR '}), deps);
		expect(deep.calls[0]!.language).toBe('tr-TR');
	});

	it('a blank tag becomes undefined (the engines default themselves)', async () => {
		const {deps, windows, deep} = createDeps();
		await recognizeOcr(input('windows', {language: '   '}), deps);
		expect(windows.calls[0]!.language).toBeUndefined();

		await recognizeOcr(input('chrome', {language: ''}), deps);
		expect(deep.calls[0]!.language).toBeUndefined();
	});
});

// ─── helpers ─────────────────────────────────────────────────────────────────

describe('deepFallbackReason', () => {
	it('carries the deep error code and message', () => {
		const reason = deepFallbackReason(new DeepOcrError('unavailable', 'PYTHON_TOO_OLD', 'Python 3.10.11 is too old'));
		expect(reason).toContain('PYTHON_TOO_OLD');
		expect(reason).toContain('Python 3.10.11 is too old');
		expect(reason).toContain('Windows OCR');
	});

	it('degrades to BACKEND_UNAVAILABLE for non-deep errors', () => {
		expect(deepFallbackReason(new Error('boom'))).toContain('BACKEND_UNAVAILABLE');
	});
});

describe('normalizeWindowsResult / normalizeDeepResult (pure mapping)', () => {
	it('windows: never invents confidences or languages', () => {
		const normalized = normalizeWindowsResult({
			text: 'x',
			language_used: null,
			available_languages: ['en-US'],
			lines: [],
		});
		expect(normalized).toEqual({
			engine: 'windows',
			text: 'x',
			lines: [],
			language_used: null,
			available_languages: ['en-US'],
		});
	});
});

// ─── system_info diagnostics ───────────────────────────────────────────────────

const AVAILABLE_CAPS: DeepCapabilities = {
	available: true,
	python: '3.14.3',
	locro_version: '1.2.3',
	screen_ai_dll: 'C:\\ScreenAI\\chrome_screen_ai.dll',
	max_image_dimension: 2048,
};

describe('ocrEngineDiagnostics (system_info)', () => {
	beforeEach(() => {
		resetOcrEngineDiagnosticsCache();
	});
	afterEach(() => {
		resetOcrEngineDiagnosticsCache();
	});

	it('resolves the effective default engine: chrome only for an exact chrome value', () => {
		expect(effectiveDefaultOcrEngine({})).toBe('windows');
		expect(effectiveDefaultOcrEngine({DEFAULT_OCR_ENGINE: 'chrome'})).toBe('chrome');
		expect(effectiveDefaultOcrEngine({DEFAULT_OCR_ENGINE: '  CHROME  '})).toBe('chrome');
		expect(effectiveDefaultOcrEngine({DEFAULT_OCR_ENGINE: 'windows'})).toBe('windows');
		expect(effectiveDefaultOcrEngine({DEFAULT_OCR_ENGINE: 'deepai'})).toBe('windows');
		expect(effectiveDefaultOcrEngine({DEFAULT_OCR_ENGINE: '   '})).toBe('windows');
	});

	it('maps a healthy capability snapshot and the chrome default', async () => {
		const caps = vi.fn(async () => AVAILABLE_CAPS);
		const result = await ocrEngineDiagnostics({env: {DEFAULT_OCR_ENGINE: 'chrome'}, capabilities: caps});
		expect(result).toEqual({
			default_engine: 'chrome',
			chrome: {
				available: true,
				python: '3.14.3',
				locro_version: '1.2.3',
				screen_ai_dll: 'C:\\ScreenAI\\chrome_screen_ai.dll',
			},
		});
		expect(caps).toHaveBeenCalledTimes(1);
	});

	it('surfaces a server-side unavailable reason', async () => {
		const result = await ocrEngineDiagnostics({
			capabilities: async () => ({
				...AVAILABLE_CAPS,
				available: false,
				locro_version: null,
				screen_ai_dll: null,
				reason: 'SCREEN_AI_MISSING',
				message: 'Chrome Screen AI component not found',
			}),
		});
		expect(result).toEqual({
			default_engine: 'windows',
			chrome: {available: false, reason: 'SCREEN_AI_MISSING', python: '3.14.3'},
		});
	});

	it('turns a thrown deep error into a reason without throwing', async () => {
		const result = await ocrEngineDiagnostics({
			async capabilities() {
				throw new DeepOcrError('unavailable', 'PYTHON_TOO_OLD', 'Python 3.10 is too old');
			},
		});
		expect(result).toEqual({
			default_engine: 'windows',
			chrome: {available: false, reason: 'PYTHON_TOO_OLD'},
		});
	});

	it('converts a plain error and a slow probe into reasons', async () => {
		const fromError = await ocrEngineDiagnostics({
			async capabilities() {
				throw new Error('python died');
			},
		});
		expect(fromError.chrome).toEqual({available: false, reason: 'python died'});

		resetOcrEngineDiagnosticsCache();
		const fromTimeout = await ocrEngineDiagnostics({
			async capabilities() {
				return new Promise<DeepCapabilities>(() => {
					/* never resolves: deadline test */
				});
			},
			timeoutMs: 5,
		});
		expect(fromTimeout.chrome.available).toBe(false);
		expect(fromTimeout.chrome.reason).toContain('timed out after 5ms');
	});

	it('caches the snapshot for 60s and honours an explicit reset', async () => {
		let at = 1_000;
		const caps = vi.fn(async () => AVAILABLE_CAPS);
		const deps = {capabilities: caps, now: () => at, cacheMs: 60_000};

		await ocrEngineDiagnostics(deps);
		await ocrEngineDiagnostics(deps);
		expect(caps).toHaveBeenCalledTimes(1);

		at += 60_001;
		await ocrEngineDiagnostics(deps);
		expect(caps).toHaveBeenCalledTimes(2);

		resetOcrEngineDiagnosticsCache();
		await ocrEngineDiagnostics(deps);
		expect(caps).toHaveBeenCalledTimes(3);
	});
});
