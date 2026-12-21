/**
 * v1 guard API as a thin compatibility shim over the V2 policy engine
 * (M2.4 / WS2.4).
 *
 * Every export keeps its v1 signature and its tested behaviour (the guard
 * tests pass unmodified); the decisions now come from the engine instead of
 * a duplicated v1 copy:
 *
 * - assertActionAllowed → loadPolicy() + policy/target.isActionAllowed,
 *   with the action's policy tier resolved from the catalog
 *   (core/catalog.ts is the single source of truth for tiers). v1
 *   precedence is kept: an explicit blockedActions entry denies first,
 *   then the observe (read-only) profile, then the capability gates.
 * - isAppAllowed / assertActiveAppAllowed / hasAppAllowlist consume the
 *   effective policy's allowedApps. The engine's env layer mirrors
 *   getAllowedApps byte-for-byte, so env-only configs behave exactly as
 *   in v1; a policy file can now also set the list. The M1 token/exe
 *   matching itself is untouched.
 * - auditLog / getPolicyWarnings consume the engine's memoized result, so
 *   a policy file configuring them is honoured too, and system_info sees
 *   the FULL warning set (file + env), not just the env parsers' output.
 *
 * The strict boolean/blocklist parsers STAY here and stay exported: the
 * engine's legacy env layer (policy/legacyEnv.ts) imports them, so
 * READONLY and BLOCKED_ACTIONS keep exactly one parser each and this shim
 * can never drift from the engine. That closes a module cycle
 * guard → engine → legacyEnv → guard; every cross-reference is a hoisted
 * function declaration used only at call time, never during module
 * evaluation, so the cycle is safe under Node ESM.
 *
 * Memoization: this file adds no cache of its own. Every decision calls
 * loadPolicy(), which memoizes on an env hash (the legacy var set plus the
 * policy-file inputs); a changed env var invalidates it on the next call
 * without any reset. Editing the policy FILE alone does not invalidate the
 * engine cache by design (see policy/engine.ts).
 *
 * Documented divergences from v1 (deliberate, see policy/profiles.ts):
 * READONLY maps to the observe profile where EVERY non-'read' tier is
 * denied — v1's read-only exceptions for web_scrape, file_system and
 * registry_read are gone ("READONLY blocks web") — and the non-observe
 * profiles now enforce the tier gates (network/shell/fs/recording/browser)
 * that v1 only checked inside the gated tools themselves.
 */
import {TOOL_CATALOG} from '../core/catalog.js';
import {toolError} from '../core/errors.js';
import type {ActionTier, PolicyConfig, ToolCatalogEntry} from '../core/types.js';
import {POLICY_FILE_ENV, loadPolicy} from '../policy/engine.js';
import {isActionAllowed} from '../policy/target.js';
import {appendAuditRecord} from '../audit/writer.js';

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
 * ONE strict parser for boolean-like policy variables. Exported and
 * consumed by the engine's legacy env layer (policy/legacyEnv.ts), so the
 * shim and the engine share a single source of truth.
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

/**
 * Boolean form of the strict READONLY env parser, used by system_info and
 * by the shim's denial copy. This reflects the ENV VAR only; the EFFECTIVE
 * read-only state is the observe profile (`loadPolicy().policy.profile
 * === 'observe'`), which the engine can also reach through a policy file
 * or an invalid-config fallback.
 */
export function isReadOnlyEnabled(raw: string | undefined = process.env.COMPUTER_USE_READONLY): boolean {
	return parseReadOnlyPolicy(raw).enabled;
}

/**
 * Parse COMPUTER_USE_BLOCKED_ACTIONS, a comma-separated list of entries in the
 * form 'tool' (block whole tool) or 'tool:action' (block one action).
 * Exported and consumed by the engine's legacy env layer, so there is only
 * this one parser. Unknown/malformed entries are skipped and reported as
 * warnings — they must never crash the server nor silently disable the
 * whole list. (The FILE layer deliberately KEEPS unknown entries instead —
 * they can only ever block; see policy/schema.ts.)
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

// ─── Engine-backed policy surface ────────────────────────────────────────────

/**
 * All current policy warnings, for surfacing in system_info. Engine-backed:
 * the full set from the file and env layers (READONLY/BLOCKED_ACTIONS
 * parser warnings, toolset/flag/port complaints, file issues), not just
 * the two env parsers v1 knew about. Config mistakes are visible to the
 * model/user instead of being silently swallowed.
 */
export function getPolicyWarnings(): string[] {
	return loadPolicy().policy.warnings.map((warning) => warning.message);
}

/**
 * Fatal policy load errors (invalid/unreadable policy file → the observe
 * fallback), for surfacing in system_info alongside the warnings. Empty
 * when the config was clean; never blocks startup.
 */
export function getPolicyErrors(): string[] {
	return loadPolicy().errors.map((error) => error.message);
}

/**
 * Append a JSONL audit record when the effective policy configures an
 * audit log path (COMPUTER_USE_AUDIT_LOG passthrough or the policy file's
 * auditLog). Thin delegate over the M6 audit writer (audit/writer.ts):
 *
 * - `best-effort` (default): the record is queued and written
 *   asynchronously; write failures are swallowed and never fail the
 *   action (v1 parity).
 * - `required` (COMPUTER_USE_AUDIT_MODE=required or the policy file's
 *   auditMode): the record is written synchronously and an unwritable or
 *   unconfigured log THROWS — the action being audited is refused (fail
 *   closed, nothing silently dropped).
 */
export function auditLog(event: GuardEvent): void {
	const {auditLog: path, auditMode} = loadPolicy().policy;
	appendAuditRecord(path, event, auditMode);
}

/**
 * The effective audit log path (COMPUTER_USE_AUDIT_LOG or the policy
 * file's auditLog; undefined when no audit log is configured). Used by
 * the file_system write gate to keep the log — and its rotated
 * `audit.log.N` siblings — off the writable surface.
 */
export function getAuditLogPath(): string | undefined {
	return loadPolicy().policy.auditLog;
}

// ─── Action enforcement (engine + catalog tiers) ─────────────────────────────

/** Catalog index: tool name (lowercase, as registered) → its entry. */
const CATALOG_BY_TOOL = new Map<string, ToolCatalogEntry>(TOOL_CATALOG.map((entry) => [entry.name, entry] as const));

/**
 * The policy tier for one call, from the catalog's per-action map (the
 * single source of truth). The explicit action key first, then the
 * reserved '*' key; 'read' when neither exists. A tool called without its
 * action parameter can then only be treated as an observation — in
 * practice the SDK's schema layer rejects a missing/unknown action for
 * action-ful tools before the handler (and therefore the guard) ever runs,
 * and the remaining callers (wait_for, the guard tests' tool-only calls)
 * are exactly the observation-shaped ones.
 */
function resolveTier(entry: ToolCatalogEntry, actionKey: string | undefined): ActionTier {
	if (actionKey !== undefined) {
		const explicit = entry.actionTiers[actionKey];
		if (explicit !== undefined) {
			return explicit;
		}
	}

	return entry.actionTiers['*'] ?? 'read';
}

/**
 * Explicit blockedActions match, mirroring policy/target.ts's loop
 * byte-for-byte (a 'tool' entry blocks the whole tool, 'tool:action'
 * blocks one action; case-insensitive on both sides — file entries keep
 * their case, the compare lowercases). v1 precedence keeps a blocked-entry
 * denial ahead of every other gate; policy.blockedActions composes the
 * env and file lists, so a file can never lift an operator's block.
 */
function isBlockedByList(policy: PolicyConfig, toolKey: string, actionKey: string | undefined): boolean {
	for (const entry of policy.blockedActions) {
		const blocked = entry.toLowerCase();
		if (blocked === toolKey) {
			return true;
		}

		if (actionKey !== undefined && blocked === `${toolKey}:${actionKey}`) {
			return true;
		}
	}

	return false;
}

/** Where the policy file lives, for the enable-it guidance in denial copy. */
const DEFAULT_POLICY_FILE_HINT = '%APPDATA%/computer-use-mcp/policy.json';

/**
 * How to enable a tier the active profile denies — the actionable half of
 * the capability-denial message (the V2 tier gates that v1 checked only
 * inside the gated tools).
 */
function capabilityGuidance(tier: ActionTier, toolKey: string, policy: PolicyConfig): string {
	if (toolKey === 'browser_eval') {
		return 'Browser eval is hard-gated: set COMPUTER_USE_ENABLE_BROWSER_EVAL=1 in the MCP server process environment '
			+ '(or enable it in the policy file) and use a profile that permits browser control (unrestricted), then restart the server.';
	}

	switch (tier) {
		case 'network':
			return `Network egress is off under the '${policy.profile}' profile; it is available under power or unrestricted. `
				+ `Set "profile": "power" (or "unrestricted") in the policy file (path from ${POLICY_FILE_ENV}, default ${DEFAULT_POLICY_FILE_HINT}), then restart the server.`;
		case 'shell':
			return 'The shell capability is disabled by default. Set COMPUTER_USE_ENABLE_SHELL=1 in the MCP server process environment '
				+ '(or enable it in the policy file), then restart the server.';
		case 'filesystem':
			return 'Filesystem access is disabled by default. Set COMPUTER_USE_ENABLE_FS=1 in the MCP server process environment '
				+ '(or enable it in the policy file), then restart the server.';
		case 'recording':
			return 'Recording is disabled by default. Set COMPUTER_USE_ENABLE_RECORDING=1 in the MCP server process environment '
				+ '(or enable it in the policy file), then restart the server.';
		case 'browser':
			return 'Browser control is restricted to the unrestricted profile; browser reads (browser_snapshot, browser_tabs '
				+ `with action list) remain available. Set "profile": "unrestricted" in the policy file (path from ${POLICY_FILE_ENV}, `
				+ `default ${DEFAULT_POLICY_FILE_HINT}), then restart the server.`;
		// Unreachable under the engine's non-observe gates (read/write/
		// destructive/registry/process are in-surface everywhere else);
		// listed so the switch stays exhaustive when tiers evolve.
		case 'read':
		case 'write':
		case 'destructive':
		case 'registry':
		case 'process':
			return `The policy tier '${tier}' is not permitted under the '${policy.profile}' profile.`;
	}
}

/**
 * Throws (with an LLM-friendly message) if the given tool/action is
 * denied by the effective policy: an explicit blockedActions entry first
 * (v1 text verbatim), then the observe/read-only profile, then the
 * capability tier gates (network/shell/fs/recording/browser control).
 * Call this at the top of every tool handler before performing the action.
 */
export function assertActionAllowed(tool: string, action?: string): void {
	const {policy, errors} = loadPolicy();
	const toolKey = tool.toLowerCase();
	const actionKey = action === undefined ? undefined : action.toLowerCase();
	const key = actionKey === undefined ? toolKey : `${toolKey}:${actionKey}`;

	if (isBlockedByList(policy, toolKey, actionKey)) {
		auditLog({
			tool, action, outcome: 'blocked', detail: 'COMPUTER_USE_BLOCKED_ACTIONS',
		});
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError(
			'POLICY_DENIED',
			`'${key}' is disabled on this server via COMPUTER_USE_BLOCKED_ACTIONS. Do not retry this action; use a different approach or inform the user.`,
			{hint: `The operator can re-enable it by removing '${key}' from COMPUTER_USE_BLOCKED_ACTIONS (or the policy file's blockedActions) and restarting the server.`},
		);
	}

	const entry = CATALOG_BY_TOOL.get(toolKey);
	if (entry === undefined) {
		// No catalog entry → no known tier: fail closed exactly like a junk
		// tier in policy/target.ts, never v1's silent allow. In-tree callers
		// only pass registered (catalog) names, so this is a defensive arm.
		auditLog({
			tool, action, outcome: 'blocked', detail: 'unknown tool',
		});
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError(
			'POLICY_DENIED',
			`'${key}' is not a known tool on this server. Do not retry this action; use a different approach or inform the user.`,
			{hint: 'Check the tool name against the tools this server lists.'},
		);
	}

	const tier = resolveTier(entry, actionKey);
	if (isActionAllowed(policy, toolKey, actionKey, tier)) {
		return;
	}

	if (policy.profile === 'observe') {
		auditLog({
			tool, action, outcome: 'blocked', detail: 'readonly mode',
		});
		// v1 error text; the surface list now reflects what the observe
		// profile actually allows (every 'read'-tier catalog entry) instead
		// of v1's stale registry/file/web claims.
		const cause = isReadOnlyEnabled() ? 'COMPUTER_USE_READONLY=1' : 'the active observe profile';
		const firstError = errors[0];
		const errorNote = firstError === undefined ? '' : ` (Policy configuration error: ${firstError.message})`;
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError(
			'POLICY_DENIED',
			`This server is in read-only mode (${cause}); '${key}' is not permitted. Only read-only operations are available: `
			+ 'screenshots (plain/annotated), zoom, wait, wait_for, cursor position, window/desktop state and UI element listing, '
			+ 'OCR, display and macro listing, system info, clipboard reads, and browser reads (browser_snapshot, browser_tabs '
			+ `with action "list").${errorNote}`,
			{hint: 'The operator can leave read-only mode by unsetting COMPUTER_USE_READONLY and choosing a non-observe profile in the policy file, then restarting the server.'},
		);
	}

	auditLog({
		tool, action, outcome: 'blocked', detail: `policy profile '${policy.profile}' (tier '${tier}')`,
	});
	// eslint-disable-next-line @typescript-eslint/only-throw-error
	throw toolError(
		'POLICY_DENIED',
		`'${key}' is disabled under the active policy profile '${policy.profile}'. ${capabilityGuidance(tier, toolKey, policy)} `
		+ 'Do not retry this action; use a different approach or inform the user.',
		{hint: 'Ask the user to enable it as described and restart the MCP server; until then use a different approach.'},
	);
}

// ─── Application allowlist ───────────────────────────────────────────────────

/**
 * Parse COMPUTER_USE_ALLOWED_APPS into a list of lowercased entries.
 * - A bare entry (e.g. 'notepad') identifies a process executable.
 * - A 'title:' entry (e.g. 'title:untitled') matches a window title.
 * - An 'exe:' entry (e.g. 'exe:notepad') matches the process executable;
 *   a trailing '.exe' is optional on either side.
 * When this list is empty the allowlist feature is OFF (input always permitted).
 *
 * This is the raw ENV parser, byte-identical to the engine's env layer
 * (pinned by the legacyEnv parity test); for the EFFECTIVE list — a policy
 * file's allowedApps wins over the env var — use the engine via
 * {@link isAppAllowed} / {@link hasAppAllowlist}.
 */
export function getAllowedApps(): string[] {
	const raw = process.env.COMPUTER_USE_ALLOWED_APPS;
	// An unresolved MCPB `${user_config.*}` placeholder is not a value (the policy
	// engine drops it too); treating it as an allowlist entry would block every app.
	if (!raw || raw.includes('${user_config.')) {
		return [];
	}

	return raw
		.split(',')
		.map((entry) => entry.trim().toLowerCase())
		.filter((entry) => entry.length > 0);
}

/**
 * Cheap gate for call sites: true when the EFFECTIVE policy configures at
 * least one allowed app (COMPUTER_USE_ALLOWED_APPS or the policy file's
 * allowedApps). Use this to decide whether the (comparatively costly)
 * foreground-executable lookup is needed before calling
 * {@link assertActiveAppAllowed} — when it returns false, the guard is a
 * no-op and the lookup can be skipped entirely.
 */
export function hasAppAllowlist(): boolean {
	return loadPolicy().policy.allowedApps.length > 0;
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
 * The allowlist is the effective policy's allowedApps (the engine layers
 * COMPUTER_USE_ALLOWED_APPS byte-identically to the v1 parser; a policy
 * file can also set it); the matching itself is the untouched M1 logic:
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
	const allowed = loadPolicy().policy.allowedApps;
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
 * Throw an LLM-friendly error if the effective policy configures an app
 * allowlist (COMPUTER_USE_ALLOWED_APPS or the policy file) and the given
 * foreground window is not on it. No-op when the feature is off.
 * Call this for INPUT actions only (clicks, typing, keys, drags, scroll) — pass
 * the current foreground window title (and, when available, its executable).
 */
export function assertActiveAppAllowed(
	tool: string,
	action: string | undefined,
	activeTitle: string | null | undefined,
	processExe?: string | null,
): void {
	const allowed = loadPolicy().policy.allowedApps;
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

/**
 * Throw a POLICY_DENIED {@link ToolError} when the effective policy configures
 * an app allowlist and the window under an input POINT is not on it (M4.4).
 * No-op when the feature is off.
 *
 * Unlike {@link assertActiveAppAllowed} (which gates on the FOREGROUND
 * window), this gates on the window actually sitting under the coordinates
 * about to receive input — the case the foreground check misses, e.g. a
 * click aimed at a non-allowed window that merely happens to be visible.
 * Because the point identity is resolved by the OS, not inferred from a
 * title, a missing/empty `pointExe` fails closed BEFORE any matching: a
 * spoofable window title must never grant point input. With a real exe the
 * untouched M1 matching applies via {@link isAppAllowed} (`title:` entries
 * match titles, `exe:`/bare entries match the executable).
 */
export function assertPointAppAllowed(
	tool: string,
	action: string | undefined,
	pointTitle: string | undefined,
	pointExe: string | undefined,
): void {
	const allowed = loadPolicy().policy.allowedApps;
	if (allowed.length === 0) {
		return;
	}

	// Fail closed before any matching: without a process identity the point
	// can never be verified, and a title alone is spoofable.
	const hasPointExe = typeof pointExe === 'string' && pointExe.trim().length > 0;
	if (!hasPointExe) {
		auditLog({
			tool,
			action,
			outcome: 'blocked',
			detail: `no process identity at point: ${pointTitle ?? 'unknown'}`,
		});
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError(
			'POLICY_DENIED',
			`Input at this point is restricted to allowed applications (COMPUTER_USE_ALLOWED_APPS=${allowed.join(',')}). `
			+ `The window at the target point ("${pointTitle ?? 'unknown'}") has no readable process identity, so it cannot be verified. `
			+ 'Pick a point over an allowed application, or ask the user to extend the allowlist. Do not retry the same point.',
		);
	}

	if (!isAppAllowed(pointTitle, pointExe)) {
		auditLog({
			tool,
			action,
			outcome: 'blocked',
			detail: `app not allowed at point: ${pointTitle ?? 'unknown'} (${pointExe})`,
		});
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError(
			'POLICY_DENIED',
			`Input at this point is restricted to allowed applications (COMPUTER_USE_ALLOWED_APPS=${allowed.join(',')}). `
			+ `The window at the target point is "${pointTitle ?? 'unknown'}" (process "${pointExe}"), which is not on the allowlist. `
			+ 'Pick a point over an allowed application instead, or ask the user to add this application to the allowlist. '
			+ 'Do not retry the same point.',
		);
	}
}
