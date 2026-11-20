import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {z} from 'zod';
import {ActionEnum, executeComputerAction} from './computer.execute.js';

const actionDescription = `The action to perform:
* key: Press a key or key-combination. text required (e.g. "ctrl+s", "alt+tab", "Return").
* type: Type a string of text. text required. Prefer clipboard_write + ctrl+v for long or special-character text.
* get_cursor_position: Return current (x, y) cursor position in image coordinates.
* mouse_move: Move cursor to coordinate.
* left_click: Left-click. coordinate optional (moves first). If text is set, treat as modifier combo held during click (e.g. "ctrl", "shift", "ctrl+shift").
* left_click_drag: Press-and-drag to coordinate. start_coordinate optional (moves there before pressing). coordinate required (drag target).
* right_click: Right-click. coordinate optional. text = modifier combo held during click.
* middle_click: Middle-click. coordinate optional. text = modifier combo held during click.
* double_click: Double-click. coordinate optional. text = modifier combo held during click.
* triple_click: Triple-click (3× left-click). coordinate optional. text = modifier combo held during click.
* hold_key: Hold key combo for duration seconds. text required (e.g. "shift"). duration optional (default 1, max 30).
* left_mouse_down: Press and hold the left mouse button. coordinate optional (moves first).
* left_mouse_up: Release the left mouse button. coordinate optional (moves first).
* wait: Pause for duration seconds (default 1, max 30). Returns waited_seconds.
* zoom: Crop and upscale a screen region for reading small text. region required [x, y, w, h] in image coordinates.
* scroll: Scroll at coordinate. text = direction ("up"/"down"/"left"/"right", optionally ":N" pixels e.g. "down:500"). Amount is in pixels; converted to wheel ticks on Windows. coordinate required.
* get_screenshot: Take a screenshot. duration sets pre-capture delay in seconds (default 1). Use the display param to capture a specific monitor.`;

const toolDescription = `Control the mouse and keyboard, take screenshots.

Key rules:
* Prefer keyboard shortcuts over clicking when possible.
* To launch apps use the open_application tool; do NOT try to find desktop icons.
* For long or special-character text prefer clipboard_write + ctrl+v (cmd+v on macOS) over type.
* To focus the right window before interacting use list_windows / manage_window.
* Before clicking an element, take a screenshot to confirm its coordinates.
* After clicking, check the crosshair position in the next screenshot; adjust if it missed the target.
* If a click has no visible effect, take a new screenshot — the window may need focus first; click again.
* Center the cursor tip on the element; avoid clicking edges unless explicitly needed.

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

Related tools: list_ui_elements (UI tree), ocr (read text from screen), computer_batch (run multiple actions in one call).`;

const coordinateSchema = z
	.array(z.number())
	.length(2)
	.describe('(x, y): The x (pixels from the left edge) and y (pixels from the top edge) coordinates');

export function registerComputer(server: McpServer): void {
	server.registerTool(
		'computer',
		{
			title: 'Computer Control',
			description: toolDescription,
			inputSchema: z.object({
				action: ActionEnum.describe(actionDescription),
				coordinate: coordinateSchema.optional(),
				text: z.string().optional().describe('Text to type, key command (e.g. "ctrl+s"), scroll direction (e.g. "down:300"), or modifier combo for clicks (e.g. "ctrl", "shift").'),
				duration: z.number().optional().describe('Seconds to wait/hold. Used by: wait (pause), hold_key (how long to hold), get_screenshot (pre-capture delay). Default 1, clamped to [0, 30].'),
				start_coordinate: coordinateSchema.optional().describe('(x, y) where the drag starts. For left_click_drag only: cursor moves here before the button is pressed. If omitted, drag starts from the current cursor position.'),
				region: z.array(z.number()).length(4).optional().describe('[x, y, width, height] in image coordinates. Required for zoom. Defines the crop area to enlarge.'),
				display: z.number().int().min(0).optional().describe('0-based monitor index. Omit or 0 for the primary/default display (unchanged behaviour). When set for get_screenshot or zoom, captures that specific monitor. When set for input actions, coordinates are interpreted relative to that monitor\'s screenshot. Secondary-monitor input is accurate at 100% scaling; for fractional scaling set COMPUTER_USE_DPI_SCALE. Use list_displays to find valid ids.'),
			}).strict(),
			// Note: No outputSchema because this tool returns varying content types including images
			annotations: {
				readOnlyHint: false,
			},
		},
		async (args) => {
			const typed = args as {
				action: z.infer<typeof ActionEnum>;
				coordinate?: [number, number];
				text?: string;
				duration?: number;
				start_coordinate?: [number, number];
				region?: [number, number, number, number];
				display?: number;
			};
			return executeComputerAction(typed);
		},
	);
}
