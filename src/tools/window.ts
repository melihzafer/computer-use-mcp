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
import {assertActionAllowed, auditLog} from '../utils/guard.js';
import {jsonResult} from '../utils/response.js';
import {getSizeToApiScale} from './computer.helpers.js';

/**
 * Scale factor from logical screen pixels to screenshot (API image) pixels.
 * All coordinates exposed to or accepted from the model are in screenshot
 * space, matching the computer tool, so weak models can reuse them directly.
 */
async function getApiScale(): Promise<number> {
	return getSizeToApiScale(await screen.width(), await screen.height());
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
 */
async function resolveWindowInfo(
	win: Awaited<ReturnType<typeof getWindows>>[0],
	activeTitle: string | null,
	apiScale: number,
): Promise<WindowInfo | null> {
	try {
		const title = await win.getTitle();
		if (!title || title.trim() === '') {
			return null;
		}

		const region = await win.getRegion();
		return {
			title,
			x: Math.round(region.left * apiScale),
			y: Math.round(region.top * apiScale),
			width: Math.round(region.width * apiScale),
			height: Math.round(region.height * apiScale),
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

			const apiScale = await getApiScale();
			const resolved = await Promise.all(windows.map(async (win) => resolveWindowInfo(win, activeTitle, apiScale)));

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
			description: 'Control a window by title (case-insensitive substring match). Actions: focus, minimize, maximize, restore, move, resize, close. Note: \'close\' sends the platform close shortcut (Alt+F4 on Windows/Linux, Cmd+W on macOS) — unsaved-changes dialogs may appear; take a screenshot after. Use list_windows first to get exact titles.',
			inputSchema: z.object({
				action: z.enum(['focus', 'minimize', 'maximize', 'restore', 'close', 'move', 'resize'])
					.describe('Action to perform on the window'),
				title: z.string()
					.describe('Window title to find (case-insensitive, substring match)'),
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

			// Exact match first (case-insensitive)
			let match = titled.find((t) => t.winTitle.toLowerCase() === lowerSearch);
			let otherCandidates: string[] = [];

			if (!match) {
				// Substring matches
				const subMatches = titled.filter((t) => t.winTitle.toLowerCase().includes(lowerSearch));
				if (subMatches.length === 0) {
					const available = titled.slice(0, 15).map((t) => t.winTitle);
					throw new Error(`No window found matching '${title}'. `
						+ `Call list_windows to see all open windows, or use one of these titles: ${JSON.stringify(available)}`);
				}

				match = subMatches[0];
				otherCandidates = subMatches.slice(1).map((t) => t.winTitle);
			}

			// match is guaranteed non-null here (we threw above otherwise)
			const {win, winTitle: matchedTitle} = match!;

			// Execute the action
			switch (action) {
				case 'focus': {
					await win.focus();
					break;
				}

				case 'minimize': {
					await win.minimize();
					break;
				}

				case 'restore': {
					await win.restore();
					break;
				}

				case 'move': {
					if (!coordinate) {
						throw new Error('coordinate [x, y] is required for the move action.');
					}

					// Ekran görüntüsü pikselinden mantıksal ekran pikseline çevir
					const apiScale = await getApiScale();
					await win.move(new Point(Math.round(coordinate[0] / apiScale), Math.round(coordinate[1] / apiScale)));
					break;
				}

				case 'resize': {
					if (!size) {
						throw new Error('size [width, height] is required for the resize action.');
					}

					// Ekran görüntüsü pikselinden mantıksal ekran pikseline çevir
					const apiScale = await getApiScale();
					await win.resize(new Size(Math.round(size[0] / apiScale), Math.round(size[1] / apiScale)));
					break;
				}

				case 'maximize': {
					if (process.platform === 'darwin') {
						throw new Error('macOS has no standard keyboard shortcut for maximize. '
							+ 'Use the resize action with the screen dimensions from system_info, '
							+ 'and move action to position at [0, 0] to fill the screen.');
					}

					// win32 and linux: focus then Super+Up
					await win.focus();
					await setTimeout(300);
					await keyboard.pressKey(Key.LeftSuper, Key.Up);
					await keyboard.releaseKey(Key.LeftSuper, Key.Up);
					break;
				}

				case 'close': {
					await win.focus();
					await setTimeout(300);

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

			const response: Record<string, unknown> = {ok: true, action, matched_title: matchedTitle};
			if (otherCandidates.length > 0) {
				response.other_candidates = otherCandidates;
				response.note = 'Matched the first result; other windows also matched the search term.';
			}

			return jsonResult(response as {ok: boolean; action: string; matched_title: string});
		},
	);
}
