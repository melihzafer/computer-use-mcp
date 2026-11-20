import {appendFileSync} from 'node:fs';

export type GuardEvent = {
	tool: string;
	action?: string | undefined;
	outcome: 'allowed' | 'blocked' | 'error';
	detail?: string | undefined;
};

/**
 * Operations considered safe in read-only mode (COMPUTER_USE_READONLY=1).
 * Keys are either 'tool' (whole tool allowed) or 'tool:action'.
 */
const readOnlyAllowed = new Set([
	'computer:get_screenshot',
	'computer:get_cursor_position',
	'computer:zoom',
	'computer:wait',
	'list_windows',
	'system_info',
	'clipboard_read',
	'desktop_state',
	'wait_for',
	'annotated_screenshot',
	'manage_process:list',
	'registry_read',
	'file_system:read',
	'file_system:list',
	'file_system:search',
	'web_scrape',
	'browser_tabs:list',
	'browser_snapshot',
]);

/**
 * Parse COMPUTER_USE_BLOCKED_ACTIONS, a comma-separated list of entries in the
 * form 'tool' (block whole tool) or 'tool:action' (block one action).
 * Parsed on every call so the env can be toggled in tests.
 */
function getBlockedSet(): Set<string> {
	const raw = process.env.COMPUTER_USE_BLOCKED_ACTIONS;
	if (!raw) {
		return new Set();
	}

	return new Set(raw
		.split(',')
		.map((entry) => entry.trim().toLowerCase())
		.filter((entry) => entry.length > 0));
}

/**
 * Append a JSONL audit record if COMPUTER_USE_AUDIT_LOG is set to a file path.
 * Auditing must never block or fail the actual action, so errors are swallowed.
 */
export function auditLog(event: GuardEvent): void {
	const path = process.env.COMPUTER_USE_AUDIT_LOG;
	if (!path) {
		return;
	}

	try {
		appendFileSync(path, `${JSON.stringify({ts: new Date().toISOString(), ...event})}\n`);
	} catch {
		// Audit hatası asla aksiyonu engellememeli
	}
}

/**
 * Throws (with an LLM-friendly message) if the given tool/action is blocked by
 * COMPUTER_USE_BLOCKED_ACTIONS or not permitted in read-only mode.
 * Call this at the top of every tool handler before performing the action.
 */
export function assertActionAllowed(tool: string, action?: string): void {
	const key = action ? `${tool}:${action}`.toLowerCase() : tool.toLowerCase();
	const blocked = getBlockedSet();

	if (blocked.has(tool.toLowerCase()) || blocked.has(key)) {
		auditLog({
			tool, action, outcome: 'blocked', detail: 'COMPUTER_USE_BLOCKED_ACTIONS',
		});
		throw new Error(`'${key}' is disabled on this server via COMPUTER_USE_BLOCKED_ACTIONS. Do not retry this action; use a different approach or inform the user.`);
	}

	if (process.env.COMPUTER_USE_READONLY === '1' && !readOnlyAllowed.has(key) && !readOnlyAllowed.has(tool.toLowerCase())) {
		auditLog({
			tool, action, outcome: 'blocked', detail: 'readonly mode',
		});
		throw new Error(`This server is in read-only mode (COMPUTER_USE_READONLY=1); '${key}' is not permitted. Only read-only operations are available: screenshots (plain/annotated), zoom, wait, wait_for, cursor position, window/desktop state listing, process listing, registry/file/web/browser reads, system info and clipboard reads.`);
	}
}

/**
 * Parse COMPUTER_USE_ALLOWED_APPS into a list of lowercased substrings.
 * When this list is empty the allowlist feature is OFF (input always permitted).
 * Each entry is matched as a case-insensitive substring against the foreground
 * window title, so e.g. 'notepad' matches 'Untitled - Notepad'.
 */
export function getAllowedApps(): string[] {
	const raw = process.env.COMPUTER_USE_ALLOWED_APPS;
	if (!raw) {
		return [];
	}

	return raw
		.split(',')
		.map((entry) => entry.trim().toLowerCase())
		.filter((entry) => entry.length > 0);
}

/**
 * Decide whether input is permitted given the current foreground window title.
 * - If the allowlist is empty, the feature is off and this always returns true.
 * - If the allowlist is set, returns true only when activeTitle contains one of
 *   the allowed substrings. A null/empty title fails closed (returns false) so a
 *   model cannot act while we are unsure which app is focused.
 */
export function isAppAllowed(activeTitle: string | null | undefined): boolean {
	const allowed = getAllowedApps();
	if (allowed.length === 0) {
		return true;
	}

	if (!activeTitle) {
		return false;
	}

	const lower = activeTitle.toLowerCase();
	return allowed.some((entry) => lower.includes(entry));
}

/**
 * Throw an LLM-friendly error if COMPUTER_USE_ALLOWED_APPS is set and the given
 * foreground window is not on the allowlist. No-op when the feature is off.
 * Call this for INPUT actions only (clicks, typing, keys, drags, scroll) — pass
 * the current foreground window title (or null if it could not be determined).
 */
export function assertActiveAppAllowed(tool: string, action: string | undefined, activeTitle: string | null | undefined): void {
	const allowed = getAllowedApps();
	if (allowed.length === 0) {
		return;
	}

	if (!isAppAllowed(activeTitle)) {
		auditLog({
			tool, action, outcome: 'blocked', detail: `app not allowed: ${activeTitle ?? 'unknown'}`,
		});
		const titleText = activeTitle ? `The focused window is "${activeTitle}".` : 'The focused window could not be determined.';
		throw new Error(`Input is restricted to specific applications (COMPUTER_USE_ALLOWED_APPS=${allowed.join(',')}). ${titleText} `
			+ 'Focus an allowed application first (use list_windows and manage_window with action "focus"), then retry.');
	}
}
