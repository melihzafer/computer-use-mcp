/**
 * Reusable executor for all `computer` tool actions.
 * computer.ts, computer_batch, and macros all call executeComputerAction().
 */
import {
	mouse,
	keyboard,
	Point,
	screen,
	Button,
	imageToJimp,
	straightTo,
	getActiveWindow,
} from '@nut-tree-fork/nut-js';
import {execFileSync} from 'node:child_process';
import {readFileSync, unlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout} from 'node:timers/promises';
import Jimp from 'jimp';
import sharp from 'sharp';
import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import {z} from 'zod';
import {toKeys} from '../xdotoolStringToKeys.js';
import {jsonResult} from '../utils/response.js';
import {runPowerShellJson} from '../platform/win/ps.js';
import {
	assertActionAllowed, auditLog, assertActiveAppAllowed, hasAppAllowlist,
} from '../utils/guard.js';
import {getForegroundProcessExe} from '../utils/foreground.js';
import {
	getSizeToApiScale, parseScrollText, clampDuration, normalizeScrollAmount, clampRegion, resolveDpiScale,
	assertCoordInDisplayBounds, capZoomOutput, PNG_ENCODE_OPTIONS, CAPTURE_PS_SCRIPT, API_MAX_LONG_EDGE,
} from './computer.helpers.js';
import {listWindowsDisplays, pickDisplay} from './displays.helpers.js';
import type {DisplayInfo} from './displays.helpers.js';

// ─── nut-js global config ─────────────────────────────────────────────────────
mouse.config.autoDelayMs = 20;
mouse.config.mouseSpeed = 1000;
keyboard.config.autoDelayMs = 10;

// ─── Action enum (single source of truth) ────────────────────────────────────
export const ActionEnum = z.enum([
	'key',
	'type',
	'mouse_move',
	'left_click',
	'left_click_drag',
	'right_click',
	'middle_click',
	'double_click',
	'triple_click',
	'scroll',
	'hold_key',
	'left_mouse_down',
	'left_mouse_up',
	'wait',
	'zoom',
	'get_screenshot',
	'get_cursor_position',
]);

export type ComputerAction = z.infer<typeof ActionEnum>;

export type ComputerActionArgs = {
	action: ComputerAction;
	coordinate?: [number, number];
	text?: string;
	duration?: number;
	start_coordinate?: [number, number];
	region?: [number, number, number, number];
	display?: number;
};

// ─── Read-only actions (no per-app allowlist check needed) ───────────────────
const READ_ONLY_ACTIONS = new Set<ComputerAction>([
	'get_screenshot',
	'get_cursor_position',
	'zoom',
	'wait',
]);

// ─── xdotool helpers ──────────────────────────────────────────────────────────
let xdotoolAvailable: boolean | undefined;
function hasXdotool(): boolean {
	if (xdotoolAvailable === undefined) {
		try {
			execFileSync('which', ['xdotool'], {stdio: 'ignore'});
			xdotoolAvailable = true;
		} catch {
			xdotoolAvailable = false;
		}
	}

	return xdotoolAvailable;
}

/**
 * Environment for xdotool calls. xdotool needs a DISPLAY; the ':1' default is a
 * container-era convenience that must only apply on Linux (WS1.4) — on other
 * platforms the environment is passed through untouched.
 */
function xdotoolEnv(): NodeJS.ProcessEnv {
	if (process.platform === 'linux' && !process.env.DISPLAY) {
		return {...process.env, DISPLAY: ':1'};
	}

	return process.env;
}

function xdotoolType(text: string): void {
	execFileSync('xdotool', [
		'type',
		'--clearmodifiers',
		'--delay',
		String(keyboard.config.autoDelayMs),
		'--',
		text,
	], {
		env: xdotoolEnv(),
	});
}

// ─── Screen grab helpers ──────────────────────────────────────────────────────

/**
 * Grab the full primary screen.
 * win32: nut-js first; on failure, the Per-Monitor-V2-aware PowerShell
 * fallback captures the primary monitor's physical bounds.
 * darwin: nut-js first, then the `screencapture` CLI.
 * linux: nut-js only — there is no `screencapture` here (WS1.4: the old code
 * fell through to the macOS CLI on Linux and died with ENOENT).
 */
async function grabScreen(): Promise<ReturnType<typeof imageToJimp>> {
	try {
		return imageToJimp(await screen.grab());
	} catch (err) {
		const errMsg = err instanceof Error ? err.message : String(err);

		if (process.platform === 'win32') {
			try {
				const displays = await listWindowsDisplays();
				const primary = displays.find((d) => d.primary) ?? displays[0];
				if (!primary) {
					throw new Error('Windows did not report any displays.');
				}

				return await grabMonitorWin32(primary.x, primary.y, primary.width, primary.height);
			} catch (winErr) {
				const winErrMsg = winErr instanceof Error ? winErr.message : String(winErr);
				throw new Error(`Failed to capture screen using nut-js and PowerShell fallback. nut-js: ${errMsg}; PowerShell: ${winErrMsg}`);
			}
		}

		if (process.platform === 'darwin') {
			// Fallback: use screencapture CLI (macOS only)
			const tmpPath = join(tmpdir(), `computer-use-mcp-${Date.now()}.png`);
			try {
				execFileSync('screencapture', ['-x', tmpPath]);
				const buffer = readFileSync(tmpPath);
				return (await Jimp.read(buffer)) as unknown as ReturnType<typeof imageToJimp>;
			} finally {
				try {
					unlinkSync(tmpPath);
				} catch {/* ignore cleanup errors */}
			}
		}

		if (process.platform === 'linux') {
			throw new Error(`Screen capture failed on Linux: ${errMsg}. `
				+ 'Ensure a graphical session is available (DISPLAY set, X11 or XWayland running) so nut-js can grab the screen.');
		}

		throw new Error(`Screen capture failed on ${process.platform}: ${errMsg}`);
	}
}

/**
 * On win32, capture a specific monitor region using System.Drawing via the
 * safe PowerShell runner (WS1.4). Coordinates (x, y, w, h) are in PHYSICAL
 * screen pixels; the static Per-Monitor-V2-aware script (CAPTURE_PS_SCRIPT)
 * receives them as JSON in the CU_ARGS env var, never in the script text.
 */
async function grabMonitorWin32(x: number, y: number, w: number, h: number): Promise<ReturnType<typeof imageToJimp>> {
	if (!Number.isInteger(x) || !Number.isInteger(y) || !Number.isInteger(w) || !Number.isInteger(h) || w <= 0 || h <= 0) {
		throw new Error(`Invalid monitor bounds for capture: x=${x}, y=${y}, width=${w}, height=${h}`);
	}

	const tmpPath = join(tmpdir(), `computer-use-mcp-mon-${Date.now()}-${process.pid}.png`);
	await runPowerShellJson(CAPTURE_PS_SCRIPT, [x, y, w, h, tmpPath], {timeout: 15_000});

	let buffer: Buffer;
	try {
		buffer = readFileSync(tmpPath);
	} finally {
		try {
			unlinkSync(tmpPath);
		} catch {/* ignore cleanup errors */}
	}

	return (await Jimp.read(buffer)) as unknown as ReturnType<typeof imageToJimp>;
}

// ─── Coordinate scaling helpers ───────────────────────────────────────────────

/**
 * Scale factor from API image coords to logical (nut-js) coords on the primary display.
 */
async function getApiToLogicalScale(): Promise<number> {
	const logicalWidth = await screen.width();
	const logicalHeight = await screen.height();
	const apiScaleFactor = getSizeToApiScale(logicalWidth, logicalHeight);
	return 1 / apiScaleFactor;
}

// ─── Display list helper ──────────────────────────────────────────────────────

/**
 * Fetch the display list for the `display` parameter.
 * win32: the Per-Monitor-V2-aware static script (physical pixels + per-monitor
 * scale) via listWindowsDisplays(); a failure THROWS rather than silently
 * pretending the machine has a single nut-js display (WS1.4) — clicking a
 * synthetic display's bounds would target the wrong monitor.
 * Other platforms return a single synthetic display from nut-js dimensions.
 */
async function fetchDisplays(): Promise<DisplayInfo[]> {
	if (process.platform === 'win32') {
		const displays = await listWindowsDisplays();
		if (displays.length === 0) {
			throw new Error('Windows did not report any displays. Retry, or omit the display parameter to use the primary screen.');
		}

		return displays;
	}

	const w = await screen.width();
	const h = await screen.height();
	return [{
		id: 0, name: 'Display 0', x: 0, y: 0, width: w, height: h, primary: true, is_primary: true, scale: 1,
	}];
}

// ─── Main executor ────────────────────────────────────────────────────────────

export async function executeComputerAction(args: ComputerActionArgs): Promise<CallToolResult> {
	const {action, coordinate, text, duration, start_coordinate, region, display} = args;

	// 1. Global action allowlist / read-only guard
	assertActionAllowed('computer', action);

	// 2. Per-app allowlist gate (input actions only, zero-overhead when feature is off)
	if (!READ_ONLY_ACTIONS.has(action) && hasAppAllowlist()) {
		let activeTitle: string | null = null;
		try {
			const win = await getActiveWindow();
			activeTitle = await win.getTitle();
		} catch {/* null on failure — assertActiveAppAllowed handles null */}

		// M1 F1: resolve the REAL foreground executable so `exe:`/bare entries
		// match the process identity, not a spoofable window title. Unknown
		// exe → guard fails closed for exe-based entries. The outer
		// hasAppAllowlist() gate above guarantees the feature is ON here.
		const exe = await getForegroundProcessExe();
		assertActiveAppAllowed('computer', action, activeTitle, exe);
	}

	// ─── Resolve display info when display param is set ───────────────────────
	let displayInfo: DisplayInfo | undefined;
	if (display !== undefined) {
		const displays = await fetchDisplays();
		displayInfo = pickDisplay(displays, display);
	}

	// ─── Coordinate scaling ───────────────────────────────────────────────────
	// Translates API image-space coordinates to absolute nut-js (logical) coords.
	const scaleCoord = async (coord: [number, number]): Promise<[number, number]> => {
		if (displayInfo) {
			// Bounds check in the display's coordinate space (lenient: the
			// display scaled to at most a 1920-long-edge space — wider than the
			// actual API image, so stale/differently-scaled captures of the SAME
			// monitor are tolerated; coordinates beyond it belong to a
			// different display).
			// WS1.4: previously out-of-range coordinates silently became clicks on
			// the wrong monitor instead of an actionable error.
			assertCoordInDisplayBounds(coord, displayInfo);

			// Model coordinates are relative to the per-display screenshot, which was
			// captured at the monitor's PHYSICAL resolution (displayInfo.width/height
			// and displayInfo.x/y come from the PMv2-aware Screen.Bounds — physical
			// pixels). nut-js mouse positioning works in LOGICAL pixels, so on a
			// DPI-scaled monitor we must divide physical coords by the scale factor.
			// WS1.4: the display script now reports each monitor's own DPI scale; an
			// explicit COMPUTER_USE_DPI_SCALE override still wins.
			const dpiScale = resolveDpiScale(process.env.COMPUTER_USE_DPI_SCALE, displayInfo.scale);
			const apiScaleFactor = getSizeToApiScale(displayInfo.width, displayInfo.height);
			// Clamp into the monitor: a coordinate from the lenient band beyond
			// the actual screenshot edge would otherwise map past the monitor's
			// physical edge and click a NEIGHBOURING monitor — the exact bug
			// WS1.4 fixes.
			const physicalInMonitorX = Math.max(0, Math.min(coord[0] / apiScaleFactor, displayInfo.width - 1));
			const physicalInMonitorY = Math.max(0, Math.min(coord[1] / apiScaleFactor, displayInfo.height - 1));
			// Absolute physical position on the virtual desktop, then physical→logical.
			const absX = Math.round((physicalInMonitorX + displayInfo.x) / dpiScale);
			const absY = Math.round((physicalInMonitorY + displayInfo.y) / dpiScale);
			return [absX, absY];
		}

		// Primary display path (unchanged from original)
		const scale = await getApiToLogicalScale();
		const scaled: [number, number] = [
			Math.round(coord[0] * scale),
			Math.round(coord[1] * scale),
		];
		const [x, y] = scaled;
		const [width, height] = [await screen.width(), await screen.height()];
		if (x < 0 || x >= width || y < 0 || y >= height) {
			throw new Error(`Coordinates (${coord[0]}, ${coord[1]}) are outside the display bounds of ${Math.round(width / scale)}x${Math.round(height / scale)}. `
				+ 'Coordinates must be within the most recent screenshot\'s reported image_width/image_height. '
				+ 'Take a new screenshot (get_screenshot) and try again.');
		}

		return scaled;
	};

	let scaledCoordinate: [number, number] | undefined;
	if (coordinate) {
		scaledCoordinate = await scaleCoord(coordinate);
	}

	// ─── Action switch ────────────────────────────────────────────────────────
	switch (action) {
		case 'key': {
			if (!text) {
				throw new Error('text is required for key. Provide a key name like "Return", "ctrl+s", or "alt+tab".');
			}

			const keys = toKeys(text);
			try {
				await keyboard.pressKey(...keys);
			} finally {
				await keyboard.releaseKey(...keys);
			}

			auditLog({tool: 'computer', action, outcome: 'allowed'});
			return jsonResult({ok: true});
		}

		case 'type': {
			if (!text) {
				throw new Error('text is required for type. Provide the string to type. For long text prefer clipboard_write + ctrl+v instead.');
			}

			if (process.platform === 'linux' && hasXdotool()) {
				xdotoolType(text);
			} else {
				await keyboard.type(text);
			}

			auditLog({tool: 'computer', action, outcome: 'allowed'});
			return jsonResult({ok: true});
		}

		case 'get_cursor_position': {
			const pos = await mouse.getPosition();
			const scale = await getApiToLogicalScale();
			auditLog({tool: 'computer', action, outcome: 'allowed'});
			return jsonResult({
				x: Math.round(pos.x / scale),
				y: Math.round(pos.y / scale),
			});
		}

		case 'mouse_move': {
			if (!scaledCoordinate) {
				throw new Error('coordinate is required for mouse_move. Provide [x, y] within the image dimensions shown in the last screenshot.');
			}

			await mouse.setPosition(new Point(scaledCoordinate[0], scaledCoordinate[1]));
			auditLog({tool: 'computer', action, outcome: 'allowed'});
			return jsonResult({ok: true});
		}

		case 'left_click': {
			if (scaledCoordinate) {
				await mouse.setPosition(new Point(scaledCoordinate[0], scaledCoordinate[1]));
			}

			if (text) {
				const modifiers = toKeys(text);
				await keyboard.pressKey(...modifiers);
				try {
					await mouse.leftClick();
				} finally {
					await keyboard.releaseKey(...modifiers);
				}
			} else {
				await mouse.leftClick();
			}

			auditLog({tool: 'computer', action, outcome: 'allowed'});
			return jsonResult({ok: true});
		}

		case 'left_click_drag': {
			if (!scaledCoordinate) {
				throw new Error('coordinate is required for left_click_drag. Provide the drag target [x, y].');
			}

			if (start_coordinate) {
				const scaledStart = await scaleCoord(start_coordinate);
				await mouse.setPosition(new Point(scaledStart[0], scaledStart[1]));
			}

			try {
				await mouse.drag(straightTo(new Point(scaledCoordinate[0], scaledCoordinate[1])));
			} catch (error) {
				try {
					await mouse.releaseButton(Button.LEFT);
				} catch {/* ignore */}

				throw error;
			}

			auditLog({tool: 'computer', action, outcome: 'allowed'});
			return jsonResult({ok: true});
		}

		case 'right_click': {
			if (scaledCoordinate) {
				await mouse.setPosition(new Point(scaledCoordinate[0], scaledCoordinate[1]));
			}

			if (text) {
				const modifiers = toKeys(text);
				await keyboard.pressKey(...modifiers);
				try {
					await mouse.rightClick();
				} finally {
					await keyboard.releaseKey(...modifiers);
				}
			} else {
				await mouse.rightClick();
			}

			auditLog({tool: 'computer', action, outcome: 'allowed'});
			return jsonResult({ok: true});
		}

		case 'middle_click': {
			if (scaledCoordinate) {
				await mouse.setPosition(new Point(scaledCoordinate[0], scaledCoordinate[1]));
			}

			if (text) {
				const modifiers = toKeys(text);
				await keyboard.pressKey(...modifiers);
				try {
					await mouse.click(Button.MIDDLE);
				} finally {
					await keyboard.releaseKey(...modifiers);
				}
			} else {
				await mouse.click(Button.MIDDLE);
			}

			auditLog({tool: 'computer', action, outcome: 'allowed'});
			return jsonResult({ok: true});
		}

		case 'double_click': {
			if (scaledCoordinate) {
				await mouse.setPosition(new Point(scaledCoordinate[0], scaledCoordinate[1]));
			}

			if (text) {
				const modifiers = toKeys(text);
				await keyboard.pressKey(...modifiers);
				try {
					await mouse.doubleClick(Button.LEFT);
				} finally {
					await keyboard.releaseKey(...modifiers);
				}
			} else {
				await mouse.doubleClick(Button.LEFT);
			}

			auditLog({tool: 'computer', action, outcome: 'allowed'});
			return jsonResult({ok: true});
		}

		case 'triple_click': {
			if (scaledCoordinate) {
				await mouse.setPosition(new Point(scaledCoordinate[0], scaledCoordinate[1]));
			}

			if (text) {
				const modifiers = toKeys(text);
				await keyboard.pressKey(...modifiers);
				try {
					await mouse.leftClick();
					await mouse.leftClick();
					await mouse.leftClick();
				} finally {
					await keyboard.releaseKey(...modifiers);
				}
			} else {
				await mouse.leftClick();
				await mouse.leftClick();
				await mouse.leftClick();
			}

			auditLog({tool: 'computer', action, outcome: 'allowed'});
			return jsonResult({ok: true});
		}

		case 'hold_key': {
			if (!text) {
				throw new Error('text is required for hold_key. Provide a key combo to hold, e.g. "shift", "ctrl+shift".');
			}

			const holdDuration = clampDuration(duration, 1);
			const keys = toKeys(text);
			await keyboard.pressKey(...keys);
			try {
				await setTimeout(holdDuration * 1000);
			} finally {
				await keyboard.releaseKey(...keys);
			}

			auditLog({tool: 'computer', action, outcome: 'allowed'});
			return jsonResult({ok: true});
		}

		case 'left_mouse_down': {
			if (scaledCoordinate) {
				await mouse.setPosition(new Point(scaledCoordinate[0], scaledCoordinate[1]));
			}

			await mouse.pressButton(Button.LEFT);
			auditLog({tool: 'computer', action, outcome: 'allowed'});
			return jsonResult({ok: true});
		}

		case 'left_mouse_up': {
			if (scaledCoordinate) {
				await mouse.setPosition(new Point(scaledCoordinate[0], scaledCoordinate[1]));
			}

			await mouse.releaseButton(Button.LEFT);
			auditLog({tool: 'computer', action, outcome: 'allowed'});
			return jsonResult({ok: true});
		}

		case 'wait': {
			const waitDuration = clampDuration(duration, 1);
			await setTimeout(waitDuration * 1000);
			auditLog({tool: 'computer', action, outcome: 'allowed'});
			return jsonResult({ok: true, waited_seconds: waitDuration});
		}

		case 'scroll': {
			if (!scaledCoordinate) {
				throw new Error('coordinate is required for scroll. Provide [x, y] of the element to scroll.');
			}

			if (!text) {
				throw new Error('text is required for scroll. Provide a direction like "down", "up:300", "left", or "right:500".');
			}

			const {direction, amount: rawAmount} = parseScrollText(text);
			const amount = normalizeScrollAmount(process.platform, rawAmount);

			await mouse.setPosition(new Point(scaledCoordinate[0], scaledCoordinate[1]));

			switch (direction) {
				case 'up':
					await mouse.scrollUp(amount);
					break;
				case 'down':
					await mouse.scrollDown(amount);
					break;
				case 'left':
					await mouse.scrollLeft(amount);
					break;
				case 'right':
					await mouse.scrollRight(amount);
					break;
			}

			auditLog({tool: 'computer', action, outcome: 'allowed'});
			return jsonResult({ok: true});
		}

		case 'get_screenshot': {
			const delay = clampDuration(duration, 1);
			await setTimeout(delay * 1000);

			let image: ReturnType<typeof imageToJimp>;

			if (displayInfo && process.platform === 'win32') {
				// Belirli bir monitör (birincil dahil) — PMv2 duyarlı win32
				// System.Drawing betiğiyle FİZİKSEL çözünürlükte yakalanır, böylece
				// görüntü boyutları scaleCoord'in kullandığı fiziksel Bounds ile
				// tutarlı kalır (nut-js grabScreen yalnızca birincil monitörü ve
				// DPI sanallaştırmasıyla mantıksal boyutu yakalar).
				image = await grabMonitorWin32(displayInfo.x, displayInfo.y, displayInfo.width, displayInfo.height);
			} else {
				image = await grabScreen();
			}

			// API limit için boyutu küçült
			const apiScaleFactor = getSizeToApiScale(image.getWidth(), image.getHeight());
			if (apiScaleFactor < 1) {
				image.resize(
					Math.floor(image.getWidth() * apiScaleFactor),
					Math.floor(image.getHeight() * apiScaleFactor),
				);
			}

			// Imleç konumunu API koordinat uzayına çevir
			const cursorPos = await mouse.getPosition();
			let cursorInImageX: number;
			let cursorInImageY: number;
			if (displayInfo) {
				// nut-js imleci MANTIKSAL pikselde bildirir; monitörün kendi DPI
				// ölçeğiyle fiziksele çevir, monitör kökenini düş, ardından API
				// ölçeğiyle görüntü uzayına küçült (WS1.4: eskiden monitör
				// kökeniyle birincil ekran ölçeği karıştırılıyordu).
				const dpiScale = resolveDpiScale(process.env.COMPUTER_USE_DPI_SCALE, displayInfo.scale);
				const monitorApiScale = getSizeToApiScale(displayInfo.width, displayInfo.height);
				cursorInImageX = Math.floor(((cursorPos.x * dpiScale) - displayInfo.x) / monitorApiScale);
				cursorInImageY = Math.floor(((cursorPos.y * dpiScale) - displayInfo.y) / monitorApiScale);
			} else {
				const scale = await getApiToLogicalScale();
				cursorInImageX = Math.floor(cursorPos.x / scale);
				cursorInImageY = Math.floor(cursorPos.y / scale);
			}

			// Kırmızı crosshair çiz
			const crosshairSize = 20;
			const crosshairColor = 0xFF0000FF;
			const imageWidth = image.getWidth();
			const imageHeight = image.getHeight();

			for (let x = Math.max(0, cursorInImageX - crosshairSize); x <= Math.min(imageWidth - 1, cursorInImageX + crosshairSize); x++) {
				if (cursorInImageY >= 0 && cursorInImageY < imageHeight) {
					image.setPixelColor(crosshairColor, x, cursorInImageY);
					if (cursorInImageY > 0) {
						image.setPixelColor(crosshairColor, x, cursorInImageY - 1);
					}

					if (cursorInImageY < imageHeight - 1) {
						image.setPixelColor(crosshairColor, x, cursorInImageY + 1);
					}
				}
			}

			for (let y = Math.max(0, cursorInImageY - crosshairSize); y <= Math.min(imageHeight - 1, cursorInImageY + crosshairSize); y++) {
				if (cursorInImageX >= 0 && cursorInImageX < imageWidth) {
					image.setPixelColor(crosshairColor, cursorInImageX, y);
					if (cursorInImageX > 0) {
						image.setPixelColor(crosshairColor, cursorInImageX - 1, y);
					}

					if (cursorInImageX < imageWidth - 1) {
						image.setPixelColor(crosshairColor, cursorInImageX + 1, y);
					}
				}
			}

			const pngBuffer = await image.getBufferAsync('image/png');
			// WS1.4: `quality` intentionally omitted — sharp only applies it to
			// palette PNGs, which would quantize the screenshot to 256 colours.
			const optimizedBuffer = await sharp(pngBuffer)
				.png(PNG_ENCODE_OPTIONS)
				.toBuffer();

			const base64Data = optimizedBuffer.toString('base64');

			const extraNote = displayInfo && !displayInfo.is_primary
				? ` Captured from display ${displayInfo.id} (${displayInfo.name}). Coordinates in this image are relative to this display's origin.`
				: '';

			auditLog({tool: 'computer', action, outcome: 'allowed'});
			return {
				content: [
					{
						type: 'text',
						text: JSON.stringify({
							image_width: imageWidth,
							image_height: imageHeight,
							...(extraNote ? {note: extraNote.trim()} : {}),
						}),
					},
					{
						type: 'image',
						data: base64Data,
						mimeType: 'image/png',
					},
				],
			};
		}

		case 'zoom': {
			if (!region) {
				throw new Error('region is required for zoom. Provide [x, y, width, height] in image coordinates from the last screenshot.');
			}

			let rawImage: ReturnType<typeof imageToJimp>;

			if (displayInfo && process.platform === 'win32') {
				// get_screenshot ile aynı yakalama yolu: monitörün FİZİKSEL
				// çözünürlüğü, böylece region matematiği görüntüyle tutarlı.
				rawImage = await grabMonitorWin32(displayInfo.x, displayInfo.y, displayInfo.width, displayInfo.height);
			} else {
				rawImage = await grabScreen();
			}

			const rawW = rawImage.getWidth();
			const rawH = rawImage.getHeight();
			const captureToApiScale = getSizeToApiScale(rawW, rawH);
			const apiW = Math.floor(rawW * captureToApiScale);
			const apiH = Math.floor(rawH * captureToApiScale);

			const captureScale = 1 / captureToApiScale;
			const rawRegion: [number, number, number, number] = [
				Math.round(region[0] * captureScale),
				Math.round(region[1] * captureScale),
				Math.round(region[2] * captureScale),
				Math.round(region[3] * captureScale),
			];

			const [rx, ry, rw, rh] = clampRegion(rawRegion, rawW, rawH);
			const cropped = rawImage.clone().crop(rx, ry, rw, rh);

			// Küçük bölümleri okunabilirliği artırmak için büyüt (uzun kenar
			// 1568 hedefine kadar), ardından API limitlerine göre küçült
			// (WS1.4: 1568x1568 gibi çıktılar 1.15MP bütçesini aşıyordu).
			const zoomLongEdge = Math.max(rw, rh);
			const upscaleFactor = zoomLongEdge < API_MAX_LONG_EDGE ? API_MAX_LONG_EDGE / zoomLongEdge : 1;
			const capped = capZoomOutput(Math.round(rw * upscaleFactor), Math.round(rh * upscaleFactor));
			const zoomedW = capped.width;
			const zoomedH = capped.height;
			cropped.resize(zoomedW, zoomedH);

			const pngBuffer = await cropped.getBufferAsync('image/png');
			// WS1.4: `quality` intentionally omitted — sharp only applies it to
			// palette PNGs, which would quantize the zoom to 256 colours.
			const optimizedBuffer = await sharp(pngBuffer)
				.png(PNG_ENCODE_OPTIONS)
				.toBuffer();

			auditLog({tool: 'computer', action, outcome: 'allowed'});
			return {
				content: [
					{
						type: 'text',
						text: JSON.stringify({
							zoomed_width: zoomedW,
							zoomed_height: zoomedH,
							original_region: {
								x: region[0], y: region[1], width: region[2], height: region[3],
							},
							api_image_size: {width: apiW, height: apiH},
						}),
					},
					{
						type: 'image',
						data: optimizedBuffer.toString('base64'),
						mimeType: 'image/png',
					},
				],
			};
		}
	}
}
