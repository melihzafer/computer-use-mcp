/**
 * Screenshot-space frame adapters for the M3.6 coordinate consumers
 * (window, uia, annotate, system, macros).
 *
 * The consumers do not mint frames from a capture — the executor (WS3.5)
 * owns that path — they mint SYNTHETIC frames that tie the pixel grid the
 * model sees (the API screenshot space, the grid get_screenshot reports
 * image_width/image_height in) to the desktop grid their platform API
 * addresses. Two grids exist in v1 and both are modelled:
 *
 * - the LOGICAL grid — nut-js coordinates (window regions, screen.width()):
 *   `logicalScreenshotFrame`, frame scale = apiScale, the API-budget
 *   downscale (getSizeToApiScale).
 * - the PHYSICAL grid — UIAutomation BoundingRectangle, GetCursorPos; the
 *   grid core/screenspace.ts defines as "the coordinates the platform's
 *   input APIs address (physical pixels on Windows)":
 *   `physicalScreenshotFrame`, frame scale = apiScale / dpiScale.
 *
 * Every frame is validated and frozen by createFrame and carries a
 * frameFingerprint of the display topology (logical extent + OS DPI scale),
 * so the capture-path frame store can adopt these consumers unchanged.
 * The v1 hand-rolled formulas are preserved exactly: the uia mapping
 * `physical / dpiScale × apiScale` is `desktopToImage` at frame scale
 * `apiScale / dpiScale`, and `logical × apiScale` is `desktopToImage` on a
 * logical frame. The duplicated per-file DPI derivations collapse into
 * {@link deriveDpiScale}.
 *
 * Native-module-free (no nut-js) so every frame builder stays unit-testable
 * without a display. Two imports sit outside core: the v1 budget scale
 * (computer.helpers) and the shared display script (displays.helpers) used
 * by {@link readPrimaryDisplayScale} — the one best-effort IO function in
 * this module; it never throws and never runs at import time.
 */
import {
	createFrame,
	frameFingerprint,
	type Frame,
	type Point,
	type Size,
} from '../core/screenspace.js';
import {getSizeToApiScale} from './computer.helpers.js';
import {listWindowsDisplays, type DisplayInfo} from './displays.helpers.js';

/** Windows logical-DPI baseline: the dpi a 100%-scale frame carries. */
export const LOGICAL_DPI_BASELINE = 96;

/** Synthetic frame-id prefix; a process-global counter keeps ids unique. */
let nextSyntheticFrameSequence = 1;

function mintSyntheticFrameId(): string {
	const frameId = `synthetic-${nextSyntheticFrameSequence}`;
	nextSyntheticFrameSequence += 1;
	return frameId;
}

/** Inputs shared by both screenshot-space frame builders. */
export type ScreenshotFrameInput = {
	/** Display id baked into the frame and its layout hash (default 'primary'). */
	displayId?: string;
	/** Display top-left in the caller's desktop grid; may be negative. Default 0. */
	originX?: number;
	originY?: number;
	/** Display extent in logical (nut-js) desktop units. */
	logicalWidth: number;
	logicalHeight: number;
	/**
	 * API downscale: image px per logical px (≤ 1). Default:
	 * getSizeToApiScale(logical) — the scale of the screenshot the executor
	 * would return for this display.
	 */
	apiScale?: number;
	/** OS DPI scale: physical px per logical px (1 at 100 %). Default 1. */
	dpiScale?: number;
	/**
	 * Final image size in px. Default: floor(logical × apiScale) — exactly
	 * the image size get_screenshot reports. annotate passes its own
	 * capture-derived size instead.
	 */
	imageWidth?: number;
	imageHeight?: number;
	/** Measurement time in epoch ms — the caller supplies it, like the capture path does. */
	capturedAt: number;
};

/** Per-builder frame constants: grid scale, frame dpi, layout-recorded scale. */
type FrameCore = {
	/** Image px per caller-grid unit — becomes frame.scale. */
	gridScale: number;
	/** DPI carried on the frame (Frame.dpi is metadata, not conversion input). */
	frameDpi: number;
	/** Display scale recorded in the layout hash entry. */
	layoutScale: number;
};

function buildScreenshotFrame(input: ScreenshotFrameInput, core: FrameCore): Frame {
	const apiScale = input.apiScale ?? getSizeToApiScale(input.logicalWidth, input.logicalHeight);
	const displayId = input.displayId ?? 'primary';
	const origin: Point = {x: input.originX ?? 0, y: input.originY ?? 0};
	const imageWidth = input.imageWidth ?? Math.floor(input.logicalWidth * apiScale);
	const imageHeight = input.imageHeight ?? Math.floor(input.logicalHeight * apiScale);
	return createFrame({
		frameId: mintSyntheticFrameId(),
		displayId,
		origin,
		size: {width: imageWidth, height: imageHeight},
		scale: core.gridScale,
		dpi: core.frameDpi,
		layoutHash: frameFingerprint([{
			displayId,
			origin,
			size: {width: input.logicalWidth, height: input.logicalHeight},
			scale: core.layoutScale,
		}]),
		capturedAt: input.capturedAt,
	});
}

/**
 * Frame over the LOGICAL desktop grid — nut-js coordinates (window regions,
 * screen dims, the cursor as nut-js reports it). Frame scale = apiScale:
 * the API image is a downscaled copy of this grid, so imageToDesktop is a
 * pure divide and desktopToImage a pure multiply. The grid is already
 * logical, so the frame carries the 96 DPI baseline and the layout hash
 * records scale 1.
 */
export function logicalScreenshotFrame(input: ScreenshotFrameInput): Frame {
	const apiScale = input.apiScale ?? getSizeToApiScale(input.logicalWidth, input.logicalHeight);
	return buildScreenshotFrame(input, {gridScale: apiScale, frameDpi: LOGICAL_DPI_BASELINE, layoutScale: 1});
}

/**
 * Frame over the PHYSICAL desktop grid — the coordinates UIAutomation
 * BoundingRectangle and GetCursorPos address. Frame scale =
 * apiScale / dpiScale, exactly the v1 consumer formula
 * `physical / dpiScale × apiScale` folded into one linear map. Origin is
 * the display's top-left in physical coordinates (0,0 for the primary);
 * negative for displays left of / above it. Frame dpi = 96 × dpiScale, the
 * Windows convention a captured frame of this display would carry.
 */
export function physicalScreenshotFrame(input: ScreenshotFrameInput): Frame {
	const apiScale = input.apiScale ?? getSizeToApiScale(input.logicalWidth, input.logicalHeight);
	const dpiScale = input.dpiScale ?? 1;
	return buildScreenshotFrame(input, {
		gridScale: apiScale / dpiScale,
		frameDpi: LOGICAL_DPI_BASELINE * dpiScale,
		layoutScale: dpiScale,
	});
}

/**
 * The OS DPI scale from a physical/logical width pair:
 * physicalWidth / logicalWidth (2400/1920 = 1.25 at 125 %). Falls back to 1
 * when either side is unknown or degenerate — v1 computed this inline in
 * uia.ts, annotate.ts and macros.ts, each with its own copy; this is the
 * one copy. Never throws.
 */
export function deriveDpiScale(physicalWidth: number | undefined, logicalWidth: number): number {
	if (physicalWidth === undefined || !Number.isFinite(physicalWidth) || physicalWidth <= 0) {
		return 1;
	}

	if (!Number.isFinite(logicalWidth) || logicalWidth <= 0) {
		return 1;
	}

	const scale = physicalWidth / logicalWidth;
	return Number.isFinite(scale) && scale > 0 ? scale : 1;
}

// ─── Primary display scale (best-effort OS read) ──────────────────────────────

/**
 * The primary display's DPI scale from an already-read display list: the
 * entry the OS flags primary, else the first entry as best-effort, else
 * undefined — an empty list carries no information. Pure; never throws.
 */
export function primaryDisplayScale(displays: readonly DisplayInfo[]): number | undefined {
	const primary = displays.find((display) => display.is_primary) ?? displays[0];
	return primary === undefined ? undefined : primary.scale;
}

/**
 * Best-effort read of the primary display's OS DPI scale via the shared
 * PMv2-aware display script (listWindowsDisplays). NEVER throws: on any
 * failure — non-Windows platform, PowerShell unavailable, empty list — it
 * resolves undefined, so the caller's resolveDpiScale(env, …) falls back to
 * the v1 1:1 behavior instead of poisoning the conversion.
 */
export async function readPrimaryDisplayScale(): Promise<number | undefined> {
	if (process.platform !== 'win32') {
		return undefined;
	}

	try {
		return primaryDisplayScale(await listWindowsDisplays());
	} catch {
		return undefined;
	}
}

// ─── Size conversions ──────────────────────────────────────────────────────────

/**
 * A size (a delta, not a point) from the caller's desktop grid into image
 * px: × frame.scale, origin-free. Consumers round once, at their output
 * boundary — no rounding here.
 */
export function desktopSizeToImage(size: Size, frame: Frame): Size {
	return {width: size.width * frame.scale, height: size.height * frame.scale};
}

/** The exact inverse of {@link desktopSizeToImage}: image px → caller-grid units. */
export function imageSizeToDesktop(size: Size, frame: Frame): Size {
	return {width: size.width / frame.scale, height: size.height / frame.scale};
}
