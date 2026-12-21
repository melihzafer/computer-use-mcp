/**
 * Platform backend abstraction (M3.4).
 *
 * Plain data types only — this module MUST NOT import @nut-tree-fork/nut-js so
 * it can be used from unit tests without loading native modules.
 */

/** A point in physical screen coordinates. */
export type PlatformPoint = {
	x: number;
	y: number;
};

/** One connected display. Coordinates are physical pixels; physical = logical × scale. */
export type DisplayInfo = {
	id: number;
	name: string;
	x: number;
	y: number;
	width: number;
	height: number;
	scale: number;
	primary: boolean;
};

/** Optional region to capture, in physical screen coordinates. */
export type CaptureRegion = {
	x: number;
	y: number;
	width: number;
	height: number;
};

/** Options accepted by {@link PlatformBackend.capture}. */
export type CaptureOptions = {
	/** 0-based display id; defaults to the primary display. */
	displayId?: number;
	/** Region to crop, in physical screen coordinates. */
	region?: CaptureRegion;
};

/** Result of a screen capture. `data` is an opaque byte buffer owned by the backend. */
export type CaptureResult = {
	data: Buffer;
	width: number;
	height: number;
	origin: PlatformPoint;
	scale: number;
	displayId: number;
};

/** Mouse buttons understood by the pointer methods. */
export type MouseButton = 'left' | 'middle' | 'right';

/** Directions understood by {@link PlatformBackend.scroll}. */
export type ScrollDirection = 'up' | 'down' | 'left' | 'right';

/** Default button when a pointer method is called without one. */
export const DEFAULT_MOUSE_BUTTON: MouseButton = 'left';

/** All valid scroll directions (useful for validation in callers). */
export const SCROLL_DIRECTIONS: readonly ScrollDirection[] = ['up', 'down', 'left', 'right'];

/**
 * The minimal contract every platform backend must satisfy.
 * Window operations are optional: backends that cannot enumerate windows
 * simply omit them.
 */
export type PlatformBackend = {
	capture(options?: CaptureOptions): Promise<CaptureResult>;
	listDisplays(): Promise<DisplayInfo[]>;
	move(x: number, y: number): Promise<void>;
	click(button?: MouseButton): Promise<void>;
	down(button?: MouseButton): Promise<void>;
	up(button?: MouseButton): Promise<void>;
	scroll(direction: ScrollDirection, amount: number): Promise<void>;
	typeText(text: string): Promise<void>;
	pressKey(keys: string[]): Promise<void>;
	focusWindow?(title: string): Promise<void>;
	closeWindow?(title: string): Promise<void>;
	/** Minimize a window by title (backends with real window handles also accept an id). */
	minimizeWindow?(title: string): Promise<void>;
	/** Restore a minimized/maximized window by title (backends with real window handles also accept an id). */
	restoreWindow?(title: string): Promise<void>;
};

/**
 * Duck-type guard for {@link PlatformBackend}. Optional window methods are
 * accepted when absent, but rejected when present with a non-function value.
 */
export function isPlatformBackend(value: unknown): value is PlatformBackend {
	if (typeof value !== 'object' || value === null) {
		return false;
	}

	const candidate = value as Record<string, unknown>;
	const requiredMethods = [
		'capture',
		'listDisplays',
		'move',
		'click',
		'down',
		'up',
		'scroll',
		'typeText',
		'pressKey',
	] as const;
	for (const method of requiredMethods) {
		if (typeof candidate[method] !== 'function') {
			return false;
		}
	}

	for (const method of ['focusWindow', 'closeWindow', 'minimizeWindow', 'restoreWindow'] as const) {
		const optional = candidate[method];
		if (optional !== undefined && typeof optional !== 'function') {
			return false;
		}
	}

	return true;
}
