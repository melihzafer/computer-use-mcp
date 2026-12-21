/**
 * Pure coordinate helpers for the window tool (M3.6).
 * NO @nut-tree-fork/nut-js imports — fully unit-testable without native modules.
 *
 * All conversions flow through a core/screenspace Frame: nut-js window
 * regions live in the LOGICAL desktop grid, the model's coordinates in the
 * screenshot (API image) grid, and the frame is the one linear map between
 * them. The v1 inline `× apiScale` / `÷ apiScale` arithmetic that used to
 * live in window.ts is gone — rounding happens once, at these boundaries,
 * exactly like v1 so the reported values are identical.
 */
import {desktopToImage, imageToDesktop, type Frame} from '../core/screenspace.js';
import {desktopSizeToImage, imageSizeToDesktop} from './screenspace.helpers.js';
import {toolError} from '../core/errors.js';
import {SidecarError, type SidecarClient} from '../platform/win/sidecarClient.js';

/** nut-js window region in logical (desktop) pixels. */
export type WindowRegion = {
	left: number;
	top: number;
	width: number;
	height: number;
};

/** Window rect in screenshot (API image) pixels — the list_windows output shape. */
export type WindowImageRect = {
	x: number;
	y: number;
	width: number;
	height: number;
};

/**
 * list_windows bölge eşlemesi: masaüstü (nut-js) bölgesi → görüntü pikseli.
 * v1 ile birebir aynı değerler: Math.round(left × apiScale) artık
 * Math.round(desktopToImage(...)) — frame.scale = apiScale.
 */
export function windowRegionToImageRect(region: WindowRegion, frame: Frame): WindowImageRect {
	const topLeft = desktopToImage({x: region.left, y: region.top}, frame);
	const size = desktopSizeToImage({width: region.width, height: region.height}, frame);
	return {
		x: Math.round(topLeft.x),
		y: Math.round(topLeft.y),
		width: Math.round(size.width),
		height: Math.round(size.height),
	};
}

/**
 * manage_window move: görüntü pikseli [x, y] → masaüstü (nut-js) noktası.
 * v1 ile birebir aynı: Math.round(coordinate / apiScale).
 */
export function imagePointToDesktopPoint(coordinate: [number, number], frame: Frame): {x: number; y: number} {
	const desktop = imageToDesktop({x: coordinate[0], y: coordinate[1]}, frame);
	return {x: Math.round(desktop.x), y: Math.round(desktop.y)};
}

/**
 * manage_window resize: görüntü piksel boyutu → masaüstü (nut-js) boyutu.
 * v1 ile birebir aynı: Math.round(size / apiScale).
 */
export function imageSizeToDesktopSize(size: [number, number], frame: Frame): {width: number; height: number} {
	const desktop = imageSizeToDesktop({width: size[0], height: size[1]}, frame);
	return {width: Math.round(desktop.width), height: Math.round(desktop.height)};
}

/** The sidecar surface minimize/restore needs (structural, so tests inject a fake). */
export type WindowShowSidecar = Pick<SidecarClient, 'listWindows' | 'minimizeWindow' | 'restoreWindow'>;

/**
 * manage_window minimize/restore on Windows: libnut's minimize()/restore()
 * throw "Method not implemented", so the sidecar's ShowWindow
 * (SW_MINIMIZE / SW_RESTORE) does the work. The tool already resolved the
 * target to ONE title; this maps it onto the unique hwnd of the sidecar's
 * window list (an ambiguous exact title is refused, WS1.4 style).
 *
 * Returns `'unavailable'` when the sidecar cannot take the request (not in
 * its list, or a transport/platform failure) so the caller falls back to
 * the libnut path; an answer from the sidecar itself (`kind: 'remote'`,
 * e.g. WINDOW_NOT_FOUND) is rethrown, never masked by that fallback.
 */
export async function showWindowViaSidecar(
	client: WindowShowSidecar,
	action: 'minimize' | 'restore',
	title: string,
): Promise<'done' | 'unavailable'> {
	try {
		const needle = title.toLowerCase();
		const matches = (await client.listWindows()).filter((window) => window.title.toLowerCase() === needle);
		if (matches.length === 0) {
			return 'unavailable';
		}

		if (matches.length > 1) {
			// eslint-disable-next-line @typescript-eslint/only-throw-error
			throw toolError('AMBIGUOUS', `Found ${matches.length} windows with the exact title '${title}'. `
				+ 'Titles are not unique; close or move the duplicates (e.g. with the computer tool), then retry.');
		}

		const {id} = matches[0]!;
		await (action === 'minimize' ? client.minimizeWindow(id) : client.restoreWindow(id));
		return 'done';
	} catch (error) {
		if (error instanceof SidecarError && error.kind !== 'remote') {
			return 'unavailable';
		}

		throw error;
	}
}
