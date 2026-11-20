import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {z} from 'zod';
import * as os from 'node:os';
import {screen, getActiveWindow} from '@nut-tree-fork/nut-js';
import {
	assertActionAllowed, auditLog, getAllowedApps, getPolicyErrors, getPolicyWarnings, isAppAllowed, isReadOnlyEnabled,
} from '../utils/guard.js';
import {jsonResult} from '../utils/response.js';
import {logicalScreenshotFrame} from './screenspace.helpers.js';

export function registerSystem(server: McpServer): void {
	server.registerTool(
		'system_info',
		{
			title: 'System Info',
			description: 'Get OS, screen resolution and environment info. Call once at the start of a session to understand the machine.',
			inputSchema: z.object({}).strict(),
			annotations: {readOnlyHint: true},
		},
		async () => {
			assertActionAllowed('system_info');

			// Screen dimensions (M3.6): the geometry now flows through the one
			// coordinate model — the logical screenshot-space frame every other
			// consumer (window, uia, annotate, macros) maps through. The REPORTED
			// values are unchanged (nut-js logical dims, 0 on failure); the frame
			// build hardens the read: degenerate 0/NaN dims now fail closed into
			// the existing {0, 0} report instead of flowing on as "geometry".
			// A later milestone attaches frame metadata here without touching
			// the output shape.
			let screenWidth = 0;
			let screenHeight = 0;
			try {
				const [width, height] = await Promise.all([screen.width(), screen.height()]);
				logicalScreenshotFrame({logicalWidth: width, logicalHeight: height, capturedAt: Date.now()});
				screenWidth = width;
				screenHeight = height;
			} catch {
				// Screen detection is best-effort
			}

			// Active window title
			let activeWindowTitle: string | null = null;
			try {
				const activeWin = await getActiveWindow();
				activeWindowTitle = await activeWin.getTitle();
			} catch {
				// Best-effort
			}

			auditLog({tool: 'system_info', outcome: 'allowed'});

			// Allowlist durumunu hesapla
			const allowedApps = getAllowedApps();
			const inputRestricted = allowedApps.length > 0;
			const activeWindowAllowed = isAppAllowed(activeWindowTitle);

			// Policy config hataları (bilinmeyen READONLY/BLOCKED_ACTIONS değerleri) sessizce yutulmaz.
			const policyWarnings = getPolicyWarnings();
			// Geçersiz/okunamayan politika dosyası gibi ölümcül yükleme hataları da görünür (observe fallback).
			const policyErrors = getPolicyErrors();

			// Kısıtlı mod aktifken pencere izin listesinde değilse model için açıklayıcı not ekle
			const restrictionNote = (inputRestricted && !activeWindowAllowed)
				? `Input is currently blocked: the focused window ("${activeWindowTitle ?? 'unknown'}") is not on the allowed-apps list `
				+ `(COMPUTER_USE_ALLOWED_APPS=${allowedApps.join(',')}). `
				+ 'To unblock input, focus an allowed application: use list_windows to find the window, '
				+ 'then call manage_window with action "focus" to bring it to the foreground.'
				: undefined;

			return jsonResult({
				platform: process.platform,
				os_release: os.release(),
				arch: process.arch,
				screen: {width: screenWidth, height: screenHeight},
				active_window_title: activeWindowTitle,
				node_version: process.version,
				readonly_mode: isReadOnlyEnabled(),
				blocked_actions: process.env.COMPUTER_USE_BLOCKED_ACTIONS ?? null,
				allowed_apps: allowedApps,
				input_restricted: inputRestricted,
				active_window_allowed: activeWindowAllowed,
				policy_warnings: policyWarnings,
				policy_errors: policyErrors,
				...(restrictionNote !== undefined ? {note: restrictionNote} : {}),
			});
		},
	);
}
