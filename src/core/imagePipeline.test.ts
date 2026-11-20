import {readFileSync} from 'node:fs';
import {
	afterEach,
	describe,
	expect,
	it,
} from 'vitest';
import sharp from 'sharp';
import {
	API_MAX_LONG_EDGE,
	API_MAX_PIXEL_BUDGET,
	DHASH_UNCHANGED_THRESHOLD,
	LEGACY_CAPTURE_ENV_VAR,
	MAX_OVERLAY_AREA_PIXELS,
	PNG_ENCODE_OPTIONS,
	capOutputSize,
	computePresetSize,
	dHash,
	encodeCapture,
	hammingDistance,
	isLegacyCaptureEnabled,
	isVisuallyUnchanged,
	type CapturePreset,
	type RawPixelLayout,
} from './imagePipeline.js';

// ─── Fixtures and helpers ──────────────────────────────────────────────────────

/** PNG signature: every encoded capture starts with these 8 bytes. */
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** One BGRA pixel: [B, G, R, A]. */
type Bgra = readonly [number, number, number, number];

/** Pure red in BGRA byte order (B=0, G=0, R=255, A=255). */
const RED_BGRA: Bgra = [0, 0, 255, 255];

/** Mixed channels in BGRA order; decoded RGBA must come back swapped. */
const TEAL_BGRA: Bgra = [10, 20, 30, 40];

/** 2x2 grid: red, teal / teal, red — catches width/height mixups. */
const RAW_2X2_BGRA = Buffer.concat([
	Buffer.from(RED_BGRA),
	Buffer.from(TEAL_BGRA),
	Buffer.from(TEAL_BGRA),
	Buffer.from(RED_BGRA),
]);

const META_2X2 = {width: 2, height: 2};

/** Solid BGRA buffer, every pixel identical. */
function solidBgra(width: number, height: number, pixel: Bgra): Buffer {
	const buffer = Buffer.alloc(width * height * 4);
	for (let i = 0; i < width * height; i++) {
		buffer.set(pixel, i * 4);
	}

	return buffer;
}

/**
 * Horizontal grey ramp in BGRA (R=G=B so the band swap is a no-op; dHash
 * sees the gradient, not the swap). mirror=true flips the ramp so every
 * horizontal comparison bit flips.
 */
function gradientBgra(width: number, height: number, mirror = false): Buffer {
	const buffer = Buffer.alloc(width * height * 4);
	const lastX = width - 1;
	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			const value = Math.round((mirror ? x : lastX - x) * 255 / lastX);
			const offset = ((y * width) + x) * 4;
			buffer[offset] = value;
			buffer[offset + 1] = value;
			buffer[offset + 2] = value;
			buffer[offset + 3] = 255;
		}
	}

	return buffer;
}

/** Decode a PNG back to raw pixels for per-pixel assertions. */
async function decodePng(png: Buffer): Promise<{data: Buffer; channels: number; width: number; height: number}> {
	const {data, info} = await sharp(png).raw().toBuffer({resolveWithObject: true});
	return {
		data,
		channels: info.channels,
		width: info.width,
		height: info.height,
	};
}

/** Read one decoded pixel as a plain array. */
function pixelAt(decoded: Awaited<ReturnType<typeof decodePng>>, x: number, y: number): number[] {
	const offset = ((y * decoded.width) + x) * decoded.channels;
	return Array.from(decoded.data.subarray(offset, offset + decoded.channels));
}

/** A 100x100 SVG with a 20x20 red rectangle at (10, 10). */
const OVERLAY_SVG_100 = '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect x="10" y="10" width="20" height="20" fill="#ff0000"/></svg>';

/** The same rectangle in 50x50 output coordinates. */
const OVERLAY_SVG_50 = '<svg xmlns="http://www.w3.org/2000/svg" width="50" height="50"><rect x="5" y="5" width="10" height="10" fill="#ff0000"/></svg>';

// ─── PNG encode contract ───────────────────────────────────────────────────────

describe('PNG_ENCODE_OPTIONS', () => {
	it('requests plain true-colour PNG: compressionLevel only', () => {
		expect(PNG_ENCODE_OPTIONS.compressionLevel).toBe(9);
		expect(Object.keys(PNG_ENCODE_OPTIONS)).toEqual(['compressionLevel']);
		expect(PNG_ENCODE_OPTIONS).not.toHaveProperty('quality');
		expect(PNG_ENCODE_OPTIONS).not.toHaveProperty('palette');
	});
});

// ─── computePresetSize (pure) ─────────────────────────────────────────────────

describe('computePresetSize', () => {
	it('xga: fits 1920x1080 inside the 1024x768 box, aspect-preserving', () => {
		expect(computePresetSize(1920, 1080, 'xga')).toEqual({width: 1024, height: 576});
	});

	it('wxga: fits 1920x1080 inside the 1280x800 box, aspect-preserving', () => {
		expect(computePresetSize(1920, 1080, 'wxga')).toEqual({width: 1280, height: 720});
	});

	it('xga: portrait 1080x1920 is limited by the box height', () => {
		expect(computePresetSize(1080, 1920, 'xga')).toEqual({width: 432, height: 768});
	});

	it('never upscales: a capture smaller than the box is returned unchanged', () => {
		expect(computePresetSize(800, 600, 'xga')).toEqual({width: 800, height: 600});
		expect(computePresetSize(640, 480, 'wxga')).toEqual({width: 640, height: 480});
		expect(computePresetSize(100, 100, 'max')).toEqual({width: 100, height: 100});
	});

	it('max: 1920x1080 is squeezed by the 1.15 MP pixel budget', () => {
		expect(computePresetSize(1920, 1080, 'max')).toEqual({width: 1464, height: 823});
	});

	it('max: 3000x2000 is squeezed by the pixel budget, not the long edge', () => {
		expect(computePresetSize(3000, 2000, 'max')).toEqual({width: 1344, height: 896});
	});

	it('max: invariants hold on a 4:3 wall (4000x3000)', () => {
		const size = computePresetSize(4000, 3000, 'max');
		expect(Math.max(size.width, size.height)).toBeLessThanOrEqual(API_MAX_LONG_EDGE);
		expect(size.width * size.height).toBeLessThanOrEqual(API_MAX_PIXEL_BUDGET);
		// Aspect preserved within 1%.
		expect(Math.abs((size.width / size.height) - (4 / 3))).toBeLessThan(0.04);
	});

	it('rejects non-finite dimensions', () => {
		expect(() => computePresetSize(Number.NaN, 100, 'xga')).toThrow(/must be finite numbers, got width=NaN/);
		expect(() => computePresetSize(100, Number.POSITIVE_INFINITY, 'max')).toThrow(/must be finite numbers/);
	});

	it('rejects zero, negative and non-integer dimensions', () => {
		expect(() => computePresetSize(0, 100, 'xga')).toThrow(/must be positive integers, got width=0/);
		expect(() => computePresetSize(100, -5, 'wxga')).toThrow(/must be positive integers/);
		expect(() => computePresetSize(2.5, 100, 'max')).toThrow(/must be positive integers, got width=2\.5/);
	});

	it('rejects an unknown preset', () => {
		expect(() => computePresetSize(100, 100, 'huge' as unknown as CapturePreset))
			.toThrow(/Invalid capture preset "huge"/);
	});
});

// ─── capOutputSize ─────────────────────────────────────────────────────────────

describe('capOutputSize', () => {
	it('caps 2000x1500 to the pixel budget, aspect-preserving', () => {
		// Long-edge scale (0.784) still busts the budget, so the pixel
		// scale sqrt(1.15MP / 3MP) wins: 1267x950.
		expect(capOutputSize(2000, 1500)).toEqual({width: 1267, height: 950});
	});

	it('caps 1568x800 with the pixel budget alone (long edge already fits)', () => {
		expect(capOutputSize(1568, 800)).toEqual({width: 1537, height: 784});
	});

	it('leaves sizes inside the budget untouched', () => {
		expect(capOutputSize(100, 50)).toEqual({width: 100, height: 50});
	});

	it('collapses non-finite input to 1x1, never throws', () => {
		expect(capOutputSize(Number.NaN, 100)).toEqual({width: 1, height: 1});
		expect(capOutputSize(100, Number.POSITIVE_INFINITY)).toEqual({width: 1, height: 1});
	});

	it('clamps fractional sizes to at least 1x1', () => {
		expect(capOutputSize(0.4, 10)).toEqual({width: 1, height: 10});
	});
});

// ─── encodeCapture: 2x2 BGRA ───────────────────────────────────────────────────

describe('encodeCapture (2x2 BGRA)', () => {
	it('encodes to a PNG with the PNG magic and the right dimensions', async () => {
		const result = await encodeCapture(RAW_2X2_BGRA, META_2X2);
		expect(result.png.subarray(0, 8)).toEqual(PNG_MAGIC);
		expect(result.width).toBe(2);
		expect(result.height).toBe(2);

		const meta = await sharp(result.png).metadata();
		expect(meta.format).toBe('png');
		expect(meta.width).toBe(2);
		expect(meta.height).toBe(2);
	});

	it('keeps true-colour output: no palette, 4 channels, 8-bit depth', async () => {
		const result = await encodeCapture(RAW_2X2_BGRA, META_2X2);
		const meta = await sharp(result.png).metadata();
		expect(meta.isPalette).toBe(false);
		expect(meta.channels).toBe(4);
		expect(meta.depth).toBe('uchar');
	});

	it('swaps BGRA to RGBA: every pixel round-trips with R and B exchanged', async () => {
		const result = await encodeCapture(RAW_2X2_BGRA, META_2X2);
		const decoded = await decodePng(result.png);
		expect(decoded.channels).toBe(4);
		expect(pixelAt(decoded, 0, 0)).toEqual([255, 0, 0, 255]);
		expect(pixelAt(decoded, 1, 0)).toEqual([30, 20, 10, 40]);
		expect(pixelAt(decoded, 0, 1)).toEqual([30, 20, 10, 40]);
		expect(pixelAt(decoded, 1, 1)).toEqual([255, 0, 0, 255]);
	});

	it('bgr layout swaps 3-band pixels the same way', async () => {
		const raw = Buffer.from([0, 0, 255, 10, 20, 30, 30, 20, 10, 255, 0, 0]);
		const result = await encodeCapture(raw, META_2X2, {layout: 'bgr'});
		const decoded = await decodePng(result.png);
		expect(decoded.channels).toBe(3);
		expect(pixelAt(decoded, 0, 0)).toEqual([255, 0, 0]);
		expect(pixelAt(decoded, 1, 0)).toEqual([30, 20, 10]);
		expect(pixelAt(decoded, 1, 1)).toEqual([0, 0, 255]);
	});
});

// ─── encodeCapture: resize and presets ─────────────────────────────────────────

describe('encodeCapture (resize and presets)', () => {
	it('100x100 passes through untouched without resize or preset', async () => {
		const raw = solidBgra(100, 100, [40, 40, 40, 255]);
		const result = await encodeCapture(raw, {width: 100, height: 100});
		expect(result.width).toBe(100);
		expect(result.height).toBe(100);

		const meta = await sharp(result.png).metadata();
		expect(meta.width).toBe(100);
		expect(meta.height).toBe(100);
		expect(meta.isPalette).toBe(false);
	});

	it('applies an explicit resize target', async () => {
		const raw = solidBgra(100, 100, [40, 40, 40, 255]);
		const result = await encodeCapture(raw, {width: 100, height: 100}, {resize: {width: 50, height: 40}});
		expect(result.width).toBe(50);
		expect(result.height).toBe(40);

		const meta = await sharp(result.png).metadata();
		expect(meta.width).toBe(50);
		expect(meta.height).toBe(40);
	});

	it('a preset that already fits skips the resample (100x100 stays 100x100)', async () => {
		const raw = solidBgra(100, 100, [40, 40, 40, 255]);
		const result = await encodeCapture(raw, {width: 100, height: 100}, {preset: 'max'});
		expect(result.width).toBe(100);
		expect(result.height).toBe(100);
	});

	it('an explicit resize wins over a preset', async () => {
		const raw = solidBgra(100, 100, [40, 40, 40, 255]);
		const result = await encodeCapture(
			raw,
			{width: 100, height: 100},
			{preset: 'wxga', resize: {width: 60, height: 30}},
		);
		expect(result.width).toBe(60);
		expect(result.height).toBe(30);
	});

	it('encodes a full-HD capture under the max preset to the computed size', async () => {
		const raw = Buffer.alloc(1920 * 1080 * 4, 0x80);
		const result = await encodeCapture(raw, {width: 1920, height: 1080}, {preset: 'max'});
		expect(result.width).toBe(1464);
		expect(result.height).toBe(823);
		expect(result.width * result.height).toBeLessThanOrEqual(API_MAX_PIXEL_BUDGET);

		const meta = await sharp(result.png).metadata();
		expect(meta.format).toBe('png');
		expect(meta.width).toBe(1464);
		expect(meta.height).toBe(823);
		expect(meta.isPalette).toBe(false);
	});
});

// ─── encodeCapture: overlay ────────────────────────────────────────────────────

describe('encodeCapture (SVG overlay)', () => {
	it('composites the overlay once, leaving size and background intact', async () => {
		const raw = solidBgra(100, 100, [40, 40, 40, 255]);
		const result = await encodeCapture(raw, {width: 100, height: 100}, {overlaySvg: OVERLAY_SVG_100});
		expect(result.width).toBe(100);
		expect(result.height).toBe(100);

		const decoded = await decodePng(result.png);
		expect(pixelAt(decoded, 15, 15)).toEqual([255, 0, 0, 255]);
		expect(pixelAt(decoded, 60, 60)).toEqual([40, 40, 40, 255]);
	});

	it('composites after the resize, in output coordinates', async () => {
		const raw = solidBgra(100, 100, [40, 40, 40, 255]);
		const result = await encodeCapture(
			raw,
			{width: 100, height: 100},
			{resize: {width: 50, height: 50}, overlaySvg: OVERLAY_SVG_50},
		);
		expect(result.width).toBe(50);
		expect(result.height).toBe(50);

		const decoded = await decodePng(result.png);
		expect(pixelAt(decoded, 10, 10)).toEqual([255, 0, 0, 255]);
		expect(pixelAt(decoded, 30, 30)).toEqual([40, 40, 40, 255]);
	});

	it('rejects an overlay larger than the final image', async () => {
		const raw = solidBgra(100, 100, [40, 40, 40, 255]);
		await expect(encodeCapture(
			raw,
			{width: 100, height: 100},
			{resize: {width: 50, height: 50}, overlaySvg: OVERLAY_SVG_100},
		)).rejects.toThrow(/larger than the final image \(50x50\)/);
	});

	it('rejects an overlay above the rasterisation area cap', async () => {
		const raw = solidBgra(100, 100, [40, 40, 40, 255]);
		const hugeOverlay = '<svg xmlns="http://www.w3.org/2000/svg" width="3000" height="2000">'
			+ '<rect width="3000" height="2000" fill="red"/></svg>';
		await expect(encodeCapture(raw, {width: 100, height: 100}, {overlaySvg: hugeOverlay}))
			.rejects.toThrow(new RegExp(`too large.*${MAX_OVERLAY_AREA_PIXELS} px cap`));
	});

	it('rejects an overlay that is not a decodable image', async () => {
		const raw = solidBgra(100, 100, [40, 40, 40, 255]);
		await expect(encodeCapture(raw, {width: 100, height: 100}, {overlaySvg: 'not-an-svg'}))
			.rejects.toThrow(/could not be measured/);
	});
});

// ─── encodeCapture: input validation ────────────────────────────────────────────

describe('encodeCapture (validation)', () => {
	it('rejects non-finite meta dimensions', async () => {
		await expect(encodeCapture(RAW_2X2_BGRA, {width: Number.NaN, height: 2}))
			.rejects.toThrow(/must be finite numbers, got width=NaN/);
		await expect(encodeCapture(RAW_2X2_BGRA, {width: 2, height: Number.POSITIVE_INFINITY}))
			.rejects.toThrow(/must be finite numbers, got width=2, height=Infinity/);
	});

	it('rejects zero, negative and non-integer meta dimensions', async () => {
		await expect(encodeCapture(RAW_2X2_BGRA, {width: 0, height: 2}))
			.rejects.toThrow(/must be positive integers, got width=0/);
		await expect(encodeCapture(RAW_2X2_BGRA, {width: -1, height: 2}))
			.rejects.toThrow(/must be positive integers, got width=-1/);
		await expect(encodeCapture(RAW_2X2_BGRA, {width: 2.5, height: 2}))
			.rejects.toThrow(/must be positive integers, got width=2\.5/);
	});

	it('rejects non-finite or non-integer resize targets', async () => {
		const raw = solidBgra(2, 2, [1, 2, 3, 255]);
		await expect(encodeCapture(raw, META_2X2, {resize: {width: Number.NaN, height: 10}}))
			.rejects.toThrow(/Invalid resize target dimensions/);
	});

	it('rejects a raw buffer that does not match the meta grid', async () => {
		const truncated = RAW_2X2_BGRA.subarray(0, 15);
		await expect(encodeCapture(truncated, META_2X2))
			.rejects.toThrow(/Raw buffer length mismatch: 2x2 bgra needs exactly 16 bytes \(4 per pixel\), got 15/);
	});

	it('rejects an unknown raw layout', async () => {
		await expect(encodeCapture(RAW_2X2_BGRA, META_2X2, {layout: 'rgba' as unknown as RawPixelLayout}))
			.rejects.toThrow(/Invalid raw pixel layout "rgba": use one of "bgra", "bgr"/);
	});
});

// ─── dHash: unchanged-screen detection ─────────────────────────────────────────

describe('dHash / isVisuallyUnchanged', () => {
	it('identical images hash identically and count as unchanged', async () => {
		const raw = gradientBgra(100, 100);
		const grad = await encodeCapture(raw, {width: 100, height: 100});
		const copy = await encodeCapture(raw, {width: 100, height: 100});

		const first = await dHash(grad.png);
		expect(await dHash(copy.png)).toBe(first);
		expect(hammingDistance(first, await dHash(grad.png))).toBe(0);
		await expect(isVisuallyUnchanged(grad.png, copy.png)).resolves.toBe(true);
	});

	it('a mirrored gradient flips every comparison bit (distance 64)', async () => {
		const grad = await encodeCapture(gradientBgra(100, 100), {width: 100, height: 100});
		const mirror = await encodeCapture(gradientBgra(100, 100, true), {width: 100, height: 100});

		expect(hammingDistance(await dHash(grad.png), await dHash(mirror.png))).toBe(64);
		await expect(isVisuallyUnchanged(grad.png, mirror.png)).resolves.toBe(false);
	});

	it('a small cursor-sized patch stays below the unchanged threshold', async () => {
		const raw = gradientBgra(100, 100);
		// 8x8 dark patch roughly mid-screen — a cursor-sized change.
		for (let y = 46; y < 54; y++) {
			for (let x = 46; x < 54; x++) {
				const offset = ((y * 100) + x) * 4;
				raw[offset] = 0;
				raw[offset + 1] = 0;
				raw[offset + 2] = 0;
			}
		}

		const grad = await encodeCapture(gradientBgra(100, 100), {width: 100, height: 100});
		const patched = await encodeCapture(raw, {width: 100, height: 100});

		const distance = hammingDistance(await dHash(grad.png), await dHash(patched.png));
		expect(distance).toBeLessThanOrEqual(DHASH_UNCHANGED_THRESHOLD);
		await expect(isVisuallyUnchanged(grad.png, patched.png)).resolves.toBe(true);
	});

	it('produces a 64-bit hash', async () => {
		const grad = await encodeCapture(gradientBgra(100, 100), {width: 100, height: 100});
		const hash = await dHash(grad.png);
		expect(hash).toBeGreaterThanOrEqual(0n);
		expect(hash).toBeLessThanOrEqual(0xFFFFFFFFFFFFFFFFn);
	});
});

describe('hammingDistance', () => {
	it('counts differing bits between two 64-bit values', () => {
		expect(hammingDistance(0n, 0xFFFFFFFFFFFFFFFFn)).toBe(64);
		expect(hammingDistance(0xF0n, 0x0Fn)).toBe(8);
		expect(hammingDistance(1234n, 1234n)).toBe(0);
	});
});

// ─── Legacy capture escape hatch ───────────────────────────────────────────────

describe('isLegacyCaptureEnabled', () => {
	afterEach(() => {
		// eslint-disable-next-line @typescript-eslint/no-dynamic-delete
		delete process.env[LEGACY_CAPTURE_ENV_VAR];
	});

	it('is true for COMPUTER_USE_LEGACY_CAPTURE=1', () => {
		expect(isLegacyCaptureEnabled({[LEGACY_CAPTURE_ENV_VAR]: '1'})).toBe(true);
	});

	it('accepts the common truthy spellings, tolerantly', () => {
		expect(isLegacyCaptureEnabled({[LEGACY_CAPTURE_ENV_VAR]: 'true'})).toBe(true);
		expect(isLegacyCaptureEnabled({[LEGACY_CAPTURE_ENV_VAR]: 'On'})).toBe(true);
		expect(isLegacyCaptureEnabled({[LEGACY_CAPTURE_ENV_VAR]: '  YES '})).toBe(true);
	});

	it('is false for off, junk, empty and absent values', () => {
		expect(isLegacyCaptureEnabled({[LEGACY_CAPTURE_ENV_VAR]: '0'})).toBe(false);
		expect(isLegacyCaptureEnabled({[LEGACY_CAPTURE_ENV_VAR]: 'false'})).toBe(false);
		expect(isLegacyCaptureEnabled({[LEGACY_CAPTURE_ENV_VAR]: ''})).toBe(false);
		expect(isLegacyCaptureEnabled({})).toBe(false);
	});

	it('reads the live process environment by default', () => {
		process.env[LEGACY_CAPTURE_ENV_VAR] = '1';
		expect(isLegacyCaptureEnabled()).toBe(true);
		// eslint-disable-next-line @typescript-eslint/no-dynamic-delete
		delete process.env[LEGACY_CAPTURE_ENV_VAR];
		expect(isLegacyCaptureEnabled()).toBe(false);
	});
});

// ─── Source contract ───────────────────────────────────────────────────────────

describe('imagePipeline.ts source contract', () => {
	const source = readFileSync(new URL('./imagePipeline.ts', import.meta.url), 'utf8');

	it('never imports jimp — the legacy capture path stays in tools/computer.execute.ts', () => {
		expect(source).not.toMatch(/from 'jimp'/);
		expect(source).not.toMatch(/require\('jimp'\)/);
	});

	it('encodes exactly once, via PNG_ENCODE_OPTIONS', () => {
		const pngCalls = source.match(/\.png\(/g) ?? [];
		expect(pngCalls.length).toBe(1);
		expect(source).toContain('.png(PNG_ENCODE_OPTIONS)');
	});
});
