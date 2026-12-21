import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {z} from 'zod';
import {
	getWindows,
	getActiveWindow,
	keyboard,
	screen,
	Key,
	Point,
	Size,
} from '@nut-tree-fork/nut-js';
import {setTimeout} from 'node:timers/promises';
import {
	assertActionAllowed,
	auditLog,
	getAllowedApps,
	isAppAllowed,
} from '../utils/guard.js';
import {jsonResult} from '../utils/response.js';
import {toolError} from '../core/errors.js';
import type {Frame} from '../core/screenspace.js';
import {logicalScreenshotFrame} from './screenspace.helpers.js';
import {
	imagePointToDesktopPoint,
	imageSizeToDesktopSize,
	showWindowViaSidecar,
	windowRegionToImageRect,
} from './window.helpers.js';
import {getSharedM5bSidecar} from './snapshot.js';

/**
 * The screenshot-space frame for the primary display (M3.6): ties the
 * LOGICAL nut-js grid (window regions, move/resize targets) to the same API
 * image grid the computer tool's screenshots live in, so every coordinate
 * exposed to or accepted from the model is in screenshot space and weak
 * models can reuse them directly. Scale comes from the screenshot size
 * (getSizeToApiScale inside the frame builder); the ×/÷ arithmetic itself
 * lives in core/screenspace, not in this file.
 */
async function getScreenshotFrame(): Promise<Frame> {
	const [width, height] = await Promise.all([screen.width(), screen.height()]);
	return logicalScreenshotFrame({logicalWidth: width, logicalHeight: height, capturedAt: Date.now()});
}

type WindowInfo = {
	title: string;
	x: number;
	y: number;
	width: number;
	height: number;
	is_active: boolean;
};

type TitledWindow = {
	win: Awaited<ReturnType<typeof getWindows>>[0];
	winTitle: string;
};

/**
 * Resolve title+region for a single window, returning null on any error.
 * Region conversion flows through the screenshot-space frame (M3.6) — the
 * values are identical to the v1 `region × apiScale` rounding.
 */
async function resolveWindowInfo(
	win: Awaited<ReturnType<typeof getWindows>>[0],
	activeTitle: string | null,
	frame: Frame,
): Promise<WindowInfo | null> {
	try {
		const title = await win.getTitle();
		if (!title || title.trim() === '') {
			return null;
		}

		const region = await win.getRegion();
		const rect = windowRegionToImageRect({
			left: region.left,
			top: region.top,
			width: region.width,
			height: region.height,
		}, frame);
		return {
			title,
			x: rect.x,
			y: rect.y,
			width: rect.width,
			height: rect.height,
			is_active: activeTitle !== null && title === activeTitle,
		};
	} catch {
		return null;
	}
}

/**
 * Resolve just the title for a single window (for filtering), null on error.
 */
async function resolveTitle(win: Awaited<ReturnType<typeof getWindows>>[0]): Promise<TitledWindow | null> {
	try {
		const winTitle = await win.getTitle();
		if (!winTitle || winTitle.trim() === '') {
			return null;
		}

		return {win, winTitle};
	} catch {
		return null;
	}
}

/**
 * Verify that the matched window is actually the foreground window (WS1.4).
 * Some applications refuse focus (focus-stealing prevention, elevated
 * processes), and close/maximize act via keyboard shortcuts — sending those
 * without verified focus would hit whatever IS focused. Best-effort: throws
 * an actionable error when the foreground title cannot be read or differs.
 */
async function verifyFocused(matchedTitle: string): Promise<void> {
	await setTimeout(300);
	let activeTitle: string | null = null;
	try {
		const activeWin = await getActiveWindow();
		activeTitle = await activeWin.getTitle();
	} catch {/* foreground could not be determined — fail closed below */}

	if (activeTitle === null || activeTitle.toLowerCase() !== matchedTitle.toLowerCase()) {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError('BACKEND_UNAVAILABLE', `Could not verify that '${matchedTitle}' is focused (foreground window: ${activeTitle ?? 'unknown'}). `
			+ 'The window may have refused focus. Take a screenshot, or click the window or its taskbar entry with the computer tool, then retry.');
	}
}

/**
 * Windows minimize/restore through the shared sidecar (ShowWindow). Resolves
 * true when the sidecar did it; false on other platforms or when the sidecar
 * is unavailable, so the caller keeps the libnut path as the fallback.
 */
async function showViaSidecar(action: 'minimize' | 'restore', title: string): Promise<boolean> {
	if (process.platform !== 'win32') {
		return false;
	}

	return await showWindowViaSidecar(getSharedM5bSidecar(), action, title) === 'done';
}

export function registerWindowTools(server: McpServer): void {
	// ─── list_windows ──────────────────────────────────────────────────────────
	server.registerTool(
		'list_windows',
		{
			title: 'List Windows',
			description: 'List all open windows with their titles and positions. Positions are in the same pixel space as screenshots from the computer tool. Use before manage_window to find the exact window title.',
			inputSchema: z.object({}).strict(),
			annotations: {readOnlyHint: true},
		},
		async () => {
			assertActionAllowed('list_windows');

			const windows = await getWindows();

			// Try to get the active window title for is_active marking
			let activeTitle: string | null = null;
			try {
				const activeWin = await getActiveWindow();
				activeTitle = await activeWin.getTitle();
			} catch {
				// Ignore — active window detection is best-effort
			}

			const frame = await getScreenshotFrame();
			const resolved = await Promise.all(windows.map(async (win) => resolveWindowInfo(win, activeTitle, frame)));

			const result = resolved.filter((w): w is WindowInfo => w !== null);

			auditLog({tool: 'list_windows', outcome: 'allowed'});
			return jsonResult({windows: result, count: result.length});
		},
	);

	// ─── manage_window ─────────────────────────────────────────────────────────
	server.registerTool(
		'manage_window',
		{
			title: 'Manage Window',
			description: 'Control a window by title. Requires a UNIQUE match: case-insensitive exact title first; an ambiguous substring match is rejected — use list_windows to get the exact title. '
				+ 'When COMPUTER_USE_ALLOWED_APPS is set, only windows whose titles match the allowlist can be managed. '
				+ 'Actions: focus, minimize, maximize, restore, move, resize, close. '
				+ 'Focus is verified before close/maximize keys are sent. '
				+ 'Note: \'close\' sends the platform close shortcut (Alt+F4 on Windows/Linux, Cmd+W on macOS) — unsaved-changes dialogs may appear; take a screenshot after. '
				+ 'Coordinates and sizes are in the same pixel space as screenshots from the computer tool.',
			inputSchema: z.object({
				action: z.enum(['focus', 'minimize', 'maximize', 'restore', 'close', 'move', 'resize'])
					.describe('Action to perform on the window'),
				title: z.string()
					.describe('Window title to find. Case-insensitive; an exact title match is tried first and an ambiguous substring match is rejected.'),
				coordinate: z.array(z.number()).length(2)
					.optional()
					.describe('[x, y] — required for move action. Same pixel space as screenshots from the computer tool.'),
				size: z.array(z.number()).length(2)
					.optional()
					.describe('[width, height] — required for resize action. Same pixel space as screenshots from the computer tool.'),
			}).strict(),
			annotations: {readOnlyHint: false},
		},
		async (args) => {
			const {action, title, coordinate, size} = args as {
				action: 'focus' | 'minimize' | 'maximize' | 'restore' | 'close' | 'move' | 'resize';
				title: string;
				coordinate?: [number, number];
				size?: [number, number];
			};

			assertActionAllowed('manage_window', action);

			// Enumerate all windows and resolve titles in parallel
			const windows = await getWindows();
			const resolved = await Promise.all(windows.map(async (win) => resolveTitle(win)));
			const titled = resolved.filter((t): t is TitledWindow => t !== null);

			const lowerSearch = title.toLowerCase();

			// Exact match first (case-insensitive)…
			const exactMatches = titled.filter((t) => t.winTitle.toLowerCase() === lowerSearch);
			// …otherwise substring matches.
			const subMatches = titled.filter((t) => t.winTitle.toLowerCase().includes(lowerSearch));

			let match: TitledWindow;
			if (exactMatches.length === 1) {
				match = exactMatches[0]!;
			} else if (exactMatches.length > 1) {
				// WS1.4: even an exact match must be unique before acting on it.
				// eslint-disable-next-line @typescript-eslint/only-throw-error
				throw toolError('AMBIGUOUS', `Found ${exactMatches.length} windows with the exact title '${title}'. `
					+ 'Titles are not unique; close or move the duplicates (e.g. with the computer tool), then retry.');
			} else if (subMatches.length === 0) {
				const available = titled.slice(0, 15).map((t) => t.winTitle);
				// eslint-disable-next-line @typescript-eslint/only-throw-error
				throw toolError('INVALID_INPUT', `No window found matching '${title}'. `
					+ `Call list_windows to see all open windows, or use one of these titles: ${JSON.stringify(available)}`);
			} else if (subMatches.length > 1) {
				// WS1.4: previously the first substring match silently won and the
				// action could hit the wrong window. Require disambiguation.
				const candidates = subMatches.slice(0, 10).map((t) => t.winTitle);
				// eslint-disable-next-line @typescript-eslint/only-throw-error
				throw toolError('AMBIGUOUS', `'${title}' matches ${subMatches.length} windows, so the target is ambiguous: ${JSON.stringify(candidates)}. `
					+ 'Provide the full exact title of one window (from list_windows).');
			} else {
				match = subMatches[0]!;
			}

			const {win, winTitle: matchedTitle} = match;

			// Per-app allowlist (WS1.4): while the restriction is active, only
			// windows whose titles match COMPUTER_USE_ALLOWED_APPS can be managed.
			const allowedApps = getAllowedApps();
			if (allowedApps.length > 0 && !isAppAllowed(matchedTitle)) {
				auditLog({
					tool: 'manage_window', action, outcome: 'blocked', detail: `app not allowed: ${matchedTitle}`,
				});
				// eslint-disable-next-line @typescript-eslint/only-throw-error
				throw toolError('POLICY_DENIED', `manage_window is restricted to specific applications (COMPUTER_USE_ALLOWED_APPS=${allowedApps.join(',')}). `
					+ `'${matchedTitle}' does not match the allowlist, so '${action}' was refused. `
					+ 'Only windows whose titles match the allowlist can be managed while this restriction is active.');
			}

			// Execute the action
			switch (action) {
				case 'focus': {
					await win.focus();
					// WS1.4: verify the focus actually landed instead of assuming.
					await verifyFocused(matchedTitle);
					break;
				}

				case 'minimize': {
					// Windows: libnut'un minimize()'ı "Method not implemented" fırlatır;
					// sidecar ShowWindow(SW_MINIMIZE) kullanılır. libnut yolu yedek.
					if (!await showViaSidecar('minimize', matchedTitle)) {
						await win.minimize();
					}

					break;
				}

				case 'restore': {
					if (!await showViaSidecar('restore', matchedTitle)) {
						await win.restore();
					}

					break;
				}

				case 'move': {
					if (!coordinate) {
						// eslint-disable-next-line @typescript-eslint/only-throw-error
						throw toolError('INVALID_INPUT', 'coordinate [x, y] is required for the move action.');
					}

					// Ekran görüntüsü pikseli → masaüstü (nut-js) noktası: frame üzerinden
					// (M3.6) — v1'in apiScale'e bölme aritmetiği core/screenspace'te.
					const frame = await getScreenshotFrame();
					const point = imagePointToDesktopPoint(coordinate, frame);
					await win.move(new Point(point.x, point.y));
					break;
				}

				case 'resize': {
					if (!size) {
						// eslint-disable-next-line @typescript-eslint/only-throw-error
						throw toolError('INVALID_INPUT', 'size [width, height] is required for the resize action.');
					}

					// Ekran görüntüsü piksel boyutu → masaüstü (nut-js) boyutu: frame üzerinden
					const frame = await getScreenshotFrame();
					const desktopSize = imageSizeToDesktopSize(size, frame);
					await win.resize(new Size(desktopSize.width, desktopSize.height));
					break;
				}

				case 'maximize': {
					if (process.platform === 'darwin') {
						// eslint-disable-next-line @typescript-eslint/only-throw-error
						throw toolError('PLATFORM_UNSUPPORTED', 'macOS has no standard keyboard shortcut for maximize. '
							+ 'Use the resize action with the screen dimensions from system_info, '
							+ 'and move action to position at [0, 0] to fill the screen.');
					}

					// win32 and linux: focus then Super+Up
					await win.focus();
					// WS1.4: Super+Up acts on the FOREGROUND window — verify focus first.
					await verifyFocused(matchedTitle);
					await keyboard.pressKey(Key.LeftSuper, Key.Up);
					await keyboard.releaseKey(Key.LeftSuper, Key.Up);
					break;
				}

				case 'close': {
					await win.focus();
					// WS1.4: Alt+F4 / Cmd+W act on the FOREGROUND window — verify
					// focus first so the shortcut can never close the wrong app.
					await verifyFocused(matchedTitle);

					if (process.platform === 'darwin') {
						await keyboard.pressKey(Key.LeftCmd, Key.W);
						await keyboard.releaseKey(Key.LeftCmd, Key.W);
					} else {
						// win32 and linux: Alt+F4
						await keyboard.pressKey(Key.LeftAlt, Key.F4);
						await keyboard.releaseKey(Key.LeftAlt, Key.F4);
					}

					break;
				}
			}

			auditLog({tool: 'manage_window', action, outcome: 'allowed'});

			return jsonResult({ok: true, action, matched_title: matchedTitle});
		},
	);
}
