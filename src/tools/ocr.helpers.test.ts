import {describe, it, expect} from 'vitest';
import {
	mapRegionApiToCapture,
	mapBoxCaptureToApi,
	boxCenter,
	parseOcrJson,
	buildOcrScript,
	type OcrBox,
} from './ocr.helpers.js';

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

describe('buildOcrScript', () => {
	it('returns a non-empty string', () => {
		const script = buildOcrScript('C:\\tmp\\test.png', undefined);
		expect(typeof script).toBe('string');
		expect(script.length).toBeGreaterThan(0);
	});

	it('includes the image path', () => {
		const script = buildOcrScript('C:\\tmp\\ocr-test.png', undefined);
		expect(script).toContain('ocr-test.png');
	});

	it('includes language tag when provided', () => {
		const script = buildOcrScript('C:\\tmp\\test.png', 'tr-TR');
		expect(script).toContain('tr-TR');
		expect(script).toContain('TryCreateFromLanguage');
	});

	it('uses user profile languages when no language tag', () => {
		const script = buildOcrScript('C:\\tmp\\test.png', undefined);
		expect(script).toContain('TryCreateFromUserProfileLanguages');
	});

	it('escapes single quotes in path', () => {
		const script = buildOcrScript('C:\\tmp\\it\'s a test.png', undefined);
		// Single quotes are doubled in PowerShell string literals
		expect(script).toContain('it\'\'s a test.png');
	});

	it('escapes single quotes in language tag', () => {
		const script = buildOcrScript('C:\\tmp\\test.png', 'en\'US');
		expect(script).toContain('en\'\'US');
	});
});
