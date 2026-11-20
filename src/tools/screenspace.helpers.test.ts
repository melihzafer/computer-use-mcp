import {describe, it, expect} from 'vitest';
import {
	LOGICAL_DPI_BASELINE,
	logicalScreenshotFrame,
	physicalScreenshotFrame,
	deriveDpiScale,
	primaryDisplayScale,
	desktopSizeToImage,
	imageSizeToDesktop,
} from './screenspace.helpers.js';
import {
	desktopToImage,
	imageToDesktop,
	isFrameValid,
	frameFingerprint,
} from '../core/screenspace.js';
import {getSizeToApiScale} from './computer.helpers.js';
import type {DisplayInfo} from './displays.helpers.js';

/** A minimal valid display entry for primaryDisplayScale fixtures. */
function makeDisplay(overrides: Partial<DisplayInfo>): DisplayInfo {
	return {
		id: 0,
		name: 'Display 0',
		x: 0,
		y: 0,
		width: 1920,
		height: 1080,
		primary: false,
		is_primary: false,
		scale: 1,
		...overrides,
	};
}

// ─── logicalScreenshotFrame ───────────────────────────────────────────────────

describe('logicalScreenshotFrame', () => {
	it('derives its scale from the screenshot budget by default (scale comes from the captured size)', () => {
		const frame = logicalScreenshotFrame({logicalWidth: 1920, logicalHeight: 1080, capturedAt: 0});
		expect(frame.scale).toBe(getSizeToApiScale(1920, 1080));
	});

	it('uses 1:1 for a display inside the API budget', () => {
		const frame = logicalScreenshotFrame({logicalWidth: 800, logicalHeight: 600, capturedAt: 0});
		expect(frame.scale).toBe(1);
		expect(frame.size).toEqual({width: 800, height: 600});
	});

	it('accepts an explicit apiScale and sizes the image as floor(logical × apiScale)', () => {
		const frame = logicalScreenshotFrame({
			logicalWidth: 1921, logicalHeight: 1081, apiScale: 0.5, capturedAt: 0,
		});
		expect(frame.scale).toBe(0.5);
		expect(frame.size).toEqual({width: 960, height: 540});
	});

	it('accepts an explicit captured image size (annotate passes its own)', () => {
		const frame = logicalScreenshotFrame({
			logicalWidth: 1920, logicalHeight: 1080, apiScale: 0.5,
			imageWidth: 1463, imageHeight: 823, capturedAt: 0,
		});
		expect(frame.size).toEqual({width: 1463, height: 823});
	});

	it('carries the 96 DPI baseline and a scale-1 layout record', () => {
		const frame = logicalScreenshotFrame({logicalWidth: 800, logicalHeight: 600, capturedAt: 0});
		expect(frame.dpi).toBe(LOGICAL_DPI_BASELINE);
		const layoutHash = frameFingerprint([{
			displayId: 'primary',
			origin: {x: 0, y: 0},
			size: {width: 800, height: 600},
			scale: 1,
		}]);
		expect(isFrameValid(frame, layoutHash)).toBe(true);
	});

	it('defaults the origin to (0, 0) and accepts a negative one', () => {
		const defaultFrame = logicalScreenshotFrame({logicalWidth: 800, logicalHeight: 600, capturedAt: 0});
		expect(defaultFrame.origin).toEqual({x: 0, y: 0});

		const negative = logicalScreenshotFrame({
			logicalWidth: 800, logicalHeight: 600, originX: -800, originY: -600, capturedAt: 0,
		});
		expect(negative.origin).toEqual({x: -800, y: -600});
		expect(isFrameValid(negative, frameFingerprint([{
			displayId: 'primary',
			origin: {x: -800, y: -600},
			size: {width: 800, height: 600},
			scale: 1,
		}]))).toBe(true);
	});

	it('bakes a custom displayId into the frame and its layout hash', () => {
		const frame = logicalScreenshotFrame({
			logicalWidth: 800, logicalHeight: 600, displayId: '\\\\.\\DISPLAY2', capturedAt: 0,
		});
		expect(frame.displayId).toBe('\\\\.\\DISPLAY2');
		expect(isFrameValid(frame, frameFingerprint([{
			displayId: '\\\\.\\DISPLAY2',
			origin: {x: 0, y: 0},
			size: {width: 800, height: 600},
			scale: 1,
		}]))).toBe(true);
	});

	it('mints a fresh frame id per frame (process-global sequence)', () => {
		const a = logicalScreenshotFrame({logicalWidth: 800, logicalHeight: 600, capturedAt: 0});
		const b = logicalScreenshotFrame({logicalWidth: 800, logicalHeight: 600, capturedAt: 0});
		expect(a.frameId).not.toBe(b.frameId);
	});

	it('is deep-frozen (frames are immutable data)', () => {
		const frame = logicalScreenshotFrame({logicalWidth: 800, logicalHeight: 600, capturedAt: 0});
		expect(Object.isFrozen(frame)).toBe(true);
		expect(Object.isFrozen(frame.origin)).toBe(true);
		expect(Object.isFrozen(frame.size)).toBe(true);
	});

	it('rejects degenerate extents instead of minting a NaN frame (fail fast)', () => {
		expect(() => logicalScreenshotFrame({logicalWidth: 0, logicalHeight: 600, capturedAt: 0})).toThrow(TypeError);
		expect(() => logicalScreenshotFrame({logicalWidth: Number.NaN, logicalHeight: 600, capturedAt: 0})).toThrow(TypeError);
	});
});

// ─── physicalScreenshotFrame ───────────────────────────────────────────────────

describe('physicalScreenshotFrame', () => {
	it('folds the v1 divide-then-scale chain into frame.scale = apiScale / dpiScale', () => {
		const frame = physicalScreenshotFrame({
			logicalWidth: 1920, logicalHeight: 1080, dpiScale: 1.5, apiScale: 0.8, capturedAt: 0,
		});
		expect(frame.scale).toBe(0.8 / 1.5);
	});

	it('carries the Windows DPI convention 96 × dpiScale as frame metadata', () => {
		const frame = physicalScreenshotFrame({
			logicalWidth: 1920, logicalHeight: 1080, dpiScale: 1.25, apiScale: 1, capturedAt: 0,
		});
		expect(frame.dpi).toBe(LOGICAL_DPI_BASELINE * 1.25);
	});

	it('defaults dpiScale to 1 and apiScale to the budget scale (v1 fallback parity)', () => {
		const frame = physicalScreenshotFrame({logicalWidth: 1920, logicalHeight: 1080, capturedAt: 0});
		expect(frame.dpi).toBe(LOGICAL_DPI_BASELINE);
		expect(frame.scale).toBe(getSizeToApiScale(1920, 1080));
	});

	it('records the OS DPI scale in the layout hash entry', () => {
		const frame = physicalScreenshotFrame({
			logicalWidth: 800, logicalHeight: 600, dpiScale: 1.25, capturedAt: 0,
		});
		expect(isFrameValid(frame, frameFingerprint([{
			displayId: 'primary',
			origin: {x: 0, y: 0},
			size: {width: 800, height: 600},
			scale: 1.25,
		}]))).toBe(true);
	});

	it('keeps the physical origin negative for displays left of / above the primary', () => {
		const frame = physicalScreenshotFrame({
			logicalWidth: 1920, logicalHeight: 1080,
			originX: -2400, originY: -1350, dpiScale: 1.25, capturedAt: 0,
		});
		expect(frame.origin).toEqual({x: -2400, y: -1350});
	});
});

// ─── logical vs physical frame derivation ────────────────────────────────────

describe('logical vs physical frame derivation (one display, two grids)', () => {
	const apiScale = 1568 / 1920;

	it('both builders mint the same model-facing image grid', () => {
		const logical = logicalScreenshotFrame({
			logicalWidth: 1920, logicalHeight: 1080, apiScale, capturedAt: 0,
		});
		const physical = physicalScreenshotFrame({
			logicalWidth: 1920, logicalHeight: 1080, dpiScale: 1.5, apiScale, capturedAt: 0,
		});
		expect(physical.size).toEqual(logical.size);
	});

	it('maps the same on-screen point to the same image pixel at 125/150/200% DPI', () => {
		for (const dpiScale of [1.25, 1.5, 2]) {
			const logical = logicalScreenshotFrame({
				logicalWidth: 1920, logicalHeight: 1080, apiScale, capturedAt: 0,
			});
			const physical = physicalScreenshotFrame({
				logicalWidth: 1920, logicalHeight: 1080, dpiScale, apiScale, capturedAt: 0,
			});
			for (const point of [
				{x: 0, y: 0},
				{x: 61, y: 23},
				{x: 960, y: 540},
				{x: 1919, y: 1079},
			]) {
				const viaLogical = desktopToImage(point, logical);
				const viaPhysical = desktopToImage({x: point.x * dpiScale, y: point.y * dpiScale}, physical);
				expect(Math.abs(viaLogical.x - viaPhysical.x)).toBeLessThanOrEqual(1e-9);
				expect(Math.abs(viaLogical.y - viaPhysical.y)).toBeLessThanOrEqual(1e-9);
				expect(Math.round(viaLogical.x)).toBe(Math.round(viaPhysical.x));
				expect(Math.round(viaLogical.y)).toBe(Math.round(viaPhysical.y));
			}
		}
	});

	it('agrees with the v1 consumer formula physical / dpiScale × apiScale', () => {
		for (const dpiScale of [1.25, 1.5, 2]) {
			const frame = physicalScreenshotFrame({
				logicalWidth: 1920, logicalHeight: 1080, dpiScale, apiScale, capturedAt: 0,
			});
			for (const physical of [
				{x: 37, y: 11},
				{x: 2400, y: 1350},
				{x: 1234, y: 777},
			]) {
				const image = desktopToImage(physical, frame);
				expect(Math.round(image.x)).toBe(Math.round((physical.x / dpiScale) * apiScale));
				expect(Math.round(image.y)).toBe(Math.round((physical.y / dpiScale) * apiScale));
			}
		}
	});
});

// ─── deriveDpiScale ───────────────────────────────────────────────────────────

describe('deriveDpiScale', () => {
	it('derives the OS scale from a physical/logical width pair', () => {
		expect(deriveDpiScale(2400, 1920)).toBe(1.25);
		expect(deriveDpiScale(2880, 1920)).toBe(1.5);
		expect(deriveDpiScale(3840, 1920)).toBe(2);
		expect(deriveDpiScale(1920, 1920)).toBe(1);
	});

	it('falls back to 1 when the physical width is unknown or degenerate', () => {
		expect(deriveDpiScale(undefined, 1920)).toBe(1);
		expect(deriveDpiScale(Number.NaN, 1920)).toBe(1);
		expect(deriveDpiScale(0, 1920)).toBe(1);
		expect(deriveDpiScale(-100, 1920)).toBe(1);
	});

	it('falls back to 1 when the logical width is degenerate', () => {
		expect(deriveDpiScale(2400, 0)).toBe(1);
		expect(deriveDpiScale(2400, Number.NaN)).toBe(1);
		expect(deriveDpiScale(2400, -5)).toBe(1);
		expect(deriveDpiScale(0, 0)).toBe(1);
	});
});

// ─── primaryDisplayScale ─────────────────────────────────────────────────────

describe('primaryDisplayScale', () => {
	it('returns undefined for an empty list (no information)', () => {
		expect(primaryDisplayScale([])).toBeUndefined();
	});

	it('returns the entry the OS flags primary', () => {
		const displays = [
			makeDisplay({id: 1, scale: 2}),
			makeDisplay({
				id: 0, scale: 1.5, primary: true, is_primary: true,
			}),
		];
		expect(primaryDisplayScale(displays)).toBe(1.5);
	});

	it('falls back to the first entry when nothing is flagged primary', () => {
		const displays = [
			makeDisplay({id: 0, scale: 1.25}),
			makeDisplay({id: 1, scale: 2}),
		];
		expect(primaryDisplayScale(displays)).toBe(1.25);
	});
});

// ─── Size conversions ─────────────────────────────────────────────────────────

describe('desktopSizeToImage / imageSizeToDesktop', () => {
	it('scales a size by frame.scale, origin-free', () => {
		const frame = physicalScreenshotFrame({
			logicalWidth: 1920, logicalHeight: 1080,
			originX: -2400, originY: -1350, dpiScale: 1.5, apiScale: 0.75, capturedAt: 0,
		});
		// scale = 0.75 / 1.5 = 0.5; origin must not leak into a delta
		expect(frame.scale).toBe(0.5);
		expect(desktopSizeToImage({width: 100, height: 80}, frame)).toEqual({width: 50, height: 40});
		expect(imageSizeToDesktop({width: 50, height: 40}, frame)).toEqual({width: 100, height: 80});
	});

	it('is an inverse pair (no rounding happens in the model)', () => {
		const frame = logicalScreenshotFrame({
			logicalWidth: 1920, logicalHeight: 1080, apiScale: 1568 / 1920, capturedAt: 0,
		});
		const size = {width: 377, height: 241};
		const back = imageSizeToDesktop(desktopSizeToImage(size, frame), frame);
		expect(Math.abs(back.width - size.width)).toBeLessThanOrEqual(1e-9);
		expect(Math.abs(back.height - size.height)).toBeLessThanOrEqual(1e-9);
	});
});

// ─── Round trips (the M3 exit bound: within 1 image px at every scale) ────────

describe('consumer round trips stay within 1 image px', () => {
	it('image → desktop (rounded once) → image (rounded once) loses at most 1 px at every consumer scale', () => {
		const frames = [
			logicalScreenshotFrame({
				logicalWidth: 1920, logicalHeight: 1080, apiScale: 1, capturedAt: 0,
			}),
			logicalScreenshotFrame({
				logicalWidth: 1920, logicalHeight: 1080, apiScale: 0.9, capturedAt: 0,
			}),
			logicalScreenshotFrame({
				logicalWidth: 1920, logicalHeight: 1080, apiScale: 1568 / 1920, capturedAt: 0,
			}),
			logicalScreenshotFrame({
				logicalWidth: 3840, logicalHeight: 2160, apiScale: 1568 / 3840, capturedAt: 0,
			}),
			physicalScreenshotFrame({
				logicalWidth: 1920, logicalHeight: 1080, dpiScale: 1.25, apiScale: 1, capturedAt: 0,
			}),
			physicalScreenshotFrame({
				logicalWidth: 1920, logicalHeight: 1080, dpiScale: 1.5, apiScale: 1568 / 1920, capturedAt: 0,
			}),
			physicalScreenshotFrame({
				logicalWidth: 1920, logicalHeight: 1080, dpiScale: 2, apiScale: 0.5, capturedAt: 0,
			}),
		];

		for (const frame of frames) {
			for (let q = 0; q <= 1567; q += 13) {
				const desktop = imageToDesktop({x: q, y: 1567 - q}, frame);
				const back = desktopToImage({x: Math.round(desktop.x), y: Math.round(desktop.y)}, frame);
				expect(Math.abs(Math.round(back.x) - q)).toBeLessThanOrEqual(1);
				expect(Math.abs(Math.round(back.y) - (1567 - q))).toBeLessThanOrEqual(1);
			}
		}
	});

	it('core maps are exact inverses up to floating-point noise (no rounding inside the model)', () => {
		const frame = physicalScreenshotFrame({
			logicalWidth: 1920, logicalHeight: 1080,
			originX: -2400, originY: -1350, dpiScale: 1.25, apiScale: 1568 / 1920, capturedAt: 0,
		});
		for (const point of [
			{x: -2400, y: -1350},
			{x: 0, y: 0},
			{x: 1234, y: 777},
		]) {
			const back = imageToDesktop(desktopToImage(point, frame), frame);
			expect(Math.abs(back.x - point.x)).toBeLessThanOrEqual(1e-9);
			expect(Math.abs(back.y - point.y)).toBeLessThanOrEqual(1e-9);
		}
	});
});
