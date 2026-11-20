import {appendFileSync} from 'node:fs';

export type GuardEvent = {
	tool: string;
	action?: string | undefined;
	outcome: 'allowed' | 'blocked' | 'error';
	detail?: string | undefined;
};

/** Result of parsing a boolean-like policy variable. `warning` is never fatal. */
export type PolicyFlagParse = {
	enabled: boolean;
	warning?: string | undefined;
};

/** Result of parsing COMPUTER_USE_BLOCKED_ACTIONS. Unknown entries are warnings. */
export type BlockedActionsParse = {
	entries: Set<string>;
	warnings: string[];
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
	// V2 read-only additions (WS1.6): observation-only tools.
	'ocr',
	'list_ui_elements',
	'list_displays',
	'macro_list',
]);

/** Tool names that may appear in COMPUTER_USE_BLOCKED_ACTIONS. */
const knownTools = new Set([
	'computer',
	'list_windows',
	'manage_window',
	'open_application',
	'clipboard_read',
	'clipboard_write',
	'system_info',
	'computer_batch',
	'list_ui_elements',
	'ocr',
	'list_displays',
	'macro_save',
	'macro_list',
	'macro_run',
	'record_start',
	'record_stop',
	'desktop_state',
	'wait_for',
	'annotated_screenshot',
	'fill_form',
	'multi_select',
	'virtual_desktop',
	'run_powershell',
	'manage_process',
	'notify',
	'registry_read',
	'file_system',
	'web_scrape',
	'browser_tabs',
	'browser_navigate',
	'browser_snapshot',
	'browser_click',
	'browser_type',
	'browser_eval',
]);

const TRUE_VALUES = new Set(['1', 'true', 'yes', 'on']);
const FALSE_VALUES = new Set(['0', 'false', 'no', 'off', '']);

/**
 * ONE strict parser for boolean-like policy variables. Used by guard.ts and
 * system.ts so the two copies can never drift again.
 *
 * Accepted (case-insensitive, surrounding whitespace ignored):
 *   1/0/true/false/yes/no/on/off/''
 * An unrecognised value NEVER fails open: for a "restrict" flag such as
 * READONLY it returns enabled:true and carries a warning for system_info.
 */
export function parsePolicyFlag(raw: string | undefined, name: string, failClosed: boolean): PolicyFlagParse {
	if (raw === undefined) {
		return {enabled: false};
	}

	const value = raw.trim().toLowerCase();
	if (TRUE_VALUES.has(value)) {
		return {enabled: true};
	}

	if (FALSE_VALUES.has(value)) {
		return {enabled: false};
	}

	return {
		enabled: failClosed,
		warning: `${name} has an unrecognised value ${JSON.stringify(raw)}. Accepted values: 1, 0, true, false, yes, no, on, off or an empty string. ${failClosed ? 'Failing closed (restriction enforced).' : 'Failing closed (restriction lifted is not allowed).'}`,
	};
}

/** Strict READONLY flag. Unknown values enforce read-only and emit a warning. */
export function parseReadOnlyPolicy(raw: string | undefined): PolicyFlagParse {
	return parsePolicyFlag(raw, 'COMPUTER_USE_READONLY', true);
}

/** Boolean form used by enforcement code and by system_info. */
export function isReadOnlyEnabled(raw: string | undefined = process.env.COMPUTER_USE_READONLY): boolean {
	return parseReadOnlyPolicy(raw).enabled;
}

/**
 * Parse COMPUTER_USE_BLOCKED_ACTIONS, a comma-separated list of entries in the
 * form 'tool' (block whole tool) or 'tool:action' (block one action).
 * Parsed on every call so the env can be toggled in tests.
 *
 * Unknown/malformed entries are skipped and reported as warnings — they must
 * never crash the server nor silently disable the whole list.
 */
export function parseBlockedActions(raw: string | undefined): BlockedActionsParse {
	const entries = new Set<string>();
	const warnings: string[] = [];
	if (!raw) {
		return {entries, warnings};
	}

	const ENTRY_RE = /^[a-z0-9_-]+(?::[a-z0-9_-]+)?$/;
	for (const piece of raw.split(',')) {
		const entry = piece.trim().toLowerCase();
		if (entry.length === 0) {
			continue;
		}

		const tool = entry.split(':', 1)[0] ?? '';
		if (!ENTRY_RE.test(entry) || !knownTools.has(tool)) {
			warnings.push(`COMPUTER_USE_BLOCKED_ACTIONS: ignoring unknown or malformed entry ${JSON.stringify(piece.trim())}.`);
			continue;
		}

		entries.add(entry);
	}

	return {entries, warnings};
}

function getBlockedSet(): Set<string> {
	return parseBlockedActions(process.env.COMPUTER_USE_BLOCKED_ACTIONS).entries;
}

/**
 * All current policy warnings, for surfacing in system_info. Config mistakes
 * are visible to the model/user instead of being silently swallowed.
 */
export function getPolicyWarnings(): string[] {
	const warnings: string[] = [];
	const ro = parseReadOnlyPolicy(process.env.COMPUTER_USE_READONLY);
	if (ro.warning) {
		warnings.push(ro.warning);
	}

	warnings.push(...parseBlockedActions(process.env.COMPUTER_USE_BLOCKED_ACTIONS).warnings);
	return warnings;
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

	if (isReadOnlyEnabled() && !readOnlyAllowed.has(key) && !readOnlyAllowed.has(tool.toLowerCase())) {
		auditLog({
			tool, action, outcome: 'blocked', detail: 'readonly mode',
		});
		throw new Error(`This server is in read-only mode (COMPUTER_USE_READONLY=1); '${key}' is not permitted. Only read-only operations are available: screenshots (plain/annotated), zoom, wait, wait_for, cursor position, window/desktop state listing, process listing, registry/file/web/browser reads, system info and clipboard reads.`);
	}
}

/**
 * Parse COMPUTER_USE_ALLOWED_APPS into a list of lowercased entries.
 * - A bare entry (e.g. 'notepad') identifies a process executable.
 * - A 'title:' entry (e.g. 'title:untitled') matches a window title.
 * - An 'exe:' entry (e.g. 'exe:notepad') matches the process executable;
 *   a trailing '.exe' is optional on either side.
 * When this list is empty the allowlist feature is OFF (input always permitted).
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
 * Cheap gate for call sites: true when COMPUTER_USE_ALLOWED_APPS configures
 * at least one entry. Use this to decide whether the (comparatively costly)
 * foreground-executable lookup is needed before calling
 * {@link assertActiveAppAllowed} — when it returns false, the guard is a no-op
 * and the lookup can be skipped entirely.
 */
export function hasAppAllowlist(): boolean {
	return getAllowedApps().length > 0;
}

/** Case-insensitive phrase tokens; dots/underscores/hyphens stay intra-token. */
function tokenizePhrase(text: string | null | undefined): string[] {
	if (!text) {
		return [];
	}

	return text.toLowerCase().match(/[a-z0-9]+(?:[._-][a-z0-9]+)*/g) ?? [];
}

/** Sliding-window token-sequence match using a caller-supplied equality. */
function phraseMatchesAt(
	haystack: string[],
	needle: string[],
	tokenEquals: (a: string, b: string) => boolean,
): boolean {
	if (needle.length === 0 || haystack.length < needle.length) {
		return false;
	}

	for (let i = 0; i <= haystack.length - needle.length; i += 1) {
		if (needle.every((token, j) => tokenEquals(token, haystack[i + j]!))) {
			return true;
		}
	}

	return false;
}

/** Case-insensitive token-boundary match; never a raw substring match. */
function matchesTokenPhrase(entry: string, text: string | null | undefined): boolean {
	return phraseMatchesAt(tokenizePhrase(text), tokenizePhrase(entry), (a, b) => a === b);
}

/** Strip one trailing '.exe' so 'notepad' and 'notepad.exe' compare equal. */
function stripExeExtension(token: string): string {
	return token.endsWith('.exe') ? token.slice(0, -'.exe'.length) : token;
}

function exeTokenEquals(entryToken: string, exeToken: string): boolean {
	if (entryToken === exeToken) {
		return true;
	}

	// A trailing '.exe' is optional on EITHER side: entry 'notepad' matches
	// exe 'notepad.exe' (and 'exe:notepad.exe' matches a bare 'notepad'
	// process name), but a different stem never matches ('notepadish' is
	// not 'notepad', and 'notepad.dll' is not 'notepad.exe').
	const entryStem = stripExeExtension(entryToken);
	const exeStem = stripExeExtension(exeToken);
	return entryStem.length > 0 && entryStem === exeStem;
}

/**
 * Token-boundary match for EXECUTABLE identities (M1 F1). Identical to
 * matchesTokenPhrase except a trailing '.exe' is optional on either side, so
 * `exe:notepad` matches a foreground executable of 'notepad.exe'.
 */
function matchesExePhrase(entry: string, processExe: string | null | undefined): boolean {
	return phraseMatchesAt(tokenizePhrase(processExe), tokenizePhrase(entry), exeTokenEquals);
}

/**
 * Decide whether input is permitted for the current foreground application.
 * - If the allowlist is empty, the feature is off and this always returns true.
 * - With a known process executable, bare entries match ONLY that executable
 *   (a trailing '.exe' is optional on either side); window titles are
 *   consulted only for explicit `title:` entries.
 * - Legacy callers that cannot supply an exe fall back to token-boundary
 *   matching against the title (kept for backwards compatibility; raw substring
 *   matching is gone — a title like "Notepadish" no longer matches "notepad").
 * - `exe:` entries never title-match; a null/empty identity fails closed.
 * - A null/empty identity fails closed (returns false).
 */
export function isAppAllowed(activeTitle: string | null | undefined, processExe?: string | null): boolean {
	const allowed = getAllowedApps();
	if (allowed.length === 0) {
		return true;
	}

	const hasExe = typeof processExe === 'string' && processExe.trim().length > 0;
	if (!hasExe && !activeTitle) {
		return false;
	}

	return allowed.some((entry) => {
		if (entry.startsWith('title:')) {
			return matchesTokenPhrase(entry.slice('title:'.length), activeTitle);
		}

		if (entry.startsWith('exe:')) {
			// Fail closed when the executable is unknown: exe: entries never
			// fall back to title matching (a spoofed title must not grant them).
			return hasExe && matchesExePhrase(entry.slice('exe:'.length), processExe);
		}

		// Bare entry: executable when known, title fallback for legacy callers.
		return hasExe
			? matchesExePhrase(entry, processExe)
			: matchesTokenPhrase(entry, activeTitle);
	});
}

/**
 * Throw an LLM-friendly error if COMPUTER_USE_ALLOWED_APPS is set and the given
 * foreground window is not on the allowlist. No-op when the feature is off.
 * Call this for INPUT actions only (clicks, typing, keys, drags, scroll) — pass
 * the current foreground window title (and, when available, its executable).
 */
export function assertActiveAppAllowed(
	tool: string,
	action: string | undefined,
	activeTitle: string | null | undefined,
	processExe?: string | null,
): void {
	const allowed = getAllowedApps();
	if (allowed.length === 0) {
		return;
	}

	if (!isAppAllowed(activeTitle, processExe)) {
		auditLog({
			tool, action, outcome: 'blocked', detail: `app not allowed: ${activeTitle ?? 'unknown'}`,
		});
		const titleText = activeTitle ? `The focused window is "${activeTitle}".` : 'The focused window could not be determined.';
		throw new Error(`Input is restricted to specific applications (COMPUTER_USE_ALLOWED_APPS=${allowed.join(',')}). ${titleText} `
			+ 'Focus an allowed application first (use list_windows and manage_window with action "focus"), then retry.');
	}
}
