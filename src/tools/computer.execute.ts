/**
 * The computer executor (M3.5 / WS3.5).
 *
 * `executeComputerAction(args)` keeps its exact v1 signature and delegates to
 * the process-wide {@link ComputerExecutor}; computer.ts, batch.ts, forms.ts
 * and macros.ts keep calling it unchanged. The executor runs every action
 * through the locked M3.5 data flow:
 *
 *   guard (assertActionAllowed + the per-app allowlist: the foreground
 *     gate for input actions, the M4.4 window-at-point gate for
 *     coordinate-based input)
 *     → e-stop checkpoint (the process estop; a no-op until serve arms
 *       it — an engaged stop refuses the action as POLICY_DENIED)
 *     → InputLock.runExclusive for input actions
 *     → PlatformBackend (injectable; production wires the lazy nut
 *       augmentation below)
 *     → FrameStore (captures mint frames over the backend/physical grid)
 *     → encodeCapture (preset "max", ONE true-colour PNG, SVG crosshair).
 *
 * Frame convention: a capture's frame records the ENCODED image as `size`,
 * `scale = encodedWidth / displayPhysicalWidth`, the display origin,
 * `dpi = 96 × displayScale`, and a `layoutHash` from `frameFingerprint` over
 * logical extents + dpiScale. Click coordinates map image → desktop through
 * the frame (`imageToDesktop`), then desktop → the backend's input grid by
 * dividing by `dpi/96`, rounding once at the final input step — exactly the
 * v1 formulas, now derived from one stored frame instead of re-measured
 * scales.
 *
 * Native-module policy: NOTHING from @nut-tree-fork/nut-js or jimp is
 * imported at module load. The production backend (cursor position,
 * active-window title, key down/up, per-monitor PowerShell capture, Linux
 * xdotool typing, the darwin screencapture fallback) loads them lazily, so
 * unit tests import this file with only a fake backend and no native
 * modules. The v1 win32 per-monitor PS capture path (PNG → sharp raw →
 * encodeCapture) and the `COMPUTER_USE_LEGACY_CAPTURE=1` jimp path are both
 * kept below.
 */
import {execFileSync} from 'node:child_process';
import {readFileSync, unlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as defaultSleep} from 'node:timers/promises';
import sharp from 'sharp';
import type {Matrix4x4} from 'sharp';
import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import {z} from 'zod';
import {toolError} from '../core/errors.js';
import {computePresetSize, encodeCapture, isLegacyCaptureEnabled} from '../core/imagePipeline.js';
import {InputLock} from '../core/inputLock.js';
import {
	desktopToImage, imageToDesktop, isFrameValid, type Frame, type Point,
} from '../core/screenspace.js';
import {FrameStore} from '../core/session.js';
import {EstopError, getProcessEstop} from '../safety/estop.js';
import type {
	CaptureOptions, CaptureResult, DisplayInfo, MouseButton, PlatformPoint,
} from '../platform/backend.js';
import {runPowerShellJson} from '../platform/win/ps.js';
import {getForegroundProcessExe} from '../utils/foreground.js';
import {
	assertActionAllowed, assertActiveAppAllowed, assertPointAppAllowed, auditLog, hasAppAllowlist,
} from '../utils/guard.js';
import {jsonResult} from '../utils/response.js';
import {listWindowsDisplays, pickDisplay, type DisplayInfo as ToolsDisplayInfo} from './displays.helpers.js';
import {
	API_MAX_LONG_EDGE,
	CAPTURE_PS_SCRIPT,
	buildCrosshairOverlaySvg,
	clampDuration,
	clampRegion,
	capZoomOutput,
	cropRawBgra,
	DPI_LOGICAL_BASELINE,
	dpiFromScale,
	fingerprintDisplayLayout,
	getSizeToApiScale,
	hasActiveWindowTitle,
	hasCursorPosition,
	hasKeyHold,
	normalizeScrollAmount,
	parseKeyCombo,
	parseScrollText,
	PNG_ENCODE_OPTIONS,
	resolveDpiScale,
} from './computer.helpers.js';
import type {
	ActiveWindowTitleCapability,
	AugmentedPlatformBackend,
	CursorPositionCapability,
	KeyHoldCapability,
} from './computer.helpers.js';

// One-stop re-exports: consumers of the executor import the augmentation
// contract and its guards from here, next to the class that consumes them.
export type {
	AugmentedPlatformBackend, ActiveWindowTitleCapability, CursorPositionCapability, KeyHoldCapability,
} from './computer.helpers.js';
export {hasActiveWindowTitle, hasCursorPosition, hasKeyHold} from './computer.helpers.js';

// ─── M4.4: the window-at-point capability (LOCAL, sidecar-free) ───────────────

/**
 * The result of `windowAtPoint`: the top-level window under a point, or
 * `found:false` when the point hits no window at all (bare desktop,
 * off-screen) — never an error. Deliberately LOCAL and structural: it is
 * byte-compatible with the win32 sidecar's contract but imports nothing from
 * the sidecar client, so this executor half works against any backend (the
 * production nut augmentation, the win backend, test fakes) that can answer
 * the question.
 */
export type WindowAtPointResult =
	| {found: false}
	| {
		found: true;
		/** The top-level window's handle (the Win32 hwnd on Windows). */
		hwnd: number;
		/** The root window's title (possibly empty). */
		title: string;
		/** Owning process id. */
		pid: number;
		/** Full process image path when readable; null otherwise. */
		exe: string | null;
	};

/** Structural shape the window-at-point guard narrows to (M4.4). */
export type WindowAtPointCapability = {
	windowAtPoint(x: number, y: number): Promise<WindowAtPointResult>;
};

/**
 * Duck-type guard: can this backend resolve the top-level window under a
 * point? Mirrors the other capability guards — present with a non-function
 * value fails closed, and an absent capability makes the M4.4 point gate
 * deny (never silently allow) whenever an app allowlist is configured.
 */
export function hasWindowAtPoint(backend: unknown): backend is WindowAtPointCapability {
	return typeof backend === 'object'
		&& backend !== null
		&& typeof (backend as {windowAtPoint?: unknown}).windowAtPoint === 'function';
}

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
	// WS7.1: the v2 alias of get_screenshot — identical capture, but a 0s
	// default pre-capture delay (get_screenshot keeps v1's 1s default).
	// computer.ts normalizes the alias before dispatch, so the executor's
	// own arm mostly serves direct callers (batch steps, macros, tests).
	'screenshot',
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
	/**
	 * WS7.1 v2: pin the screenshot a coordinate/zoom region refers to —
	 * the frame_id a get_screenshot reported. Validated on EVERY action:
	 * unknown → INVALID_INPUT, layout-stale → STALE_REF (the frozen
	 * error-code union has no STALE_FRAME; a stale capture reference
	 * surfaces as STALE_REF), both with suggestedNext copy. Absent → the
	 * latest/synthesized reference frame (v1 behaviour).
	 */
	frame_id?: string;
};

/** Options accepted by {@link ComputerExecutor.execute}. */
export type ExecuteActionOptions = {
	/**
	 * Cancels a QUEUED input-lock acquisition (a batch being aborted); a
	 * signal that fires after acquisition is ignored so a started action
	 * always finishes and releases what it holds.
	 */
	signal?: AbortSignal | undefined;
};

/** Per-call injectables for {@link ComputerExecutor}. */
export type ComputerExecutorDeps = {
	/** Platform backend driving input and capture (the nut augmentation in production). */
	backend: AugmentedPlatformBackend;
	/** Frame store for minted frames; default: a fresh process-local store. */
	frameStore?: FrameStore | undefined;
	/** Input mutex serializing input actions; default: a fresh lock. */
	lock?: InputLock | undefined;
	/** Environment (legacy-capture flag); default: `process.env`. */
	env?: NodeJS.ProcessEnv | undefined;
	/** Platform id (scroll-unit normalisation, capture fallbacks); default: `process.platform`. */
	platform?: NodeJS.Platform | undefined;
	/** Millisecond clock for frame capture times; default: `Date.now`. */
	clock?: (() => number) | undefined;
	/** Injectable wait; default: `timers/promises` setTimeout. */
	sleep?: ((ms: number) => Promise<void>) | undefined;
	/**
	 * E-stop checkpoint (M6): consulted after the guard, before the lock.
	 * The process executor wires the process estop's checkpoint (a no-op
	 * until serve arms it); an {@link EstopError} it throws converts to a
	 * POLICY_DENIED {@link ToolError} at this action boundary. Tests
	 * inject their own to verify nothing runs past a stop.
	 */
	eStopCheckpoint?: (() => void | Promise<void>) | undefined;
};

// ─── Read-only actions (no per-app allowlist check needed) ───────────────────
const READ_ONLY_ACTIONS = new Set<ComputerAction>([
	'get_screenshot',
	'screenshot',
	'get_cursor_position',
	'zoom',
	'wait',
]);

/** A captured screenshot as the executor hands it to the model. */
type ScreenshotPayload = {
	png: Buffer;
	width: number;
	height: number;
};

/**
 * One coordinate mapped through a reference frame (M3.5 math, unchanged):
 * `desktop` is the point on the frame's DESKTOP grid — physical screen
 * pixels, the grid the M4.4 window-at-point lookup and the OS both see — and
 * `input` is the same point on the backend's logical input grid
 * (desktop ÷ dpi/96), rounded once at the final input step.
 */
type MappedImagePoint = {
	desktop: {x: number; y: number};
	input: PlatformPoint;
};

/** The v1 jimp surface the legacy capture path uses (structural, no jimp types). */
type LegacyImage = {
	getWidth(): number;
	getHeight(): number;
	resize(width: number, height: number): unknown;
	clone(): LegacyImage;
	crop(x: number, y: number, width: number, height: number): LegacyImage;
	setPixelColor(hex: number, x: number, y: number): unknown;
	getBufferAsync(mime: 'image/png'): Promise<Buffer>;
};

/** Static jimp facade: only `read` is used by the legacy capture path. */
type JimpStatic = {read(buffer: Buffer): Promise<LegacyImage>};

// ─── The executor ────────────────────────────────────────────────────────────

export class ComputerExecutor {
	private readonly backend: AugmentedPlatformBackend;
	private readonly frameStore: FrameStore;
	private readonly lock: InputLock;
	private readonly env: NodeJS.ProcessEnv;
	private readonly platform: NodeJS.Platform;
	private readonly clock: () => number;
	private readonly sleep: (ms: number) => Promise<void>;
	private readonly eStopCheckpoint: () => void | Promise<void>;
	/** The most recently minted capture frame — the grid clicks default to. */
	private lastFrame: Frame | undefined;
	/** Latest frame per display id, for display-parametrised coordinates. */
	private readonly framesByDisplay = new Map<string, Frame>();
	/** Cold-start frame over the primary's grid, used before any capture. */
	private syntheticFrame: Frame | undefined;
	/** Key combos currently held down (keyDown without a matching keyUp). */
	private readonly heldKeyCombos: string[][] = [];
	/** Mouse buttons currently held down (down without a matching up). */
	private readonly heldButtons = new Set<MouseButton>();

	constructor(deps: ComputerExecutorDeps) {
		this.backend = deps.backend;
		this.frameStore = deps.frameStore ?? new FrameStore();
		this.lock = deps.lock ?? new InputLock();
		this.env = deps.env ?? process.env;
		this.platform = deps.platform ?? process.platform;
		this.clock = deps.clock ?? Date.now;
		this.sleep = deps.sleep ?? defaultSleep;
		this.eStopCheckpoint = deps.eStopCheckpoint ?? (async () => {/* no-op checkpoint by default */});
	}

	/**
	 * Run one computer action through the M3.5 data flow. Returns the tool
	 * result; every failure throws an actionable error (the registration
	 * layer maps it to an MCP error result).
	 */
	async execute(args: ComputerActionArgs, options: ExecuteActionOptions = {}): Promise<CallToolResult> {
		const {action, coordinate, text, duration, start_coordinate, region, display, frame_id} = args;
		const {signal} = options;

		// 1. Global action allowlist / read-only guard
		assertActionAllowed('computer', action);

		// 2. E-stop checkpoint — the action boundary (M6): an engaged stop
		// refuses the call as a POLICY_DENIED ToolError. The message never
		// coaches file manipulation — resuming is the operator's job
		// (`estop resume`), not the model's.
		try {
			await this.eStopCheckpoint();
		} catch (err) {
			if (err instanceof EstopError) {
				auditLog({
					tool: 'computer',
					action,
					outcome: 'blocked',
					detail: `e-stop engaged by ${err.stop.source}`,
				});
				// eslint-disable-next-line @typescript-eslint/only-throw-error
				throw toolError('POLICY_DENIED', estopDeniedMessage(err));
			}

			throw err;
		}

		// 3. Per-app allowlist gate (input actions only, zero-overhead when off)
		if (!READ_ONLY_ACTIONS.has(action)) {
			await this.assertAppAllowlist(action);
		}

		// 4. WS7.1 frame pinning: a caller-supplied frame_id must resolve in
		// the frame store AND still match the current display layout — for
		// every action, so a junk or stale id fails fast even when the
		// action never maps a coordinate (type, key, wait). Unknown ids
		// throw INVALID_INPUT; a layout-stale one throws STALE_REF (the
		// frozen error-code union has no STALE_FRAME — a stale capture
		// reference surfaces as STALE_REF); both carry suggestedNext copy.
		const namedFrame = frame_id !== undefined ? await this.frameByIdOrFail(frame_id) : undefined;

		// 5. Action switch
		switch (action) {
			case 'key': {
				if (!text) {
					throw new Error('text is required for key. Provide a key name like "Return", "ctrl+s", or "alt+tab".');
				}

				const keys = parseKeyCombo(text);
				await this.runInput(async () => this.backend.pressKey(keys), signal);
				this.allowAction(action);
				return jsonResult({ok: true});
			}

			case 'type': {
				if (!text) {
					throw new Error('text is required for type. Provide the string to type. For long text prefer clipboard_write + ctrl+v instead.');
				}

				await this.runInput(async () => this.backend.typeText(text), signal);
				this.allowAction(action);
				return jsonResult({ok: true});
			}

			case 'get_cursor_position': {
				if (!hasCursorPosition(this.backend)) {
					throw new Error('The active input backend cannot report the cursor position.');
				}

				const frame = await this.referenceFrame(undefined, namedFrame);
				const position = await this.backend.getCursorPosition();
				// Cursor is in the backend's logical grid; scale to the frame's
				// desktop grid, then map desktop → image exactly like clicks.
				const displayScale = frame.dpi / DPI_LOGICAL_BASELINE;
				const image = desktopToImage({x: position.x * displayScale, y: position.y * displayScale}, frame);
				this.allowAction(action);
				return jsonResult({x: Math.round(image.x), y: Math.round(image.y)});
			}

			case 'mouse_move': {
				if (!coordinate) {
					throw new Error('coordinate is required for mouse_move. Provide [x, y] within the image dimensions shown in the last screenshot.');
				}

				const {input: target} = await this.mapImagePoint(coordinate, display, namedFrame);
				await this.runInput(async () => this.moveBackend(target), signal);
				this.allowAction(action);
				return jsonResult({ok: true});
			}

			case 'left_click':
				return this.clickAction('left', args, 1, signal, namedFrame);
			case 'right_click':
				return this.clickAction('right', args, 1, signal, namedFrame);
			case 'middle_click':
				return this.clickAction('middle', args, 1, signal, namedFrame);
			case 'double_click':
				return this.clickAction('left', args, 2, signal, namedFrame);
			case 'triple_click':
				return this.clickAction('left', args, 3, signal, namedFrame);

			case 'left_click_drag': {
				if (!coordinate) {
					throw new Error('coordinate is required for left_click_drag. Provide the drag target [x, y].');
				}

				const target = await this.mapImagePoint(coordinate, display, namedFrame);
				let start: MappedImagePoint | undefined;
				if (start_coordinate) {
					start = await this.mapImagePoint(start_coordinate, display, namedFrame);
				}

				// M4.4: BOTH ends of the drag must sit over an allowed window
				// (identical start/target points dedupe to one lookup).
				await this.assertPointsAllowed(action, start !== undefined ? [start.desktop, target.desktop] : [target.desktop]);

				await this.runInput(async () => {
					if (start !== undefined) {
						await this.moveBackend(start.input);
					}

					await this.backend.down('left');
					this.heldButtons.add('left');
					try {
						await this.moveBackend(target.input);
					} finally {
						await this.backend.up('left');
						this.heldButtons.delete('left');
					}
				}, signal);
				this.allowAction(action);
				return jsonResult({ok: true});
			}

			case 'scroll': {
				if (!coordinate) {
					throw new Error('coordinate is required for scroll. Provide [x, y] of the element to scroll.');
				}

				if (!text) {
					throw new Error('text is required for scroll. Provide a direction like "down", "up:300", "left", or "right:500".');
				}

				const {direction, amount: rawAmount} = parseScrollText(text);
				const amount = normalizeScrollAmount(this.platform, rawAmount);
				const target = await this.mapImagePoint(coordinate, display, namedFrame);
				await this.assertPointsAllowed(action, [target.desktop]);
				await this.runInput(async () => {
					await this.moveBackend(target.input);
					await this.backend.scroll(direction, amount);
				}, signal);
				this.allowAction(action);
				return jsonResult({ok: true});
			}

			case 'hold_key': {
				if (!text) {
					throw new Error('text is required for hold_key. Provide a key combo to hold, e.g. "shift", "ctrl+shift".');
				}

				if (!hasKeyHold(this.backend)) {
					throw new Error('The active input backend cannot hold keys, so hold_key is unavailable.');
				}

				const holdDuration = clampDuration(duration, 1);
				const keys = parseKeyCombo(text);
				await this.runInput(async () => {
					await this.holdKeys(keys);
					try {
						await this.sleep(holdDuration * 1000);
					} finally {
						await this.releaseKeys(keys);
					}
				}, signal);
				this.allowAction(action);
				return jsonResult({ok: true});
			}

			case 'left_mouse_down':
			case 'left_mouse_up': {
				let target: MappedImagePoint | undefined;
				if (coordinate) {
					target = await this.mapImagePoint(coordinate, display, namedFrame);
					await this.assertPointsAllowed(action, [target.desktop]);
				}

				const pressing = action === 'left_mouse_down';
				await this.runInput(async () => {
					if (target !== undefined) {
						await this.moveBackend(target.input);
					}

					if (pressing) {
						await this.backend.down('left');
						this.heldButtons.add('left');
					} else {
						await this.backend.up('left');
						this.heldButtons.delete('left');
					}
				}, signal);
				this.allowAction(action);
				return jsonResult({ok: true});
			}

			case 'wait': {
				const waitDuration = clampDuration(duration, 1);
				await this.sleep(waitDuration * 1000);
				this.allowAction(action);
				return jsonResult({ok: true, waited_seconds: waitDuration});
			}

			case 'screenshot':
			case 'get_screenshot': {
				// WS7.1: the 'screenshot' alias is get_screenshot with a 0s
				// default pre-capture delay; the v1 name keeps its 1s default
				// (clampDuration's fallback below). computer.ts normalizes
				// the alias before dispatch, so this mostly serves direct
				// executor callers (batch steps, macros, tests).
				const delay = clampDuration(duration, action === 'screenshot' ? 0 : 1);
				await this.sleep(delay * 1000);
				if (isLegacyCaptureEnabled(this.env)) {
					return this.legacyScreenshot(display);
				}

				const capture = await this.captureForDisplay(display);
				const {displays, layoutHash} = await this.displayLayout();
				const displayScale = resolveDpiScale(undefined, capture.scale);
				const target = computePresetSize(capture.width, capture.height, 'max');
				const frameScale = target.width / capture.width;

				// Cursor mapping uses the frame's captured size: the cursor is
				// reported in the backend's logical grid, so scale it onto the
				// capture grid (× displayScale), subtract the origin and scale
				// into encoded-image pixels — desktopToImage's exact map — then
				// clamp onto the image so an off-frame cursor still draws.
				let overlay: string | undefined;
				if (hasCursorPosition(this.backend)) {
					const cursor = await this.backend.getCursorPosition();
					const cursorX = clampNumber(((cursor.x * displayScale) - capture.origin.x) * frameScale, 0, target.width - 1);
					const cursorY = clampNumber(((cursor.y * displayScale) - capture.origin.y) * frameScale, 0, target.height - 1);
					overlay = buildCrosshairOverlaySvg(Math.round(cursorX), Math.round(cursorY), target.width, target.height);
				}

				const encoded = await encodeCapture(
					capture.data,
					{width: capture.width, height: capture.height},
					{preset: 'max', ...(overlay !== undefined ? {overlaySvg: overlay} : {})},
				);
				const frame = this.mintFrame(capture, encoded, layoutHash);
				const note = this.displayNote(displays, frame, display);
				this.allowAction(action);
				return this.screenshotResult({png: encoded.png, width: encoded.width, height: encoded.height}, frame, note);
			}

			case 'zoom': {
				if (!region) {
					throw new Error('region is required for zoom. Provide [x, y, width, height] in image coordinates from the last screenshot.');
				}

				if (isLegacyCaptureEnabled(this.env)) {
					return this.legacyZoom(display, region);
				}

				const frame = await this.referenceFrame(display, namedFrame);
				const capture = await this.captureForDisplay(parseDisplayId(frame.displayId));
				// The region is expressed in the reference frame's image grid;
				// the fresh capture may differ in resolution, so map
				// proportionally (v1 semantics: region × capture / api image).
				const regionScale = capture.width / frame.size.width;
				const rawRegion: [number, number, number, number] = [
					Math.round(region[0] * regionScale),
					Math.round(region[1] * regionScale),
					Math.round(region[2] * regionScale),
					Math.round(region[3] * regionScale),
				];
				const [cropX, cropY, cropWidth, cropHeight] = clampRegion(rawRegion, capture.width, capture.height);
				const cropped = cropRawBgra(capture.data, {width: capture.width, height: capture.height}, {
					x: cropX, y: cropY, width: cropWidth, height: cropHeight,
				});

				// Upscale small regions for readability (long edge up to the
				// 1568 budget), then cap to the API pixel budget.
				const zoomLongEdge = Math.max(cropWidth, cropHeight);
				const upscaleFactor = zoomLongEdge < API_MAX_LONG_EDGE ? API_MAX_LONG_EDGE / zoomLongEdge : 1;
				const capped = capZoomOutput(Math.round(cropWidth * upscaleFactor), Math.round(cropHeight * upscaleFactor));
				const encoded = await encodeCapture(
					cropped.data,
					{width: cropped.width, height: cropped.height},
					{resize: {width: capped.width, height: capped.height}},
				);
				this.allowAction(action);
				return {
					content: [
						{
							type: 'text',
							text: JSON.stringify({
								zoomed_width: encoded.width,
								zoomed_height: encoded.height,
								original_region: {
									x: region[0], y: region[1], width: region[2], height: region[3],
								},
								api_image_size: {width: frame.size.width, height: frame.size.height},
							}),
						},
						{type: 'image', data: encoded.png.toString('base64'), mimeType: 'image/png'},
					],
				};
			}
		}
	}

	/**
	 * Release everything this executor currently holds — key combos and
	 * mouse buttons — best-effort. Called by the batch on abort/error and
	 * safe to call any time: an already-clean executor does nothing.
	 */
	async releaseHeldInput(): Promise<void> {
		await this.runInput(async () => {
			const combos = [...this.heldKeyCombos];
			this.heldKeyCombos.length = 0;
			const buttons = [...this.heldButtons];
			this.heldButtons.clear();
			for (const combo of combos) {
				try {
					// eslint-disable-next-line no-await-in-loop
					await this.backend.keyUp?.(combo);
				} catch {
					// Best-effort release: never mask the original failure.
				}
			}

			for (const button of buttons) {
				try {
					// eslint-disable-next-line no-await-in-loop
					await this.backend.up(button);
				} catch {
					// Best-effort release: never mask the original failure.
				}
			}
		}, undefined);
	}

	// ─── Ref resolution (WS7.1) ──────────────────────────────────────────────

	/**
	 * Map one DESKTOP-grid point (a snapshot element's recorded center,
	 * physical pixels) onto the image grid of the screenshot that covers
	 * it — the executor half of ref resolution, consumed by computer.ts's
	 * `defaultResolveRef`.
	 *
	 * The most recent frame whose desktop coverage (origin … origin +
	 * size / scale) contains the point wins, so an element on display 1
	 * resolves through display 1's screenshot, not the latest capture;
	 * the returned display names that screenshot. When no remembered
	 * frame covers the point, the current reference frame maps it
	 * (display undefined — the executor's own default grid, v1 parity
	 * for clicks before any screenshot). A point no frame can
	 * represent — off-image through the reference frame too — throws
	 * INVALID_INPUT with a fresh-screenshot next step, never a silent
	 * clamp.
	 */
	async imagePointForDesktop(point: Point): Promise<{image: Point; display: number | undefined}> {
		const covering = [...this.framesByDisplay.values()]
			.filter((frame) => frameCoversDesktopPoint(frame, point))
			.sort((a, b) => b.capturedAt - a.capturedAt);
		const frame = covering[0];
		if (frame !== undefined) {
			return {image: desktopToImage(point, frame), display: parseDisplayId(frame.displayId)};
		}

		// No remembered frame covers the point: fall back to the current
		// reference frame (the latest capture, else the cold-start
		// synthetic over the primary) and require the map to stay
		// on-image — a point beyond it (an element on a never-captured
		// display, or off-screen entirely) has no screenshot to click
		// through, so fail with the fresh-screenshot contract instead of
		// clamping onto the wrong display.
		const reference = await this.referenceFrame(undefined);
		const image = desktopToImage(point, reference);
		if (image.x < 0 || image.y < 0 || image.x >= reference.size.width || image.y >= reference.size.height) {
			// eslint-disable-next-line @typescript-eslint/only-throw-error
			throw toolError(
				'INVALID_INPUT',
				`The desktop point (${Math.round(point.x)}, ${Math.round(point.y)}) does not lie within any screenshot taken in this session, so it cannot be mapped onto image coordinates.`,
				{
					hint: 'A ref resolves through the screenshot covering its element; a point on a display with no captured screenshot has no covering frame.',
					suggestedNext: 'Take a fresh screenshot covering the element (get_screenshot; pass display for a secondary monitor), then retry the action by ref.',
				},
			);
		}

		return {image, display: undefined};
	}

	// ─── Guards, checkpoints, audit ──────────────────────────────────────────

	private allowAction(action: ComputerAction): void {
		auditLog({tool: 'computer', action, outcome: 'allowed'});
	}

	/** Per-app allowlist gate — zero-overhead when the feature is off. */
	private async assertAppAllowlist(action: ComputerAction): Promise<void> {
		if (!hasAppAllowlist()) {
			return;
		}

		let activeTitle: string | null = null;
		if (hasActiveWindowTitle(this.backend)) {
			activeTitle = await this.backend.getActiveWindowTitle();
		}

		// The REAL foreground executable, so `exe:`/bare entries match the
		// process identity, not a spoofable window title (M1 F1). Unknown exe
		// fails closed for exe-based entries.
		const exe = await getForegroundProcessExe();
		assertActiveAppAllowed('computer', action, activeTitle, exe);
	}

	/**
	 * The M4.4 point gate: before any coordinate-based input is dispatched,
	 * resolve the top-level window under each DESKTOP-grid point and require
	 * it to be on the effective app allowlist. Fail closed on every unknown:
	 *
	 * - no allowlist configured → zero lookups (the common case stays free);
	 * - an allowlist without the windowAtPoint capability → POLICY_DENIED;
	 * - a lookup that throws, a `found:false` point, or a window with no
	 *   readable exe → POLICY_DENIED;
	 * - a found window → guard.assertPointAppAllowed decides on title/exe.
	 *
	 * Identical points (a drag whose start equals its target) dedupe to one
	 * lookup. Every denial is audit-logged and thrown as a POLICY_DENIED
	 * ToolError; the registration layer maps it to a compact error result.
	 */
	private async assertPointsAllowed(action: ComputerAction, points: readonly {x: number; y: number}[]): Promise<void> {
		if (!hasAppAllowlist()) {
			return;
		}

		if (!hasWindowAtPoint(this.backend)) {
			auditLog({
				tool: 'computer',
				action,
				outcome: 'blocked',
				detail: 'app allowlist active but the backend cannot resolve the window at a point',
			});
			// eslint-disable-next-line @typescript-eslint/only-throw-error
			throw toolError(
				'POLICY_DENIED',
				'Input is restricted to allowed applications on this server, and the active input backend cannot verify which window sits under the target point. '
				+ 'Do not retry this action; use a different approach or inform the user.',
			);
		}

		const pointBackend = this.backend;
		const seen = new Set<string>();
		for (const point of points) {
			const key = `${point.x},${point.y}`;
			if (seen.has(key)) {
				continue; // A drag whose start equals its target: one lookup is enough.
			}

			seen.add(key);
			let at: WindowAtPointResult;
			try {
				// eslint-disable-next-line no-await-in-loop
				at = await pointBackend.windowAtPoint(point.x, point.y);
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				auditLog({
					tool: 'computer',
					action,
					outcome: 'blocked',
					detail: `windowAtPoint failed at (${Math.round(point.x)}, ${Math.round(point.y)}): ${message}`,
				});
				// eslint-disable-next-line @typescript-eslint/only-throw-error
				throw toolError(
					'POLICY_DENIED',
					`The window under the target point (${Math.round(point.x)}, ${Math.round(point.y)}) could not be verified, so the input was blocked. `
					+ 'Take a fresh screenshot, pick coordinates over an allowed application, and retry there. Do not retry the same point.',
				);
			}

			if (!at.found) {
				auditLog({
					tool: 'computer',
					action,
					outcome: 'blocked',
					detail: `no window at point (${Math.round(point.x)}, ${Math.round(point.y)})`,
				});
				// eslint-disable-next-line @typescript-eslint/only-throw-error
				throw toolError(
					'POLICY_DENIED',
					`The target point (${Math.round(point.x)}, ${Math.round(point.y)}) does not sit over any window (bare desktop or off-screen), and input is restricted to allowed applications. `
					+ 'Take a fresh screenshot and pick coordinates over an allowed application. Do not retry the same point.',
				);
			}

			if (typeof at.exe !== 'string' || at.exe.trim() === '') {
				auditLog({
					tool: 'computer',
					action,
					outcome: 'blocked',
					detail: `window at point (${Math.round(point.x)}, ${Math.round(point.y)}) has no process identity`,
				});
				// eslint-disable-next-line @typescript-eslint/only-throw-error
				throw toolError(
					'POLICY_DENIED',
					`The window at the target point (${Math.round(point.x)}, ${Math.round(point.y)}) — "${at.title}" — has no readable process identity, so it cannot be verified against the allowlist. `
					+ 'Pick a point over an allowed application, or ask the user to extend the allowlist. Do not retry the same point.',
				);
			}

			assertPointAppAllowed('computer', action, at.title, at.exe);
		}
	}

	/**
	 * Serialize an input dispatch through the lock, queueing FIFO.
	 *
	 * Top-level dispatch only — every caller here (action bodies and
	 * `releaseHeldInput`) is entered from outside the lock, so NO reentrancy
	 * token is passed: a shared instance-level owner would let independent
	 * concurrent `execute()` calls match the current holder and barge through
	 * `InputLock.runExclusive`'s reentrant fast path instead of queueing.
	 */
	private async runInput<T>(task: () => T | Promise<T>, signal: AbortSignal | undefined): Promise<T> {
		return this.lock.runExclusive(task, signal !== undefined ? {signal} : {});
	}

	// ─── Coordinate mapping ──────────────────────────────────────────────────

	/**
	 * The frame the call's coordinates refer to: a WS7.1 pinned frame when
	 * one was validated ({@link ComputerExecutor.frameByIdOrFail}), else
	 * the latest frame for an explicit display (an actionable error when
	 * none exists — take that screenshot first), else the latest capture
	 * overall, else a synthesized frame over the primary's grid (v1
	 * parity: clicks before any screenshot).
	 */
	private async referenceFrame(display: number | undefined, namedFrame: Frame | undefined = undefined): Promise<Frame> {
		if (namedFrame !== undefined) {
			// WS7.1: a pinned frame_id wins over the display/latest paths;
			// the click's bounds check then runs against THAT screenshot.
			return namedFrame;
		}

		if (display !== undefined) {
			const frame = this.framesByDisplay.get(String(display));
			if (frame === undefined) {
				throw new Error(`No screenshot has been taken for display ${display} in this session yet, so coordinates for that display cannot be mapped. `
					+ `Take a get_screenshot with display=${display} first, then pass coordinates from that image.`);
			}

			return frame;
		}

		return this.lastFrame ?? this.synthesizeReferenceFrame();
	}

	/**
	 * Cold-start frame over the primary display's grid: v1's no-screenshot
	 * click math (coord ÷ apiScale in the logical grid) folded into one
	 * stored frame. Cached for the executor's lifetime — the first capture
	 * replaces it as the reference, and a layout change before any capture
	 * is not something the model can act on anyway.
	 */
	private async synthesizeReferenceFrame(): Promise<Frame> {
		if (this.syntheticFrame !== undefined) {
			return this.syntheticFrame;
		}

		const {displays, layoutHash} = await this.displayLayout();
		const primary = displays.find((item) => item.primary) ?? displays[0];
		if (primary === undefined) {
			throw new Error('No displays are currently available, so coordinates cannot be mapped. Retry, or take a screenshot once a display is connected.');
		}

		const displayScale = resolveDpiScale(undefined, primary.scale);
		const logicalWidth = primary.width / displayScale;
		const logicalHeight = primary.height / displayScale;
		const apiScale = getSizeToApiScale(logicalWidth, logicalHeight);
		this.syntheticFrame = this.frameStore.putFrame({
			displayId: String(primary.id),
			origin: {x: primary.x, y: primary.y},
			size: {width: Math.floor(logicalWidth * apiScale), height: Math.floor(logicalHeight * apiScale)},
			scale: apiScale,
			dpi: DPI_LOGICAL_BASELINE,
			layoutHash,
			capturedAt: this.clock(),
		});
		return this.syntheticFrame;
	}

	/**
	 * WS7.1: resolve a caller-supplied frame id. The id must exist in the
	 * frame store (INVALID_INPUT with a suggested next when it does not —
	 * ids are minted by get_screenshot, never invented) and its layout
	 * hash must still match the live display layout (STALE_REF with a
	 * suggested next after a display was plugged in, unplugged, moved or
	 * re-scaled — the frozen error-code union has no STALE_FRAME, and a
	 * stale capture reference is exactly a stale ref).
	 */
	private async frameByIdOrFail(frameId: string): Promise<Frame> {
		const frame = this.frameStore.getFrame(frameId);
		if (frame === undefined) {
			auditLog({
				tool: 'computer',
				action: 'frame_id',
				outcome: 'error',
				detail: `unknown frame_id ${frameId}`,
			});
			// eslint-disable-next-line @typescript-eslint/only-throw-error
			throw toolError(
				'INVALID_INPUT',
				`frame_id ${JSON.stringify(frameId)} does not match any screenshot taken in this session.`,
				{
					hint: 'Frame ids are minted by each get_screenshot and reported as frame_id in its result; they never survive a server restart.',
					suggestedNext: 'Take a fresh screenshot (get_screenshot) and use the frame_id it reports.',
				},
			);
		}

		const {layoutHash} = await this.displayLayout();
		if (!isFrameValid(frame, layoutHash)) {
			auditLog({
				tool: 'computer',
				action: 'frame_id',
				outcome: 'error',
				detail: `stale frame_id ${frameId}`,
			});
			// eslint-disable-next-line @typescript-eslint/only-throw-error
			throw toolError(
				'STALE_REF',
				`frame_id ${JSON.stringify(frameId)} is stale: the display layout changed since that screenshot was taken (a display was plugged in, unplugged, moved or re-scaled).`,
				{
					hint: 'Frames are invalidated whenever the display topology changes.',
					suggestedNext: 'Take a fresh screenshot (get_screenshot); its coordinates and frame_id are valid for the current layout.',
				},
			);
		}

		return frame;
	}

	/**
	 * One coordinate mapped through the reference frame (M3.5 math, unchanged):
	 * `desktop` is the point on the frame's DESKTOP grid — physical screen
	 * pixels, the grid the M4.4 window-at-point lookup and the OS both see —
	 * and `input` is the same point on the backend's logical input grid.
	 */
	private async mapImagePoint(coord: [number, number], display: number | undefined, namedFrame: Frame | undefined = undefined): Promise<MappedImagePoint> {
		const frame = await this.referenceFrame(display, namedFrame);
		if (coord[0] < 0 || coord[1] < 0 || coord[0] >= frame.size.width || coord[1] >= frame.size.height) {
			const where = namedFrame !== undefined
				? `the pinned screenshot (frame_id ${JSON.stringify(namedFrame.frameId)})`
				: display === undefined
					? 'the most recent screenshot'
					: `the most recent screenshot of display ${display}`;
			throw new Error(`Coordinates (${coord[0]}, ${coord[1]}) are outside the bounds of ${where} (image_width=${frame.size.width}, image_height=${frame.size.height}). `
				+ 'Coordinates must be within the reported image dimensions. Take a new screenshot (get_screenshot) and try again.');
		}

		const desktop = imageToDesktop({x: coord[0], y: coord[1]}, frame);
		const displayScale = frame.dpi / DPI_LOGICAL_BASELINE;
		return {desktop, input: {x: desktop.x / displayScale, y: desktop.y / displayScale}};
	}

	/** Move to a mapped point, rounding once at the input boundary. */
	private async moveBackend(point: PlatformPoint): Promise<void> {
		await this.backend.move(Math.round(point.x), Math.round(point.y));
	}

	// ─── Held keys and buttons ───────────────────────────────────────────────

	/** Press-and-track a combo; tracking only after the press succeeded. */
	private async holdKeys(keys: string[]): Promise<void> {
		await this.backend.keyDown?.(keys);
		this.heldKeyCombos.push(keys);
	}

	/** Release-and-untrack a combo (identity match); best-effort. */
	private async releaseKeys(keys: string[]): Promise<void> {
		const index = this.heldKeyCombos.indexOf(keys);
		if (index !== -1) {
			this.heldKeyCombos.splice(index, 1);
		}

		try {
			await this.backend.keyUp?.(keys);
		} catch {
			// Best-effort release: never mask the original failure.
		}
	}

	// ─── Click family ─────────────────────────────────────────────────────────

	/**
	 * One click-family action: optional move, then `clicks` clicks of the
	 * button, with an optional modifier combo held across the clicks (v1
	 * semantics: press, click, release in a finally).
	 */
	private async clickAction(button: MouseButton, args: ComputerActionArgs, clicks: number, signal: AbortSignal | undefined, namedFrame: Frame | undefined = undefined): Promise<CallToolResult> {
		const {action, coordinate, text, display} = args;
		let target: MappedImagePoint | undefined;
		if (coordinate) {
			target = await this.mapImagePoint(coordinate, display, namedFrame);
			// M4.4: the click must land over an allowed window, not just any
			// window the (already-passed) foreground gate saw.
			await this.assertPointsAllowed(action, [target.desktop]);
		}

		await this.runInput(async () => {
			if (target !== undefined) {
				await this.moveBackend(target.input);
			}

			if (text === undefined) {
				for (let click = 0; click < clicks; click++) {
					// eslint-disable-next-line no-await-in-loop
					await this.backend.click(button);
				}

				return;
			}

			const modifiers = parseKeyCombo(text);
			if (!hasKeyHold(this.backend)) {
				throw new Error(`The active input backend cannot hold the "${text}" modifier combo during a ${action}. Provide no text, or use a backend with key hold support.`);
			}

			await this.holdKeys(modifiers);
			try {
				for (let click = 0; click < clicks; click++) {
					// eslint-disable-next-line no-await-in-loop
					await this.backend.click(button);
				}
			} finally {
				await this.releaseKeys(modifiers);
			}
		}, signal);
		this.allowAction(action);
		return jsonResult({ok: true});
	}

	// ─── Capture, frames, results ────────────────────────────────────────────

	/** Capture a display (or the primary when no display is requested). */
	private async captureForDisplay(display: number | undefined): Promise<CaptureResult> {
		return display === undefined ? this.backend.capture() : this.backend.capture({displayId: display});
	}

	/** The display list plus its layout fingerprint, in one backend read. */
	private async displayLayout(): Promise<{displays: DisplayInfo[]; layoutHash: string}> {
		const displays = await this.backend.listDisplays();
		return {displays, layoutHash: fingerprintDisplayLayout(displays)};
	}

	/**
	 * Mint and remember the frame for one encoded capture (M3.5 convention):
	 * size = the ENCODED image, scale = encodedWidth / captureWidth (the
	 * capture grid is the display's physical grid), origin = display origin,
	 * dpi = 96 × the display scale the backend reported.
	 */
	private mintFrame(capture: CaptureResult, encoded: {width: number; height: number}, layoutHash: string): Frame {
		const displayScale = resolveDpiScale(undefined, capture.scale);
		const frame = this.frameStore.putFrame({
			displayId: String(capture.displayId),
			origin: {x: capture.origin.x, y: capture.origin.y},
			size: {width: encoded.width, height: encoded.height},
			scale: encoded.width / capture.width,
			dpi: dpiFromScale(displayScale),
			layoutHash,
			capturedAt: this.clock(),
		});
		this.lastFrame = frame;
		this.framesByDisplay.set(frame.displayId, frame);
		return frame;
	}

	/** v1 note copy for a non-primary display capture. */
	private displayNote(displays: readonly DisplayInfo[], frame: Frame, display: number | undefined): string {
		if (display === undefined) {
			return '';
		}

		const captured = displays.find((item) => String(item.id) === frame.displayId);
		if (captured === undefined || captured.primary) {
			return '';
		}

		return `Captured from display ${captured.id} (${captured.name}). Coordinates in this image are relative to this display's origin.`;
	}

	/** The get_screenshot result: metadata text plus the PNG, v1 shape. */
	private screenshotResult(payload: ScreenshotPayload, frame: Frame, note: string): CallToolResult {
		return {
			content: [
				{
					type: 'text',
					text: JSON.stringify({
						image_width: payload.width,
						image_height: payload.height,
						frame_id: frame.frameId,
						scale: frame.scale,
						...(note !== '' ? {note} : {}),
					}),
				},
				{type: 'image', data: payload.png.toString('base64'), mimeType: 'image/png'},
			],
		};
	}

	// ─── Legacy jimp capture path (COMPUTER_USE_LEGACY_CAPTURE=1) ────────────
	//
	// The v1 capture/encode mechanics, kept verbatim where possible: jimp
	// grabs, the v1 crosshair pixel drawing and the v1 cursor math. The only
	// deliberate change: the capture also mints a frame (same convention as
	// the encodeCapture path), so clicks after a legacy screenshot map
	// through the exact same frame store as everything else.

	private async legacyScreenshot(display: number | undefined): Promise<CallToolResult> {
		const nut = await loadNut();
		const jimp = await loadJimp();

		// v1 fetchDisplays: win32 → the PMv2-aware script; other platforms →
		// a single synthetic display from nut-js dimensions.
		let displayInfo: ToolsDisplayInfo | undefined;
		if (display !== undefined) {
			if (this.platform === 'win32') {
				displayInfo = pickDisplay(await listWindowsDisplays(), display);
			} else {
				const width = await nut.screen.width();
				const height = await nut.screen.height();
				displayInfo = pickDisplay([{
					id: 0, name: 'Display 0', x: 0, y: 0, width, height, primary: true, is_primary: true, scale: 1,
				}], display);
			}
		}

		let image: LegacyImage;
		if (displayInfo !== undefined && this.platform === 'win32') {
			// Capture the monitor's PHYSICAL bounds so the image stays consistent
			// with the display coordinates above (nut grabScreen only covers the
			// primary, DPI-virtualized).
			image = await this.legacyGrabMonitorWin32(jimp, displayInfo.x, displayInfo.y, displayInfo.width, displayInfo.height);
		} else {
			image = await this.legacyGrabScreen(nut, jimp);
		}

		const captureWidth = image.getWidth();
		const captureHeight = image.getHeight();

		// Shrink to the API budget (v1)
		const apiScaleFactor = getSizeToApiScale(captureWidth, captureHeight);
		if (apiScaleFactor < 1) {
			image.resize(
				Math.floor(captureWidth * apiScaleFactor),
				Math.floor(captureHeight * apiScaleFactor),
			);
		}

		// v1 cursor mapping into the API image
		const cursorPos = await nut.mouse.getPosition();
		let cursorInImageX: number;
		let cursorInImageY: number;
		if (displayInfo !== undefined) {
			const dpiScale = resolveDpiScale(this.env.COMPUTER_USE_DPI_SCALE, displayInfo.scale);
			const monitorApiScale = getSizeToApiScale(displayInfo.width, displayInfo.height);
			cursorInImageX = Math.floor(((cursorPos.x * dpiScale) - displayInfo.x) / monitorApiScale);
			cursorInImageY = Math.floor(((cursorPos.y * dpiScale) - displayInfo.y) / monitorApiScale);
		} else {
			// v1 primary branch: cursor ÷ (1/apiScale) = cursor × apiScale.
			const logicalWidth = await nut.screen.width();
			const logicalHeight = await nut.screen.height();
			const apiScaleFactor = getSizeToApiScale(logicalWidth, logicalHeight);
			cursorInImageX = Math.floor(cursorPos.x * apiScaleFactor);
			cursorInImageY = Math.floor(cursorPos.y * apiScaleFactor);
		}

		// v1 red crosshair, drawn as a 3px band around the cursor rows/columns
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
		// `quality` intentionally omitted — sharp only applies it to palette
		// PNGs, which would quantize the screenshot to 256 colours.
		const optimizedBuffer = await sharp(pngBuffer).png(PNG_ENCODE_OPTIONS).toBuffer();

		const {displays, layoutHash} = await this.displayLayout();
		const displayScale = displayInfo !== undefined && this.platform === 'win32'
			? resolveDpiScale(this.env.COMPUTER_USE_DPI_SCALE, displayInfo.scale)
			: 1;
		const frame = this.frameStore.putFrame({
			displayId: String(displayInfo?.id ?? 0),
			origin: {x: displayInfo?.x ?? 0, y: displayInfo?.y ?? 0},
			size: {width: imageWidth, height: imageHeight},
			scale: imageWidth / captureWidth,
			dpi: dpiFromScale(displayScale),
			layoutHash,
			capturedAt: this.clock(),
		});
		this.lastFrame = frame;
		this.framesByDisplay.set(frame.displayId, frame);
		const note = this.displayNote(displays, frame, display);
		this.allowAction('get_screenshot');
		return this.screenshotResult({png: optimizedBuffer, width: imageWidth, height: imageHeight}, frame, note);
	}

	/** The v1 zoom: crop the fresh capture, upscale, cap, encode. No frame. */
	private async legacyZoom(display: number | undefined, region: [number, number, number, number]): Promise<CallToolResult> {
		const nut = await loadNut();
		const jimp = await loadJimp();

		let displayInfo: ToolsDisplayInfo | undefined;
		if (display !== undefined) {
			if (this.platform === 'win32') {
				displayInfo = pickDisplay(await listWindowsDisplays(), display);
			} else {
				const width = await nut.screen.width();
				const height = await nut.screen.height();
				displayInfo = pickDisplay([{
					id: 0, name: 'Display 0', x: 0, y: 0, width, height, primary: true, is_primary: true, scale: 1,
				}], display);
			}
		}

		let rawImage: LegacyImage;
		if (displayInfo !== undefined && this.platform === 'win32') {
			// Same capture path as get_screenshot: the monitor's PHYSICAL
			// resolution, so the region math stays consistent with the image.
			rawImage = await this.legacyGrabMonitorWin32(jimp, displayInfo.x, displayInfo.y, displayInfo.width, displayInfo.height);
		} else {
			rawImage = await this.legacyGrabScreen(nut, jimp);
		}

		const rawWidth = rawImage.getWidth();
		const rawHeight = rawImage.getHeight();
		const captureToApiScale = getSizeToApiScale(rawWidth, rawHeight);
		const apiWidth = Math.floor(rawWidth * captureToApiScale);
		const apiHeight = Math.floor(rawHeight * captureToApiScale);

		const captureScale = 1 / captureToApiScale;
		const rawRegion: [number, number, number, number] = [
			Math.round(region[0] * captureScale),
			Math.round(region[1] * captureScale),
			Math.round(region[2] * captureScale),
			Math.round(region[3] * captureScale),
		];

		const [cropX, cropY, cropWidth, cropHeight] = clampRegion(rawRegion, rawWidth, rawHeight);
		const cropped = rawImage.clone().crop(cropX, cropY, cropWidth, cropHeight);

		// Upscale small regions for readability (up to a 1568 long edge), then
		// cap to the API limits (WS1.4: 1568x1568 outputs exceeded the budget).
		const zoomLongEdge = Math.max(cropWidth, cropHeight);
		const upscaleFactor = zoomLongEdge < API_MAX_LONG_EDGE ? API_MAX_LONG_EDGE / zoomLongEdge : 1;
		const capped = capZoomOutput(Math.round(cropWidth * upscaleFactor), Math.round(cropHeight * upscaleFactor));
		cropped.resize(capped.width, capped.height);

		const pngBuffer = await cropped.getBufferAsync('image/png');
		// `quality` intentionally omitted — sharp only applies it to palette
		// PNGs, which would quantize the zoom to 256 colours.
		const optimizedBuffer = await sharp(pngBuffer).png(PNG_ENCODE_OPTIONS).toBuffer();

		this.allowAction('zoom');
		return {
			content: [
				{
					type: 'text',
					text: JSON.stringify({
						zoomed_width: capped.width,
						zoomed_height: capped.height,
						original_region: {
							x: region[0], y: region[1], width: region[2], height: region[3],
						},
						api_image_size: {width: apiWidth, height: apiHeight},
					}),
				},
				{type: 'image', data: optimizedBuffer.toString('base64'), mimeType: 'image/png'},
			],
		};
	}

	/**
	 * v1 grabScreen: nut-js first; on failure the win32 PowerShell fallback
	 * captures the primary monitor's physical bounds, darwin falls back to
	 * the `screencapture` CLI, linux rethrows with the graphical-session hint.
	 */
	private async legacyGrabScreen(nut: NutModule, jimp: JimpStatic): Promise<LegacyImage> {
		try {
			return nut.imageToJimp(await nut.screen.grab()) as unknown as LegacyImage;
		} catch (err) {
			const errMsg = err instanceof Error ? err.message : String(err);

			if (this.platform === 'win32') {
				try {
					const displays = await listWindowsDisplays();
					const primary = displays.find((item) => item.primary) ?? displays[0];
					if (!primary) {
						throw new Error('Windows did not report any displays.');
					}

					return await this.legacyGrabMonitorWin32(jimp, primary.x, primary.y, primary.width, primary.height);
				} catch (winErr) {
					const winErrMsg = winErr instanceof Error ? winErr.message : String(winErr);
					throw new Error(`Failed to capture screen using nut-js and PowerShell fallback. nut-js: ${errMsg}; PowerShell: ${winErrMsg}`);
				}
			}

			if (this.platform === 'darwin') {
				// Fallback: use the screencapture CLI (macOS only)
				const tmpPath = join(tmpdir(), `computer-use-mcp-${Date.now()}.png`);
				try {
					execFileSync('screencapture', ['-x', tmpPath]);
					const buffer = readFileSync(tmpPath);
					return await jimp.read(buffer);
				} finally {
					try {
						unlinkSync(tmpPath);
					} catch {/* ignore cleanup errors */}
				}
			}

			if (this.platform === 'linux') {
				throw new Error(`Screen capture failed on Linux: ${errMsg}. `
					+ 'Ensure a graphical session is available (DISPLAY set, X11 or XWayland running) so nut-js can grab the screen.');
			}

			throw new Error(`Screen capture failed on ${this.platform}: ${errMsg}`);
		}
	}

	/**
	 * On win32, capture a specific monitor region using System.Drawing via the
	 * safe PowerShell runner (WS1.4). Coordinates are PHYSICAL screen pixels;
	 * the static Per-Monitor-V2-aware script (CAPTURE_PS_SCRIPT) receives them
	 * as JSON in the CU_ARGS env var, never in the script text.
	 */
	private async legacyGrabMonitorWin32(jimp: JimpStatic, x: number, y: number, width: number, height: number): Promise<LegacyImage> {
		if (!Number.isInteger(x) || !Number.isInteger(y) || !Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
			throw new Error(`Invalid monitor bounds for capture: x=${x}, y=${y}, width=${width}, height=${height}`);
		}

		const tmpPath = join(tmpdir(), `computer-use-mcp-mon-${Date.now()}-${process.pid}.png`);
		await runPowerShellJson(CAPTURE_PS_SCRIPT, [x, y, width, height, tmpPath], {timeout: 15_000});

		let buffer: Buffer;
		try {
			buffer = readFileSync(tmpPath);
		} finally {
			try {
				unlinkSync(tmpPath);
			} catch {/* ignore cleanup errors */}
		}

		return jimp.read(buffer);
	}
}

// ─── Small shared utilities ──────────────────────────────────────────────────

function clampNumber(value: number, min: number, max: number): number {
	return Math.min(Math.max(value, min), max);
}

/**
 * The POLICY_DENIED message for an engaged e-stop (M6): names the trigger,
 * tells the model not to retry, and points at the USER as the only one who
 * can resume — deliberately no stop-file coaching (deleting the stop file
 * does not resume anyway; renaming it is the operator's `estop resume`).
 */
function estopDeniedMessage(error: EstopError): string {
	const {stop} = error;
	const trigger = stop.detail === undefined ? stop.source : `${stop.source} (${stop.detail})`;
	return `E-stop engaged by ${trigger}: the operator halted this server, so this action was refused. `
		+ 'Do not retry; ask the user to resume the server when they are ready.';
}

/** Parse a frame's display id back into a capture displayId; undefined = primary. */
function parseDisplayId(displayId: string): number | undefined {
	const parsed = Number.parseInt(displayId, 10);
	return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * Does the frame's desktop coverage (origin … origin + size / scale, the
 * extent of the display it was captured from) contain the point? Half-open
 * on the far edge, exactly like the executor's own image bounds checks: the
 * edge itself maps one pixel past the image, so it is not representable.
 */
function frameCoversDesktopPoint(frame: Frame, point: Point): boolean {
	return point.x >= frame.origin.x
		&& point.y >= frame.origin.y
		&& point.x < frame.origin.x + (frame.size.width / frame.scale)
		&& point.y < frame.origin.y + (frame.size.height / frame.scale);
}

// ─── Production backend: the lazy nut augmentation ──────────────────────────

/** The nut-js module surface the augmentation uses (type-only, never loaded at import). */
// eslint-disable-next-line @typescript-eslint/consistent-type-imports
type NutModule = typeof import('@nut-tree-fork/nut-js');

let nutModulePromise: Promise<NutModule> | undefined;

/**
 * Load nut-js lazily (production only) and apply the v1 timing contract
 * exactly once: mouse autoDelay 20ms, mouseSpeed 1000, keyboard autoDelay
 * 10ms. Memoized so the config is applied once per process.
 */
async function loadNut(): Promise<NutModule> {
	nutModulePromise ??= import('@nut-tree-fork/nut-js').then((nut) => {
		nut.mouse.config.autoDelayMs = 20;
		nut.mouse.config.mouseSpeed = 1000;
		nut.keyboard.config.autoDelayMs = 10;
		return nut;
	});
	return nutModulePromise;
}

let jimpPromise: Promise<JimpStatic> | undefined;

/** Load jimp lazily — only the `COMPUTER_USE_LEGACY_CAPTURE=1` path needs it. */
async function loadJimp(): Promise<JimpStatic> {
	jimpPromise ??= import('jimp').then((module) => module.default as unknown as JimpStatic);
	return jimpPromise;
}

// ─── xdotool helpers (Linux typing) ──────────────────────────────────────────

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

function xdotoolType(nut: NutModule, text: string): void {
	execFileSync('xdotool', [
		'type',
		'--clearmodifiers',
		'--delay',
		String(nut.keyboard.config.autoDelayMs),
		'--',
		text,
	], {
		env: xdotoolEnv(),
	});
}

// ─── PNG → raw BGRA (sharp) ──────────────────────────────────────────────────

/**
 * Band-swap matrix handing the PNG-decode RGBA → BGRA swap to libvips — the
 * byte order encodeCapture's 'bgra' layout expects. An involution: the same
 * matrix swaps back inside the encode pipeline.
 */
const RGBA_TO_BGRA_RECOMB: Matrix4x4 = [
	[0, 0, 1, 0],
	[0, 1, 0, 0],
	[1, 0, 0, 0],
	[0, 0, 0, 1],
];

/**
 * Decode a capture PNG into the raw BGRA grid the image pipeline encodes
 * from (PNG → sharp raw → encodeCapture). Used by the win32 per-monitor
 * PowerShell capture path and the darwin screencapture fallback.
 */
export async function pngToRawBgra(png: Buffer): Promise<{data: Buffer; width: number; height: number}> {
	const {data, info} = await sharp(png)
		.ensureAlpha()
		.recomb(RGBA_TO_BGRA_RECOMB)
		.raw()
		.toBuffer({resolveWithObject: true});
	return {data, width: info.width, height: info.height};
}

/** Capture a monitor's physical bounds via the static PMv2-aware PS script. */
async function psCaptureMonitor(x: number, y: number, width: number, height: number): Promise<{data: Buffer; width: number; height: number}> {
	if (!Number.isInteger(x) || !Number.isInteger(y) || !Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
		throw new Error(`Invalid monitor bounds for capture: x=${x}, y=${y}, width=${width}, height=${height}`);
	}

	const tmpPath = join(tmpdir(), `computer-use-mcp-mon-${Date.now()}-${process.pid}.png`);
	await runPowerShellJson(CAPTURE_PS_SCRIPT, [x, y, width, height, tmpPath], {timeout: 15_000});

	let buffer: Buffer;
	try {
		buffer = readFileSync(tmpPath);
	} finally {
		try {
			unlinkSync(tmpPath);
		} catch {/* ignore cleanup errors */}
	}

	return pngToRawBgra(buffer);
}

/** The darwin `screencapture` CLI fallback → raw BGRA. */
async function darwinScreencapture(): Promise<{data: Buffer; width: number; height: number}> {
	const tmpPath = join(tmpdir(), `computer-use-mcp-${Date.now()}.png`);
	try {
		execFileSync('screencapture', ['-x', tmpPath]);
		const buffer = readFileSync(tmpPath);
		return await pngToRawBgra(buffer);
	} finally {
		try {
			unlinkSync(tmpPath);
		} catch {/* ignore cleanup errors */}
	}
}

/** The production backend: nut-js plus the M3.5 augmentation capabilities. */
export type ProductionBackend = AugmentedPlatformBackend &
	CursorPositionCapability &
	ActiveWindowTitleCapability &
	KeyHoldCapability;

let productionBackendPromise: Promise<ProductionBackend> | undefined;

/**
 * The process-wide production backend (lazy, native modules load here and
 * only here). Per-monitor capture on win32 uses the v1 PowerShell path
 * (PNG → sharp raw → encodeCapture grid); primary captures use nut's grab
 * with the v1 platform fallbacks (win32 PS, darwin screencapture, linux
 * error). Typing routes through xdotool on Linux when available.
 */
export async function getProductionBackend(): Promise<ProductionBackend> {
	productionBackendPromise ??= buildProductionBackend();
	return productionBackendPromise;
}

async function buildProductionBackend(): Promise<ProductionBackend> {
	const nut = await loadNut();
	const {toKeys} = await import('../xdotoolStringToKeys.js');
	const {NutBackend} = await import('../platform/nut/backend.js');
	const nutBackend = new NutBackend();

	return {
		capture: async (options: CaptureOptions = {}) => productionCapture(nutBackend, options),
		listDisplays: async () => productionListDisplays(nutBackend),
		move: async (x, y) => nutBackend.move(x, y),
		click: async (button) => nutBackend.click(button),
		down: async (button) => nutBackend.down(button),
		up: async (button) => nutBackend.up(button),
		scroll: async (direction, amount) => nutBackend.scroll(direction, amount),
		typeText: async (text) => productionTypeText(nut, text),
		pressKey: async (keys) => nutBackend.pressKey(keys),
		async keyDown(keys: string[]) {
			const nutKeys = toKeys(keys.join('+'));
			await nut.keyboard.pressKey(...nutKeys);
		},
		async keyUp(keys: string[]) {
			const nutKeys = toKeys(keys.join('+'));
			await nut.keyboard.releaseKey(...nutKeys);
		},
		async getCursorPosition() {
			const position = await nut.mouse.getPosition();
			return {x: position.x, y: position.y};
		},
		async getActiveWindowTitle() {
			try {
				return await (await nut.getActiveWindow()).getTitle();
			} catch {
				return '';
			}
		},
	};
}

/**
 * win32: the PMv2-aware display list (physical bounds + per-monitor scale).
 * Other platforms: nut's own single-display list.
 */
// eslint-disable-next-line @typescript-eslint/consistent-type-imports
async function productionListDisplays(nutBackend: InstanceType<typeof import('../platform/nut/backend.js').NutBackend>): Promise<DisplayInfo[]> {
	if (process.platform === 'win32') {
		const displays = await listWindowsDisplays();
		if (displays.length === 0) {
			throw new Error('Windows did not report any displays. Retry, or omit the display parameter to use the primary screen.');
		}

		return displays.map((item) => ({
			id: item.id, name: item.name, x: item.x, y: item.y,
			width: item.width, height: item.height, scale: item.scale, primary: item.primary,
		}));
	}

	return nutBackend.listDisplays();
}

/**
 * Production capture: per-display requests on win32 go straight to the v1
 * per-monitor PowerShell path (physical pixels, per-monitor origin/scale);
 * everything else nut-grabs the primary with the v1 fallbacks. Display ids
 * are validated with the v1 pickDisplay error copy so an unknown id fails
 * before any native call.
 */
// eslint-disable-next-line @typescript-eslint/consistent-type-imports
async function productionCapture(nutBackend: InstanceType<typeof import('../platform/nut/backend.js').NutBackend>, options: CaptureOptions): Promise<CaptureResult> {
	const {displayId} = options;
	if (displayId !== undefined) {
		if (process.platform === 'win32') {
			const displays = await listWindowsDisplays();
			const target = displays.find((item) => item.id === displayId);
			if (target === undefined) {
				const validIds = displays.map((item) => item.id).join(', ');
				throw new Error(`Display index ${displayId} is not valid. Valid ids: [${validIds}]. Call list_displays to see all connected monitors.`);
			}

			const raw = await psCaptureMonitor(target.x, target.y, target.width, target.height);
			return {
				data: raw.data,
				width: raw.width,
				height: raw.height,
				origin: {x: target.x, y: target.y},
				scale: target.scale,
				displayId: target.id,
			};
		}

		// nut can only grab the primary; validate the id exactly like v1.
		const displays = await nutBackend.listDisplays();
		if (!displays.some((item) => item.id === displayId)) {
			const validIds = displays.map((item) => item.id).join(', ');
			throw new Error(`Display index ${displayId} is not valid. Valid ids: [${validIds}]. Call list_displays to see all connected monitors.`);
		}

		return nutBackend.capture({displayId});
	}

	try {
		return await nutBackend.capture();
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);

		if (process.platform === 'win32') {
			// v1 fallback: PS capture of the primary's physical bounds.
			try {
				const displays = await listWindowsDisplays();
				const primary = displays.find((item) => item.primary) ?? displays[0];
				if (!primary) {
					throw new Error('Windows did not report any displays.');
				}

				const raw = await psCaptureMonitor(primary.x, primary.y, primary.width, primary.height);
				return {
					data: raw.data,
					width: raw.width,
					height: raw.height,
					origin: {x: primary.x, y: primary.y},
					scale: primary.scale,
					displayId: primary.id,
				};
			} catch (winErr) {
				const winMessage = winErr instanceof Error ? winErr.message : String(winErr);
				throw new Error(`Failed to capture screen using nut-js and PowerShell fallback. nut-js: ${message}; PowerShell: ${winMessage}`);
			}
		}

		if (process.platform === 'darwin') {
			const raw = await darwinScreencapture();
			return {
				data: raw.data, width: raw.width, height: raw.height, origin: {x: 0, y: 0}, scale: 1, displayId: 0,
			};
		}

		if (process.platform === 'linux') {
			throw new Error(`Screen capture failed on Linux: ${message}. `
				+ 'Ensure a graphical session is available (DISPLAY set, X11 or XWayland running) so nut-js can grab the screen.');
		}

		throw new Error(`Screen capture failed on ${process.platform}: ${message}`);
	}
}

/** Linux typing through xdotool when available (v1), else nut's keyboard. */
async function productionTypeText(nut: NutModule, text: string): Promise<void> {
	if (process.platform === 'linux' && hasXdotool()) {
		xdotoolType(nut, text);
		return;
	}

	await nut.keyboard.type(text);
}

// ─── The process-wide default executor ───────────────────────────────────────

let defaultExecutorPromise: Promise<ComputerExecutor> | undefined;

/**
 * The process-wide executor: constructed on first use over the production
 * backend, with the default frame store, input lock, clock and sleep, and
 * the PROCESS e-stop as its action-boundary checkpoint (M6) — fetched per
 * call so an `installProcessEstop` replacement applies immediately; the
 * unarmed placeholder before serve arms it is a no-op. M3.6 consumers
 * (forms, macros) keep using {@link executeComputerAction}; tests and the
 * batch inject their own instances.
 */
export async function getComputerExecutor(): Promise<ComputerExecutor> {
	defaultExecutorPromise ??= getProductionBackend().then((backend) => new ComputerExecutor({
		backend,
		eStopCheckpoint() {
			getProcessEstop().checkpoint();
		},
	}));
	return defaultExecutorPromise;
}

/**
 * Run one computer action on the process-wide executor (v1 signature,
 * unchanged): computer.ts, batch.ts, forms.ts and macros.ts all call this.
 */
export async function executeComputerAction(args: ComputerActionArgs): Promise<CallToolResult> {
	return (await getComputerExecutor()).execute(args);
}
