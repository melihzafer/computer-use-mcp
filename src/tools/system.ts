import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {z} from 'zod';
import * as os from 'node:os';
import {existsSync} from 'node:fs';
import {screen, getActiveWindow} from '@nut-tree-fork/nut-js';
import {EstopError, getProcessEstop} from '../safety/estop.js';
import {getPlatformCapabilities} from '../platform/capabilities.js';
import {ocrEngineDiagnostics} from '../platform/ocr/engine.js';
import {
	assertActionAllowed, auditLog, getAllowedApps, getPolicyErrors, getPolicyWarnings, isAppAllowed, isReadOnlyEnabled,
} from '../utils/guard.js';
import {jsonResult} from '../utils/response.js';
import {logicalScreenshotFrame} from './screenspace.helpers.js';

// â”€â”€â”€ E-stop status (M6) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

/**
 * The `estop` block served by `system_info` and the `status://current`
 * resource (M6): one read of the process e-stop.
 */
export type EstopStatus = {
	/** True while the e-stop latch is on â€” the operator halted this server. */
	stopped: boolean;
	/** Which trigger engaged the stop (`hotkey` | `stop-file` | `signal`); null while clear. */
	stopped_source: string | null;
	/** The configured hotkey (`ctrl+alt+q` default); null when the hotkey trigger is disabled. */
	hotkey: string | null;
	/**
	 * True when the hotkey trigger is configured (resolved keys
	 * non-null) â€” serve registers it best-effort at arm time, so this
	 * reports the configuration truth readable from the process estop;
	 * null keys can never register anything.
	 */
	hotkey_registered: boolean;
	/** The resolved stop-file path (env override honoured, `~` expanded). */
	stop_file: string;
	/** Whether the stop file is currently on disk. */
	stop_file_present: boolean;
};

/**
 * Read the process e-stop's status (M6). The latch read goes through the
 * checkpoint: a latched estop refuses its own checkpoint with an
 * {@link EstopError} carrying the frozen stop state â€” the class's only
 * read path for the source, by design (no direct latch getter). Reading
 * never engages anything: a stop file dropped out of band shows up as
 * `stop_file_present` while `stopped` stays false until the server's next
 * real checkpoint latches it.
 */
export function estopStatus(): EstopStatus {
	const estop = getProcessEstop();

	let stoppedSource: string | null = null;
	if (estop.isEngaged()) {
		try {
			estop.checkpoint();
		} catch (error) {
			if (error instanceof EstopError) {
				stoppedSource = error.stop.source;
			}
		}
	}

	let stopFilePresent = false;
	try {
		stopFilePresent = existsSync(estop.stopFile);
	} catch {
		// A probe failure reports absent â€” reading status must never throw.
	}

	return {
		stopped: estop.isEngaged(),
		stopped_source: stoppedSource,
		hotkey: estop.hotkeyKeys,
		hotkey_registered: estop.hotkeyKeys !== null,
		stop_file: estop.stopFile,
		stop_file_present: stopFilePresent,
	};
}

// â”€â”€â”€ system_info â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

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
			// coordinate model â€” the logical screenshot-space frame every other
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

			// Policy config hatalarÄ± (bilinmeyen READONLY/BLOCKED_ACTIONS deÄŸerleri) sessizce yutulmaz.
			const policyWarnings = getPolicyWarnings();
			// GeÃ§ersiz/okunamayan politika dosyasÄ± gibi Ã¶lÃ¼mcÃ¼l yÃ¼kleme hatalarÄ± da gÃ¶rÃ¼nÃ¼r (observe fallback).
			const policyErrors = getPolicyErrors();

			// KÄ±sÄ±tlÄ± mod aktifken pencere izin listesinde deÄŸilse model iÃ§in aÃ§Ä±klayÄ±cÄ± not ekle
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
				estop: estopStatus(),
				ocr: await ocrEngineDiagnostics(),
				capabilities: await getPlatformCapabilities(),
				...(restrictionNote !== undefined ? {note: restrictionNote} : {}),
			});
		},
	);
}
