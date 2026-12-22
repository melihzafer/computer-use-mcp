/**
 * Image pipeline (M3 / WS3.2): raw screen pixels → API-ready PNG.
 *
 * The single sharp-only encode path for captures:
 *
 * - `encodeCapture()` — raw BGRA/BGR pixels in, ONE true-colour PNG out.
 *   The band swap (BGRA→RGBA) happens as a libvips `recomb` matrix, the
 *   optional resize uses lanczos3, the optional SVG overlay is composited
 *   in the same pipeline, and the PNG is encoded exactly once with
 *   PNG_ENCODE_OPTIONS semantics (no `quality`, no palette — sharp only
 *   applies `quality` to palette PNGs, which would quantise a screenshot
 *   down to 256 colours).
 * - `computePresetSize()` — the pure preset math (xga / wxga / max boxes),
 *   no sharp, no env, no fs.
 * - `dHash()` / `isVisuallyUnchanged()` — a 64-bit difference hash over a
 *   9x8 grayscale grid for cheap "did the screen actually change" checks
 *   (the observe/settle paths skip re-sending identical frames).
 * - `isLegacyCaptureEnabled()` — the `COMPUTER_USE_LEGACY_CAPTURE=1`
 *   escape hatch. It only REPORTS the flag: the legacy capture path
 *   (jimp-based) stays where it is, in tools/computer.execute.ts — this
 *   module never imports it.
 *
 * Not here on purpose: the actual screen grab (nut-js / the native sidecar
 * live in platform/), coordinate scaling (screenspace.ts), zoom cropping
 * (the executor owns region math and passes a `resize` target here).
 *
 * Unit-testable without native modules: imports only sharp.
 */

import sharp from 'sharp';
import type {Matrix3x3, Matrix4x4, Sharp} from 'sharp';

// ─── PNG encode contract ──────────────────────────────────────────────────────

/**
 * PNG encoder options for capture output — same semantics as the v1
 * PNG_ENCODE_OPTIONS in tools/computer.helpers.ts (WS1.4): `quality` and
 * `palette` are intentionally absent so screenshots stay true-colour.
 * The two constants are deliberate per-layer duplicates until WS3.5 wires
 * the executor to this pipeline and retires the v1 encode sites.
 */
export const PNG_ENCODE_OPTIONS: {compressionLevel: number} = {compressionLevel: 9};

/** API image budget: the long edge may never exceed this many pixels. */
export const API_MAX_LONG_EDGE = 1568;

/** API image budget: total pixels may never exceed 1.15 megapixels. */
export const API_MAX_PIXEL_BUDGET = 1.15 * 1024 * 1024;

/**
 * Hard cap on the rasterised area of an SVG overlay. Overlays are authored
 * in output-image pixels, so anything past this is a broken SVG (missing
 * width/height, or authored in capture pixels) — rejected before sharp
 * rasterises it, keeping memory bounded.
 */
export const MAX_OVERLAY_AREA_PIXELS = 4 * 1024 * 1024;

// ─── Types ────────────────────────────────────────────────────────────────────

/** Interleaved raw pixel layout of a capture buffer. */
export type RawPixelLayout = 'bgra' | 'bgr';

/** Named output-size presets; see {@link computePresetSize}. */
export type CapturePreset = 'xga' | 'wxga' | 'max';

/** Integer pixel size. */
export type CaptureSize = {width: number; height: number};

/** Describes a raw capture buffer's exact pixel grid. */
export type RawCaptureMeta = CaptureSize;

export type EncodeCaptureOptions = {
	/**
	 * Raw pixel layout of `raw`. Default 'bgra' — the byte order GDI and
	 * nut-js captures produce.
	 */
	layout?: RawPixelLayout | undefined;
	/**
	 * Explicit output size, resampled with lanczos3. Capped to the API
	 * budget via `capOutputSize`. Wins over `preset` when both are given.
	 */
	resize?: CaptureSize | undefined;
	/** Named size preset; ignored when `resize` is given. */
	preset?: CapturePreset | undefined;
	/**
	 * Overlay composited over the final image in the same encode pass.
	 * A string is inline SVG markup; a Buffer is any sharp-decodable
	 * overlay (SVG or PNG). It must fit within the final image size and
	 * {@link MAX_OVERLAY_AREA_PIXELS} — author it in OUTPUT coordinates.
	 */
	overlaySvg?: string | Buffer | undefined;
};

/** Result of a successful encode. */
export type EncodedCapture = {
	/** True-colour PNG bytes, encoded exactly once. */
	png: Buffer;
	/** Final pixel width of the PNG. */
	width: number;
	/** Final pixel height of the PNG. */
	height: number;
};

// ─── Input validation ──────────────────────────────────────────────────────────

/**
 * Reject non-finite / non-integer / non-positive dimensions with an
 * actionable message. NaN and Infinity flow from bad env parsing or
 * division by zero upstream — silently encoding them would produce a
 * corrupt PNG, so callers get the offending values spelled out.
 */
function assertValidDimensions(width: number, height: number, context: string): void {
	if (!Number.isFinite(width) || !Number.isFinite(height)) {
		throw new Error(`Invalid ${context} dimensions: width and height must be finite numbers, got width=${width}, height=${height}.`);
	}

	if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
		throw new Error(`Invalid ${context} dimensions: width and height must be positive integers, got width=${width}, height=${height}.`);
	}
}

/** Runtime guard for `options.layout` — typed unions do not stop JSON. */
function assertValidLayout(layout: string): RawPixelLayout {
	if (layout !== 'bgra' && layout !== 'bgr') {
		throw new Error(`Invalid raw pixel layout "${layout}": use one of "bgra", "bgr".`);
	}

	return layout;
}

// ─── Presets and size math (pure) ─────────────────────────────────────────────

/** XGA box: 1024x768. */
const XGA_BOX: CaptureSize = {width: 1024, height: 768};

/** WXGA box: 1280x800. */
const WXGA_BOX: CaptureSize = {width: 1280, height: 800};

/**
 * Aspect-preserving FIT inside a box, downscale only (scale <= 1: a
 * capture smaller than the box is never blown up). Floor + clamp keeps
 * every dimension a positive integer.
 */
function fitInside(width: number, height: number, box: CaptureSize): CaptureSize {
	const scale = Math.min(box.width / width, box.height / height, 1);
	return {
		width: Math.max(1, Math.floor(width * scale)),
		height: Math.max(1, Math.floor(height * scale)),
	};
}

/**
 * Aspect-preserving fit inside the API budget: long edge <=
 * {@link API_MAX_LONG_EDGE} AND total pixels <= {@link API_MAX_PIXEL_BUDGET},
 * downscale only. Mirrors the WS1.4 constraint order (long edge first,
 * then the pixel budget) so zoom and capture share one cap semantic.
 */
function fitApiBudget(width: number, height: number): CaptureSize {
	let scale = 1;
	const longEdge = Math.max(width, height);
	if (longEdge > API_MAX_LONG_EDGE) {
		scale = API_MAX_LONG_EDGE / longEdge;
	}

	if (width * height * scale * scale > API_MAX_PIXEL_BUDGET) {
		scale = Math.sqrt(API_MAX_PIXEL_BUDGET / (width * height));
	}

	return {
		width: Math.max(1, Math.floor(width * scale)),
		height: Math.max(1, Math.floor(height * scale)),
	};
}

/**
 * Pure preset math — no sharp, no env, no fs.
 *
 * - `xga` — fit inside 1024x768, aspect-preserving, downscale only;
 * - `wxga` — fit inside 1280x800, aspect-preserving, downscale only;
 * - `max` — fit the API budget (long edge <= 1568, <= 1.15 MP),
 *   aspect-preserving, downscale only. A capture that already fits is
 *   returned unchanged so the encode can skip the resample entirely.
 *
 * Throws a descriptive error on non-finite / non-positive / non-integer
 * dimensions and on an unknown preset.
 */
export function computePresetSize(width: number, height: number, preset: CapturePreset): CaptureSize {
	assertValidDimensions(width, height, `preset "${String(preset)}" source`);

	if (preset !== 'xga' && preset !== 'wxga' && preset !== 'max') {
		throw new Error(`Invalid capture preset "${String(preset)}": use one of "xga", "wxga", "max".`);
	}

	switch (preset) {
		case 'xga':
			return fitInside(width, height, XGA_BOX);
		case 'wxga':
			return fitInside(width, height, WXGA_BOX);
		case 'max':
			return fitApiBudget(width, height);
	}
}

/**
 * Cap an arbitrary output size to the API budget, preserving aspect
 * ratio, never below 1x1. Never throws — non-finite input collapses to
 * 1x1 (capZoomOutput semantics from WS1.4: either dimension being
 * NaN/Infinity yields no usable rectangle, so the whole output collapses
 * rather than keeping a half-finite edge). Used for explicit `resize`
 * targets (the zoom path upscales first, then caps here).
 */
export function capOutputSize(width: number, height: number): CaptureSize {
	if (!Number.isFinite(width) || !Number.isFinite(height)) {
		return {width: 1, height: 1};
	}

	return fitApiBudget(Math.max(1, Math.floor(width)), Math.max(1, Math.floor(height)));
}

// ─── Raw capture encode ────────────────────────────────────────────────────────

/**
 * Band-swap matrices for sharp's `recomb`: sharp raw input expects
 * RGB(A)-ordered bytes, but screen captures arrive BGR(A)-ordered (GDI /
 * nut-js). A 0/1 permutation matrix hands the swap to libvips instead of
 * a per-pixel JavaScript loop.
 */
const BGRA_TO_RGBA_RECOMB: Matrix4x4 = [
	[0, 0, 1, 0],
	[0, 1, 0, 0],
	[1, 0, 0, 0],
	[0, 0, 0, 1],
];

/** 3-band variant of {@link BGRA_TO_RGBA_RECOMB} for BGR input. */
const BGR_TO_RGB_RECOMB: Matrix3x3 = [
	[0, 0, 1],
	[0, 1, 0],
	[1, 0, 0],
];

/**
 * Pre-flight an overlay: measure it, then enforce the area cap and the
 * fits-within-final-image rule with actionable copy. sharp itself only
 * fails at composite time with "must have same dimensions or smaller" —
 * catching it here keeps the failure cheap and descriptive. Overlays
 * above sharp's own pixel limit fail inside metadata(); their message is
 * re-wrapped with pipeline context.
 */
async function assertOverlaySafe(overlay: Buffer, finalSize: CaptureSize): Promise<void> {
	let overlayWidth: number | undefined;
	let overlayHeight: number | undefined;
	try {
		const overlayMeta = await sharp(overlay).metadata();
		overlayWidth = overlayMeta.width;
		overlayHeight = overlayMeta.height;
	} catch (err) {
		const reason = err instanceof Error ? err.message : String(err);
		throw new Error(`Overlay SVG could not be measured: ${reason}. Give the SVG explicit width and height attributes within the final image size (${finalSize.width}x${finalSize.height}).`);
	}

	if (overlayWidth === undefined || overlayHeight === undefined) {
		throw new Error('Overlay SVG has no measurable width and height. Give the SVG explicit width and height attributes.');
	}

	if (overlayWidth * overlayHeight > MAX_OVERLAY_AREA_PIXELS) {
		throw new Error(`Overlay SVG is too large: it rasterises to ${overlayWidth}x${overlayHeight} (${overlayWidth * overlayHeight} px), above the ${MAX_OVERLAY_AREA_PIXELS} px cap. Author overlays in output-image pixels, not capture pixels.`);
	}

	if (overlayWidth > finalSize.width || overlayHeight > finalSize.height) {
		throw new Error(`Overlay SVG (${overlayWidth}x${overlayHeight}) is larger than the final image (${finalSize.width}x${finalSize.height}). Author overlays in output coordinates.`);
	}
}

/**
 * Encode a raw capture buffer as one true-colour PNG.
 *
 * Pipeline (exactly one encode pass):
 * raw BGRA/BGR → libvips band swap → optional lanczos3 resize (explicit
 * `resize` or a `preset`) → optional SVG overlay composited once → PNG
 * with PNG_ENCODE_OPTIONS. When the target size equals the source size
 * the resample is skipped entirely (pixel-exact output, no lanczos blur).
 *
 * `resize` wins over `preset`; both are capped to the API budget. All
 * inputs are validated with descriptive errors: non-finite dimensions,
 * buffer/meta length mismatches and unknown layouts never produce a
 * corrupt PNG silently.
 */
export async function encodeCapture(
	raw: Buffer,
	meta: RawCaptureMeta,
	options: EncodeCaptureOptions = {},
): Promise<EncodedCapture> {
	const layout = assertValidLayout(options.layout ?? 'bgra');
	assertValidDimensions(meta.width, meta.height, 'capture');

	const channels: 3 | 4 = layout === 'bgr' ? 3 : 4;
	const expectedBytes = meta.width * meta.height * channels;
	if (!Buffer.isBuffer(raw)) {
		throw new Error(`encodeCapture expects a raw pixel Buffer (${layout} layout), got ${typeof raw}.`);
	}

	if (raw.length !== expectedBytes) {
		throw new Error(`Raw buffer length mismatch: ${meta.width}x${meta.height} ${layout} needs exactly ${expectedBytes} bytes (${channels} per pixel), got ${raw.length}. Check the capture meta and layout.`);
	}

	let target: CaptureSize | undefined;
	if (options.resize !== undefined) {
		assertValidDimensions(options.resize.width, options.resize.height, 'resize target');
		target = capOutputSize(options.resize.width, options.resize.height);
	} else if (options.preset !== undefined) {
		target = computePresetSize(meta.width, meta.height, options.preset);
	}

	// The target only applies when it differs from the source grid.
	const outputSize: CaptureSize = target !== undefined && (target.width !== meta.width || target.height !== meta.height)
		? target
		: {width: meta.width, height: meta.height};
	const needsResize = outputSize.width !== meta.width || outputSize.height !== meta.height;

	let pipeline: Sharp = sharp(raw, {raw: {width: meta.width, height: meta.height, channels}});

	// Band swap handed to libvips (no per-pixel JavaScript loop).
	if (layout === 'bgra') {
		pipeline = pipeline.recomb(BGRA_TO_RGBA_RECOMB);
	} else if (layout === 'bgr') {
		pipeline = pipeline.recomb(BGR_TO_RGB_RECOMB);
	}

	if (needsResize) {
		pipeline = pipeline.resize(outputSize.width, outputSize.height, {kernel: 'lanczos3', fit: 'fill'});
	}

	if (options.overlaySvg !== undefined) {
		const overlayBuffer = typeof options.overlaySvg === 'string' ? Buffer.from(options.overlaySvg, 'utf8') : options.overlaySvg;
		await assertOverlaySafe(overlayBuffer, outputSize);
		pipeline = pipeline.composite([{input: overlayBuffer}]);
	}

	// Single encode pass: true-colour PNG, compressionLevel 9, no palette.
	const png = await pipeline.png(PNG_ENCODE_OPTIONS).toBuffer();
	return {png, width: outputSize.width, height: outputSize.height};
}

// ─── dHash: unchanged-screen detection ─────────────────────────────────────────

/** dHash grid width: 9 columns → 8 horizontal comparisons per row. */
export const DHASH_GRID_WIDTH = 9;

/** dHash grid height: 8 rows → 8x8 = 64 comparison bits. */
export const DHASH_GRID_HEIGHT = 8;

/**
 * Hamming distances at or below this count as "visually unchanged":
 * captures of an idle screen still differ a bit or two from resampling
 * and cursor blink, while any real UI change flips many more.
 */
export const DHASH_UNCHANGED_THRESHOLD = 5;

/** 64-bit mask, so hashes (and caller junk) stay inside the bit grid. */
// eslint-disable-next-line no-bitwise
const DHASH_BIT_MASK = (1n << 64n) - 1n;

/**
 * 64-bit difference hash of any sharp-decodable image buffer (typically
 * an encodeCapture PNG). The image is squashed to a 9x8 grayscale grid
 * (MSB-first, row-major): bit = "pixel[x] > pixel[x+1]". Flat images hash
 * to 0n by design — a difference hash sees gradients, not absolute
 * colour, which is exactly right for change detection.
 */
export async function dHash(image: Buffer): Promise<bigint> {
	const {data} = await sharp(image)
		.resize(DHASH_GRID_WIDTH, DHASH_GRID_HEIGHT, {fit: 'fill'})
		.grayscale()
		.raw()
		.toBuffer({resolveWithObject: true});

	let hash = 0n;
	for (let y = 0; y < DHASH_GRID_HEIGHT; y++) {
		for (let x = 0; x < DHASH_GRID_WIDTH - 1; x++) {
			const left = data[(y * DHASH_GRID_WIDTH) + x] ?? 0;
			const right = data[(y * DHASH_GRID_WIDTH) + x + 1] ?? 0;
			// eslint-disable-next-line no-bitwise
			hash = (hash << 1n) | (left > right ? 1n : 0n);
		}
	}

	return hash;
}

/** Number of differing bits between two hashes (Kernighan popcount). */
export function hammingDistance(a: bigint, b: bigint): number {
	// eslint-disable-next-line no-bitwise
	let diff = (a ^ b) & DHASH_BIT_MASK;
	let count = 0;
	while (diff !== 0n) {
		// eslint-disable-next-line no-bitwise
		diff &= diff - 1n;
		count += 1;
	}

	return count;
}

/**
 * Cheap "did the screen actually change" test for observe/settle: the
 * two images are unchanged when their dHash hamming distance is at or
 * below `maxHammingDistance` (default {@link DHASH_UNCHANGED_THRESHOLD}).
 * Both hashes are computed in parallel.
 */
export async function isVisuallyUnchanged(
	prev: Buffer,
	next: Buffer,
	maxHammingDistance: number = DHASH_UNCHANGED_THRESHOLD,
): Promise<boolean> {
	const [prevHash, nextHash] = await Promise.all([dHash(prev), dHash(next)]);
	return hammingDistance(prevHash, nextHash) <= maxHammingDistance;
}

// ─── Legacy capture escape hatch ──────────────────────────────────────────────

/** Env var that opts back into the v1 jimp capture path (not removed). */
export const LEGACY_CAPTURE_ENV_VAR = 'COMPUTER_USE_LEGACY_CAPTURE';

/** Truthy spellings accepted for {@link LEGACY_CAPTURE_ENV_VAR}. */
const LEGACY_CAPTURE_TRUTHY = new Set(['1', 'true', 'yes', 'on']);

/**
 * Is the legacy jimp capture path requested? `COMPUTER_USE_LEGACY_CAPTURE=1`
 * (also true/yes/on, case- and whitespace-tolerant) reports `true` and the
 * CALLER keeps the old tools/computer.execute.ts capture path — this module
 * only mints the flag and never imports jimp. Reads the live environment by
 * default; pass an explicit env for tests.
 */
export function isLegacyCaptureEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = env[LEGACY_CAPTURE_ENV_VAR];
	if (raw === undefined) {
		return false;
	}

	return LEGACY_CAPTURE_TRUTHY.has(raw.trim().toLowerCase());
}
