/**
 * Pure helpers for the computer tool.
 * This file MUST NOT import @nut-tree-fork/nut-js so it stays unit-testable
 * without loading native modules.
 */
import {PS_JSON_BEGIN, PS_JSON_END} from '../platform/win/ps.js';

/** API image limits: long edge and total pixel budget. */
export const API_MAX_LONG_EDGE = 1568;
const maxLongEdge = API_MAX_LONG_EDGE;
const maxPixels = 1.15 * 1024 * 1024; // 1.15 megapixels

/**
 * PNG encoder options for screenshot/zoom output (WS1.4).
 * `quality` (and `palette`) are intentionally absent: sharp only applies
 * `quality` to palette-based PNGs, which quantizes screenshots down to a
 * 256-colour palette. Plain `compressionLevel: 9` keeps true-colour output.
 */
export const PNG_ENCODE_OPTIONS: {compressionLevel: number} = {compressionLevel: 9};

/**
 * Calculate the scale factor to downsample an image to fit API limits.
 * Returns a value <= 1 representing how much to shrink the image.
 */
export function getSizeToApiScale(width: number, height: number): number {
	const longEdge = Math.max(width, height);
	const totalPixels = width * height;

	const longEdgeScale = longEdge > maxLongEdge ? maxLongEdge / longEdge : 1;
	const pixelScale = totalPixels > maxPixels ? Math.sqrt(maxPixels / totalPixels) : 1;

	return Math.min(longEdgeScale, pixelScale);
}

export type ScrollDirection = 'up' | 'down' | 'left' | 'right';

export type ParsedScroll = {
	direction: ScrollDirection;
	amount: number;
};

/**
 * Parse scroll text in the form "direction" or "direction:N".
 * N is in pixels; callers should normalise for the platform via normalizeScrollAmount().
 * Throws a descriptive error if the format is invalid.
 */
export function parseScrollText(text: string): ParsedScroll {
	const parts = text.trim().split(':');
	const directionRaw = parts[0]?.toLowerCase() ?? '';
	const amountPart = parts[1];

	const validDirections: ScrollDirection[] = ['up', 'down', 'left', 'right'];
	if (!validDirections.includes(directionRaw as ScrollDirection)) {
		throw new Error(`Invalid scroll direction: "${directionRaw}". `
			+ 'text must be one of "up", "down", "left", "right", optionally followed by ":N" pixels (e.g. "down:500").');
	}

	const direction = directionRaw as ScrollDirection;

	if (amountPart !== undefined) {
		const amount = parseInt(amountPart, 10);
		if (isNaN(amount) || amount <= 0) {
			throw new Error(`Invalid scroll amount: "${amountPart}". `
				+ 'Amount must be a positive integer (pixels), e.g. "down:300".');
		}

		return {direction, amount};
	}

	return {direction, amount: 300};
}

/**
 * Clamp a duration value to [0, 30] seconds.
 * If value is undefined or not a finite number, returns fallback (default 1).
 * Never throws — weak models may pass bad values.
 */
export function clampDuration(value: number | undefined, fallback = 1): number {
	if (value === undefined || !Number.isFinite(value)) {
		return fallback;
	}

	return Math.min(30, Math.max(0, value));
}

/**
 * Convert a "pixel" scroll amount to the appropriate unit for the platform.
 *
 * On win32: libnut's scrollMouse passes the amount directly as the Windows
 * MOUSEEVENTF_WHEEL delta value (WHEEL_DELTA=120 per notch). An amount of 300
 * would be 2.5 notches — far too much. We convert pixel-like amounts to ticks
 * using Math.max(1, Math.round(amount / 100)), so 100px ≈ 1 tick (≈120 wheel delta).
 *
 * On other platforms (linux/darwin): libnut scrollMouse also passes the amount
 * as wheel ticks / steps, but the callers historically passed pixel-like values
 * (e.g. 300) which worked because X11/macOS scroll drivers are more tolerant.
 * We leave those unchanged to avoid breaking existing behaviour.
 */
export function normalizeScrollAmount(platform: NodeJS.Platform, amount: number): number {
	if (platform === 'win32') {
		return Math.max(1, Math.round(amount / 100));
	}

	return amount;
}

/**
 * Read the display scale factor (DPI) from COMPUTER_USE_DPI_SCALE.
 * Used to convert physical pixels to nut-js logical pixels for secondary-monitor
 * input. Defaults to 1 (100% scaling) and rejects non-finite / non-positive
 * values, so a bad env value can never produce a divide-by-zero or NaN coordinate.
 */
export function parseDpiScale(raw: string | undefined): number {
	if (raw === undefined) {
		return 1;
	}

	const value = Number.parseFloat(raw);
	if (!Number.isFinite(value) || value <= 0) {
		return 1;
	}

	return value;
}

/**
 * Clamp a [x, y, width, height] region to image bounds [0, 0, imgWidth, imgHeight].
 * Returns a new array; never throws.
 */
export function clampRegion(
	region: [number, number, number, number],
	imgWidth: number,
	imgHeight: number,
): [number, number, number, number] {
	const x = Math.max(0, Math.min(region[0], imgWidth - 1));
	const y = Math.max(0, Math.min(region[1], imgHeight - 1));
	const maxW = imgWidth - x;
	const maxH = imgHeight - y;
	const w = Math.max(1, Math.min(region[2], maxW));
	const h = Math.max(1, Math.min(region[3], maxH));
	return [x, y, w, h];
}

/**
 * Resolve the physical→logical DPI scale for a display (WS1.4).
 * Precedence: an explicit COMPUTER_USE_DPI_SCALE value wins (the user set it
 * deliberately); otherwise the per-monitor scale reported by the display
 * script is used; otherwise 1. Invalid/empty values fall through rather
 * than poisoning the result.
 */
export function resolveDpiScale(envRaw: string | undefined, displayScale: number | undefined): number {
	if (envRaw !== undefined && envRaw.trim() !== '') {
		const value = Number.parseFloat(envRaw);
		if (Number.isFinite(value) && value > 0) {
			return value;
		}
	}

	if (displayScale !== undefined && Number.isFinite(displayScale) && displayScale > 0) {
		return displayScale;
	}

	return 1;
}

/** Minimal shape assertCoordInDisplayBounds needs from a DisplayInfo. */
export type DisplayBounds = {
	id: number;
	width: number;
	height: number;
};

/**
 * Long-edge cap of the model-facing coordinate space per display (WS1.4).
 * The per-display bounds check accepts anything inside the display scaled
 * down to at most this long edge; anything beyond that is treated as a
 * coordinate from a different display's screenshot and rejected.
 *
 * 1920 is deliberately WIDER than the real API image cap (getSizeToApiScale
 * caps the long edge at API_MAX_LONG_EDGE = 1568 and the pixel budget at
 * 1.15 MP): coordinates slightly past the current screenshot's edge — e.g.
 * derived from a stale or differently-scaled capture of the SAME monitor —
 * are tolerated rather than rejected, and the executor clamps them into
 * the monitor so they can never reach a neighbouring one.
 */
const COORD_SPACE_MAX_LONG_EDGE = 1920;

/**
 * Bounds check for the per-display coordinate branch (WS1.4): coordinates are
 * validated against the display's coordinate space — the display resolution
 * scaled so its long edge is at most {@link COORD_SPACE_MAX_LONG_EDGE} px —
 * rather than against the exact downscaled screenshot size. Coordinates
 * beyond that space (the signature of a screenshot from a different monitor)
 * throw the same style of actionable error as the primary-display branch;
 * the executor clamps the tolerated lenient band into the monitor.
 */
export function assertCoordInDisplayBounds(coord: [number, number], display: DisplayBounds): void {
	const longEdge = Math.max(display.width, display.height);
	const coordScale = Math.min(1, COORD_SPACE_MAX_LONG_EDGE / longEdge);
	const maxX = display.width * coordScale;
	const maxY = display.height * coordScale;
	if (coord[0] < 0 || coord[1] < 0 || coord[0] >= maxX || coord[1] >= maxY) {
		throw new Error(`Coordinates (${coord[0]}, ${coord[1]}) are outside the bounds of display ${display.id} (${display.width}x${display.height}). `
			+ 'Coordinates must be within the most recent screenshot\'s reported image_width/image_height. '
			+ 'Take a new screenshot (get_screenshot) for this display and try again.');
	}
}

/**
 * Cap zoom output dimensions to the API limits (WS1.4): long edge ≤ 1568 and
 * total pixels ≤ 1.15 MP, preserving aspect ratio, never below 1x1. Never
 * throws; non-finite input collapses to 1x1.
 */
export function capZoomOutput(width: number, height: number): {width: number; height: number} {
	// Non-finite input collapses to 1x1. Either dimension being NaN/Infinity
	// yields no usable rectangle, so the whole output collapses (WS1.4: the
	// old code kept the finite dimension, e.g. NaNx10 → 1x10).
	if (!Number.isFinite(width) || !Number.isFinite(height)) {
		return {width: 1, height: 1};
	}

	const w = Math.max(1, Math.floor(width));
	const h = Math.max(1, Math.floor(height));

	let scale = 1;
	const longEdge = Math.max(w, h);
	if (longEdge > maxLongEdge) {
		scale = maxLongEdge / longEdge;
	}

	if (w * h * scale * scale > maxPixels) {
		scale = Math.sqrt(maxPixels / (w * h));
	}

	return {
		width: Math.max(1, Math.floor(w * scale)),
		height: Math.max(1, Math.floor(h * scale)),
	};
}

/**
 * Static, Per-Monitor-V2-aware monitor capture script (WS1.4).
 *
 * Contract (src/platform/win/ps.ts): fully STATIC script; the dynamic values
 * (x, y, width, height, outPath) travel base64(JSON) in the CU_ARGS env var,
 * never in the script text. Statements are separated by real newlines (the
 * runner passes them via -EncodedCommand). The process opts into
 * Per-Monitor-V2 awareness before CopyFromScreen so the capture is in
 * PHYSICAL pixels, matching the physical Screen.Bounds the display script
 * reports. Result is framed with the PS_JSON_BEGIN / PS_JSON_END sentinels
 * (injected as compile-time constants). The sentinel injection sites stay
 * visible in the script text as escaped `${...}` tokens in an inert comment,
 * which lets the unit test enforce they are the ONLY `${...}` tokens — i.e.
 * that no runtime value is ever interpolated into this script.
 */
export const CAPTURE_PS_SCRIPT = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'
$cuArgs = @()
if ($env:CU_ARGS) {
    $parsed = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($env:CU_ARGS)) | ConvertFrom-Json
    $cuArgs = @($parsed)
}
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class CuDpi {
    [DllImport("user32.dll")]
    public static extern bool SetProcessDPIAware();

    [DllImport("user32.dll")]
    public static extern bool SetProcessDpiAwarenessContext(IntPtr value);

    [DllImport("shcore.dll")]
    public static extern int SetProcessDpiAwareness(int value);
}
'@
# Per-Monitor-V2 first; fall back to per-monitor v1, then legacy awareness.
# Failures are non-fatal: on very old Windows the capture is DPI-virtualized,
# which matches the (equally virtualized) bounds the display script reports.
$dpiAwareSet = $false
try {
    $dpiAwareSet = [CuDpi]::SetProcessDpiAwarenessContext([IntPtr]::new(-4))
} catch {
    $dpiAwareSet = $false
}
if (-not $dpiAwareSet) {
    try {
        [void][CuDpi]::SetProcessDpiAwareness(2)
        $dpiAwareSet = $true
    } catch {
        $dpiAwareSet = $false
    }
}
if (-not $dpiAwareSet) {
    try {
        [void][CuDpi]::SetProcessDPIAware()
    } catch {
        # Best effort only; capture may be DPI-virtualized on legacy systems.
    }
}
Add-Type -AssemblyName System.Drawing
$x = [int]$cuArgs[0]
$y = [int]$cuArgs[1]
$w = [int]$cuArgs[2]
$h = [int]$cuArgs[3]
$outPath = [string]$cuArgs[4]
$bmp = New-Object System.Drawing.Bitmap($w, $h)
$g = [System.Drawing.Graphics]::FromImage($bmp)
try {
    $g.CopyFromScreen($x, $y, 0, 0, [System.Drawing.Size]::new($w, $h))
} finally {
    $g.Dispose()
}
$bmp.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()
# JSON result framed with the compile-time sentinel constants. The escaped
# spellings below are inert comment text documenting exactly which tokens
# get interpolated (the unit test enforces these are the only two):
#   \${PS_JSON_BEGIN} = '${PS_JSON_BEGIN}'
#   \${PS_JSON_END} = '${PS_JSON_END}'
Write-Output '${PS_JSON_BEGIN}'
Write-Output (ConvertTo-Json -InputObject @{ ok = $true } -Depth 3 -Compress)
Write-Output '${PS_JSON_END}'
`;
