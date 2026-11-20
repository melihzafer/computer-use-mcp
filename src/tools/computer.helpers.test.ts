import {describe, it, expect} from 'vitest';
import {
	getSizeToApiScale,
	parseScrollText,
	clampDuration,
	normalizeScrollAmount,
	clampRegion,
	parseDpiScale,
	resolveDpiScale,
	assertCoordInDisplayBounds,
	capZoomOutput,
	PNG_ENCODE_OPTIONS,
	CAPTURE_PS_SCRIPT,
	API_MAX_LONG_EDGE,
} from './computer.helpers.js';
import {PS_JSON_BEGIN, PS_JSON_END} from '../platform/win/ps.js';

describe('getSizeToApiScale', () => {
	it('returns 1 for small images', () => {
		expect(getSizeToApiScale(800, 600)).toBe(1);
	});

	it('scales down when long edge exceeds 1568', () => {
		const scale = getSizeToApiScale(3136, 1000);
		expect(scale).toBeCloseTo(1568 / 3136);
	});

	it('scales down when pixel count exceeds 1.15MP', () => {
		// 1568x1568 = 2.46MP > 1.15MP
		const scale = getSizeToApiScale(1568, 1568);
		expect(scale).toBeLessThan(1);
	});

	it('takes the more restrictive of long-edge and pixel constraints', () => {
		// 3000x3000 hits both limits; pixel limit is tighter
		const scale = getSizeToApiScale(3000, 3000);
		const longEdgeScale = 1568 / 3000;
		const pixelScale = Math.sqrt((1.15 * 1024 * 1024) / (3000 * 3000));
		expect(scale).toBeCloseTo(Math.min(longEdgeScale, pixelScale));
	});

	it('is symmetric for same-size square images', () => {
		expect(getSizeToApiScale(100, 100)).toBe(getSizeToApiScale(100, 100));
	});
});

describe('parseScrollText', () => {
	it('parses plain direction with default amount 300', () => {
		expect(parseScrollText('up')).toEqual({direction: 'up', amount: 300});
		expect(parseScrollText('down')).toEqual({direction: 'down', amount: 300});
		expect(parseScrollText('left')).toEqual({direction: 'left', amount: 300});
		expect(parseScrollText('right')).toEqual({direction: 'right', amount: 300});
	});

	it('parses direction with explicit amount', () => {
		expect(parseScrollText('down:500')).toEqual({direction: 'down', amount: 500});
		expect(parseScrollText('up:100')).toEqual({direction: 'up', amount: 100});
	});

	it('is case-insensitive for direction', () => {
		expect(parseScrollText('DOWN')).toEqual({direction: 'down', amount: 300});
		expect(parseScrollText('Up:200')).toEqual({direction: 'up', amount: 200});
	});

	it('trims whitespace', () => {
		expect(parseScrollText(' down ')).toEqual({direction: 'down', amount: 300});
	});

	it('throws on invalid direction', () => {
		expect(() => parseScrollText('diagonal')).toThrow(/Invalid scroll direction/);
		expect(() => parseScrollText('')).toThrow(/Invalid scroll direction/);
	});

	it('throws on invalid amount', () => {
		expect(() => parseScrollText('down:abc')).toThrow(/Invalid scroll amount/);
		expect(() => parseScrollText('down:0')).toThrow(/Invalid scroll amount/);
		expect(() => parseScrollText('down:-5')).toThrow(/Invalid scroll amount/);
	});
});

describe('clampDuration', () => {
	it('returns fallback for undefined', () => {
		expect(clampDuration(undefined)).toBe(1);
		expect(clampDuration(undefined, 5)).toBe(5);
	});

	it('returns fallback for non-finite values', () => {
		expect(clampDuration(Infinity)).toBe(1);
		expect(clampDuration(NaN)).toBe(1);
		expect(clampDuration(-Infinity, 2)).toBe(2);
	});

	it('clamps to 0 minimum', () => {
		expect(clampDuration(-5)).toBe(0);
		expect(clampDuration(0)).toBe(0);
	});

	it('clamps to 30 maximum', () => {
		expect(clampDuration(31)).toBe(30);
		expect(clampDuration(100)).toBe(30);
		expect(clampDuration(30)).toBe(30);
	});

	it('passes through valid values unchanged', () => {
		expect(clampDuration(5)).toBe(5);
		expect(clampDuration(1)).toBe(1);
		expect(clampDuration(10.5)).toBe(10.5);
	});
});

describe('normalizeScrollAmount', () => {
	it('converts pixel amounts to ticks on win32', () => {
		expect(normalizeScrollAmount('win32', 300)).toBe(3);
		expect(normalizeScrollAmount('win32', 100)).toBe(1);
		expect(normalizeScrollAmount('win32', 500)).toBe(5);
	});

	it('returns minimum of 1 tick on win32 for very small amounts', () => {
		expect(normalizeScrollAmount('win32', 10)).toBe(1);
		expect(normalizeScrollAmount('win32', 1)).toBe(1);
		expect(normalizeScrollAmount('win32', 49)).toBe(1);
	});

	it('rounds on win32', () => {
		expect(normalizeScrollAmount('win32', 150)).toBe(2); // round(1.5) = 2
		expect(normalizeScrollAmount('win32', 250)).toBe(3); // round(2.5) = 3
	});

	it('returns amount unchanged on linux', () => {
		expect(normalizeScrollAmount('linux', 300)).toBe(300);
		expect(normalizeScrollAmount('linux', 100)).toBe(100);
	});

	it('returns amount unchanged on darwin', () => {
		expect(normalizeScrollAmount('darwin', 300)).toBe(300);
		expect(normalizeScrollAmount('darwin', 50)).toBe(50);
	});
});

describe('clampRegion', () => {
	it('passes through a valid region unchanged', () => {
		expect(clampRegion([10, 20, 100, 200], 800, 600)).toEqual([10, 20, 100, 200]);
	});

	it('clamps x and y to 0', () => {
		expect(clampRegion([-10, -5, 100, 100], 800, 600)).toEqual([0, 0, 100, 100]);
	});

	it('clamps x and y to image bounds', () => {
		const result = clampRegion([900, 700, 100, 100], 800, 600);
		expect(result[0]).toBe(799); // clamped to imgWidth - 1
		expect(result[1]).toBe(599);
	});

	it('clamps width and height so region stays in bounds', () => {
		const result = clampRegion([700, 500, 200, 200], 800, 600);
		expect(result[0]).toBe(700);
		expect(result[1]).toBe(500);
		expect(result[2]).toBe(100); // 800 - 700 = 100
		expect(result[3]).toBe(100); // 600 - 500 = 100
	});

	it('ensures minimum width/height of 1', () => {
		const result = clampRegion([799, 599, 0, 0], 800, 600);
		expect(result[2]).toBe(1);
		expect(result[3]).toBe(1);
	});

	it('handles a region exactly at image bounds', () => {
		expect(clampRegion([0, 0, 800, 600], 800, 600)).toEqual([0, 0, 800, 600]);
	});
});

describe('parseDpiScale', () => {
	it('defaults to 1 when undefined', () => {
		expect(parseDpiScale(undefined)).toBe(1);
	});

	it('parses a valid fractional scale', () => {
		expect(parseDpiScale('1.5')).toBe(1.5);
		expect(parseDpiScale('2')).toBe(2);
		expect(parseDpiScale('1.25')).toBe(1.25);
	});

	it('falls back to 1 for non-numeric, zero, or negative values', () => {
		expect(parseDpiScale('abc')).toBe(1);
		expect(parseDpiScale('0')).toBe(1);
		expect(parseDpiScale('-1.5')).toBe(1);
		expect(parseDpiScale('')).toBe(1);
		expect(parseDpiScale('NaN')).toBe(1);
		expect(parseDpiScale('Infinity')).toBe(1);
	});
});

describe('resolveDpiScale', () => {
	it('uses an explicit env override when valid', () => {
		expect(resolveDpiScale('1.5', 1.25)).toBe(1.5);
		expect(resolveDpiScale('2', 1)).toBe(2);
	});

	it('falls back to the detected display scale when the env value is invalid', () => {
		expect(resolveDpiScale('abc', 1.25)).toBe(1.25);
		expect(resolveDpiScale('0', 1.5)).toBe(1.5);
		expect(resolveDpiScale('-1', 2)).toBe(2);
	});

	it('uses the detected display scale when the env var is unset or blank', () => {
		expect(resolveDpiScale(undefined, 1.25)).toBe(1.25);
		expect(resolveDpiScale('', 1.5)).toBe(1.5);
		expect(resolveDpiScale('   ', 1.75)).toBe(1.75);
	});

	it('defaults to 1 when both sources are missing or invalid', () => {
		expect(resolveDpiScale(undefined, undefined)).toBe(1);
		expect(resolveDpiScale(undefined, 0)).toBe(1);
		expect(resolveDpiScale(undefined, Number.NaN)).toBe(1);
		expect(resolveDpiScale(undefined, -2)).toBe(1);
		expect(resolveDpiScale('junk', 0)).toBe(1);
	});

	it('still honours an explicit env value of 1 (100% override on a scaled monitor)', () => {
		expect(resolveDpiScale('1', 1.5)).toBe(1);
	});
});

describe('assertCoordInDisplayBounds', () => {
	const display = {id: 1, width: 1920, height: 1080};

	it('accepts coordinates inside the display image bounds', () => {
		expect(() => {
			assertCoordInDisplayBounds([0, 0], display);
		}).not.toThrow();
		expect(() => {
			assertCoordInDisplayBounds([959, 539], display);
		}).not.toThrow();
		expect(() => {
			assertCoordInDisplayBounds([1919, 1079], display);
		}).not.toThrow();
	});

	it('rejects coordinates at or beyond the image edge', () => {
		expect(() => {
			assertCoordInDisplayBounds([1920, 500], display);
		}).toThrow(/outside the bounds of display 1/);
		expect(() => {
			assertCoordInDisplayBounds([500, 1080], display);
		}).toThrow(/outside the bounds of display 1/);
	});

	it('rejects negative coordinates', () => {
		expect(() => {
			assertCoordInDisplayBounds([-1, 500], display);
		}).toThrow(/outside the bounds of display 1/);
		expect(() => {
			assertCoordInDisplayBounds([500, -0.5], display);
		}).toThrow(/outside the bounds of display 1/);
	});

	it('scales the bounds by the API downscale factor', () => {
		// 3840x2160 → apiScale 0.5 → valid API range is [0, 1920) × [0, 1080)
		const bigDisplay = {id: 2, width: 3840, height: 2160};
		expect(() => {
			assertCoordInDisplayBounds([1919, 1079], bigDisplay);
		}).not.toThrow();
		expect(() => {
			assertCoordInDisplayBounds([1920, 500], bigDisplay);
		}).toThrow(/outside the bounds of display 2/);
	});

	it('names the display and its resolution in the error', () => {
		try {
			assertCoordInDisplayBounds([5000, 5], display);
			expect.fail('should have thrown');
		} catch (err) {
			const {message} = (err as Error);
			expect(message).toContain('display 1');
			expect(message).toContain('1920x1080');
			expect(message).toContain('get_screenshot');
		}
	});
});

describe('capZoomOutput', () => {
	it('passes through small images unchanged', () => {
		expect(capZoomOutput(800, 600)).toEqual({width: 800, height: 600});
		expect(capZoomOutput(100, 100)).toEqual({width: 100, height: 100});
	});

	it('caps the long edge at the API limit', () => {
		const result = capZoomOutput(3136, 100);
		expect(result).toEqual({width: API_MAX_LONG_EDGE, height: 50});
	});

	it('caps the total pixel budget without breaking aspect ratio badly', () => {
		// 1568x1568 upscale = 2.46 MP, above the 1.15 MP budget
		const result = capZoomOutput(1568, 1568);
		expect(result.width).toBeLessThanOrEqual(API_MAX_LONG_EDGE);
		expect(result.height).toBeLessThanOrEqual(API_MAX_LONG_EDGE);
		expect(result.width * result.height).toBeLessThanOrEqual(1.15 * 1024 * 1024);
		expect(result.width).toBe(result.height);
	});

	it('keeps extreme aspect ratios proportional', () => {
		const result = capZoomOutput(4000, 25);
		expect(result).toEqual({width: API_MAX_LONG_EDGE, height: 9});
	});

	it('never returns zero dimensions', () => {
		expect(capZoomOutput(1, 1)).toEqual({width: 1, height: 1});
		expect(capZoomOutput(0, 0)).toEqual({width: 1, height: 1});
		expect(capZoomOutput(Number.NaN, 10)).toEqual({width: 1, height: 1});
	});

	it('applies the long-edge cap before the pixel cap', () => {
		// 4000x2000 = 8 MP; the long-edge cap alone would leave 1.23 MP, still
		// over the 1.15 MP budget, so the pixel cap shrinks the output further.
		const result = capZoomOutput(4000, 2000);
		expect(result.width).toBeLessThanOrEqual(API_MAX_LONG_EDGE);
		expect(result.width * result.height).toBeLessThanOrEqual(1.15 * 1024 * 1024);
		expect(result.width / result.height).toBeCloseTo(2, 0);
	});
});

describe('PNG_ENCODE_OPTIONS', () => {
	it('uses maximum lossless compression', () => {
		expect(PNG_ENCODE_OPTIONS.compressionLevel).toBe(9);
	});

	it('does not request palette/quality encoding (no 256-colour quantization)', () => {
		// WS1.4: sharp only applies `quality` to palette PNGs, which quantizes
		// screenshots to 256 colours. Neither option may ever come back.
		expect(Object.keys(PNG_ENCODE_OPTIONS)).toEqual(['compressionLevel']);
		expect(PNG_ENCODE_OPTIONS).not.toHaveProperty('quality');
		expect(PNG_ENCODE_OPTIONS).not.toHaveProperty('palette');
	});
});

describe('CAPTURE_PS_SCRIPT (multi-monitor capture script)', () => {
	it('is fully static: contains no dynamic template interpolation', () => {
		// The only ${...} tokens allowed are the compile-time sentinel constants.
		// The expected values deliberately contain template syntax, so the lint
		// rule guarding against ACCIDENTAL template syntax is disabled here.
		const tokens = CAPTURE_PS_SCRIPT.match(/\$\{[^}]*\}/g) ?? [];
		// eslint-disable-next-line no-template-curly-in-string
		expect(tokens).toEqual(['${PS_JSON_BEGIN}', '${PS_JSON_END}']);
	});

	it('receives coordinates and output path via CU_ARGS, not the script text', () => {
		expect(CAPTURE_PS_SCRIPT).toContain('$env:CU_ARGS');
		expect(CAPTURE_PS_SCRIPT).toContain('[int]$cuArgs[0]');
		expect(CAPTURE_PS_SCRIPT).toContain('[int]$cuArgs[1]');
		expect(CAPTURE_PS_SCRIPT).toContain('[int]$cuArgs[2]');
		expect(CAPTURE_PS_SCRIPT).toContain('[int]$cuArgs[3]');
		expect(CAPTURE_PS_SCRIPT).toContain('[string]$cuArgs[4]');
	});

	it('keeps statements on separate lines (runner sends them via -EncodedCommand)', () => {
		// The old one-liner `powershell -Command "<joined>"` broke multi-statement
		// scripts; the safe runner preserves newlines.
		expect(CAPTURE_PS_SCRIPT).toMatch(/CopyFromScreen\(\$x, \$y, 0, 0, \[System\.Drawing\.Size\]::new\(\$w, \$h\)\)\n/);
	});

	it('is Per-Monitor-V2 aware with graceful fallbacks', () => {
		expect(CAPTURE_PS_SCRIPT).toContain('SetProcessDpiAwarenessContext([IntPtr]::new(-4))');
		expect(CAPTURE_PS_SCRIPT).toContain('SetProcessDpiAwareness(2)');
		expect(CAPTURE_PS_SCRIPT).toContain('SetProcessDPIAware()');
	});

	it('captures in the physical coordinate space and saves as PNG', () => {
		expect(CAPTURE_PS_SCRIPT).toContain('CopyFromScreen');
		expect(CAPTURE_PS_SCRIPT).toContain('[System.Drawing.Imaging.ImageFormat]::Png');
	});

	it('frames its JSON output with the runner sentinels', () => {
		expect(CAPTURE_PS_SCRIPT).toContain(`Write-Output '${PS_JSON_BEGIN}'`);
		expect(CAPTURE_PS_SCRIPT).toContain(`Write-Output '${PS_JSON_END}'`);
	});
});
