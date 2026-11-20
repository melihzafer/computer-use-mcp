/**
 * The `computer` tool (WS7.1): the v2 flat schema over the locked M3.5
 * executor.
 *
 * The listed schema stays flat and strict (weak clients send one bag of
 * optional parameters); every cross-field rule runs in
 * {@link normalizeComputerAction} BEFORE the executor is touched, so a
 * malformed call fails fast with INVALID_INPUT + a suggested next step
 * instead of an INTERNAL. The v2 additions:
 *
 * - `screenshot` — the alias of get_screenshot with a 0s pre-capture
 *   delay (get_screenshot keeps v1's 1s default); normalized to
 *   `get_screenshot` + `duration: 0` before dispatch.
 * - `scroll_direction` (+ optional `scroll_amount`) — the v2 scroll form;
 *   normalized into the v1 `text` ("down:500"). The v1 text form still
 *   works and WINS when both are given.
 * - `zoom` — the v2 corner form `[x1, y1, x2, y2]` of the zoom crop,
 *   normalized into the v1 `region`. Reversed corners are rejected here.
 * - `ref` — click/move/scroll a snapshot element by its latest-snapshot
 *   ref (`e12`): {@link lookupRefDesktopCenter} reads the recorded bounds
 *   center from the process snapshot store, and the executor's
 *   `imagePointForDesktop` maps it onto the covering screenshot's image
 *   grid (the display that screenshot belongs to). A stale or unknown ref
 *   throws STALE_REF with the snapshot tool's fixed suggested-next copy.
 * - `frame_id` — pin the screenshot a coordinate/zoom region refers to;
 *   validated by the executor for EVERY action (unknown → INVALID_INPUT,
 *   layout-stale → STALE_REF, both with suggested next steps).
 * - `observe` — what the result carries: `summary` (the default; a short
 *   text summary plus at most one image), `none` (text only, images
 *   stripped) or `screenshot` (the untouched v1 result).
 *
 * `runComputer` is the handler seam (tests inject `resolveRef` and
 * `execute`); `registerComputer` wires it with the process defaults.
 */
import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import {z} from 'zod';
import {
	ActionEnum,
	executeComputerAction,
	getComputerExecutor,
	type ComputerAction,
	type ComputerActionArgs,
} from './computer.execute.js';
import type {ScrollDirection} from './computer.helpers.js';
import {toolError} from '../core/errors.js';
import {summarizeResult, type ObserveMode} from '../core/observe.js';
import {TAKE_FRESH_SNAPSHOT_NEXT, hasRealRect} from '../perception/refs.js';
import {snapshotStore, type SnapshotStore} from '../perception/registry.js';

const actionDescription = `The action to perform:
* key: Press a key or key-combination. text required (e.g. "ctrl+s", "alt+tab", "Return").
* type: Type a string of text. text required. Prefer clipboard_write + ctrl+v for long or special-character text.
* get_cursor_position: Return current (x, y) cursor position in image coordinates.
* mouse_move: Move cursor to coordinate (or the element named by ref).
* left_click: Left-click. coordinate optional (moves first; or use ref). If text is set, treat as modifier combo held during click (e.g. "ctrl", "shift", "ctrl+shift").
* left_click_drag: Press-and-drag to coordinate. start_coordinate optional (moves there before pressing). coordinate required (drag target).
* right_click: Right-click. coordinate optional. text = modifier combo held during click.
* middle_click: Middle-click. coordinate optional. text = modifier combo held during click.
* double_click: Double-click. coordinate optional. text = modifier combo held during click.
* triple_click: Triple-click (3× left-click). coordinate optional. text = modifier combo held during click.
* hold_key: Hold key combo for duration seconds. text required (e.g. "shift"). duration optional (default 1, max 30).
* left_mouse_down: Press and hold the left mouse button. coordinate optional (moves first).
* left_mouse_up: Release the left mouse button. coordinate optional (moves first).
* wait: Pause for duration seconds (default 1, max 30). Returns waited_seconds.
* zoom: Crop and upscale a screen region for reading small text. region [x, y, w, h] required in image coordinates — or the v2 zoom corners [x1, y1, x2, y2].
* scroll: Scroll at coordinate (or the element named by ref). Direction via scroll_direction (+ optional scroll_amount in pixels) or the v1 text form ("down", "up:300"); when both are given, text wins. coordinate required.
* get_screenshot: Take a screenshot. duration sets pre-capture delay in seconds (v1 default 1). Use the display param to capture a specific monitor.
* screenshot: v2 alias of get_screenshot with NO pre-capture delay (duration defaults to 0; an explicit duration still applies).`;

const toolDescription = `Control the mouse and keyboard, take screenshots.

Key rules:
* Prefer keyboard shortcuts over clicking when possible.
* To launch apps use the open_application tool; do NOT try to find desktop icons.
* For long or special-character text prefer clipboard_write + ctrl+v (cmd+v on macOS) over type.
* To focus the right window before interacting use list_windows / manage_window.
* Before clicking an element, take a screenshot to confirm its coordinates — or use the snapshot tool and click by ref.
* After clicking, check the crosshair position in the next screenshot; adjust if it missed the target.
* If a click has no visible effect, take a new screenshot — the window may need focus first; click again.
* Center the cursor tip on the element; avoid clicking edges unless explicitly needed.

Clicking by ref or frame_id:
* ref (e.g. "e12") targets an element from the LATEST snapshot: the click lands on its recorded center, mapped through the screenshot that covers it. A stale/unknown ref returns STALE_REF — take a fresh snapshot and use the new ref.
* frame_id pins the exact screenshot a coordinate refers to (the frame_id a get_screenshot reported). Unknown ids fail with INVALID_INPUT; ids invalidated by a display-layout change fail with STALE_REF — retake the screenshot and use its frame_id.
* observe controls what comes back: "summary" (default) = short text + at most one image; "none" = text only; "screenshot" = the full result.

Windows shortcuts hint:
* Win = start menu, Alt+Tab = switch window, Win+Up = maximize, Win+D = desktop, Alt+F4 = close, F2 = rename, Win+L = lock.

Using the crosshair:
* Screenshots show a red crosshair at the current cursor position.
* If the crosshair missed your target, adjust coordinates proportionally — start with large adjustments, refine from there.

Multi-monitor:
* Use the display param (0-based) to capture a screenshot of a specific monitor. Coordinates for that screenshot are relative to that monitor.
* Use list_displays to enumerate connected monitors and find their ids.
* For input actions (clicks, moves) with display set, pass coordinates from a get_screenshot taken on that same display.
* Secondary-monitor INPUT is reliable at 100% display scaling. If a secondary monitor uses fractional scaling (125%/150%), set the COMPUTER_USE_DPI_SCALE env var to that factor (e.g. 1.5) so clicks land correctly; screenshots are unaffected.

Related tools: list_ui_elements (UI tree), snapshot (element refs), act (drive an element by pattern), ocr (read text from screen), computer_batch (run multiple actions in one call).`;

const coordinateSchema = z
	.array(z.number())
	.length(2)
	.describe('(x, y): The x (pixels from the left edge) and y (pixels from the top edge) coordinates');

/**
 * The listed `computer` schema: flat and strict (one bag of optional
 * parameters, exactly as weak clients send it). Cross-field rules run in
 * {@link normalizeComputerAction}, not here — the schema only pins shapes.
 */
export const computerInputSchema = z.object({
	action: ActionEnum.describe(actionDescription),
	coordinate: coordinateSchema.optional(),
	text: z.string().optional().describe('Text to type, key command (e.g. "ctrl+s"), scroll direction (v1 form, e.g. "down:300"; wins over scroll_direction/scroll_amount), or modifier combo for clicks (e.g. "ctrl", "shift").'),
	duration: z.number().optional().describe('Seconds to wait/hold. Used by: wait (pause), hold_key (how long to hold), get_screenshot (pre-capture delay, default 1), screenshot (pre-capture delay, default 0). Clamped to [0, 30].'),
	start_coordinate: coordinateSchema.optional().describe('(x, y) where the drag starts. For left_click_drag only: cursor moves here before the button is pressed. If omitted, drag starts from the current cursor position.'),
	region: z.array(z.number()).length(4).optional().describe('[x, y, width, height] in image coordinates. Required for zoom (or use the v2 zoom corners). Defines the crop area to enlarge.'),
	display: z.number().int().min(0).optional().describe('0-based monitor index. Omit or 0 for the primary/default display (unchanged behaviour). When set for get_screenshot or zoom, captures that specific monitor. When set for input actions, coordinates are interpreted relative to that monitor\'s screenshot. Secondary-monitor input is accurate at 100% scaling; for fractional scaling set COMPUTER_USE_DPI_SCALE. Mutually exclusive with frame_id. Use list_displays to find valid ids.'),
	ref: z.string().optional().describe('Element ref from the LATEST snapshot, e.g. "e12" (the [e12] token in the element listing). The action lands on that element\'s recorded center. Only for coordinate actions; mutually exclusive with coordinate and frame_id. A stale or unknown ref returns STALE_REF — take a fresh snapshot and use its refs.'),
	frame_id: z.string().optional().describe('Pin the screenshot the coordinates/region refer to: the frame_id a get_screenshot reported. Unknown ids fail with INVALID_INPUT; ids from before a display-layout change fail with STALE_REF. Mutually exclusive with ref and display.'),
	observe: z.enum(['none', 'summary', 'screenshot']).optional().describe('What the result carries: "summary" (default) = short text summary plus at most one image; "none" = text only, images stripped; "screenshot" = the full v1 result (metadata + image).'),
	scroll_direction: z.enum(['up', 'down', 'left', 'right']).optional().describe('v2 scroll direction. Only for the scroll action; ignored when text is given (the v1 text form wins).'),
	scroll_amount: z.number().int().min(1).optional().describe('Scroll amount in pixels for scroll_direction (default 300 when omitted). Only for the scroll action; requires scroll_direction unless text is given.'),
	zoom: z.array(z.number()).length(4).optional().describe('v2 corner form of the zoom crop: [x1, y1, x2, y2] in image coordinates, top-left first (x2 >= x1, y2 >= y1). Only for the zoom action; mutually exclusive with region.'),
}).strict();

/** Input of the `computer` tool after the SDK parsed {@link computerInputSchema}. */
export type ComputerToolInput = {
	action: ComputerAction;
	coordinate?: [number, number] | undefined;
	text?: string | undefined;
	duration?: number | undefined;
	start_coordinate?: [number, number] | undefined;
	region?: [number, number, number, number] | undefined;
	display?: number | undefined;
	/** Element ref from the latest snapshot; resolves to the element's center. */
	ref?: string | undefined;
	/** Pins the screenshot the coordinates refer to (see the executor's WS7.1 arm). */
	frame_id?: string | undefined;
	/** Result shaping; defaults to `summary` inside {@link applyObserve}. */
	observe?: ObserveMode | undefined;
	scroll_direction?: ScrollDirection | undefined;
	scroll_amount?: number | undefined;
	/** Corner form of the zoom crop, normalized into `region`. */
	zoom?: [number, number, number, number] | undefined;
};

/** A resolved ref: the element center on the covering screenshot's image grid. */
export type RefResolution = {
	/** The element's on-screen center, in the image coordinates of the screenshot that covers it. */
	image: {x: number; y: number};
	/** The display that screenshot belongs to; `undefined` = the current reference frame. */
	display: number | undefined;
};

/** Resolves a snapshot ref into click coordinates; may throw STALE_REF / INVALID_INPUT. */
export type RefResolver = (ref: string) => Promise<RefResolution>;

/** Per-call injectables for {@link runComputer}; production defaults to the process singletons. */
export type ComputerToolDeps = {
	/** Ref → image coordinates; default: {@link defaultResolveRef}. */
	resolveRef?: RefResolver | undefined;
	/** Runs one normalized executor action; default: {@link executeComputerAction}. */
	execute?: ((args: ComputerActionArgs) => Promise<CallToolResult>) | undefined;
};

// ─── Ref lookup ───────────────────────────────────────────────────────────────

/** Ref shape as the snapshot renderer mints it: `e1`, `e12`, … (no leading zeros). */
const REF_PATTERN = /^e[1-9]\d*$/u;

/**
 * The recorded bounds center (DESKTOP grid, physical pixels) behind a ref
 * from the LATEST recorded snapshot — the lookup half of ref resolution,
 * with no live re-enumeration (re-verification is the act tool's ladder).
 * Throws the frozen error contract on every failure:
 *
 * - malformed ref → INVALID_INPUT (refs are `eN`, never invented here);
 * - no snapshot recorded yet / ref not in the latest snapshot / a ref
 *   minted by an older snapshot → STALE_REF, carrying the snapshot
 *   tool's fixed {@link TAKE_FRESH_SNAPSHOT_NEXT} suggested next step;
 * - ref resolves but its element has no on-screen bounds →
 *   INVALID_INPUT (off-screen elements cannot be coordinate-clicked).
 */
export function lookupRefDesktopCenter(ref: string, store: SnapshotStore = snapshotStore): {x: number; y: number} {
	if (typeof ref !== 'string' || !REF_PATTERN.test(ref)) {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError(
			'INVALID_INPUT',
			`ref must be an element ref like "e12" from a snapshot; received ${JSON.stringify(ref)}.`,
			{
				hint: 'Copy the [eN] token from a snapshot element line.',
				suggestedNext: 'Take a snapshot, then pass the [eN] token exactly as the element line shows it.',
			},
		);
	}

	// undefined = the latest recorded snapshot, exactly like act's default.
	const snapshot = store.get(undefined);
	if (snapshot === null) {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError(
			'STALE_REF',
			'No snapshot has been taken yet, so no ref can be resolved.',
			{
				hint: 'Refs are minted by the snapshot tool; take one first.',
				suggestedNext: TAKE_FRESH_SNAPSHOT_NEXT,
			},
		);
	}

	const entry = snapshot.assignment.entries.find((item) => item.ref === ref);
	if (entry === undefined) {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError(
			'STALE_REF',
			`Ref ${ref} is not part of the latest snapshot (${snapshot.snapshotId}); refs are minted per snapshot and cannot be borrowed from an older one.`,
			{
				hint: 'Check the ref against the element listing the model last received.',
				suggestedNext: TAKE_FRESH_SNAPSHOT_NEXT,
			},
		);
	}

	const {bounds, name} = entry.element;
	if (!hasRealRect(bounds)) {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError(
			'INVALID_INPUT',
			`Ref ${ref} ("${name}") has no on-screen bounds, so it cannot be targeted by coordinates.`,
			{
				hint: 'The element is off-screen or invisible in the latest snapshot.',
				suggestedNext: 'Drive it with the act tool (act invoke / act focus), or take a fresh snapshot after bringing the element on-screen.',
			},
		);
	}

	return {
		x: Math.round(bounds.x + (bounds.width / 2)),
		y: Math.round(bounds.y + (bounds.height / 2)),
	};
}

/**
 * The production resolver: the latest-snapshot lookup above, then the
 * process executor's WS7.1 map — the most recent captured frame whose
 * display COVERS the recorded center wins, so an element on display 1
 * resolves through display 1's screenshot, not the latest capture. A
 * point no frame can represent throws INVALID_INPUT (fresh-screenshot
 * suggested next), never a silent clamp.
 */
export async function defaultResolveRef(ref: string): Promise<RefResolution> {
	const center = lookupRefDesktopCenter(ref);
	const executor = await getComputerExecutor();
	const {image, display} = await executor.imagePointForDesktop(center);
	return {image, display};
}

// ─── Normalization ────────────────────────────────────────────────────────────

/** Actions whose target a ref may select (the coordinate-driven arm of the executor). */
const COORDINATE_ACTIONS: ReadonlySet<ComputerAction> = new Set([
	'mouse_move',
	'left_click',
	'left_click_drag',
	'right_click',
	'middle_click',
	'double_click',
	'triple_click',
	'scroll',
	'left_mouse_down',
	'left_mouse_up',
]);

/** Fail fast with the frozen INVALID_INPUT contract plus a suggested next step. */
function invalidInput(message: string, suggestedNext: string): never {
	// eslint-disable-next-line @typescript-eslint/only-throw-error
	throw toolError('INVALID_INPUT', message, {suggestedNext});
}

/**
 * Derive the v1 `text` for a v2 scroll call: `"down"` or `"down:500"`.
 * The v1 text form wins whenever the caller sent one.
 */
function deriveScrollText(input: ComputerToolInput): string | undefined {
	if (input.action !== 'scroll' || input.text !== undefined || input.scroll_direction === undefined) {
		return undefined;
	}

	return input.scroll_amount !== undefined
		? `${input.scroll_direction}:${input.scroll_amount}`
		: input.scroll_direction;
}

/**
 * Turn one flat v2 call into the executor's `ComputerActionArgs`:
 *
 * - cross-field checks first (ref vs coordinate/frame_id, frame_id vs
 *   display, zoom vs region, scroll/zoom fields on foreign actions,
 *   reversed zoom corners, ref on non-coordinate actions) — each failure
 *   an INVALID_INPUT with a suggested next step;
 * - the `screenshot` alias normalizes to `get_screenshot` with a 0s
 *   pre-capture delay ONLY when duration is absent (an explicit duration
 *   wins; a bare get_screenshot keeps the executor's 1s default);
 * - v2 scroll fields fold into the v1 `text` (text wins);
 * - v2 zoom corners fold into the v1 `region`.
 *
 * Pure and synchronous: ref resolution (async, executor-backed) happens
 * in {@link runComputer}, never here.
 */
export function normalizeComputerAction(input: ComputerToolInput): ComputerActionArgs {
	if (input.ref !== undefined) {
		if (!COORDINATE_ACTIONS.has(input.action)) {
			invalidInput(
				`A ref selects the element a coordinate action targets, but action "${input.action}" takes no coordinate.`,
				'Drop the ref, or switch to a coordinate action (e.g. left_click, mouse_move, scroll) and keep the ref.',
			);
		}

		if (input.coordinate !== undefined) {
			invalidInput(
				'Provide either ref or coordinate, not both.',
				'Drop one of the two and retry: ref targets a snapshot element\'s center, coordinate an exact pixel of the pinned/latest screenshot.',
			);
		}

		if (input.frame_id !== undefined) {
			invalidInput(
				'Provide either ref or frame_id, not both: ref resolves through the latest snapshot, frame_id pins an exact screenshot.',
				'Keep the ref for a snapshot element, or keep frame_id together with a coordinate.',
			);
		}
	}

	if (input.frame_id !== undefined && input.display !== undefined) {
		invalidInput(
			'frame_id already pins the exact screenshot the coordinates refer to, so display is redundant.',
			'Drop display (the pinned frame knows its display), or drop frame_id and keep display.',
		);
	}

	if (input.zoom !== undefined) {
		if (input.action !== 'zoom') {
			invalidInput(
				`The zoom parameter ([x1, y1, x2, y2] corners) applies only to the zoom action, not "${input.action}".`,
				'Drop zoom, or switch the action to zoom.',
			);
		}

		if (input.region !== undefined) {
			invalidInput(
				'Provide either zoom ([x1, y1, x2, y2] corners) or region ([x, y, width, height]), not both.',
				'Send one crop form only; zoom is the corner spelling of region.',
			);
		}

		const [x1, y1, x2, y2] = input.zoom;
		if (x2 < x1 || y2 < y1) {
			invalidInput(
				`zoom corners are reversed: [x1, y1, x2, y2] must run top-left → bottom-right, received [${x1}, ${y1}, ${x2}, ${y2}].`,
				'Reorder the corners so the first pair is the crop\'s top-left and the second pair its bottom-right.',
			);
		}
	}

	if (input.action !== 'scroll' && (input.scroll_direction !== undefined || input.scroll_amount !== undefined)) {
		invalidInput(
			`scroll_direction/scroll_amount apply only to the scroll action, not "${input.action}".`,
			'Drop them, or switch the action to scroll.',
		);
	}

	if (input.action === 'scroll' && input.text === undefined
		&& input.scroll_direction === undefined && input.scroll_amount !== undefined) {
		invalidInput(
			'scroll_amount needs a direction: send scroll_direction too (or the v1 text form, e.g. text: "down:300").',
			'Add scroll_direction, or express the scroll as text like "down:300".',
		);
	}

	// ─── Derivations (every check above has passed) ──────────────────────────
	const isAlias = input.action === 'screenshot';
	const args: ComputerActionArgs = {action: isAlias ? 'get_screenshot' : input.action};
	if (input.duration !== undefined) {
		args.duration = input.duration;
	} else if (isAlias) {
		// The alias's 0s pre-capture delay; a bare get_screenshot keeps the
		// executor's 1s default (duration stays absent).
		args.duration = 0;
	}

	if (input.coordinate !== undefined) {
		args.coordinate = input.coordinate;
	}

	const scrollText = deriveScrollText(input);
	if (input.text !== undefined) {
		args.text = input.text; // The v1 form wins over scroll_direction/scroll_amount.
	} else if (scrollText !== undefined) {
		args.text = scrollText;
	}

	if (input.start_coordinate !== undefined) {
		args.start_coordinate = input.start_coordinate;
	}

	if (input.zoom !== undefined) {
		const [x1, y1, x2, y2] = input.zoom;
		args.region = [x1, y1, x2 - x1, y2 - y1];
	} else if (input.region !== undefined) {
		args.region = input.region;
	}

	if (input.display !== undefined) {
		args.display = input.display;
	}

	if (input.frame_id !== undefined) {
		args.frame_id = input.frame_id;
	}

	return args;
}

// ─── Observe ───────────────────────────────────────────────────────────────────

/**
 * Shape one executor result for the model (the `observe` contract):
 *
 * - `summary` (the default) — the result's text summarized to a short
 *   bounded string, plus at most ONE image (the first);
 * - `none` — the original text blocks only, every image stripped;
 * - `screenshot` — the untouched v1 result.
 *
 * Pure; a result with no content blocks passes through unchanged.
 */
export function applyObserve(result: CallToolResult, mode: ObserveMode | undefined): CallToolResult {
	if (!Array.isArray(result.content) || result.content.length === 0) {
		return result;
	}

	switch (mode ?? 'summary') {
		case 'screenshot':
			return result;
		case 'none':
			return {
				...result,
				content: result.content.filter((block) => block.type === 'text'),
			};
		case 'summary': {
			const image = result.content.find((block) => block.type === 'image');
			return {
				...result,
				content: [
					{type: 'text', text: summarizeResult(result)},
					...(image !== undefined ? [image] : []),
				],
			};
		}
	}
}

// ─── The handler seam ─────────────────────────────────────────────────────────

/**
 * Run one `computer` call: normalize (fast INVALID_INPUT on any
 * cross-field violation), resolve the ref when one was given (the
 * resolution's display wins — it names the screenshot the coordinates
 * were mapped through), dispatch through the executor, then shape the
 * result with {@link applyObserve}. Every designed failure is a frozen
 * ToolError: STALE_REF/INVALID_INPUT with a suggested next step; other
 * thrown values (backend failures, the executor's actionable Errors)
 * surface untouched for the registration layer to map.
 */
export async function runComputer(input: ComputerToolInput, deps: ComputerToolDeps = {}): Promise<CallToolResult> {
	const args = normalizeComputerAction(input);

	if (input.ref !== undefined) {
		const resolveRef = deps.resolveRef ?? defaultResolveRef;
		const {image, display} = await resolveRef(input.ref);
		// Round once, here: the executor bounds-checks whole pixels.
		args.coordinate = [Math.round(image.x), Math.round(image.y)];
		// The resolution names the screenshot the point was mapped through,
		// so it decides the display — over any display the caller sent. With
		// exactOptionalPropertyTypes, "no display" means removing the key.
		if (display !== undefined) {
			args.display = display;
		} else {
			delete args.display;
		}
	}

	const execute = deps.execute ?? executeComputerAction;
	const result = await execute(args);
	return applyObserve(result, input.observe);
}

/**
 * Register the `computer` tool on an MCP server. The deps seam defaults
 * to the process singletons ({@link defaultResolveRef} +
 * {@link executeComputerAction}); tests inject their own.
 */
export function registerComputer(server: McpServer, deps: ComputerToolDeps = {}): void {
	server.registerTool(
		'computer',
		{
			title: 'Computer Control',
			description: toolDescription,
			inputSchema: computerInputSchema,
			// Note: No outputSchema because this tool returns varying content types including images
			annotations: {
				readOnlyHint: false,
			},
		},
		async (args) => {
			return runComputer(args as ComputerToolInput, deps);
		},
	);
}
