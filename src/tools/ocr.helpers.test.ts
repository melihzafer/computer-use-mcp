import {describe, it, expect} from 'vitest';
import {
	mapRegionApiToCapture,
	mapBoxCaptureToApi,
	boxCenter,
	mapOcrLinesToApi,
	parseOcrJson,
	OCR_PS_SCRIPT,
	buildOcrScriptArgs,
	isValidBcp47,
	coerceOcrResult,
	type OcrBox,
	type OcrLineRaw,
} from './ocr.helpers.js';
import {runPowerShellJson} from '../platform/win/ps.js';

describe('mapRegionApiToCapture', () => {
	it('identity when captureToApi = 1', () => {
		// captureToApi=1 means no downscale needed; region should pass through (possibly clamped)
		expect(mapRegionApiToCapture([10, 20, 100, 200], 1, 1920, 1080)).toEqual([10, 20, 100, 200]);
	});

	it('scales up when captureToApi < 1 (Retina 2x)', () => {
		// captureToApi=0.5 (capture 2x the API image), so capture coords = api / 0.5 = api * 2
		const result = mapRegionApiToCapture([100, 50, 200, 150], 0.5, 3840, 2160);
		expect(result).toEqual([200, 100, 400, 300]);
	});

	it('clamps to image bounds', () => {
		// Region goes beyond image dimensions
		const result = mapRegionApiToCapture([900, 500, 200, 200], 1, 1000, 600);
		// x=900 ok, y=500 ok, but w should be clamped: 1000-900=100, h: 600-500=100
		expect(result[0]).toBe(900);
		expect(result[1]).toBe(500);
		expect(result[2]).toBe(100);
		expect(result[3]).toBe(100);
	});

	it('clamps negative origin to 0', () => {
		const result = mapRegionApiToCapture([-10, -5, 100, 100], 1, 1920, 1080);
		expect(result[0]).toBe(0);
		expect(result[1]).toBe(0);
	});

	it('handles scale factor < 1 and clamps width/height correctly', () => {
		// captureToApi=0.5: region [0,0,1000,500] in API → [0,0,2000,1000] in capture
		// capW=1920, capH=1080 → w clamped to 1920, h clamped to 1080
		const result = mapRegionApiToCapture([0, 0, 1000, 500], 0.5, 1920, 1080);
		expect(result[0]).toBe(0);
		expect(result[1]).toBe(0);
		expect(result[2]).toBe(1920);
		expect(result[3]).toBe(1000);
	});
});

describe('mapBoxCaptureToApi', () => {
	it('shifts by origin and scales to API space when captureToApi=1', () => {
		const box: OcrBox = {
			x: 10, y: 20, width: 100, height: 50,
		};
		const result = mapBoxCaptureToApi(box, 5, 10, 1);
		expect(result).toEqual({
			x: 15, y: 30, width: 100, height: 50,
		});
	});

	it('scales down when captureToApi=0.5', () => {
		// Capture is 2x API: box at (100,200) + origin(50,100) → capture (150,300) → api (75,150)
		const box: OcrBox = {
			x: 100, y: 200, width: 200, height: 100,
		};
		const result = mapBoxCaptureToApi(box, 50, 100, 0.5);
		expect(result).toEqual({
			x: 75, y: 150, width: 100, height: 50,
		});
	});

	it('zero origin: only scales', () => {
		const box: OcrBox = {
			x: 400, y: 300, width: 80, height: 40,
		};
		const result = mapBoxCaptureToApi(box, 0, 0, 0.5);
		expect(result).toEqual({
			x: 200, y: 150, width: 40, height: 20,
		});
	});

	it('rounds to nearest integer', () => {
		const box: OcrBox = {
			x: 1, y: 1, width: 3, height: 3,
		};
		// captureToApi=0.333...: (1+0)*0.333=0.333 → 0 rounded
		const result = mapBoxCaptureToApi(box, 0, 0, 1 / 3);
		expect(Number.isInteger(result.x)).toBe(true);
		expect(Number.isInteger(result.y)).toBe(true);
		expect(Number.isInteger(result.width)).toBe(true);
		expect(Number.isInteger(result.height)).toBe(true);
	});
});

describe('boxCenter', () => {
	it('returns center for even dimensions', () => {
		expect(boxCenter({
			x: 0, y: 0, width: 100, height: 200,
		})).toEqual([50, 100]);
	});

	it('rounds center for odd dimensions', () => {
		expect(boxCenter({
			x: 10, y: 20, width: 11, height: 21,
		})).toEqual([16, 31]);
	});

	it('works for non-zero origin', () => {
		expect(boxCenter({
			x: 100, y: 200, width: 50, height: 50,
		})).toEqual([125, 225]);
	});
});

// ─── mapOcrLinesToApi (M5a shared output mapping) ─────────────────────────────

describe('mapOcrLinesToApi', () => {
	it('maps line boxes through the crop origin and capture scale like the M1 pipeline', () => {
		const lines: OcrLineRaw[] = [{
			text: 'Hello', x: 100, y: 200, width: 80, height: 40,
		}];
		const mapped = mapOcrLinesToApi(lines, 10, 20, 0.5, 300);
		// box: ((100+10)*0.5, (200+20)*0.5, 80*0.5, 40*0.5) = (55, 110, 40, 20)
		expect(mapped.lines).toEqual([{
			text: 'Hello',
			coordinate: [75, 120],
			box: [55, 110, 40, 20],
			// Windows satırı güven bildirmez — şema yine de null taşır.
			confidence: null,
		}]);
		expect(mapped.line_count).toBe(1);
		expect(mapped.note).toBeUndefined();
	});

	it('carries the engine-reported line confidence through the mapping', () => {
		// Deep (chrome) satırları motorun değerini aynen taşırlar; değer
		// bildirmeyen satırlar (windows) null'a normalize olur.
		const lines: OcrLineRaw[] = [
			{
				text: 'dense', x: 0, y: 0, width: 40, height: 10, confidence: 0.87,
			},
			{
				text: 'no report', x: 0, y: 10, width: 40, height: 10,
			},
			{
				text: 'explicit null', x: 0, y: 20, width: 40, height: 10, confidence: null,
			},
		];
		const mapped = mapOcrLinesToApi(lines, 0, 0, 1, 300);
		expect(mapped.lines.map((line) => line.confidence)).toEqual([0.87, null, null]);
		// Kutu/koordinat eşlemesi confidenceten bağımsız kalır.
		expect(mapped.lines[0]).toMatchObject({text: 'dense', coordinate: [20, 5], box: [0, 0, 40, 10]});
	});

	it('caps at maxLines and reports the dropped lines in the note', () => {
		const lines: OcrLineRaw[] = [
			{
				text: 'a', x: 0, y: 0, width: 10, height: 10,
			},
			{
				text: 'b', x: 0, y: 10, width: 10, height: 10,
			},
			{
				text: 'c', x: 0, y: 20, width: 10, height: 10,
			},
		];
		const mapped = mapOcrLinesToApi(lines, 0, 0, 1, 2);
		expect(mapped.lines).toHaveLength(2);
		expect(mapped.lines[0]?.text).toBe('a');
		expect(mapped.lines[1]?.text).toBe('b');
		expect(mapped.line_count).toBe(3);
		expect(mapped.note).toContain('3 lines found');
		expect(mapped.note).toContain('showing first 2');
	});

	it('returns an empty result for an empty recognition', () => {
		const mapped = mapOcrLinesToApi([], 0, 0, 1, 300);
		expect(mapped.lines).toEqual([]);
		expect(mapped.line_count).toBe(0);
		expect(mapped.note).toBeUndefined();
	});

	it('preserves line order', () => {
		const lines: OcrLineRaw[] = [
			{
				text: 'first', x: 0, y: 0, width: 10, height: 10,
			},
			{
				text: 'second', x: 0, y: 10, width: 10, height: 10,
			},
		];
		const mapped = mapOcrLinesToApi(lines, 0, 0, 1, 300);
		expect(mapped.lines.map((line) => line.text)).toEqual(['first', 'second']);
	});
});

describe('parseOcrJson', () => {
	it('parses valid JSON directly', () => {
		const input = JSON.stringify({
			text: 'Hello world', lines: [{
				text: 'Hello world', x: 0, y: 0, width: 100, height: 20,
			}],
		});
		const result = parseOcrJson(input);
		expect(result.text).toBe('Hello world');
		expect(result.lines).toHaveLength(1);
		expect(result.lines[0]!.text).toBe('Hello world');
	});

	it('extracts JSON block from noisy output', () => {
		const noisy = 'Some PowerShell warning\n{"text":"hi","lines":[]}\nAnother line';
		const result = parseOcrJson(noisy);
		expect(result.text).toBe('hi');
		expect(result.lines).toEqual([]);
	});

	it('returns empty lines for empty lines array', () => {
		const input = JSON.stringify({text: '', lines: []});
		const result = parseOcrJson(input);
		expect(result.lines).toEqual([]);
	});

	it('throws on completely unparseable output', () => {
		expect(() => parseOcrJson('not json at all !!!')).toThrow(/unparseable/);
	});

	it('throws when text field is missing', () => {
		expect(() => parseOcrJson(JSON.stringify({lines: []}))).toThrow();
	});

	it('throws when lines field is missing', () => {
		expect(() => parseOcrJson(JSON.stringify({text: 'hi'}))).toThrow();
	});

	it('coerces missing numeric fields to 0 in line objects', () => {
		const input = JSON.stringify({text: 'hello', lines: [{text: 'hello'}]});
		const result = parseOcrJson(input);
		expect(result.lines[0]!.x).toBe(0);
		expect(result.lines[0]!.y).toBe(0);
		expect(result.lines[0]!.width).toBe(0);
		expect(result.lines[0]!.height).toBe(0);
	});

	it('handles multi-line text', () => {
		const data = {
			text: 'Line one\nLine two',
			lines: [
				{
					text: 'Line one', x: 0, y: 0, width: 100, height: 20,
				},
				{
					text: 'Line two', x: 0, y: 25, width: 100, height: 20,
				},
			],
		};
		const result = parseOcrJson(JSON.stringify(data));
		expect(result.lines).toHaveLength(2);
		expect(result.lines[1]!.y).toBe(25);
	});
});

// ─── isValidBcp47 ──────────────────────────────────────────────────────────────

describe('isValidBcp47', () => {
	it('accepts common language tags', () => {
		for (const tag of ['en-US', 'tr-TR', 'de', 'zh-Hans-CN', 'es-419', 'pt-BR', 'ja', 'und', 'en-us', 'TR-tr', 'de-CH-1901']) {
			expect(isValidBcp47(tag)).toBe(true);
		}
	});

	it('rejects non-string input', () => {
		expect(isValidBcp47(undefined)).toBe(false);
		expect(isValidBcp47(null)).toBe(false);
	});

	it('rejects empty and whitespace-only tags', () => {
		expect(isValidBcp47('')).toBe(false);
		expect(isValidBcp47('   ')).toBe(false);
	});

	it('rejects malformed tags', () => {
		for (const tag of ['not a tag!', '-en', 'en-', 'e!n-US', '1234', 'en_US', 'en US']) {
			expect(isValidBcp47(tag)).toBe(false);
		}
	});

	it('rejects a non-alphabetic primary subtag', () => {
		expect(isValidBcp47('419')).toBe(false);
		expect(isValidBcp47('x1-en')).toBe(false);
	});

	it('rejects single-character primary subtags (private-use-only tags)', () => {
		expect(isValidBcp47('x-foo')).toBe(false);
	});

	it('rejects subtags longer than 8 characters', () => {
		expect(isValidBcp47('en-abcdefghi')).toBe(false);
	});

	it('rejects tags longer than 35 characters', () => {
		expect(isValidBcp47(`en-${'x'.repeat(40)}`)).toBe(false);
		expect(isValidBcp47('a'.repeat(36))).toBe(false);
	});

	it('trims surrounding whitespace before validating', () => {
		expect(isValidBcp47('  en-US  ')).toBe(true);
	});
});

// ─── buildOcrScriptArgs ───────────────────────────────────────────────────────

describe('buildOcrScriptArgs', () => {
	it('passes the image path and a trimmed language tag', () => {
		expect(buildOcrScriptArgs('C:\\tmp\\a.png', ' tr-TR ')).toEqual(['C:\\tmp\\a.png', 'tr-TR']);
	});

	it('uses an empty language tag when none is given', () => {
		expect(buildOcrScriptArgs('C:\\tmp\\a.png', undefined)).toEqual(['C:\\tmp\\a.png', '']);
	});

	it('preserves Unicode paths and tags (env channel needs no escaping)', () => {
		const path = 'C:\\tmp\\oc\'r \u2019test\u2019.png';
		expect(buildOcrScriptArgs(path, 'tr-TR')).toEqual([path, 'tr-TR']);
	});
});

// ─── OCR_PS_SCRIPT (static contract) ─────────────────────────────────────────

describe('OCR_PS_SCRIPT', () => {
	it('is fully static: no runtime interpolation survives in the script text', () => {
		expect(OCR_PS_SCRIPT).not.toContain('${');
	});

	it('is sentinel-framed and reads args from the CU_ARGS env channel', () => {
		expect(OCR_PS_SCRIPT).toContain('<<CU_PS_JSON_BEGIN_V1>>');
		expect(OCR_PS_SCRIPT).toContain('<<CU_PS_JSON_END_V1>>');
		expect(OCR_PS_SCRIPT).toContain('$env:CU_ARGS');
		expect(OCR_PS_SCRIPT).toContain('[System.Convert]::FromBase64String($env:CU_ARGS)');
	});

	it('follows the validated WinRT pipeline', () => {
		expect(OCR_PS_SCRIPT).toContain('GetFileFromPathAsync');
		expect(OCR_PS_SCRIPT).toContain('OpenReadAsync');
		expect(OCR_PS_SCRIPT).toContain('BitmapDecoder]::CreateAsync');
		expect(OCR_PS_SCRIPT).toContain('GetSoftwareBitmapAsync');
		expect(OCR_PS_SCRIPT).toContain('RecognizeAsync');
	});

	it('awaits WinRT operations via the AsTask reflection helper', () => {
		expect(OCR_PS_SCRIPT).toContain('[System.WindowsRuntimeSystemExtensions].GetMethods()');
		expect(OCR_PS_SCRIPT).toContain('AsTask');
		expect(OCR_PS_SCRIPT).toContain('MakeGenericMethod');
	});

	it('covers both engine creation paths and the unavailable-language error', () => {
		expect(OCR_PS_SCRIPT).toContain('TryCreateFromLanguage');
		expect(OCR_PS_SCRIPT).toContain('TryCreateFromUserProfileLanguages');
		expect(OCR_PS_SCRIPT).toContain('available_languages');
	});

	it('guards the CU_ARGS arity', () => {
		expect(OCR_PS_SCRIPT).toContain('CU_ARGS must decode to 2 values');
	});
});

// ─── coerceOcrResult ──────────────────────────────────────────────────────────

describe('coerceOcrResult', () => {
	it('coerces a successful recognition payload', () => {
		const result = coerceOcrResult({
			text: 'Hello world',
			lines: [{
				text: 'Hello world', x: 1, y: 2, width: 100, height: 20,
			}],
			language_used: 'en-US',
		});

		expect(result.ok).toBe(true);
		expect(result.text).toBe('Hello world');
		expect(result.lines).toHaveLength(1);
		expect(result.lines[0]?.x).toBe(1);
		expect(result.language_used).toBe('en-US');
		expect(result.error).toBe('');
		expect(result.available_languages).toEqual([]);
	});

	it('coerces the unavailable-language failure with available_languages', () => {
		const result = coerceOcrResult({
			error: 'Language xx-XX is not available for OCR. Available languages: en-US, tr-TR.',
			available_languages: ['en-US', 'tr-TR'],
		});

		expect(result.ok).toBe(false);
		expect(result.error).toContain('not available');
		expect(result.available_languages).toEqual(['en-US', 'tr-TR']);
		expect(result.text).toBe('');
		expect(result.lines).toEqual([]);
	});

	it('coerces the no-engine failure with an empty language list', () => {
		const result = coerceOcrResult({
			error: 'No OCR engine could be created from the user profile languages.',
			available_languages: [],
		});

		expect(result.ok).toBe(false);
		expect(result.available_languages).toEqual([]);
	});

	it('coerces the generic script catch shape (error only)', () => {
		const result = coerceOcrResult({error: 'OCR failed: something broke'});

		expect(result.ok).toBe(false);
		expect(result.error).toBe('OCR failed: something broke');
		expect(result.available_languages).toEqual([]);
	});

	it('returns a descriptive error for malformed payloads without throwing', () => {
		for (const payload of [null, 'str', 42, [], [{}], {}, {lines: []}, {text: 'x'}]) {
			const result = coerceOcrResult(payload);
			expect(result.ok).toBe(false);
			expect(typeof result.error).toBe('string');
			expect(result.error.length).toBeGreaterThan(0);
			expect(result.lines).toEqual([]);
			expect(result.language_used).toBeNull();
		}
	});

	it('skips non-object line entries and coerces missing numeric fields to 0', () => {
		const result = coerceOcrResult({
			text: 'a',
			lines: ['junk', null, 7, {text: 'ok', x: 1}],
		});

		expect(result.ok).toBe(true);
		expect(result.lines).toHaveLength(1);
		expect(result.lines[0]?.text).toBe('ok');
		expect(result.lines[0]?.x).toBe(1);
		expect(result.lines[0]?.y).toBe(0);
		expect(result.lines[0]?.width).toBe(0);
		expect(result.lines[0]?.height).toBe(0);
	});

	it('defaults language_used to null when missing', () => {
		const result = coerceOcrResult({text: 'hi', lines: []});
		expect(result.ok).toBe(true);
		expect(result.language_used).toBeNull();
	});
});

// ─── Integration: real powershell.exe failure path (Windows only) ─────────────

const IS_WINDOWS = process.platform === 'win32';

describe.skipIf(!IS_WINDOWS)('OCR_PS_SCRIPT integration (real powershell.exe)', () => {
	it('surfaces the unavailable-language failure with installed languages, without opening the image', async () => {
		// 'xx-XX' well-formed ama hiçbir Windows makinesinde kurulu değil;
		// motor oluşturulamadığı için dosya hiç açılmaz.
		const payload = await runPowerShellJson(
			OCR_PS_SCRIPT,
			buildOcrScriptArgs('C:\\definitely\\not\\a\\real\\image.png', 'xx-XX'),
			{timeout: 30_000, maxBuffer: 8 * 1024 * 1024},
		);

		const result = coerceOcrResult(payload);
		expect(result.ok).toBe(false);
		expect(result.error.length).toBeGreaterThan(0);
		expect(Array.isArray(result.available_languages)).toBe(true);
	}, 60_000);
});
