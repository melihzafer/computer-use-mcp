/* eslint-disable max-lines -- one cohesive helper suite; splitting would duplicate fixtures */
import {
	afterEach,
	beforeEach,
	describe,
	it,
	expect,
} from 'vitest';
import sharp from 'sharp';
import type {CallToolResult, ProgressNotification} from '@modelcontextprotocol/sdk/types.js';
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
	buildCrosshairOverlaySvg,
	cropRawBgra,
	dpiFromScale,
	fingerprintDisplayLayout,
	hasActiveWindowTitle,
	hasCursorPosition,
	hasKeyHold,
	parseKeyCombo,
	CROSSHAIR_ARM_PX,
	CROSSHAIR_COLOR,
	CROSSHAIR_STROKE_PX,
	DPI_LOGICAL_BASELINE,
} from './computer.helpers.js';
import {PS_JSON_BEGIN, PS_JSON_END} from '../platform/win/ps.js';
import {DeadlineExceededError, createRunControl} from '../core/stepRunner.js';
import {EstopError, type EstopSource, type EstopStopState} from '../safety/estop.js';
import {FrameStore} from '../core/session.js';
import {InputLock, type RunExclusiveOptions} from '../core/inputLock.js';
import {isToolError} from '../core/errors.js';
import {computePresetSize} from '../core/imagePipeline.js';
import {frameFingerprint} from '../core/screenspace.js';
import {FakeBackend} from '../platform/fake/backend.js';
import type {
	CaptureOptions, CaptureResult, DisplayInfo, MouseButton, PlatformPoint,
} from '../platform/backend.js';
import {
	batchProgressForwarder,
	runComputerBatch,
	type BatchEStop,
	type BatchExecutor,
	type BatchOnProgress,
	type BatchStepRecord,
} from './batch.js';
import {
	ComputerExecutor,
	type AugmentedPlatformBackend,
	type ComputerActionArgs,
	type ComputerExecutorDeps,
	type WindowAtPointResult,
} from './computer.execute.js';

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

// ─── M3.5: run control, pure helpers, executor, batch ──────────────────────────

describe('createRunControl (RunControl)', () => {
	it('expires immediately when the budget is already spent (deadlineMs 0)', () => {
		const control = createRunControl({deadlineMs: 0, clock: () => 5_000});
		expect(control.deadlineAt).toBe(5_000);
		expect(control.expired()).toBe(true);
		expect(control.remainingMs()).toBe(0);
		expect(() => {
			control.throwIfAborted();
		}).toThrow(DeadlineExceededError);
	});

	it('throws DeadlineExceededError once the injected clock passes the budget', () => {
		let now = 1_000;
		const control = createRunControl({deadlineMs: 500, clock: () => now});
		expect(control.startedAt).toBe(1_000);
		expect(control.deadlineAt).toBe(1_500);
		expect(control.remainingMs()).toBe(500);

		now = 1_499;
		expect(control.expired()).toBe(false);
		expect(() => {
			control.throwIfAborted();
		}).not.toThrow();

		now = 1_500;
		expect(control.expired()).toBe(true);
		expect(control.remainingMs()).toBe(0);

		let thrown: unknown;
		try {
			control.throwIfAborted();
			expect.fail('should have thrown');
		} catch (error) {
			thrown = error;
		}

		expect(thrown).toBeInstanceOf(DeadlineExceededError);
		if (thrown instanceof DeadlineExceededError) {
			expect(thrown.budgetMs).toBe(500);
			expect(thrown.elapsedMs).toBe(500);
			expect(thrown.message).toContain('500 ms were budgeted');
		}

		// the budget never reports negative once the clock runs past it
		now = 9_999;
		expect(control.remainingMs()).toBe(0);
	});

	it('rethrows the abort reason verbatim, distinguishable from a deadline stop', () => {
		const controller = new AbortController();
		const reason = new Error('host cancelled');
		controller.abort(reason);
		const control = createRunControl({signal: controller.signal, clock: () => 0});

		let thrown: unknown;
		try {
			control.throwIfAborted();
			expect.fail('should have thrown');
		} catch (error) {
			thrown = error;
		}

		expect(thrown).toBe(reason);
		expect(thrown).not.toBeInstanceOf(DeadlineExceededError);
	});

	it('falls back to a defensive reason when the host aborted without one', () => {
		const controller = new AbortController();
		controller.abort();
		const control = createRunControl({signal: controller.signal});
		expect(() => {
			control.throwIfAborted();
		}).toThrow(/aborted/i);
	});

	it('gives the abort reason precedence over an expired deadline', () => {
		const controller = new AbortController();
		controller.abort(new Error('host cancelled'));
		const control = createRunControl({deadlineMs: 0, signal: controller.signal, clock: () => 10});
		expect(() => {
			control.throwIfAborted();
		}).toThrow('host cancelled');
		expect(() => {
			control.throwIfAborted();
		}).not.toThrow(DeadlineExceededError);
	});

	it('has no deadline by default and never expires', () => {
		const control = createRunControl({clock: () => 42});
		expect(control.signal).toBeUndefined();
		expect(control.startedAt).toBe(42);
		expect(control.deadlineAt).toBeUndefined();
		expect(control.remainingMs()).toBe(Number.POSITIVE_INFINITY);
		expect(control.expired()).toBe(false);
		expect(() => {
			control.throwIfAborted();
		}).not.toThrow();
	});

	it('rejects a degenerate deadline with TypeError (zero is valid)', () => {
		expect(() => createRunControl({deadlineMs: -1})).toThrow(TypeError);
		expect(() => createRunControl({deadlineMs: Number.NaN})).toThrow(TypeError);
		expect(() => createRunControl({deadlineMs: Number.POSITIVE_INFINITY})).toThrow(TypeError);
		expect(() => createRunControl({deadlineMs: 0})).not.toThrow();
	});
});

describe('parseKeyCombo', () => {
	it('splits a multi-key combo into lowercase parts', () => {
		expect(parseKeyCombo('ctrl+shift+t')).toEqual(['ctrl', 'shift', 't']);
		expect(parseKeyCombo('Ctrl+Shift+T')).toEqual(['ctrl', 'shift', 't']);
		expect(parseKeyCombo('ALT+TAB')).toEqual(['alt', 'tab']);
	});

	it('returns a single lowercase key for a lone key name', () => {
		expect(parseKeyCombo('Return')).toEqual(['return']);
		expect(parseKeyCombo(' plus ')).toEqual(['plus']);
	});

	it('trims whitespace around parts and the whole combo', () => {
		expect(parseKeyCombo(' ctrl + shift + t ')).toEqual(['ctrl', 'shift', 't']);
	});

	it('throws on empty input', () => {
		expect(() => parseKeyCombo('')).toThrow(/key combo is required/i);
		expect(() => parseKeyCombo('   ')).toThrow(/key combo is required/i);
	});

	it('throws on an empty part between separators', () => {
		expect(() => parseKeyCombo('ctrl++s')).toThrow(/empty key name/i);
		expect(() => parseKeyCombo('+alt')).toThrow(/empty key name/i);
		expect(() => parseKeyCombo('shift+')).toThrow(/empty key name/i);
	});
});

describe('cropRawBgra', () => {
	/** A 4-byte-per-pixel grid whose pixels encode their own (x, y). */
	function bgraGrid(width: number, height: number): Buffer {
		const data = Buffer.alloc(width * height * 4);
		for (let y = 0; y < height; y += 1) {
			for (let x = 0; x < width; x += 1) {
				const offset = ((y * width) + x) * 4;
				data[offset] = x; // B: the column
				data[offset + 1] = y; // G: the row
				data[offset + 2] = 7; // R: constant
				data[offset + 3] = 255; // A
			}
		}

		return data;
	}

	it('crops a region honouring the source row stride', () => {
		const source = bgraGrid(4, 3);
		const crop = cropRawBgra(source, {width: 4, height: 3}, {
			x: 1, y: 1, width: 2, height: 2,
		});
		expect(crop.width).toBe(2);
		expect(crop.height).toBe(2);
		expect(crop.data).toHaveLength(2 * 2 * 4);
		// every output pixel is the source pixel at the same logical spot — a
		// naive contiguous slice would smuggle in the skipped row tails
		expect([...crop.data.subarray(0, 4)]).toEqual([1, 1, 7, 255]); // source (1,1)
		expect([...crop.data.subarray(4, 8)]).toEqual([2, 1, 7, 255]); // source (2,1)
		expect([...crop.data.subarray(8, 12)]).toEqual([1, 2, 7, 255]); // source (1,2)
		expect([...crop.data.subarray(12, 16)]).toEqual([2, 2, 7, 255]); // source (2,2)
	});

	it('returns the identical bytes for a full-frame crop', () => {
		const source = bgraGrid(3, 2);
		const crop = cropRawBgra(source, {width: 3, height: 2}, {
			x: 0, y: 0, width: 3, height: 2,
		});
		expect(crop.data.equals(source)).toBe(true);
	});

	it('accepts a one-pixel crop at the far corner', () => {
		const source = bgraGrid(4, 3);
		const crop = cropRawBgra(source, {width: 4, height: 3}, {
			x: 3, y: 2, width: 1, height: 1,
		});
		expect([...crop.data]).toEqual([3, 2, 7, 255]);
	});

	it('throws when the buffer length does not match 4 bytes per pixel', () => {
		const threeChannel = Buffer.alloc(4 * 3 * 3); // wrong channel count
		expect(() => cropRawBgra(threeChannel, {width: 4, height: 3}, {
			x: 0, y: 0, width: 1, height: 1,
		})).toThrow(/needs exactly 48 bytes/);
	});

	it('throws on out-of-bounds or degenerate regions', () => {
		const source = bgraGrid(4, 3);
		expect(() => cropRawBgra(source, {width: 4, height: 3}, {
			x: 3, y: 0, width: 2, height: 1,
		})).toThrow(/outside the 4x3 capture bounds/);
		expect(() => cropRawBgra(source, {width: 4, height: 3}, {
			x: -1, y: 0, width: 1, height: 1,
		})).toThrow(/outside the 4x3 capture bounds/);
		expect(() => cropRawBgra(source, {width: 4, height: 3}, {
			x: 0, y: 2, width: 1, height: 2,
		})).toThrow(/outside the 4x3 capture bounds/);
		expect(() => cropRawBgra(source, {width: 4, height: 3}, {
			x: 0, y: 0, width: 0, height: 1,
		})).toThrow(/outside the 4x3 capture bounds/);
	});

	it('throws on non-integer regions and degenerate source dimensions', () => {
		const source = bgraGrid(4, 3);
		expect(() => cropRawBgra(source, {width: 4, height: 3}, {
			x: 0.5, y: 0, width: 1, height: 1,
		})).toThrow(/integer coordinates/);
		expect(() => cropRawBgra(source, {width: 0, height: 3}, {
			x: 0, y: 0, width: 1, height: 1,
		})).toThrow(/positive integers/);
	});

	it('throws when handed a non-Buffer', () => {
		expect(() => cropRawBgra('not a buffer' as unknown as Buffer, {width: 1, height: 1}, {
			x: 0, y: 0, width: 1, height: 1,
		})).toThrow(/expects a raw pixel Buffer/);
	});
});

describe('buildCrosshairOverlaySvg', () => {
	it('draws one horizontal and one vertical arm crossing at the point', () => {
		const svg = buildCrosshairOverlaySvg(40, 30, 100, 80);
		expect(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg" width="100" height="80" viewBox="0 0 100 80">')).toBe(true);
		expect(svg.endsWith('</svg>')).toBe(true);
		const horizontal = `<line x1="${40 - CROSSHAIR_ARM_PX}" y1="30" x2="${40 + CROSSHAIR_ARM_PX}" y2="30" `
			+ `stroke="${CROSSHAIR_COLOR}" stroke-width="${CROSSHAIR_STROKE_PX}"/>`;
		const vertical = `<line x1="40" y1="${30 - CROSSHAIR_ARM_PX}" x2="40" y2="${30 + CROSSHAIR_ARM_PX}" `
			+ `stroke="${CROSSHAIR_COLOR}" stroke-width="${CROSSHAIR_STROKE_PX}"/>`;
		expect(svg).toContain(horizontal);
		expect(svg).toContain(vertical);
	});

	it('clamps the point into the image so an off-frame cursor still draws', () => {
		const svg = buildCrosshairOverlaySvg(-50, 900, 100, 80);
		expect(svg).toContain(`x1="${-CROSSHAIR_ARM_PX}" y1="79"`);
		expect(svg).toContain(`y1="${79 - CROSSHAIR_ARM_PX}"`);
	});

	it('rejects non-finite points and non-positive dimensions', () => {
		expect(() => buildCrosshairOverlaySvg(Number.NaN, 10, 100, 80)).toThrow(/finite numbers/);
		expect(() => buildCrosshairOverlaySvg(10, Number.POSITIVE_INFINITY, 100, 80)).toThrow(/finite numbers/);
		expect(() => buildCrosshairOverlaySvg(10, 10, 0, 80)).toThrow(/positive integers/);
		expect(() => buildCrosshairOverlaySvg(10, 10, 100.5, 80)).toThrow(/positive integers/);
	});
});

describe('dpiFromScale', () => {
	it('derives Windows dpi as 96 x display scale', () => {
		expect(dpiFromScale(1)).toBe(96);
		expect(dpiFromScale(1.25)).toBe(120);
		expect(dpiFromScale(1.5)).toBe(144);
		expect(dpiFromScale(2)).toBe(192);
		expect(dpiFromScale(1.25)).toBe(DPI_LOGICAL_BASELINE * 1.25);
	});

	it('throws on non-finite or non-positive scales', () => {
		expect(() => dpiFromScale(0)).toThrow(/greater than zero/);
		expect(() => dpiFromScale(-1.5)).toThrow(/greater than zero/);
		expect(() => dpiFromScale(Number.NaN)).toThrow(/greater than zero/);
		expect(() => dpiFromScale(Number.POSITIVE_INFINITY)).toThrow(/greater than zero/);
	});
});

describe('backend capability guards (fail-closed)', () => {
	it('hasCursorPosition accepts only a callable getCursorPosition', () => {
		expect(hasCursorPosition({
			async getCursorPosition() {
				return {x: 1, y: 2};
			},
		})).toBe(true);
		expect(hasCursorPosition({getCursorPosition: 'yes'})).toBe(false);
		expect(hasCursorPosition({})).toBe(false);
		expect(hasCursorPosition(null)).toBe(false);
		expect(hasCursorPosition(undefined)).toBe(false);
		expect(hasCursorPosition(42)).toBe(false);
	});

	it('hasActiveWindowTitle accepts only a callable getActiveWindowTitle', () => {
		expect(hasActiveWindowTitle({
			async getActiveWindowTitle() {
				return 'title';
			},
		})).toBe(true);
		expect(hasActiveWindowTitle({getActiveWindowTitle: true})).toBe(false);
		expect(hasActiveWindowTitle({})).toBe(false);
		expect(hasActiveWindowTitle(null)).toBe(false);
	});

	it('hasKeyHold requires BOTH keyDown and keyUp to be callable', () => {
		expect(hasKeyHold({
			async keyDown() {/* present */},
			async keyUp() {/* present */},
		})).toBe(true);
		expect(hasKeyHold({async keyDown() {/* present */}})).toBe(false);
		expect(hasKeyHold({async keyUp() {/* present */}})).toBe(false);
		expect(hasKeyHold({keyDown: 'x', async keyUp() {/* present */}})).toBe(false);
		expect(hasKeyHold(null)).toBe(false);
	});
});

describe('fingerprintDisplayLayout', () => {
	const primary = {
		id: 0, name: 'Display 0', x: 0, y: 0, width: 1920, height: 1080, scale: 1, primary: true,
	};
	const secondary = {
		id: 1, name: 'Display 1', x: -2400, y: 0, width: 2400, height: 1350, scale: 1.25, primary: false,
	};

	it('is enumeration-order independent and deterministic', () => {
		const one = fingerprintDisplayLayout([primary, secondary]);
		const other = fingerprintDisplayLayout([secondary, primary]);
		expect(one).toBe(other);
		expect(one).toMatch(/^[0-9a-f]{8}$/);
		expect(fingerprintDisplayLayout([primary, secondary])).toBe(one);
	});

	it('hashes LOGICAL extents (physical/scale) with the scale alongside', () => {
		// 2400x1350 @1.25 is logical 1920x1080 — the extent a frame fingerprint
		// sees — while the 1.25 scale stays in the hash and keeps a scaled tile
		// distinct from an unscaled 1920x1080 one.
		const scaled = fingerprintDisplayLayout([secondary]);
		const logical = frameFingerprint([{
			displayId: '1',
			origin: {x: -2400, y: 0},
			size: {width: 1920, height: 1080},
			scale: 1.25,
		}]);
		expect(scaled).toBe(logical);
		const unscaled = fingerprintDisplayLayout([{
			...secondary, width: 1920, height: 1080, scale: 1,
		}]);
		expect(scaled).not.toBe(unscaled);
	});

	it('changes when a display moves, resizes, changes scale or disappears', () => {
		const secondaryHash = fingerprintDisplayLayout([secondary]);
		expect(fingerprintDisplayLayout([{...secondary, x: -1920}])).not.toBe(secondaryHash);
		expect(fingerprintDisplayLayout([{...secondary, width: 2560, height: 1440}])).not.toBe(secondaryHash);
		expect(fingerprintDisplayLayout([{...secondary, scale: 1.5}])).not.toBe(secondaryHash);
		expect(fingerprintDisplayLayout([primary])).not.toBe(fingerprintDisplayLayout([primary, secondary]));
	});
});

// ─── Fake backend: real-sized solid-fill BGRA + input augmentation ────────────

const DUAL_PRIMARY: DisplayInfo = {
	id: 0, name: 'Display 0', x: 0, y: 0, width: 1920, height: 1080, scale: 1, primary: true,
};
const DUAL_SECONDARY: DisplayInfo = {
	id: 1, name: 'Display 1', x: -2400, y: 0, width: 2400, height: 1350, scale: 1.25, primary: false,
};

/**
 * FakeBackend subclass returning REAL-sized solid-fill BGRA captures (the
 * grid encodeCapture consumes), plus the M3.5 augmentation capabilities:
 * cursor position, held keys, click failure injection, and the M4.4
 * window-at-point capability the point allowlist gate consumes.
 */
class FakeBgraBackend extends FakeBackend {
	/** Every click() throws while this is set (failure injection). */
	clickFailure: Error | undefined;
	/** When set, the next typeText() first awaits this promise (lock gating). */
	typeGate: Promise<void> | undefined;
	/** Title reported by getActiveWindowTitle (the foreground allowlist gate). */
	activeWindowTitle = 'AllowedWin Editor';
	/** Canned result returned by `windowAtPoint` (M4.4 point gate). */
	windowAtPointResult: WindowAtPointResult = {found: false};
	/** When set, windowAtPoint() throws this (sidecar failure injection). */
	windowAtPointFailure: Error | undefined;
	/** When set, windowAtPoint() delegates here (per-point results). */
	windowAtPointImpl: ((x: number, y: number) => Promise<WindowAtPointResult>) | undefined;

	readonly keyDownCalls: string[][] = [];
	readonly keyUpCalls: string[][] = [];
	readonly captureCalls: {displayId: number | undefined}[] = [];
	/** Every (x, y) windowAtPoint() was called with, in order. */
	readonly windowAtPointCalls: {x: number; y: number}[] = [];
	listDisplaysCalls = 0;

	/** Solid BGRA fill of upcoming captures (B, G, R, A byte order). */
	private fill: [number, number, number, number] = [0, 0, 255, 255];
	private fillVersion = 0;
	private readonly bufferCache = new Map<string, Buffer>();
	private cursor: PlatformPoint = {x: 0, y: 0};

	setFill(fill: [number, number, number, number]): void {
		this.fill = fill;
		this.fillVersion += 1;
	}

	override async listDisplays(): Promise<DisplayInfo[]> {
		this.listDisplaysCalls += 1;
		return [DUAL_PRIMARY, DUAL_SECONDARY].map((item) => ({...item}));
	}

	override async capture(options: CaptureOptions = {}): Promise<CaptureResult> {
		const displayId = options.displayId ?? DUAL_PRIMARY.id;
		const display = [DUAL_PRIMARY, DUAL_SECONDARY].find((item) => item.id === displayId);
		if (display === undefined) {
			throw new Error(`FakeBgraBackend has no display with id ${displayId}.`);
		}

		this.captureCalls.push({displayId});
		return {
			data: this.solidBuffer(display),
			width: display.width,
			height: display.height,
			origin: {x: display.x, y: display.y},
			scale: display.scale,
			displayId: display.id,
		};
	}

	override async move(x: number, y: number): Promise<void> {
		this.cursor = {x, y};
		await super.move(x, y);
	}

	override async click(button?: MouseButton): Promise<void> {
		if (this.clickFailure !== undefined) {
			throw this.clickFailure;
		}

		await super.click(button);
	}

	override async typeText(text: string): Promise<void> {
		await super.typeText(text);
		if (this.typeGate !== undefined) {
			await this.typeGate;
		}
	}

	async getCursorPosition(): Promise<PlatformPoint> {
		return {...this.cursor};
	}

	async getActiveWindowTitle(): Promise<string> {
		return this.activeWindowTitle;
	}

	async windowAtPoint(x: number, y: number): Promise<WindowAtPointResult> {
		this.windowAtPointCalls.push({x, y});
		if (this.windowAtPointFailure !== undefined) {
			throw this.windowAtPointFailure;
		}

		if (this.windowAtPointImpl !== undefined) {
			return this.windowAtPointImpl(x, y);
		}

		return this.windowAtPointResult;
	}

	async keyDown(keys: string[]): Promise<void> {
		this.keyDownCalls.push([...keys]);
	}

	async keyUp(keys: string[]): Promise<void> {
		this.keyUpCalls.push([...keys]);
	}

	/** Solid BGRA buffer for one display, cached per fill version. */
	private solidBuffer(display: DisplayInfo): Buffer {
		const key = `${display.id}|${this.fillVersion}`;
		const cached = this.bufferCache.get(key);
		if (cached !== undefined) {
			return cached;
		}

		const [blue, green, red, alpha] = this.fill;
		const rowBytes = display.width * 4;
		const row = Buffer.alloc(rowBytes);
		for (let x = 0; x < display.width; x += 1) {
			const offset = x * 4;
			row[offset] = blue;
			row[offset + 1] = green;
			row[offset + 2] = red;
			row[offset + 3] = alpha;
		}

		const data = Buffer.alloc(rowBytes * display.height);
		for (let y = 0; y < display.height; y += 1) {
			row.copy(data, y * rowBytes);
		}

		this.bufferCache.set(key, data);
		return data;
	}
}

/** InputLock subclass tracing when tasks actually enter and exit the lock. */
class TracingLock extends InputLock {
	readonly events: string[] = [];

	override async runExclusive<T>(task: () => T | Promise<T>, options: RunExclusiveOptions = {}): Promise<T> {
		return super.runExclusive(async () => {
			this.events.push('enter');
			try {
				return await task();
			} finally {
				this.events.push('exit');
			}
		}, options);
	}
}

type Deferred = {promise: Promise<void>; resolve: () => void};

function deferred(): Deferred {
	let resolve!: () => void;
	const promise = new Promise<void>((res) => {
		resolve = res;
	});
	return {promise, resolve};
}

/** Drain microtask turns so queued lock continuations get a chance to run. */
async function flush(turns = 8): Promise<void> {
	for (let turn = 0; turn < turns; turn += 1) {
		// eslint-disable-next-line no-await-in-loop
		await Promise.resolve();
	}
}

const TEST_CLOCK_MS = 1_729_000_000_000;

/** Injectable wait: tests never sleep on real timers. */
const noopSleep = async (): Promise<void> => {
	// The injected clock defines "now"; nothing should ever actually wait.
};

/** An executor over the BGRA fake with deterministic injectables. */
function makeExecutor(backend: AugmentedPlatformBackend, overrides: Partial<ComputerExecutorDeps> = {}): ComputerExecutor {
	return new ComputerExecutor({
		backend,
		frameStore: new FrameStore(),
		env: {},
		platform: 'win32',
		clock: () => TEST_CLOCK_MS,
		sleep: noopSleep,
		...overrides,
	});
}

// ─── M4.4: the window-at-point allowlist gate ─────────────────────────────────

/** İzlenen env anahtarları (nokta/ön plan allowlist davranışı). */
const POINT_ENV_KEYS = [
	'COMPUTER_USE_ALLOWED_APPS',
	'COMPUTER_USE_AUDIT_LOG',
] as const;

type PointEnvSnapshot = Partial<Record<(typeof POINT_ENV_KEYS)[number], string | undefined>>;

function snapshotPointEnv(): PointEnvSnapshot {
	const snap: PointEnvSnapshot = {};
	for (const key of POINT_ENV_KEYS) {
		snap[key] = process.env[key];
	}

	return snap;
}

function restorePointEnv(snap: PointEnvSnapshot): void {
	for (const key of POINT_ENV_KEYS) {
		const val = snap[key];
		if (val === undefined) {
			// eslint-disable-next-line @typescript-eslint/no-dynamic-delete
			delete process.env[key];
		} else {
			process.env[key] = val;
		}
	}
}

/** Yakalanan reddin değeri; promise reddetmezse yardımcı hata fırlatır. */
async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
	try {
		await promise;
	} catch (error) {
		return error;
	}

	throw new Error('expected the promise to reject');
}

/** Reddin donmuş bir POLICY_DENIED ToolError olduğunu doğrula. */
function expectPolicyDenied(error: unknown): void {
	expect(isToolError(error)).toBe(true);
	if (isToolError(error)) {
		expect(error.code).toBe('POLICY_DENIED');
	}
}

/** Girdi metodlarının (move/click/down/up/scroll/typeText/pressKey) çağrılmadığını doğrula. */
function expectNoInputDispatched(backend: FakeBackend): void {
	const inputMethods = backend.getCalls()
		.map((call) => call.method)
		.filter((method) => ['move', 'click', 'down', 'up', 'scroll', 'typeText', 'pressKey'].includes(method));
	expect(inputMethods).toEqual([]);
}

describe('ComputerExecutor point allowlist gate (M4.4)', () => {
	let envSnap: PointEnvSnapshot;

	// Her testten önce allowlist kapalı başlar; gereken testler açar.
	beforeEach(() => {
		envSnap = snapshotPointEnv();
		delete process.env.COMPUTER_USE_ALLOWED_APPS;
		delete process.env.COMPUTER_USE_AUDIT_LOG;
	});

	afterEach(() => {
		restorePointEnv(envSnap);
	});

	/** Arka plan: ön plan VE her nokta penceresi izinli bir backend. */
	function allowedPointBackend(): FakeBgraBackend {
		const backend = new FakeBgraBackend();
		backend.activeWindowTitle = 'AllowedWin Editor';
		backend.windowAtPointResult = {
			found: true, hwnd: 101, title: 'AllowedWin Editor', pid: 42, exe: 'C:\\Program Files\\AllowedWin\\allowedwin.exe',
		};
		return backend;
	}

	it('passes and dispatches the click when foreground AND point are allowed', {timeout: 30_000}, async () => {
		process.env.COMPUTER_USE_ALLOWED_APPS = 'title:allowedwin';
		const backend = allowedPointBackend();
		const executor = makeExecutor(backend);

		const shot = await executor.execute({action: 'get_screenshot'});
		const meta = firstTextJson(shot);
		const frameScale = (meta.image_width as number) / 1920;

		await executor.execute({action: 'left_click', coordinate: [100, 50]});

		// tam bir nokta sorgusu — koordinatın MASAÜSTÜ (fiziksel) noktasında
		expect(backend.windowAtPointCalls).toHaveLength(1);
		expect(backend.windowAtPointCalls.at(0)?.x).toBeCloseTo(100 / frameScale, 6);
		expect(backend.windowAtPointCalls.at(0)?.y).toBeCloseTo(50 / frameScale, 6);

		// tıklama gerçekten dağıtıldı: önce move, sonra click
		const methods = backend.getCalls().map((call) => call.method).filter((method) => method === 'move' || method === 'click');
		expect(methods).toEqual(['move', 'click']);
	});

	it('throws POLICY_DENIED when the foreground is allowed but the point window is not', {timeout: 30_000}, async () => {
		process.env.COMPUTER_USE_ALLOWED_APPS = 'title:allowedwin';
		const backend = allowedPointBackend();
		backend.windowAtPointResult = {
			found: true, hwnd: 202, title: 'Denied Viewer', pid: 43, exe: 'C:\\Denied\\denied.exe',
		};
		const executor = makeExecutor(backend);

		const error = await rejectionOf(executor.execute({action: 'left_click', coordinate: [100, 50]}));
		expectPolicyDenied(error);
		if (isToolError(error)) {
			expect(error.message).toContain('Denied Viewer');
			expect(error.message).toContain('denied.exe');
		}

		// sorgu yapıldı ama hiçbir girdi dağıtılmadı
		expect(backend.windowAtPointCalls).toHaveLength(1);
		expectNoInputDispatched(backend);
	});

	it('denies when the point window has no readable process identity (exe null)', {timeout: 30_000}, async () => {
		process.env.COMPUTER_USE_ALLOWED_APPS = 'title:allowedwin';
		const backend = allowedPointBackend();
		backend.windowAtPointResult = {
			found: true, hwnd: 7, title: 'Mystery Window', pid: 9, exe: null,
		};
		const executor = makeExecutor(backend);

		const error = await rejectionOf(executor.execute({action: 'left_click', coordinate: [100, 50]}));
		expectPolicyDenied(error);
		if (isToolError(error)) {
			expect(error.message).toContain('Mystery Window');
		}

		expect(backend.windowAtPointCalls).toHaveLength(1);
		expectNoInputDispatched(backend);
	});

	it('denies when the point hits no window (found:false)', {timeout: 30_000}, async () => {
		process.env.COMPUTER_USE_ALLOWED_APPS = 'title:allowedwin';
		const backend = allowedPointBackend();
		backend.windowAtPointResult = {found: false};
		const executor = makeExecutor(backend);

		const error = await rejectionOf(executor.execute({action: 'left_click', coordinate: [100, 50]}));
		expectPolicyDenied(error);
		expect(backend.windowAtPointCalls).toHaveLength(1);
		expectNoInputDispatched(backend);
	});

	it('makes ZERO windowAtPoint calls when no allowlist is configured', {timeout: 30_000}, async () => {
		const backend = allowedPointBackend();
		const executor = makeExecutor(backend);

		await executor.execute({action: 'get_screenshot'});
		await executor.execute({action: 'left_click', coordinate: [100, 50]});

		expect(backend.windowAtPointCalls).toEqual([]);
		const methods = backend.getCalls().map((call) => call.method).filter((method) => method === 'move' || method === 'click');
		expect(methods).toEqual(['move', 'click']);
	});

	it('denies (fail closed) when the point lookup itself fails (sidecar error)', {timeout: 30_000}, async () => {
		process.env.COMPUTER_USE_ALLOWED_APPS = 'title:allowedwin';
		const backend = allowedPointBackend();
		backend.windowAtPointFailure = new Error('sidecar exploded');
		const executor = makeExecutor(backend);

		const error = await rejectionOf(executor.execute({action: 'scroll', coordinate: [100, 50], text: 'down:300'}));
		expectPolicyDenied(error);
		expect(backend.windowAtPointCalls).toHaveLength(1);
		expectNoInputDispatched(backend);
	});

	it('makes ZERO windowAtPoint calls for a non-coordinate action (type)', {timeout: 30_000}, async () => {
		process.env.COMPUTER_USE_ALLOWED_APPS = 'title:allowedwin';
		const backend = allowedPointBackend();
		const executor = makeExecutor(backend);

		await executor.execute({action: 'type', text: 'hello world'});

		expect(backend.windowAtPointCalls).toEqual([]);
		const methods = backend.getCalls().map((call) => call.method);
		expect(methods).toContain('typeText');
	});

	it('denies (fail closed) when an allowlist is active but the backend lacks windowAtPoint', {timeout: 30_000}, async () => {
		process.env.COMPUTER_USE_ALLOWED_APPS = 'title:allowedwin';
		// Ön plan kapısı geçsin ama windowAtPoint YOK: temel fake + başlık.
		const bare = Object.assign(new FakeBackend(), {
			async getActiveWindowTitle(): Promise<string> {
				return 'AllowedWin Editor';
			},
		});
		const executor = makeExecutor(bare);

		const error = await rejectionOf(executor.execute({action: 'left_click', coordinate: [100, 50]}));
		expectPolicyDenied(error);
		expectNoInputDispatched(bare);
	});

	it('checks BOTH drag endpoints and denies when only the target is not allowed', {timeout: 30_000}, async () => {
		process.env.COMPUTER_USE_ALLOWED_APPS = 'title:allowedwin';
		const backend = allowedPointBackend();
		let lookupIndex = 0;
		backend.windowAtPointImpl = async () => {
			lookupIndex += 1;
			return lookupIndex === 1
				? {
					found: true, hwnd: 1, title: 'AllowedWin Editor', pid: 1, exe: 'allowedwin.exe',
				}
				: {
					found: true, hwnd: 2, title: 'Denied Viewer', pid: 2, exe: 'denied.exe',
				};
		};

		const executor = makeExecutor(backend);

		const shot = await executor.execute({action: 'get_screenshot'});
		const meta = firstTextJson(shot);
		const frameScale = (meta.image_width as number) / 1920;

		const error = await rejectionOf(executor.execute({
			action: 'left_click_drag', start_coordinate: [50, 50], coordinate: [200, 100],
		}));
		expectPolicyDenied(error);

		// önce BAŞLANGIÇ noktası, sonra HEDEF noktası sorgulandı
		expect(backend.windowAtPointCalls).toHaveLength(2);
		expect(backend.windowAtPointCalls.at(0)?.x).toBeCloseTo(50 / frameScale, 6);
		expect(backend.windowAtPointCalls.at(0)?.y).toBeCloseTo(50 / frameScale, 6);
		expect(backend.windowAtPointCalls.at(1)?.x).toBeCloseTo(200 / frameScale, 6);
		expect(backend.windowAtPointCalls.at(1)?.y).toBeCloseTo(100 / frameScale, 6);
		expectNoInputDispatched(backend);
	});

	it('completes a drag whose both endpoints are allowed (two lookups, full input)', {timeout: 30_000}, async () => {
		process.env.COMPUTER_USE_ALLOWED_APPS = 'title:allowedwin';
		const backend = allowedPointBackend();
		const executor = makeExecutor(backend);

		await executor.execute({action: 'get_screenshot'});
		const result = await executor.execute({
			action: 'left_click_drag', start_coordinate: [50, 50], coordinate: [200, 100],
		});
		expect(firstTextJson(result).ok).toBe(true);

		expect(backend.windowAtPointCalls).toHaveLength(2);
		// down → move(hedef) → up dahil tam girdi dizisi dağıtıldı:
		// move(başlangıç), down, move(hedef), up
		const methods = backend.getCalls().map((call) => call.method).filter((method) => ['move', 'down', 'up'].includes(method));
		expect(methods).toEqual(['move', 'down', 'move', 'up']);
	});

	it('dedupes a drag whose start equals its target into ONE lookup', {timeout: 30_000}, async () => {
		process.env.COMPUTER_USE_ALLOWED_APPS = 'title:allowedwin';
		const backend = allowedPointBackend();
		const executor = makeExecutor(backend);

		await executor.execute({action: 'get_screenshot'});
		const result = await executor.execute({
			action: 'left_click_drag', start_coordinate: [100, 100], coordinate: [100, 100],
		});
		expect(firstTextJson(result).ok).toBe(true);
		expect(backend.windowAtPointCalls).toHaveLength(1);
	});
});

/** The first text block of a tool result, parsed as JSON. */
function firstTextJson(result: CallToolResult): Record<string, unknown> {
	const block = result.content?.find((item): item is {type: 'text'; text: string} => item.type === 'text');
	if (block === undefined) {
		throw new Error('executor result carried no text block');
	}

	return JSON.parse(block.text) as Record<string, unknown>;
}

describe('ComputerExecutor (M3.5 data flow)', () => {
	it('serializes concurrent input actions through the injected lock', async () => {
		const backend = new FakeBgraBackend();
		const gate = deferred();
		backend.typeGate = gate.promise;
		const lock = new TracingLock();
		const executor = makeExecutor(backend, {lock});

		const first = executor.execute({action: 'type', text: 'first'});
		const second = executor.execute({action: 'key', text: 'Return'});
		await flush();

		// only the first action is inside the lock; the second is queued
		expect(lock.events).toEqual(['enter']);
		expect(lock.pendingCount).toBe(1);
		expect(backend.getCalls().map((call) => call.method)).toEqual(['typeText']);

		gate.resolve();
		await Promise.all([first, second]);

		// strict enter/exit alternation: no two tasks ever overlapped
		expect(lock.events).toEqual(['enter', 'exit', 'enter', 'exit']);
		expect(backend.getCalls().map((call) => call.method)).toEqual(['typeText', 'pressKey']);
		expect(backend.getCalls().at(1)?.args).toEqual([['return']]);
	}, 30_000);

	it('mints one frame per screenshot and reports its id/scale/size', {timeout: 30_000}, async () => {
		const backend = new FakeBgraBackend();
		const frameStore = new FrameStore();
		const executor = makeExecutor(backend, {frameStore});

		const result = await executor.execute({action: 'get_screenshot'});
		const meta = firstTextJson(result);

		// primary capture is 1920x1080@1; the encode preset decides the size
		const target = computePresetSize(1920, 1080, 'max');
		expect(meta.image_width).toBe(target.width);
		expect(meta.image_height).toBe(target.height);
		expect(meta.scale).toBe(target.width / 1920);
		expect(backend.captureCalls).toEqual([{displayId: 0}]);

		// the reported frame_id resolves to the minted frame in the injected store
		expect(frameStore.size()).toBe(1);
		const frame = frameStore.getFrame(String(meta.frame_id));
		expect(frame).toBeDefined();
		if (frame !== undefined) {
			expect(frame.displayId).toBe('0');
			expect(frame.origin).toEqual({x: 0, y: 0});
			expect(frame.size).toEqual({width: target.width, height: target.height});
			expect(frame.scale).toBe(target.width / 1920);
			expect(frame.dpi).toBe(DPI_LOGICAL_BASELINE);
			expect(frame.capturedAt).toBe(TEST_CLOCK_MS);
			expect(frame.layoutHash).toBe(fingerprintDisplayLayout(await backend.listDisplays()));
		}

		// the image block is a true-colour PNG of the encoded size
		const imageBlock = result.content?.find((item): item is {type: 'image'; data: string; mimeType: string} => item.type === 'image');
		expect(imageBlock?.mimeType).toBe('image/png');
		const decoded = await sharp(Buffer.from(imageBlock!.data, 'base64')).metadata();
		expect(decoded.width).toBe(target.width);
		expect(decoded.height).toBe(target.height);
	});

	it('maps display-parametrised clicks through a negative-origin 125% frame', {timeout: 30_000}, async () => {
		const backend = new FakeBgraBackend();
		const executor = makeExecutor(backend);

		// screenshot of the secondary display first: 2400x1350 @1.25 at (-2400, 0)
		const shot = await executor.execute({action: 'get_screenshot', display: 1});
		const shotMeta = firstTextJson(shot);
		const target = computePresetSize(2400, 1350, 'max');
		expect(shotMeta.image_width).toBe(target.width);
		expect(shotMeta.image_height).toBe(target.height);
		expect(shotMeta.note).toContain('display 1');
		expect(backend.captureCalls).toEqual([{displayId: 1}]);

		await executor.execute({action: 'left_click', coordinate: [400, 300], display: 1});

		// image -> desktop through the frame (origin + point/scale), then
		// desktop -> the 125% input grid, rounded once at the input step
		const frameScale = target.width / 2400; // mintFrame: encoded.width / capture.width
		const expectedX = Math.round((-2400 + (400 / frameScale)) / 1.25);
		const expectedY = Math.round((0 + (300 / frameScale)) / 1.25);
		const calls = backend.getCalls();
		expect(calls.map((call) => call.method)).toEqual(['move', 'click']);
		expect(calls.at(0)?.args).toEqual([expectedX, expectedY]);
		expect(calls.at(1)?.args).toEqual(['left']);
	});

	it('releases a held modifier exactly once when the click fails', async () => {
		const backend = new FakeBgraBackend();
		backend.clickFailure = new Error('injected click failure');
		const executor = makeExecutor(backend);

		await expect(executor.execute({action: 'left_click', text: 'shift'})).rejects.toThrow('injected click failure');

		// the combo was held for the click and released by the failure path
		expect(backend.keyDownCalls).toEqual([['shift']]);
		expect(backend.keyUpCalls).toEqual([['shift']]);

		// the executor holds nothing afterwards: a cleanup pass is a no-op
		await executor.releaseHeldInput();
		expect(backend.keyUpCalls).toEqual([['shift']]);
		expect(backend.getCalls().filter((call) => call.method === 'up')).toEqual([]);
		expect(backend.getHeldButtons()).toEqual([]);
	});

	it('maps type/key/scroll actions onto backend calls in order', {timeout: 30_000}, async () => {
		const backend = new FakeBgraBackend();
		const executor = makeExecutor(backend);

		// a screenshot first: the scroll coordinate refers to that frame
		await executor.execute({action: 'get_screenshot'});
		await executor.execute({action: 'type', text: 'hello world'});
		await executor.execute({action: 'key', text: 'Ctrl+Shift+T'});
		await executor.execute({action: 'scroll', coordinate: [100, 50], text: 'down:300'});

		const calls = backend.getCalls();
		expect(calls.map((call) => call.method)).toEqual(['typeText', 'pressKey', 'move', 'scroll']);
		expect(calls.at(0)?.args).toEqual(['hello world']);
		expect(calls.at(1)?.args).toEqual([['ctrl', 'shift', 't']]);

		// the scroll moves through the screenshot frame, then ticks on win32:
		// 300 px normalizes to Math.max(1, round(300 / 100)) = 3
		const target = computePresetSize(1920, 1080, 'max');
		const frameScale = target.width / 1920;
		expect(calls.at(2)?.args).toEqual([Math.round(100 / frameScale), Math.round(50 / frameScale)]);
		expect(calls.at(3)?.args).toEqual(['down', 3]);
	});

	it('stops at the e-stop checkpoint before any backend call', async () => {
		const backend = new FakeBgraBackend();
		const executor = makeExecutor(backend, {
			eStopCheckpoint() {
				throw new Error('e-stop engaged');
			},
		});

		await expect(executor.execute({action: 'type', text: 'x'})).rejects.toThrow('e-stop engaged');
		await expect(executor.execute({action: 'get_screenshot'})).rejects.toThrow('e-stop engaged');

		expect(backend.getCalls()).toEqual([]);
		expect(backend.captureCalls).toEqual([]);
		expect(backend.listDisplaysCalls).toBe(0);
	});

	it('maps an EstopError at the boundary into a frozen POLICY_DENIED without file coaching', async () => {
		const backend = new FakeBgraBackend();
		const executor = makeExecutor(backend, {
			eStopCheckpoint() {
				throw new EstopError({source: 'stop-file', at: TEST_CLOCK_MS, detail: 'C:\\stops\\STOP'});
			},
		});

		let caught: unknown;
		try {
			await executor.execute({action: 'type', text: 'x'});
		} catch (error) {
			caught = error;
		}

		// the frozen tool-error contract, not the raw estop error
		expect(isToolError(caught)).toBe(true);
		if (isToolError(caught)) {
			expect(Object.isFrozen(caught)).toBe(true);
			expect(caught.code).toBe('POLICY_DENIED');
			expect(caught.message).toContain('E-stop engaged by stop-file (C:\\stops\\STOP)');
			expect(caught.message).toContain('Do not retry');
			expect(caught.message).toContain('ask the user to resume the server');
			// resuming is the OPERATOR's job (estop resume): the message never
			// coaches stop-file manipulation
			expect(caught.message).not.toMatch(/rename|delete|remove|unlink/i);
			expect(caught.message).not.toContain('.resumed');
		}

		// zero backend calls: the refusal precedes every input effect
		expect(backend.getCalls()).toEqual([]);
		expect(backend.captureCalls).toEqual([]);
		expect(backend.keyDownCalls).toEqual([]);
		expect(backend.listDisplaysCalls).toBe(0);
	});
});

// ─── Batch runner ──────────────────────────────────────────────────────────────

type FakeBatchExecutor = BatchExecutor & {
	/** Args of every dispatched step, in order. */
	calls: ComputerActionArgs[];
	/** How many times releaseHeldInput ran (the early-stop cleanup). */
	released: number;
};

/** Minimal structural executor whose steps and cleanups are recorded. */
function fakeBatchExecutor(impl: (args: ComputerActionArgs) => CallToolResult | Promise<CallToolResult>): FakeBatchExecutor {
	const calls: ComputerActionArgs[] = [];
	const executor: FakeBatchExecutor = {
		calls,
		released: 0,
		async execute(args: ComputerActionArgs): Promise<CallToolResult> {
			calls.push({...args});
			return impl(args);
		},
		async releaseHeldInput(): Promise<void> {
			executor.released += 1;
		},
	};
	return executor;
}

function jsonOk(): CallToolResult {
	return {content: [{type: 'text', text: JSON.stringify({ok: true})}]};
}

/** The frame id a step record carries, when it parsed one. */
function stepFrameId(step: BatchStepRecord | undefined): string | undefined {
	if (step?.ok !== true) {
		return undefined;
	}

	const result = step.result as {frame_id?: unknown} | undefined;
	return typeof result?.frame_id === 'string' ? result.frame_id : undefined;
}

describe('runComputerBatch (M3.5)', () => {
	it('keeps only the final image and the last step frame id (two screenshots)', {timeout: 60_000}, async () => {
		const backend = new FakeBgraBackend();
		const executor = makeExecutor(backend);
		const controller = {abortedOnce: false};

		const run = await runComputerBatch({
			actions: [{action: 'get_screenshot'}, {action: 'get_screenshot'}],
			executor,
			onProgress(progress) {
				if (progress.index === 0 && !controller.abortedOnce) {
					controller.abortedOnce = true;
					// repaint before the second capture so the images differ
					backend.setFill([255, 0, 0, 255]); // solid blue in BGRA bytes
				}
			},
		});

		expect(run.summary.status).toBe('completed');
		expect(run.summary.ok).toBe(true);
		expect(run.summary.total).toBe(2);
		expect(run.summary.completed).toBe(2);
		expect(run.summary.steps).toHaveLength(2);

		// ONE image block, and it is the SECOND capture: decode a centre pixel
		// of the final PNG and it must carry the second fill, not the first
		expect(run.image?.mimeType).toBe('image/png');
		const png = Buffer.from(run.image!.data, 'base64');
		const target = computePresetSize(1920, 1080, 'max');
		const pixel = await sharp(png)
			.extract({
				left: Math.floor(target.width / 2),
				top: Math.floor(target.height / 2),
				width: 1,
				height: 1,
			})
			.ensureAlpha()
			.raw()
			.toBuffer();
		expect([...pixel]).toEqual([0, 0, 255, 255]); // RGBA: pure blue

		// the summary carries the LAST step's frame id
		const firstFrameId = stepFrameId(run.summary.steps.at(0));
		const lastFrameId = stepFrameId(run.summary.steps.at(1));
		expect(firstFrameId).toBeDefined();
		expect(lastFrameId).toBeDefined();
		expect(firstFrameId).not.toBe(lastFrameId);
		expect(run.summary.frame_id).toBe(lastFrameId);
		expect(run.summary.note).toContain('final screenshot');
	});

	it('aborts between steps when onProgress triggers the controller', async () => {
		const controller = new AbortController();
		const executor = fakeBatchExecutor(() => jsonOk());
		const onProgress: BatchOnProgress = () => {
			controller.abort(new Error('client cancelled'));
		};

		const run = await runComputerBatch({
			actions: [{action: 'wait'}, {action: 'wait'}, {action: 'wait'}],
			signal: controller.signal,
			executor,
			onProgress,
		});

		expect(run.summary.status).toBe('aborted');
		expect(run.summary.ok).toBe(false);
		expect(run.summary.total).toBe(3);
		expect(run.summary.completed).toBe(1);
		expect(run.summary.failed).toBe(0);
		expect(run.summary.steps).toHaveLength(1);
		expect(run.summary.steps.at(0)?.ok).toBe(true);
		expect(run.summary.stopped_at_step).toBe(1);
		expect(run.summary.remaining).toBe(2);
		expect(run.summary.error).toBe('client cancelled');
		expect(run.summary.note).toContain('Held keys and mouse buttons were released');
		expect(run.image).toBeUndefined();

		// steps 1 and 2 were never dispatched, and the cleanup ran once
		expect(executor.calls).toHaveLength(1);
		expect(executor.released).toBe(1);
	});

	it('stops before the first step when the deadline is already gone (deadline 0)', async () => {
		const executor = fakeBatchExecutor(() => jsonOk());
		const run = await runComputerBatch({
			actions: [{action: 'wait'}, {action: 'wait'}],
			deadlineMs: 0,
			clock: () => 1_234,
			executor,
		});

		expect(run.summary.status).toBe('deadline_exceeded');
		expect(run.summary.ok).toBe(false);
		expect(run.summary.steps).toEqual([]);
		expect(run.summary.completed).toBe(0);
		expect(run.summary.stopped_at_step).toBe(0);
		expect(run.summary.remaining).toBe(2);
		expect(run.summary.error).toMatch(/deadline/i);
		expect(run.summary.note).toContain('Deadline exceeded before step 0');
		expect(executor.calls).toHaveLength(0);
		expect(executor.released).toBe(1);
		expect(run.image).toBeUndefined();
	});

	it('stops mid-run when the injected clock passes the deadline', async () => {
		let now = 1_000;
		const executor = fakeBatchExecutor(() => {
			now += 150; // each executed step burns 150 ms of fake time
			return jsonOk();
		});

		const run = await runComputerBatch({
			actions: [{action: 'wait'}, {action: 'wait'}, {action: 'wait'}],
			deadlineMs: 100,
			clock: () => now,
			executor,
		});

		expect(run.summary.status).toBe('deadline_exceeded');
		expect(run.summary.steps).toHaveLength(1);
		expect(run.summary.completed).toBe(1);
		expect(run.summary.stopped_at_step).toBe(1);
		expect(run.summary.remaining).toBe(2);
		expect(run.summary.error).toContain('100 ms were budgeted');
		expect(run.summary.error).toContain('150 ms have elapsed');
		expect(executor.calls).toHaveLength(1);
		expect(executor.released).toBe(1);
	});

	it('releases a held mouse button when the run aborts mid-sequence', {timeout: 30_000}, async () => {
		const backend = new FakeBgraBackend();
		const executor = makeExecutor(backend);
		const controller = new AbortController();

		const run = await runComputerBatch({
			actions: [{action: 'left_mouse_down'}, {action: 'left_mouse_up'}],
			signal: controller.signal,
			executor,
			onProgress() {
				controller.abort(new Error('client cancelled'));
			},
		});

		expect(run.summary.status).toBe('aborted');
		expect(run.summary.error).toBe('client cancelled');
		expect(run.summary.stopped_at_step).toBe(1);
		expect(run.summary.note).toContain('Held keys and mouse buttons were released');

		// the press ran, then the early-stop cleanup released it
		const calls = backend.getCalls();
		expect(calls.map((call) => call.method)).toEqual(['down', 'up']);
		expect(calls.at(1)?.args).toEqual(['left']);
		expect(backend.getHeldButtons()).toEqual([]);

		// the executor itself now holds nothing: another cleanup is a no-op
		await executor.releaseHeldInput();
		expect(backend.getCalls().filter((call) => call.method === 'up')).toHaveLength(1);
	});

	it('stops at the first failed step by default (stop_on_error)', async () => {
		const executor = fakeBatchExecutor((args) => {
			if (args.text === 'fail') {
				throw new Error('step exploded');
			}

			return jsonOk();
		});

		const run = await runComputerBatch({
			actions: [
				{action: 'type', text: 'a'},
				{action: 'type', text: 'fail'},
				{action: 'type', text: 'c'},
			],
			executor,
		});

		expect(run.summary.status).toBe('stopped_on_error');
		expect(run.summary.ok).toBe(false);
		expect(run.summary.completed).toBe(1);
		expect(run.summary.failed).toBe(1);
		expect(run.summary.steps).toHaveLength(2);
		expect(run.summary.steps.at(1)?.ok).toBe(false);
		if (run.summary.steps.at(1)?.ok === false) {
			expect(run.summary.steps.at(1)?.error).toBe('step exploded');
		}

		expect(run.summary.stopped_at_step).toBe(1);
		expect(run.summary.remaining).toBe(1);
		expect(run.summary.note).toContain('stop_on_error:false');
		expect(executor.calls).toHaveLength(2);
		expect(executor.released).toBe(1);
	});

	it('collects every error when stop_on_error is false', async () => {
		const executor = fakeBatchExecutor((args) => {
			if (args.text === 'fail') {
				throw new Error('step exploded');
			}

			return jsonOk();
		});

		const run = await runComputerBatch({
			actions: [
				{action: 'type', text: 'a'},
				{action: 'type', text: 'fail'},
				{action: 'type', text: 'c'},
			],
			stopOnError: false,
			executor,
		});

		expect(run.summary.status).toBe('completed');
		expect(run.summary.ok).toBe(false);
		expect(run.summary.completed).toBe(2);
		expect(run.summary.failed).toBe(1);
		expect(run.summary.steps).toHaveLength(3);
		expect(run.summary.note).toBeUndefined();
		expect(executor.calls).toHaveLength(3);
		expect(executor.released).toBe(0); // no early stop: no cleanup pass
	});

	it('classifies a queued lock acquisition cancelled by the signal as an abort', {timeout: 30_000}, async () => {
		const backend = new FakeBgraBackend();
		const gate = deferred();
		backend.typeGate = gate.promise;
		const lock = new InputLock();
		const executor = makeExecutor(backend, {lock});
		const controller = new AbortController();

		// a first action holds the lock, blocked inside the backend
		const holding = executor.execute({action: 'type', text: 'hold'});
		await flush();

		// the batch step queues behind it with the forwarded signal
		const runPromise = runComputerBatch({
			actions: [{action: 'type', text: 'queued'}],
			signal: controller.signal,
			executor,
		});
		await flush();
		expect(lock.pendingCount).toBe(1);

		controller.abort(new Error('client cancelled'));
		gate.resolve();
		const run = await runPromise;
		await holding;

		// the cancelled acquisition is an abort — never a phantom failed step
		expect(run.summary.status).toBe('aborted');
		expect(run.summary.steps).toEqual([]);
		expect(run.summary.completed).toBe(0);
		expect(run.summary.failed).toBe(0);
		expect(run.summary.stopped_at_step).toBe(0);
		expect(run.summary.remaining).toBe(1);
		expect(run.summary.error).toBe('client cancelled');
		expect(run.summary.note).toContain('Held keys and mouse buttons were released');

		// the queued task never entered: only the holding call reached the backend
		expect(backend.getCalls().map((call) => call.method)).toEqual(['typeText']);
		expect(backend.getCalls().at(0)?.args).toEqual(['hold']);
	});

	it('never fails the run when the progress sink throws', async () => {
		const executor = fakeBatchExecutor(() => jsonOk());
		const run = await runComputerBatch({
			actions: [{action: 'wait'}, {action: 'wait'}],
			executor,
			onProgress() {
				throw new Error('sink exploded');
			},
		});

		expect(run.summary.status).toBe('completed');
		expect(run.summary.ok).toBe(true);
		expect(run.summary.completed).toBe(2);
		expect(executor.calls).toHaveLength(2);
	});
});

// ─── Batch runner: e-stop halts (M6) ───────────────────────────────────────────

/**
 * A fake e-stop whose latch flips once from the outside (the operator
 * presses the hotkey): `checkpoint` throws the frozen {@link EstopError}
 * while latched, `isStopped` reports the latch.
 */
function latchableEStop(): BatchEStop & {stop: (source: EstopSource, detail?: string) => void} {
	let engaged: EstopStopState | null = null;
	return {
		stop(source, detail) {
			engaged = detail === undefined ? {source, at: 1_234_567} : {source, at: 1_234_567, detail};
		},
		checkpoint() {
			if (engaged !== null) {
				throw new EstopError(engaged);
			}
		},
		isStopped: () => engaged !== null,
	};
}

describe('runComputerBatch e-stop halts (M6)', () => {
	it('halts a 50-step run at step 20 while the deadline is still live', async () => {
		// 50 steps burning 5 ms each of fake time; the e-stop engages
		// right after step 20 completes, at now=100 — under the 200 ms
		// deadline, proving the checkpoint classified the halt first.
		let now = 0;
		const executor = fakeBatchExecutor(() => {
			now += 5;
			return jsonOk();
		});
		const eStop = latchableEStop();
		const actions: ComputerActionArgs[] = Array.from({length: 50}, () => ({action: 'wait'}));

		const run = await runComputerBatch({
			actions,
			eStop,
			deadlineMs: 200,
			clock: () => now,
			executor,
			onProgress(progress) {
				if (progress.index === 19) {
					eStop.stop('hotkey', 'ctrl+alt+q');
				}
			},
		});

		expect(now).toBe(100); // 20 steps ran; the deadline (200) never expired
		expect(run.summary.status).toBe('aborted');
		expect(run.summary.ok).toBe(false);
		expect(run.summary.completed).toBe(20);
		expect(run.summary.failed).toBe(0);
		expect(run.summary.stopped_at_step).toBe(20);
		expect(run.summary.remaining).toBe(30);
		expect(run.summary.note).toContain('E-stop engaged before step 20');
		expect(run.summary.note).toContain('30 step(s) not executed');
		expect(run.summary.error).toContain('e-stop engaged by hotkey');
		expect(executor.calls).toHaveLength(20);
		expect(executor.released).toBe(1);
	});

	it('releases a held mouse button when the e-stop engages mid-sequence', async () => {
		const backend = new FakeBgraBackend();
		const executor = makeExecutor(backend);
		const eStop = latchableEStop();

		const run = await runComputerBatch({
			actions: [{action: 'left_mouse_down'}, {action: 'left_mouse_up'}],
			eStop,
			executor,
			onProgress() {
				eStop.stop('stop-file', 'STOP');
			},
		});

		expect(run.summary.status).toBe('aborted');
		expect(run.summary.stopped_at_step).toBe(1);
		expect(run.summary.note).toContain('E-stop engaged');
		expect(run.summary.error).toContain('e-stop engaged by stop-file');

		// the press ran, then the early-stop cleanup released it
		const calls = backend.getCalls();
		expect(calls.map((call) => call.method)).toEqual(['down', 'up']);
		expect(calls.at(1)?.args).toEqual(['left']);
		expect(backend.getHeldButtons()).toEqual([]);
	});

	it('lets an in-flight hold_key finish (paired down/up) when the stop lands mid-step', async () => {
		const backend = new FakeBgraBackend();
		const eStop = latchableEStop();
		// the injected sleep IS the hold_key's mid-step moment: the stop
		// lands while the step is running, and a started step still
		// finishes — its own finally releases the combo.
		const executor = makeExecutor(backend, {
			async sleep() {
				eStop.stop('signal', 'SIGBREAK');
			},
		});

		const run = await runComputerBatch({
			actions: [{action: 'hold_key', text: 'shift', duration: 1}, {action: 'type', text: 'x'}],
			eStop,
			executor,
		});

		expect(run.summary.status).toBe('aborted');
		expect(run.summary.stopped_at_step).toBe(1);
		expect(run.summary.note).toContain('E-stop engaged');

		// paired keyDown/keyUp from the step itself; nothing held after
		expect(backend.keyDownCalls).toEqual([['shift']]);
		expect(backend.keyUpCalls).toEqual([['shift']]);
		await executor.releaseHeldInput();
		expect(backend.keyUpCalls).toEqual([['shift']]); // no second release
		expect(backend.getHeldButtons()).toEqual([]);
	});
});

describe('batchProgressForwarder', () => {
	it('forwards per-step progress as a validated notification', async () => {
		const sent: ProgressNotification[] = [];
		const forwarder = batchProgressForwarder('token-1', async (notification) => {
			sent.push(notification);
		});

		await forwarder({
			index: 0,
			action: 'left_click',
			ok: true,
			completed: 1,
			total: 3,
		});

		expect(sent).toHaveLength(1);
		expect(sent.at(0)?.method).toBe('notifications/progress');
		expect(sent.at(0)?.params).toEqual({
			progressToken: 'token-1',
			progress: 1,
			total: 3,
			message: 'step 1/3: left_click',
		});
	});

	it('never fails when the transport rejects the send', async () => {
		const forwarder = batchProgressForwarder(7, async () => {
			throw new Error('transport gone');
		});

		expect(forwarder({
			index: 0,
			action: 'wait',
			ok: false,
			completed: 1,
			total: 2,
		})).toBeUndefined();
	});

	it('drops progress the schema gate rejects instead of throwing or sending', async () => {
		let sent = 0;
		const forwarder = batchProgressForwarder({} as unknown as string, async () => {
			sent += 1;
		});

		expect(forwarder({
			index: 0,
			action: 'wait',
			ok: true,
			completed: 1,
			total: 1,
		})).toBeUndefined();
		expect(sent).toBe(0);
	});
});
