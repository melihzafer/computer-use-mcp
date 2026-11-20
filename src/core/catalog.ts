/**
 * Static catalog of the 49 tools (M2.1 / WS2.1, extended by M7.2 and M8).
 *
 * One `ToolCatalogEntry` per `ToolName`, in `registerAll` order: the single
 * source of truth for tools/list metadata, README tables, registration-time
 * platform/toolset filtering and `scripts/gen-catalog.mjs`. Pure data — no
 * imports beyond the frozen type contract, no behaviour. Keep in sync with
 * `TOOL_NAMES`; `catalog.test.ts` fails loudly on drift.
 *
 * Field rules (frozen definitions in `src/core/types.ts`):
 *
 * - `toolset` — the group that enables the tool. `core` (19 tools) is the
 *   default surface; the other ten toolsets are opt-in. The M5b refs-first
 *   trio (snapshot/act/wait) is core: it is the preferred Windows
 *   interaction loop, not an opt-in capability. The five M7.2 consolidated
 *   v2 tools (window/app/clipboard/system/batch) are core too — they are
 *   the v2 spellings of core v1 tools, not new capabilities.
 * - `platforms` — where the tool works; WS2.2 skips tools not declared for
 *   the current platform. UIA / Windows-OCR / registry / virtual-desktop /
 *   PowerShell / recording tools are `win32`-only; the rest have real
 *   mac/Linux code paths and run everywhere. Judgment calls are documented
 *   inline (see `manage_process` and `notify` in particular).
 * - `annotations` — all four MCP hints on every entry; they advise clients
 *   and are not a security boundary.
 * - `actionTiers` — exactly one policy tier per schema action, `'*'` for
 *   tools without an action parameter. Capability domains (`network`,
 *   `shell`, `filesystem`, `browser`, `registry`, `process`, `recording`)
 *   take precedence over the effect ladder (`read` < `write` <
 *   `destructive`). Per the frozen contract the `browser` domain covers
 *   browser_* WRITE actions, so read-only browser observations
 *   (`browser_snapshot`, `browser_tabs` 'list') sit on the ladder as
 *   'read'. The M8 cdp_* write actions join the `browser` domain; the
 *   workflow_* tools stay on the effect ladder.
 * - `untrustedOutput` — the tool can return untrusted text (screen text,
 *   clipboard, scraped pages, browser DOM, file contents) that the M6
 *   pipeline fences. Exactly twelve tools; see the note at the bottom of
 *   this file for deliberate exclusions.
 *
 * M7.3 alias marking: the seven v1 tools the M7.2 consolidation replaces
 * keep their full v1 schemas and handlers (nothing is deleted), but their
 * descriptions carry a `[deprecated → <v2 name>]` prefix so tools/list,
 * the manifest and the README all steer the model to the v2 spelling.
 * `V1_ALIASES` in `src/tools/v2/consolidated.ts` is the machine-readable
 * twin of this marking.
 */

import type {Platform, ToolCatalogEntry} from './types.js';

/** The tool has real code paths on every supported platform. */
const ALL_PLATFORMS: readonly Platform[] = ['win32', 'darwin', 'linux'];

/** The tool only works on Windows. */
const WINDOWS_ONLY: readonly Platform[] = ['win32'];

export const TOOL_CATALOG: readonly ToolCatalogEntry[] = [
	{
		name: 'computer',
		title: 'Computer Control',
		description: 'Synthetic mouse and keyboard control plus screenshots: clicks, keys, typing, drag, scroll, zoom, waits and cursor position.',
		toolset: 'core',
		platforms: ALL_PLATFORMS,
		// Synthetic input is 'write' on the frozen effect ladder ("click,
		// type, clipboard, window focus"); no computer action is tiered
		// 'destructive' — a key press CAN destroy, but the catalog classifies
		// the generic action and M6 confirmation is decided per tool:action.
		annotations: {
			readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false,
		},
		actionTiers: {
			key: 'write',
			type: 'write',
			mouse_move: 'write',
			left_click: 'write',
			left_click_drag: 'write',
			right_click: 'write',
			middle_click: 'write',
			double_click: 'write',
			triple_click: 'write',
			scroll: 'write',
			hold_key: 'write',
			left_mouse_down: 'write',
			left_mouse_up: 'write',
			wait: 'read',
			zoom: 'read',
			get_screenshot: 'read',
			get_cursor_position: 'read',
		},
		untrustedOutput: false,
	},
	{
		name: 'list_windows',
		title: 'List Windows',
		description: '[deprecated → window] List all open windows with their titles and positions (screenshot pixel space); use before manage_window. Prefer the v2 window tool with action "list".',
		toolset: 'core',
		platforms: ALL_PLATFORMS,
		annotations: {
			readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false,
		},
		actionTiers: {'*': 'read'},
		untrustedOutput: false,
	},
	{
		name: 'manage_window',
		title: 'Manage Window',
		description: '[deprecated → window] Focus, minimize, maximize, restore, move, resize or close a window by its unique title. Prefer the v2 window tool.',
		toolset: 'core',
		platforms: ALL_PLATFORMS,
		// 'close' sends Alt+F4/Cmd+W and can discard unsaved work — the one
		// 'destructive' core action; destructiveHint follows it. Everything
		// else is recoverable 'write'.
		annotations: {
			readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false,
		},
		actionTiers: {
			focus: 'write',
			minimize: 'write',
			maximize: 'write',
			restore: 'write',
			close: 'destructive',
			move: 'write',
			resize: 'write',
		},
		untrustedOutput: false,
	},
	{
		name: 'open_application',
		title: 'Open Application',
		description: '[deprecated → app] Open an application, file or http(s):// URL by name or path; UNC paths and non-web URI schemes are blocked. Prefer the v2 app tool.',
		toolset: 'core',
		platforms: ALL_PLATFORMS,
		// Accepts http(s):// URLs, but launching is a local desktop action
		// delegated to the OS handler — openWorldHint stays false (the tool
		// itself performs no network egress).
		annotations: {
			readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false,
		},
		actionTiers: {'*': 'write'},
		untrustedOutput: false,
	},
	{
		name: 'clipboard_read',
		title: 'Clipboard Read',
		description: '[deprecated → clipboard] Read the current text content of the clipboard. Prefer the v2 clipboard tool with action "read".',
		toolset: 'core',
		platforms: ALL_PLATFORMS,
		// Clipboard content can come from anywhere (web pages, other apps) —
		// a classic prompt-injection surface, fenced as untrusted text.
		annotations: {
			readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false,
		},
		actionTiers: {'*': 'read'},
		untrustedOutput: true,
	},
	{
		name: 'clipboard_write',
		title: 'Clipboard Write',
		description: '[deprecated → clipboard] Write text to the clipboard; strongly preferred over typing long or special-character text. Prefer the v2 clipboard tool with action "write".',
		toolset: 'core',
		platforms: ALL_PLATFORMS,
		// A pure set-value operation: rewriting the same text leaves the
		// clipboard unchanged, so idempotentHint is true.
		annotations: {
			readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false,
		},
		actionTiers: {'*': 'write'},
		untrustedOutput: false,
	},
	{
		name: 'system_info',
		title: 'System Info',
		description: '[deprecated → system] Get OS, screen resolution, active window and policy/environment info; call once at session start. Prefer the v2 system tool.',
		toolset: 'core',
		platforms: ALL_PLATFORMS,
		annotations: {
			readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false,
		},
		actionTiers: {'*': 'read'},
		untrustedOutput: false,
	},
	{
		name: 'computer_batch',
		title: 'Computer Batch',
		description: '[deprecated → batch] Run up to 50 computer actions in one sequential call, stopping at the first error by default. Prefer the v2 batch tool.',
		toolset: 'core',
		platforms: ALL_PLATFORMS,
		// No top-level action parameter; the whole call is tiered 'write' —
		// the strictest effect any step can produce short of a named
		// destructive action. Read steps inside the batch do not lower it.
		annotations: {
			readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false,
		},
		actionTiers: {'*': 'write'},
		untrustedOutput: false,
	},
	{
		name: 'list_ui_elements',
		title: 'List UI Elements',
		description: 'List a window\'s clickable UI elements with names and screenshot-space coordinates (Windows UIAutomation).',
		toolset: 'perception',
		platforms: WINDOWS_ONLY,
		// UIA element names are screen content authored by whoever controls
		// the focused app — fenced as untrusted text.
		annotations: {
			readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false,
		},
		actionTiers: {'*': 'read'},
		untrustedOutput: true,
	},
	{
		name: 'ocr',
		title: 'Read Screen Text (OCR)',
		description: 'Read text from the screen (or a region) with the built-in Windows OCR engine, returning each line with coordinates.',
		toolset: 'perception',
		platforms: WINDOWS_ONLY,
		// OCR output is verbatim screen text — the definition of untrusted.
		annotations: {
			readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false,
		},
		actionTiers: {'*': 'read'},
		untrustedOutput: true,
	},
	{
		name: 'list_displays',
		title: 'List Displays',
		description: 'List connected displays with 0-based ids, resolutions, positions and DPI scale.',
		toolset: 'core',
		platforms: ALL_PLATFORMS,
		// Real non-win32 path: per-monitor enumeration is Windows-only, but
		// the tool falls back to a single synthetic entry from nut-js screen
		// dimensions, so it genuinely works everywhere.
		annotations: {
			readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false,
		},
		actionTiers: {'*': 'read'},
		untrustedOutput: false,
	},
	{
		name: 'macro_save',
		title: 'Save Macro',
		description: 'Save a named sequence of computer actions as a reusable macro (teach mode).',
		toolset: 'workflow',
		platforms: ALL_PLATFORMS,
		// Default overwrite:false refuses a repeat save, so a repeated call
		// errors instead of being a no-op — idempotentHint false.
		annotations: {
			readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false,
		},
		actionTiers: {'*': 'write'},
		untrustedOutput: false,
	},
	{
		name: 'macro_list',
		title: 'List Macros',
		description: 'List all saved macros with name, action count, description and creation date.',
		toolset: 'workflow',
		platforms: ALL_PLATFORMS,
		annotations: {
			readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false,
		},
		actionTiers: {'*': 'read'},
		untrustedOutput: false,
	},
	{
		name: 'macro_run',
		title: 'Run Macro',
		description: 'Replay a saved macro by name; dry_run:true previews the action list without executing.',
		toolset: 'workflow',
		platforms: ALL_PLATFORMS,
		// Replays arbitrary synthetic input — never idempotent, and the
		// effect depends entirely on the macro's steps.
		annotations: {
			readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false,
		},
		actionTiers: {'*': 'write'},
		untrustedOutput: false,
	},
	{
		name: 'record_start',
		title: 'Start Recording',
		description: 'Start the opt-in keystroke/click recorder scoped to the focused application (no screenshots taken).',
		toolset: 'workflow',
		platforms: WINDOWS_ONLY,
		// 'recording' domain wins over the effect ladder; the workflow
		// toolset plus COMPUTER_USE_ENABLE_RECORDING still gate it.
		annotations: {
			readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false,
		},
		actionTiers: {'*': 'recording'},
		untrustedOutput: false,
	},
	{
		name: 'record_stop',
		title: 'Stop Recording',
		description: 'Stop the active recording session and save the captured input as a named macro.',
		toolset: 'workflow',
		platforms: WINDOWS_ONLY,
		// Also 'recording': it terminates the recorder process and persists
		// captured keystrokes; a second call with no active session errors.
		annotations: {
			readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false,
		},
		actionTiers: {'*': 'recording'},
		untrustedOutput: false,
	},
	{
		name: 'desktop_state',
		title: 'Desktop State',
		description: 'One-call desktop overview: active window title, all open windows with positions, and focused-window UI elements.',
		toolset: 'perception',
		platforms: WINDOWS_ONLY,
		// Judgment: the window list works everywhere via nut-js, but the
		// headline element inspection is UIA — declared win32-only per the
		// M2.1 mapping rather than registering a degraded variant.
		annotations: {
			readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false,
		},
		actionTiers: {'*': 'read'},
		untrustedOutput: false,
	},
	{
		name: 'wait_for',
		title: 'Wait For',
		description: 'Poll until a UI condition holds — window exists/focused, element exists or text present; never throws on timeout.',
		toolset: 'perception',
		platforms: WINDOWS_ONLY,
		// Judgment: window conditions work everywhere via nut-js, but
		// element_exists/text_present need UIA — win32-only per the M2.1
		// mapping. Keys are the four `condition` values, which the tool
		// itself logs as `action`. Polling observes only: every tier 'read'.
		annotations: {
			readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false,
		},
		actionTiers: {
			window_exists: 'read',
			window_focused: 'read',
			element_exists: 'read',
			text_present: 'read',
		},
		untrustedOutput: false,
	},
	{
		name: 'annotated_screenshot',
		title: 'Annotated Screenshot',
		description: 'Screenshot with numbered red boxes over interactive elements plus a text legend of names and click coordinates.',
		toolset: 'perception',
		platforms: WINDOWS_ONLY,
		// The legend repeats UIA element names, but the payload is an image
		// the model reads visually; kept outside the untrusted-text set per
		// the M2.1 spec (see the note at the bottom of this file).
		annotations: {
			readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false,
		},
		actionTiers: {'*': 'read'},
		untrustedOutput: false,
	},
	{
		name: 'fill_form',
		title: 'Fill Form',
		description: 'Fill several form fields in one call: click, optional select-all, type and optional tab per field.',
		toolset: 'core',
		platforms: ALL_PLATFORMS,
		// Replaying the same fill types the text again — not a set-value,
		// so idempotentHint false like every synthetic-input tool.
		annotations: {
			readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false,
		},
		actionTiers: {'*': 'write'},
		untrustedOutput: false,
	},
	{
		name: 'multi_select',
		title: 'Multi Select',
		description: 'Ctrl/Shift-click several items in one call, holding the modifier for the whole sequence.',
		toolset: 'core',
		platforms: ALL_PLATFORMS,
		// Ctrl-clicking an already-selected item deselects it — the textbook
		// non-idempotent action.
		annotations: {
			readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false,
		},
		actionTiers: {'*': 'write'},
		untrustedOutput: false,
	},
	{
		name: 'virtual_desktop',
		title: 'Virtual Desktop',
		description: 'Manage Windows virtual desktops (Task View): create, close, next, previous.',
		toolset: 'vdesktop',
		platforms: WINDOWS_ONLY,
		// Judgment: 'close' moves the current desktop's apps to the previous
		// one and terminates nothing — recoverable, so 'write', not
		// 'destructive'; the tool-level destructiveHint stays false.
		annotations: {
			readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false,
		},
		actionTiers: {
			create: 'write',
			close: 'write',
			next: 'write',
			previous: 'write',
		},
		untrustedOutput: false,
	},
	{
		name: 'run_powershell',
		title: 'Run PowerShell',
		description: 'Execute an arbitrary PowerShell command, returning stdout, stderr and exit code; disabled by default.',
		toolset: 'shell',
		platforms: WINDOWS_ONLY,
		// 'shell' domain: the effect ladder never applies. Arbitrary
		// commands can destroy data, hence destructiveHint.
		annotations: {
			readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false,
		},
		actionTiers: {'*': 'shell'},
		untrustedOutput: false,
	},
	{
		name: 'manage_process',
		title: 'Manage Process',
		description: 'List running Windows processes by memory use, or kill by exact pid/name; protected system processes are refused.',
		toolset: 'process',
		platforms: ALL_PLATFORMS,
		// Judgment: the implementation only acts on win32 (non-Windows calls
		// get an explanatory note), but per the M2.1 mapping the tool is
		// registered everywhere so the model sees a coherent platform answer
		// instead of a missing tool. 'process' domain wins for BOTH actions
		// (inspection and termination); destructiveHint follows 'kill'.
		annotations: {
			readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false,
		},
		actionTiers: {
			list: 'process',
			kill: 'process',
		},
		untrustedOutput: false,
	},
	{
		name: 'notify',
		title: 'Send Notification',
		description: 'Show a desktop notification (Windows toast, tray-balloon fallback), attributed to this server.',
		toolset: 'notify',
		platforms: ALL_PLATFORMS,
		// Judgment: same win32-note pattern as manage_process — registered
		// everywhere per the M2.1 mapping, platform note off-Windows.
		// 'write' per the frozen ladder, which lists notify explicitly.
		annotations: {
			readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false,
		},
		actionTiers: {'*': 'write'},
		untrustedOutput: false,
	},
	{
		name: 'registry_read',
		title: 'Registry Read',
		description: 'Read values or enumerate subkeys of Windows registry keys; strictly read-only by design.',
		toolset: 'registry',
		platforms: WINDOWS_ONLY,
		// 'registry' domain wins for every action, even the pure reads —
		// the tier says WHICH gate the action needs, not how much it changes.
		annotations: {
			readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false,
		},
		actionTiers: {
			read: 'registry',
			list: 'registry',
		},
		untrustedOutput: false,
	},
	{
		name: 'file_system',
		title: 'File System',
		description: 'Read, list, search or write local files; no delete action by design; disabled by default.',
		toolset: 'fs',
		platforms: ALL_PLATFORMS,
		// 'filesystem' domain wins for every action. 'write' replaces file
		// content (a set-value) and the other three actions are pure reads,
		// so idempotentHint is true alongside destructiveHint.
		annotations: {
			readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false,
		},
		actionTiers: {
			read: 'filesystem',
			list: 'filesystem',
			search: 'filesystem',
			write: 'filesystem',
		},
		untrustedOutput: true,
	},
	{
		name: 'web_scrape',
		title: 'Web Scrape',
		description: 'Fetch an http(s) web page and return its readable text content (SSRF-guarded, byte-capped).',
		toolset: 'web',
		platforms: ALL_PLATFORMS,
		// 'network' domain: outbound egress is the gate that matters.
		// Fetched pages are attacker-controlled text — untrusted by design.
		annotations: {
			readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true,
		},
		actionTiers: {'*': 'network'},
		untrustedOutput: true,
	},
	{
		name: 'browser_tabs',
		title: 'Browser Tabs',
		description: 'List, activate or open tabs in a CDP-enabled Chrome/Edge browser (port 9222).',
		toolset: 'browser',
		platforms: ALL_PLATFORMS,
		// Mixed tool: 'list' observes (effect-ladder 'read' — the frozen
		// contract reserves the 'browser' domain for browser_* WRITE
		// actions); 'activate'/'new' mutate the browser, so 'browser'.
		annotations: {
			readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true,
		},
		actionTiers: {
			list: 'read',
			activate: 'browser',
			new: 'browser',
		},
		untrustedOutput: false,
	},
	{
		name: 'browser_navigate',
		title: 'Browser Navigate',
		description: 'Navigate the browser to a URL and wait for the page to finish loading (origin allowlist applies).',
		toolset: 'browser',
		platforms: ALL_PLATFORMS,
		// Navigation can re-submit forms and re-trigger page side effects,
		// so not idempotent even for the same URL.
		annotations: {
			readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true,
		},
		actionTiers: {'*': 'browser'},
		untrustedOutput: false,
	},
	{
		name: 'browser_snapshot',
		title: 'Browser Snapshot',
		description: 'Capture an indexed list of the current page\'s interactive elements for browser_click/browser_type.',
		toolset: 'browser',
		platforms: ALL_PLATFORMS,
		// Read-only observation → effect-ladder 'read' (the 'browser' domain
		// covers browser_* write actions per the frozen contract). The page
		// DOM text it returns is untrusted, like web_scrape output.
		annotations: {
			readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true,
		},
		actionTiers: {'*': 'read'},
		untrustedOutput: true,
	},
	{
		name: 'browser_click',
		title: 'Browser Click',
		description: 'Click an interactive element by its browser_snapshot index; the element scrolls into view first.',
		toolset: 'browser',
		platforms: ALL_PLATFORMS,
		annotations: {
			readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true,
		},
		actionTiers: {'*': 'browser'},
		untrustedOutput: false,
	},
	{
		name: 'browser_type',
		title: 'Browser Type',
		description: 'Type text into an element by its browser_snapshot index, optionally clearing first and submitting after.',
		toolset: 'browser',
		platforms: ALL_PLATFORMS,
		// submit:true can commit a form — never idempotent.
		annotations: {
			readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true,
		},
		actionTiers: {'*': 'browser'},
		untrustedOutput: false,
	},
	{
		name: 'browser_eval',
		title: 'Browser Eval',
		description: 'Execute arbitrary JavaScript in the current browser page and return the result; hard-gated, disabled by default.',
		toolset: 'browser',
		platforms: ALL_PLATFORMS,
		// Arbitrary in-page code can destroy page state and exfiltrate data —
		// the browser twin of run_powershell.
		annotations: {
			readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true,
		},
		actionTiers: {'*': 'browser'},
		untrustedOutput: false,
	},
	{
		name: 'snapshot',
		title: 'Snapshot',
		description: 'Take a compact, ref-addressable snapshot of the foreground window: one line per element (e.g. "- button \'Save\' [e12] disabled"), a stable snapshot_id, secret fields redacted to [secret], untrusted text sanitised, an optional since diff against an earlier snapshot_id, and a truncation footer when lines are dropped. Refs cover the FULL enumeration even when listing is capped. Then drive elements by ref with the act tool. Windows sidecar only: no screenshot or PowerShell fallback.',
		toolset: 'core',
		platforms: WINDOWS_ONLY,
		// M5b refs-first loop: core because it is the preferred Windows
		// interaction path, win32-only because the sidecar is Windows.
		// Element names/values are screen content authored by whoever
		// controls the focused app — fenced as untrusted text like
		// list_ui_elements/ocr. The renderer sanitises; the fence keeps it.
		annotations: {
			readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false,
		},
		actionTiers: {'*': 'read'},
		untrustedOutput: true,
	},
	{
		name: 'act',
		title: 'Act',
		description: 'Drive one UI element by its ref from a snapshot (act {ref: "e12", action: "click"}). The ref is re-verified against the live window before anything runs — a stale ref returns STALE_REF, so take a fresh snapshot and re-select. Actions: click (coordinate click at the element bounds center), invoke/select/toggle (UIA pattern first, coordinate/keyboard fallback preserved in the result), set_value (Value pattern with a verified readback — fails if the element coerces or refuses), focus (verified), type (focus + keyboard, with a click-and-verify fallback). Sidecar-only; no screenshot fallback.',
		toolset: 'core',
		platforms: WINDOWS_ONLY,
		// Synthetic input / value mutation — 'write' on the frozen effect
		// ladder, exactly like the computer tool's click/type. No act
		// action is tiered 'destructive': M6 confirmation is decided per
		// tool:action, and none of the seven actions is irreversible.
		annotations: {
			readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false,
		},
		actionTiers: {
			click: 'write',
			type: 'write',
			set_value: 'write',
			invoke: 'write',
			select: 'write',
			toggle: 'write',
			focus: 'write',
		},
		untrustedOutput: false,
	},
	{
		name: 'wait',
		title: 'Wait',
		description: 'Wait until a UI condition holds — cheaper and more reliable than sleeping between actions. Conditions: exists (a snapshot ref re-matches a live element; resolves against the LATEST snapshot), name (an element name containing value appears; waited server-side), value (an element value containing value appears; polled). Returns {found, snapshot_id? when found via a ref, hint? when not found}. A stale or unknown ref is not an error here, just found:false — take a fresh snapshot. Backend failures are reported as BACKEND_UNAVAILABLE errors, distinct from a condition not being met.',
		toolset: 'core',
		platforms: WINDOWS_ONLY,
		// Pure observation: polling reads the UI and changes nothing, so
		// the '*' rung covers every condition (the tool logs the condition
		// as its action, same convention as wait_for's per-condition keys).
		annotations: {
			readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false,
		},
		actionTiers: {'*': 'read'},
		untrustedOutput: false,
	},
	// ─── The five M7.2 consolidated v2 tools ───────────────────────────────────
	// Adapters over the v1 handlers (src/tools/v2/consolidated.ts), registered
	// after every v1 tool exactly as TOOL_NAMES commits. All five are core —
	// they are the v2 spellings of core v1 tools, not new capabilities — and
	// cross-platform because every v1 tool they adapt is cross-platform.
	{
		name: 'window',
		title: 'Window',
		description: 'v2 consolidated window control. Actions: list (all open windows with titles and positions, in screenshot pixel space) or focus, minimize, maximize, restore, close, move, resize on one window — every action except list requires title, a unique case-insensitive match. close sends the platform close shortcut (Alt+F4 / Cmd+W) and can discard unsaved work. Replaces list_windows and manage_window.',
		toolset: 'core',
		platforms: ALL_PLATFORMS,
		// Same split the two v1 tools carried: 'list' observes, the other
		// actions mutate recoverably, and 'close' can discard unsaved work —
		// the one 'destructive' core action, so the tool-level
		// destructiveHint follows it exactly like manage_window.
		annotations: {
			readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false,
		},
		actionTiers: {
			list: 'read',
			focus: 'write',
			minimize: 'write',
			maximize: 'write',
			restore: 'write',
			close: 'destructive',
			move: 'write',
			resize: 'write',
		},
		untrustedOutput: false,
	},
	{
		name: 'app',
		title: 'App',
		description: 'v2 consolidated app launcher: open an application, file or http(s):// URL by name or path (e.g. "notepad", "Google Chrome", a full path, a URL); UNC paths and non-web URI schemes are blocked. Replaces open_application.',
		toolset: 'core',
		platforms: ALL_PLATFORMS,
		// Same judgment as open_application: launching is a local desktop
		// action delegated to the OS handler — openWorldHint stays false.
		annotations: {
			readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false,
		},
		actionTiers: {'*': 'write'},
		untrustedOutput: false,
	},
	{
		name: 'clipboard',
		title: 'Clipboard',
		description: 'v2 consolidated clipboard access. Actions: read (current clipboard text) or write (text to place on the clipboard — strongly preferred over typing long or special-character text; paste with ctrl+v / cmd+v). Replaces clipboard_read and clipboard_write.',
		toolset: 'core',
		platforms: ALL_PLATFORMS,
		// The read action returns clipboard content that can come from
		// anywhere — fenced as untrusted text exactly like clipboard_read,
		// hence untrustedOutput. The write is a set-value: rewriting the
		// same text leaves the clipboard unchanged, so idempotentHint is
		// true (the shared hint of both v1 tools).
		annotations: {
			readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false,
		},
		actionTiers: {
			read: 'read',
			write: 'write',
		},
		untrustedOutput: true,
	},
	{
		name: 'system',
		title: 'System',
		description: 'v2 consolidated system probe: OS, screen resolution, active window and policy/environment info. Call once at the start of a session to understand the machine. Replaces system_info.',
		toolset: 'core',
		platforms: ALL_PLATFORMS,
		annotations: {
			readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false,
		},
		actionTiers: {'*': 'read'},
		untrustedOutput: false,
	},
	{
		name: 'batch',
		title: 'Batch',
		description: 'v2 consolidated sequence runner: run up to 50 computer actions in ONE call (e.g. click → type → key), stopping at the first error by default. Reduces round-trips; returns a per-step summary and the final screenshot if any action took one. Replaces computer_batch.',
		toolset: 'core',
		platforms: ALL_PLATFORMS,
		// Same judgment as computer_batch: no top-level action parameter,
		// so the whole call sits on the strictest rung short of a named
		// destructive action — 'write'.
		annotations: {
			readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false,
		},
		actionTiers: {'*': 'write'},
		untrustedOutput: false,
	},
	// ─── The seven M8 tools ─────────────────────────────────────────────────────
	// The four workflow_* tools are cross-platform and belong to the
	// opt-in `workflow` toolset; the three cdp_* tools drive a persistent
	// CDP session, are win32-only and join the `browser` toolset. Appended
	// after `batch` exactly as TOOL_NAMES commits.
	{
		name: 'workflow_run',
		title: 'Run Workflow',
		description: 'Run a workflows-v2 document end to end and report how far it got. Pass name (a saved workflow) or workflow (an inline document), plus values for its declared parameters. Returns {ok, name, trace, errors?, fingerprint?}: the trace lists every completed step occurrence in order; failures are typed errors in the result, never a throw. A workflow that recorded an environment fingerprint fails closed with FINGERPRINT_MISMATCH unless the current environment confirms; pass allow_fingerprint_mismatch:true to skip that guard deliberately.',
		toolset: 'workflow',
		platforms: ALL_PLATFORMS,
		// Replays arbitrary steps and can change UI/desktop state — 'write'
		// on the effect ladder. The trace can echo step output authored by
		// the apps it drives, so untrustedOutput is true.
		annotations: {
			readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false,
		},
		actionTiers: {'*': 'write'},
		untrustedOutput: true,
	},
	{
		name: 'workflow_list',
		title: 'List Workflows',
		description: 'List saved workflows (.json documents in the workflow store) with name, description, parameters and step count. Never throws: a missing store is an empty answer, unreadable or invalid files are reported in an invalid list, and optional dir scopes the listing to a store subdirectory (paths escaping the store, UNC paths and alternate data streams are rejected as data).',
		toolset: 'workflow',
		platforms: ALL_PLATFORMS,
		annotations: {
			readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false,
		},
		actionTiers: {'*': 'read'},
		untrustedOutput: false,
	},
	{
		name: 'workflow_save',
		title: 'Save Workflow',
		description: 'Validate a workflows-v2 document strictly and save it under name (which must equal workflow.name). Writes atomically (temp file + rename); a previous version is ARCHIVED as name.json.<timestamp>.bak, never deleted. Traversal, UNC and alternate-data-stream names are rejected, and validation failures are reported as typed errors without writing anything.',
		toolset: 'workflow',
		platforms: ALL_PLATFORMS,
		// Re-saving under a different name adds a file rather than replacing
		// one, and the default refuses a repeat save — not idempotent.
		annotations: {
			readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false,
		},
		actionTiers: {'*': 'write'},
		untrustedOutput: false,
	},
	{
		name: 'workflow_migrate',
		title: 'Migrate Macro To Workflow',
		description: 'Migrate a v1 macro (a saved macro name, or an inline json document) to a workflows-v2 document IN MEMORY. Nothing is written and the v1 file is never modified; pass the returned workflow to workflow_save to persist it. The current environment fingerprint (when the host captured one) is attached to the result.',
		toolset: 'workflow',
		platforms: ALL_PLATFORMS,
		// Conversion is in-memory only: no write, same input yields the same
		// document, so both readOnlyHint and idempotentHint are true.
		annotations: {
			readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false,
		},
		actionTiers: {'*': 'read'},
		untrustedOutput: false,
	},
	{
		name: 'cdp_snapshot',
		title: 'CDP Snapshot',
		description: 'Capture a compact, ref-addressable snapshot of the current page through a persistent CDP session: indexed interactive elements, a stable snapshot_id and sanitised untrusted DOM text. Use the refs with cdp_act and cdp_wait. Windows-only; requires a CDP-enabled Chrome/Edge browser.',
		toolset: 'browser',
		platforms: WINDOWS_ONLY,
		// Page DOM text is attacker-controlled, like browser_snapshot —
		// fenced as untrusted. Every call mints fresh refs, so unlike
		// browser_snapshot it is not idempotent; the browser is an open world.
		annotations: {
			readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true,
		},
		actionTiers: {'*': 'read'},
		untrustedOutput: true,
	},
	{
		name: 'cdp_act',
		title: 'CDP Act',
		description: 'Drive one CDP element by its cdp_snapshot ref: click, type, set_value or focus, or wait for a condition. The ref is re-verified against the live page before anything runs — a stale ref returns STALE_REF, so take a fresh cdp_snapshot and re-select. Windows-only; requires a CDP-enabled Chrome/Edge browser.',
		toolset: 'browser',
		platforms: WINDOWS_ONLY,
		// CDP input/value mutation sits in the `browser` domain (the
		// M5b act tool's 'write' ladder is for Windows UIA, not CDP).
		// Only 'wait' observes, so it stays on the 'read' rung. Results can
		// echo page-authored text, hence untrustedOutput.
		annotations: {
			readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true,
		},
		actionTiers: {
			click: 'browser',
			type: 'browser',
			set_value: 'browser',
			focus: 'browser',
			wait: 'read',
		},
		untrustedOutput: true,
	},
	{
		name: 'cdp_wait',
		title: 'CDP Wait',
		description: 'Wait until a CDP page condition holds — cheaper and more reliable than sleeping between cdp_act calls. Returns {found, snapshot_id? when found via a ref, hint? when not found}; a stale or unknown ref is not an error, just found:false — take a fresh cdp_snapshot. Windows-only; requires a CDP-enabled Chrome/Edge browser.',
		toolset: 'browser',
		platforms: WINDOWS_ONLY,
		// Pure observation of the page, like the core wait tool; the CDP
		// session is an open world and the result can include page text.
		annotations: {
			readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true,
		},
		actionTiers: {'*': 'read'},
		untrustedOutput: true,
	},
];

// Untrusted-output judgment, for the record: the fenced set is the six tools
// named in the M2.1 spec — clipboard_read, list_ui_elements, ocr,
// file_system, web_scrape, browser_snapshot — plus the M5b `snapshot`, whose
// element names/values are the same class of screen text list_ui_elements
// returns, the M7.2 `clipboard`, whose read action returns exactly the text
// clipboard_read does, and four M8 tools: `workflow_run` (its trace echoes
// output from the apps the steps drive) and `cdp_snapshot` / `cdp_act` /
// `cdp_wait` (page text from a CDP session). Deliberately NOT fenced: run_powershell/
// browser_eval stdout (both are hard-gated capabilities whose output is the
// user's own machine/page), list_windows/desktop_state/window-list window
// titles and browser_tabs titles/URLs (short structured metadata, not
// free-form text), the annotated_screenshot legend (travels inside an
// image), and macro_list (macros this server itself wrote). Extending the
// set later is a spec change, not a bug fix.
