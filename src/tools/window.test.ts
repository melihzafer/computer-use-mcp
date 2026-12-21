import {readFileSync} from 'node:fs';
import {describe, it, expect} from 'vitest';
import {logicalScreenshotFrame} from './screenspace.helpers.js';
import {getSizeToApiScale} from './computer.helpers.js';
import {
	windowRegionToImageRect,
	imagePointToDesktopPoint,
	imageSizeToDesktopSize,
	showWindowViaSidecar,
	type WindowShowSidecar,
} from './window.helpers.js';
import {SidecarError} from '../platform/win/sidecarClient.js';

/** A logical screenshot frame at an explicit apiScale (deterministic geometry). */
function frameAt(apiScale: number) {
	return logicalScreenshotFrame({
		logicalWidth: 1920, logicalHeight: 1080, apiScale, capturedAt: 0,
	});
}

// ─── windowRegionToImageRect (list_windows) ────────────────────────────────────

describe('windowRegionToImageRect', () => {
	it('is the identity on a 1:1 frame', () => {
		const frame = frameAt(1);
		expect(windowRegionToImageRect({
			left: 100, top: 200, width: 800, height: 600,
		}, frame))
			.toEqual({
				x: 100, y: 200, width: 800, height: 600,
			});
	});

	it('scales a region by the frame scale (apiScale)', () => {
		const frame = frameAt(0.5);
		expect(windowRegionToImageRect({
			left: 100, top: 200, width: 801, height: 601,
		}, frame))
			.toEqual({
				x: 50, y: 100, width: 401, height: 301,
			});
	});

	it('rounds each field independently, exactly like the v1 × apiScale arithmetic', () => {
		for (const apiScale of [1, 0.9, 1568 / 1920, 0.5, 1568 / 3840]) {
			const frame = frameAt(apiScale);
			for (const region of [
				{
					left: 0, top: 0, width: 1920, height: 1080,
				},
				{
					left: 61, top: 23, width: 377, height: 241,
				},
				{
					left: 1919, top: 1079, width: 13, height: 29,
				},
			]) {
				const rect = windowRegionToImageRect(region, frame);
				expect(rect.x).toBe(Math.round(region.left * apiScale));
				expect(rect.y).toBe(Math.round(region.top * apiScale));
				expect(rect.width).toBe(Math.round(region.width * apiScale));
				expect(rect.height).toBe(Math.round(region.height * apiScale));
			}
		}
	});

	it('maps windows on a negative-origin secondary display via frame.origin', () => {
		// nut-js reports window regions in the logical desktop grid; a window
		// fully on a secondary left of the primary has negative left/top.
		const frame = logicalScreenshotFrame({
			logicalWidth: 1920, logicalHeight: 1080, originX: -1920, originY: -1080, apiScale: 1, capturedAt: 0,
		});
		expect(windowRegionToImageRect({
			left: -1920, top: -1080, width: 800, height: 600,
		}, frame))
			.toEqual({
				x: 0, y: 0, width: 800, height: 600,
			});
		expect(windowRegionToImageRect({
			left: -1820, top: -1030, width: 100, height: 50,
		}, frame))
			.toEqual({
				x: 100, y: 50, width: 100, height: 50,
			});
	});

	it('uses the default screenshot-budget scale when the caller passes none', () => {
		// window.ts builds its frame without an explicit apiScale — the
		// geometry must be the scale the executor's screenshot would carry.
		const frame = logicalScreenshotFrame({logicalWidth: 3840, logicalHeight: 2160, capturedAt: 0});
		const apiScale = getSizeToApiScale(3840, 2160);
		expect(frame.scale).toBe(apiScale);
		const rect = windowRegionToImageRect({
			left: 100, top: 200, width: 800, height: 600,
		}, frame);
		expect(rect.x).toBe(Math.round(100 * apiScale));
		expect(rect.y).toBe(Math.round(200 * apiScale));
		expect(rect.width).toBe(Math.round(800 * apiScale));
		expect(rect.height).toBe(Math.round(600 * apiScale));
	});
});

// ─── imagePointToDesktopPoint (manage_window move) ────────────────────────────

describe('imagePointToDesktopPoint', () => {
	it('is the identity on a 1:1 frame', () => {
		const frame = frameAt(1);
		expect(imagePointToDesktopPoint([100, 200], frame)).toEqual({x: 100, y: 200});
	});

	it('divides by the frame scale (image → logical desktop)', () => {
		const frame = frameAt(0.5);
		expect(imagePointToDesktopPoint([50, 100], frame)).toEqual({x: 100, y: 200});
	});

	it('rounds once, exactly like the v1 ÷ apiScale arithmetic', () => {
		for (const apiScale of [1, 0.9, 1568 / 1920, 0.5]) {
			const frame = frameAt(apiScale);
			for (const coordinate of [[0, 0], [61, 23], [1567, 823], [13, 29]] as [number, number][]) {
				const point = imagePointToDesktopPoint(coordinate, frame);
				expect(point.x).toBe(Math.round(coordinate[0] / apiScale));
				expect(point.y).toBe(Math.round(coordinate[1] / apiScale));
			}
		}
	});
});

// ─── imageSizeToDesktopSize (manage_window resize) ────────────────────────────

describe('imageSizeToDesktopSize', () => {
	it('is the identity on a 1:1 frame', () => {
		const frame = frameAt(1);
		expect(imageSizeToDesktopSize([800, 600], frame)).toEqual({width: 800, height: 600});
	});

	it('divides by the frame scale (image → logical desktop)', () => {
		const frame = frameAt(0.5);
		expect(imageSizeToDesktopSize([400, 300], frame)).toEqual({width: 800, height: 600});
	});

	it('rounds once, exactly like the v1 ÷ apiScale arithmetic', () => {
		for (const apiScale of [1, 0.9, 1568 / 1920, 0.5]) {
			const frame = frameAt(apiScale);
			for (const size of [[0, 0], [377, 241], [1567, 823]] as [number, number][]) {
				const desktop = imageSizeToDesktopSize(size, frame);
				expect(desktop.width).toBe(Math.round(size[0] / apiScale));
				expect(desktop.height).toBe(Math.round(size[1] / apiScale));
			}
		}
	});
});

// ─── Round trips: within 1 image px at every consumer scale ───────────────────

describe('window tool round trips stay within 1 image px', () => {
	it('move (image → desktop) then list (desktop → image) returns within 1 px', () => {
		for (const apiScale of [1, 0.9, 1568 / 1920, 1568 / 3840, 0.5]) {
			const frame = frameAt(apiScale);
			for (let q = 0; q <= 1567; q += 13) {
				// The model picks an image point; manage_window moves to the
				// rounded desktop point; list_windows reports it back.
				const desktop = imagePointToDesktopPoint([q, 1567 - q], frame);
				const back = windowRegionToImageRect(
					{
						left: desktop.x, top: desktop.y, width: 8, height: 8,
					},
					frame,
				);
				expect(Math.abs(back.x - q)).toBeLessThanOrEqual(1);
				expect(Math.abs(back.y - (1567 - q))).toBeLessThanOrEqual(1);
			}
		}
	});

	it('resize (image → desktop) then list (desktop → image) returns within 1 px', () => {
		for (const apiScale of [1, 0.9, 1568 / 1920, 1568 / 3840, 0.5]) {
			const frame = frameAt(apiScale);
			for (let w = 1; w <= 1200; w += 37) {
				const desktop = imageSizeToDesktopSize([w, 1200 - w], frame);
				const back = windowRegionToImageRect(
					{
						left: 0, top: 0, width: desktop.width, height: desktop.height,
					},
					frame,
				);
				expect(Math.abs(back.width - w)).toBeLessThanOrEqual(1);
				expect(Math.abs(back.height - (1200 - w))).toBeLessThanOrEqual(1);
			}
		}
	});
});

// ─── window.ts wiring (M3.6 source contract) ───────────────────────────────────

describe('window.ts frame wiring (M3.6)', () => {
	const source = readFileSync(new URL('./window.ts', import.meta.url), 'utf8');

	it('builds its screenshot frame via logicalScreenshotFrame (no hand-rolled scale)', () => {
		expect(source).toContain('logicalScreenshotFrame(');
		expect(source).toContain('from \'./screenspace.helpers.js\'');
	});

	it('does every conversion through window.helpers (single conversion authority)', () => {
		expect(source).toContain('from \'./window.helpers.js\'');
		expect(source).toContain('windowRegionToImageRect(');
		expect(source).toContain('imagePointToDesktopPoint(');
		expect(source).toContain('imageSizeToDesktopSize(');
	});
});

// ─── minimize / restore via the sidecar (ShowWindow) ───────────────────────────

/** Fake sidecar: a fixed window list plus recorded ShowWindow calls. */
function fakeShowSidecar(windows: {id: number; title: string}[], failures: {list?: Error; minimize?: Error} = {}) {
	const calls: string[] = [];
	const client: WindowShowSidecar = {
		async listWindows() {
			if (failures.list !== undefined) {
				throw failures.list;
			}

			return windows;
		},
		async minimizeWindow(id: number) {
			if (failures.minimize !== undefined) {
				throw failures.minimize;
			}

			calls.push(`minimize:${id}`);
		},
		async restoreWindow(id: number) {
			calls.push(`restore:${id}`);
		},
	};
	return {client, calls};
}

describe('showWindowViaSidecar', () => {
	it('minimizes / restores the window whose title matches case-insensitively', async () => {
		const {client, calls} = fakeShowSidecar([{id: 7, title: 'Untitled - Notepad'}, {id: 8, title: 'Terminal'}]);
		expect(await showWindowViaSidecar(client, 'minimize', 'untitled - notepad')).toBe('done');
		expect(await showWindowViaSidecar(client, 'restore', 'Terminal')).toBe('done');
		expect(calls).toEqual(['minimize:7', 'restore:8']);
	});

	it('refuses an ambiguous exact title instead of guessing a window', async () => {
		const {client, calls} = fakeShowSidecar([{id: 7, title: 'Doc'}, {id: 8, title: 'doc'}]);
		await expect(showWindowViaSidecar(client, 'minimize', 'Doc')).rejects.toThrow(/2 windows/u);
		expect(calls).toEqual([]);
	});

	it('reports "unavailable" (libnut fallback) when the title is not in the sidecar list or the sidecar is down', async () => {
		const missing = fakeShowSidecar([{id: 8, title: 'Terminal'}]);
		expect(await showWindowViaSidecar(missing.client, 'minimize', 'Notepad')).toBe('unavailable');
		const down = fakeShowSidecar([], {list: new SidecarError('spawn', 'BACKEND_UNAVAILABLE', 'no sidecar binary')});
		expect(await showWindowViaSidecar(down.client, 'restore', 'Notepad')).toBe('unavailable');
		const unsupported = fakeShowSidecar([], {list: new SidecarError('platform', 'PLATFORM_UNSUPPORTED', 'not windows')});
		expect(await showWindowViaSidecar(unsupported.client, 'restore', 'Notepad')).toBe('unavailable');
	});

	it('rethrows a real sidecar answer (e.g. WINDOW_NOT_FOUND) instead of masking it with the libnut fallback', async () => {
		const {client} = fakeShowSidecar([{id: 7, title: 'Notepad'}], {minimize: new SidecarError('remote', 'WINDOW_NOT_FOUND', 'invalid hwnd 7')});
		await expect(showWindowViaSidecar(client, 'minimize', 'Notepad')).rejects.toThrow(/invalid hwnd 7/u);
	});
});

describe('window.ts minimize/restore wiring', () => {
	const source = readFileSync(new URL('./window.ts', import.meta.url), 'utf8');

	it('uses the sidecar ShowWindow path on win32 and keeps libnut as the fallback', () => {
		expect(source).toContain('showWindowViaSidecar(');
		expect(source).toContain('win.minimize()');
		expect(source).toContain('win.restore()');
	});
});
