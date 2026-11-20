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
import {execFileSync, execSync} from 'node:child_process';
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
import {
	assertActionAllowed, auditLog, assertActiveAppAllowed, getAllowedApps,
} from '../utils/guard.js';
import {
	getSizeToApiScale, parseScrollText, clampDuration, normalizeScrollAmount, clampRegion, parseDpiScale,
} from './computer.helpers.js';
import {parseDisplaysJson, pickDisplay} from './displays.helpers.js';

// ─── nut-js global config ─────────────────────────────────────────────────────
mouse.config.autoDelayMs = 100;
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

function xdotoolType(text: string): void {
	execFileSync('xdotool', [
		'type',
		'--clearmodifiers',
		'--delay',
		String(keyboard.config.autoDelayMs),
		'--',
		text,
	], {
		env: {...process.env, DISPLAY: process.env.DISPLAY || ':1'},
	});
}

// ─── Screen grab helpers ──────────────────────────────────────────────────────

/**
 * Grab the full primary screen, falling back to screencapture CLI on macOS 26+.
 */
async function grabScreen(): Promise<ReturnType<typeof imageToJimp>> {
	try {
		return imageToJimp(await screen.grab());
	} catch {
		if (process.platform === 'win32') {
			try {
				const ps = `
Add-Type -AssemblyName System.Windows.Forms
$p = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
write-output "$($p.X),$($p.Y),$($p.Width),$($p.Height)"
`;
				const bounds = execSync(`powershell -NonInteractive -Command "${ps.replace(/\\n/g, ' ')}"`, {timeout: 10_000}).toString().trim().split(',');
				const x = parseInt(bounds[0] || '0', 10);
				const y = parseInt(bounds[1] || '0', 10);
				const width = parseInt(bounds[2] || '1920', 10);
				const height = parseInt(bounds[3] || '1080', 10);
				return await grabMonitorWin32(x, y, width, height);
			} catch (winErr) {
				const errMsg = winErr instanceof Error ? winErr.message : String(winErr);
				throw new Error(`Failed to capture screen using nut-js and PowerShell fallback: ${errMsg}`);
			}
		}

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
}

/**
 * On win32, capture a specific monitor region using System.Drawing.
 * Coordinates (x, y, w, h) are in physical screen pixels.
 */
async function grabMonitorWin32(x: number, y: number, w: number, h: number): Promise<ReturnType<typeof imageToJimp>> {
	const tmpPath = join(tmpdir(), `computer-use-mcp-mon-${Date.now()}.png`).replace(/\\/g, '\\\\');
	const ps = `
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms
$bmp = New-Object System.Drawing.Bitmap(${w}, ${h})
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen(${x}, ${y}, 0, 0, [System.Drawing.Size]::new(${w}, ${h}))
$g.Dispose()
$bmp.Save('${tmpPath}')
$bmp.Dispose()
`;
	execSync(`powershell -NonInteractive -Command "${ps.replace(/\n/g, ' ')}"`, {timeout: 10_000});
	const buffer = readFileSync(tmpPath.replace(/\\\\/g, '\\'));
	try {
		unlinkSync(tmpPath.replace(/\\\\/g, '\\'));
	} catch {/* ignore */}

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

type DisplayInfo = {
	id: number;
	name: string;
	x: number;
	y: number;
	width: number;
	height: number;
	primary: boolean;
	is_primary: boolean;
};

/**
 * Fetch display list from the OS.
 * On win32, uses PowerShell AllScreens (physical pixels).
 * Other platforms return a single synthetic display from nut-js screen dimensions.
 */
async function fetchDisplays(): Promise<DisplayInfo[]> {
	if (process.platform === 'win32') {
		const ps = `
Add-Type -AssemblyName System.Windows.Forms
$screens = [System.Windows.Forms.Screen]::AllScreens
$arr = @()
foreach ($s in $screens) {
  $arr += [PSCustomObject]@{
    DeviceName = $s.DeviceName
    X = $s.Bounds.X
    Y = $s.Bounds.Y
    Width = $s.Bounds.Width
    Height = $s.Bounds.Height
    Primary = $s.Primary
  }
}
$arr | ConvertTo-Json -Depth 2
`;
		try {
			const raw = execSync(`powershell -NonInteractive -Command "${ps.replace(/\n/g, ' ')}"`, {timeout: 10_000}).toString();
			return parseDisplaysJson(raw);
		} catch {
			// Powershell başarısız olursa nut-js ile tek ekran döndür
		}
	}

	const w = await screen.width();
	const h = await screen.height();
	return [{
		id: 0, name: 'Display 0', x: 0, y: 0, width: w, height: h, primary: true, is_primary: true,
	}];
}

// ─── Main executor ────────────────────────────────────────────────────────────

export async function executeComputerAction(args: ComputerActionArgs): Promise<CallToolResult> {
	const {action, coordinate, text, duration, start_coordinate, region, display} = args;

	// 1. Global action allowlist / read-only guard
	assertActionAllowed('computer', action);

	// 2. Per-app allowlist gate (input actions only, zero-overhead when feature is off)
	if (!READ_ONLY_ACTIONS.has(action) && getAllowedApps().length > 0) {
		let activeTitle: string | null = null;
		try {
			const win = await getActiveWindow();
			activeTitle = await win.getTitle();
		} catch {/* null on failure — assertActiveAppAllowed handles null */}

		assertActiveAppAllowed('computer', action, activeTitle);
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
			// Model coordinates are relative to the per-display screenshot, which was
			// captured at the monitor's PHYSICAL resolution (displayInfo.width/height
			// and displayInfo.x/y come from Win32 Screen.Bounds — physical pixels).
			// nut-js mouse positioning works in LOGICAL pixels, so on a DPI-scaled
			// monitor we must divide physical coords by the scale factor. We cannot
			// reliably detect per-monitor DPI here, so we honour an explicit
			// COMPUTER_USE_DPI_SCALE override (default 1 = 100%, the common case).
			const dpiScale = parseDpiScale(process.env.COMPUTER_USE_DPI_SCALE);
			const apiScaleFactor = getSizeToApiScale(displayInfo.width, displayInfo.height);
			const physicalInMonitorX = coord[0] / apiScaleFactor;
			const physicalInMonitorY = coord[1] / apiScaleFactor;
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

			if (displayInfo && process.platform === 'win32' && !displayInfo.is_primary) {
				// Birincil olmayan monitör — win32 System.Drawing ile yakalanır
				// (nut-js grabScreen yalnızca birincil monitörü yakalar)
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
			const scale = await getApiToLogicalScale();
			// Eğer belirli bir monitör varsa, imleci o monitöre göre ofsetle
			const originX = displayInfo ? displayInfo.x : 0;
			const originY = displayInfo ? displayInfo.y : 0;
			const cursorInImageX = Math.floor((cursorPos.x - originX) / scale);
			const cursorInImageY = Math.floor((cursorPos.y - originY) / scale);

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
			const optimizedBuffer = await sharp(pngBuffer)
				.png({quality: 80, compressionLevel: 9})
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

			if (displayInfo && process.platform === 'win32' && !displayInfo.is_primary) {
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

			const zoomLongEdge = Math.max(rw, rh);
			const maxLongEdge = 1568;
			const upscaleFactor = zoomLongEdge < maxLongEdge ? maxLongEdge / zoomLongEdge : 1;
			const zoomedW = Math.round(rw * upscaleFactor);
			const zoomedH = Math.round(rh * upscaleFactor);
			cropped.resize(zoomedW, zoomedH);

			const pngBuffer = await cropped.getBufferAsync('image/png');
			const optimizedBuffer = await sharp(pngBuffer)
				.png({quality: 85, compressionLevel: 9})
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
