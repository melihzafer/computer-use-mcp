/**
 * Pure helpers for the computer tool.
 * This file MUST NOT import @nut-tree-fork/nut-js so it stays unit-testable
 * without loading native modules.
 */

const maxLongEdge = 1568;
const maxPixels = 1.15 * 1024 * 1024; // 1.15 megapixels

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
