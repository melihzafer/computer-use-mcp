/**
 * Frozen shared type contract for computer-use-mcp V2 (M2 / WS2.0).
 *
 * Framework-free, type-only definitions shared by the catalog (WS2.1), the
 * registration + error layer (WS2.2) and the policy loader (WS2.3). This
 * module imports nothing; apart from the frozen constants `TOOL_NAMES` and
 * `DEFAULT_TOOLSET` it is types only. Compile-time exhaustiveness of
 * `TOOL_NAMES` against `ToolName` is enforced by `MissingToolNames`.
 *
 * Deliberately NOT here yet (owned by their own milestones): Frame /
 * screenspace types (M3), sidecar protocol types (M4), snapshot/ref types
 * (M5b), audit-record and confirm-broker types (M6). Reshaping anything
 * below after the freeze requires an explicit re-freeze decision.
 *
 * Compiles under the repo's strict config: `strict`,
 * `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`, `isolatedModules`.
 */

// ─── Tool identity ─────────────────────────────────────────────────────────────

/**
 * The 49 catalogued tool names, in the committed tools/list order: the 37 v1
 * names plus the five M7.2 consolidated v2 tools (window / app / clipboard /
 * system / batch) appended after `wait`, and the seven M8 tools (four
 * workflow_* and three cdp_*) appended after `batch`. The catalog (WS2.1)
 * and the v1 alias layer (WS7.3) cover exactly these names — no more, no
 * fewer.
 */
export type ToolName =
	| 'computer'
	| 'list_windows'
	| 'manage_window'
	| 'open_application'
	| 'clipboard_read'
	| 'clipboard_write'
	| 'system_info'
	| 'computer_batch'
	| 'list_ui_elements'
	| 'ocr'
	| 'list_displays'
	| 'macro_save'
	| 'macro_list'
	| 'macro_run'
	| 'record_start'
	| 'record_stop'
	| 'desktop_state'
	| 'wait_for'
	| 'annotated_screenshot'
	| 'fill_form'
	| 'multi_select'
	| 'virtual_desktop'
	| 'run_powershell'
	| 'manage_process'
	| 'notify'
	| 'registry_read'
	| 'file_system'
	| 'web_scrape'
	| 'browser_tabs'
	| 'browser_navigate'
	| 'browser_snapshot'
	| 'browser_click'
	| 'browser_type'
	| 'browser_eval'
	| 'snapshot'
	| 'act'
	| 'wait'
	| 'window'
	| 'app'
	| 'clipboard'
	| 'system'
	| 'batch'
	| 'workflow_run'
	| 'workflow_list'
	| 'workflow_save'
	| 'workflow_migrate'
	| 'cdp_snapshot'
	| 'cdp_act'
	| 'cdp_wait';

/**
 * Toolset selector for `COMPUTER_USE_TOOLSETS` / `PolicyConfig.toolsets`.
 *
 * - `core` — the default 19-tool surface (14 v1 names plus their 5 M7.2
 *   consolidated v2 names, and the v1 aliases that stay registered).
 * - Capability groups, one per opt-in toolset: `perception`, `browser`,
 *   `workflow`, `process`, `shell`, `fs`, `web`, `registry`, `notify`,
 *   `vdesktop`.
 * - `all` — every toolset, i.e. today's full 49-tool surface.
 */
export type Toolset =
	| 'core'
	| 'perception'
	| 'browser'
	| 'workflow'
	| 'process'
	| 'shell'
	| 'fs'
	| 'web'
	| 'registry'
	| 'notify'
	| 'vdesktop'
	| 'all';

/**
 * Operating-system identifiers as reported by `process.platform`.
 * `ToolCatalogEntry.platforms` lists the platforms a tool works on; the
 * registration layer (WS2.2) skips tools not declared for the current
 * platform instead of failing at call time.
 */
export type Platform = 'win32' | 'darwin' | 'linux';

// ─── Action tiers (policy classification) ──────────────────────────────────────

/**
 * Classification of a single tool action for policy. Exactly one tier per
 * action, chosen by precedence:
 *
 * 1. Capability domain — when the action belongs to a gated capability the
 *    domain wins: `network`, `shell`, `filesystem`, `browser`, `registry`,
 *    `process`, `recording`.
 * 2. Effect ladder — otherwise the generic ladder applies:
 *    `read` < `write` < `destructive`.
 *
 * Domain tiers say WHICH gate an action needs (network egress, shell, fs,
 * browser control, registry, process control, recording); the effect ladder
 * says how much the action changes the world. Confirmation (M6) is decided
 * per `tool:action` from the catalog, never from the tier alone.
 *
 * - `read` — observation only; nothing changes (screenshot, listings, OCR).
 * - `write` — changes UI or desktop state, generally recoverable (click,
 *   type, clipboard, window focus, notify).
 * - `destructive` — irreversible or hard to undo outside a gated domain
 *   (e.g. closing a window with unsaved work).
 * - `network` — outbound network egress (web_scrape).
 * - `shell` — arbitrary command execution (run_powershell).
 * - `filesystem` — path-based file access (every file_system action).
 * - `browser` — CDP-driven browser control (browser_* write actions).
 * - `registry` — Windows registry access (every registry_read action).
 * - `process` — process inspection/termination (manage_process).
 * - `recording` — keystroke/screen recording (record_start, record_stop).
 */
export type ActionTier =
	| 'read'
	| 'write'
	| 'destructive'
	| 'network'
	| 'shell'
	| 'filesystem'
	| 'browser'
	| 'registry'
	| 'process'
	| 'recording';

/**
 * Per-action tier map used by `ToolCatalogEntry.actionTiers`.
 *
 * Keys are the tool's `action` values exactly as they appear in the tool's
 * input schema (e.g. `'left_click'`, `'read'`, `'kill'`). The reserved key
 * `'*'` matches every action not explicitly listed and is the only entry for
 * tools that have no action parameter (e.g. `{'*': 'read'}` for system_info).
 */
export type ActionTierMap = Readonly<Record<string, ActionTier>>;

// ─── Catalog entry ──────────────────────────────────────────────────────────────

/**
 * The four MCP tool hints, mirroring the SDK's zod-inferred `ToolAnnotations`
 * field-for-field (`title` excluded — the catalog carries it as
 * `ToolCatalogEntry.title`). All optional booleans: an absent hint means the
 * client applies its own default. The `| undefined` keeps entries assignable
 * to the SDK type under `exactOptionalPropertyTypes`. Hints advise clients;
 * they are not a security boundary.
 */
export type McpToolAnnotations = {
	/** Hint: this tool does not modify its environment. */
	readOnlyHint?: boolean | undefined;
	/** Hint: this tool may destructively modify data. */
	destructiveHint?: boolean | undefined;
	/** Hint: repeated calls with the same arguments have no extra effect. */
	idempotentHint?: boolean | undefined;
	/** Hint: this tool may interact with an "open world" outside the server. */
	openWorldHint?: boolean | undefined;
};

/**
 * One catalog row: everything the server knows statically about a tool.
 * The catalog (WS2.1) holds exactly one entry per `ToolName`, in
 * `TOOL_NAMES` order — the single source of truth for the manifest, README
 * tables, registration-time filtering and `scripts/gen-catalog.mjs`.
 */
export type ToolCatalogEntry = {
	/** Registered MCP tool id; one of the 49 known names. */
	name: ToolName;
	/** Short human title shown in tools/list (the MCP `title` field). */
	title: string;
	/** Description shown in tools/list; kept in sync with the registered tool. */
	description: string;
	/** Toolset the tool belongs to; enabling the toolset enables the tool. */
	toolset: Toolset;
	/** Platforms the tool works on; it is not registered elsewhere. */
	platforms: readonly Platform[];
	/** The four MCP hints this tool declares (all four should be present). */
	annotations: McpToolAnnotations;
	/** Policy tier per action; `'*'` covers tools without an action parameter. */
	actionTiers: ActionTierMap;
	/**
	 * True when the tool can return untrusted text (screen content, OCR,
	 * scraped pages, browser DOM). The untrusted-text pipeline (M6) fences
	 * and redacts such output before it reaches the model.
	 */
	untrustedOutput: boolean;
};

// ─── Policy ─────────────────────────────────────────────────────────────────────

/**
 * Named permission profile — the coarse-grained root of the policy.
 *
 * - `observe` — read-only surface; the legacy `COMPUTER_USE_READONLY=1`
 *   maps here.
 * - `standard` — default profile: core toolset, network egress off,
 *   shell/fs/browser-eval/recording gated by their explicit flags,
 *   destructive actions confirmed where the client supports it.
 * - `power` — as standard, plus network egress and a wider confirm-free
 *   surface.
 * - `unrestricted` — v1 behaviour: no confirmations. The explicit enable
 *   flags (shell, fs, eval, recording) still apply.
 */
export type PolicyProfile = 'observe' | 'standard' | 'power' | 'unrestricted';

/**
 * Behaviour when the audit log cannot be written.
 *
 * - `best-effort` — audit write failures are swallowed; the action proceeds
 *   (the v1 default).
 * - `required` — fail closed: an unwritable log blocks the action being
 *   audited (M6).
 */
export type AuditMode = 'best-effort' | 'required';

/**
 * How destructive actions obtain user consent (M6 confirm broker).
 *
 * - `elicit` — ask through the client's elicitation support; treated as
 *   denied when the client cannot elicit.
 * - `deny` — destructive actions are refused outright.
 * - `allow` — no confirmation (v1 behaviour; the `unrestricted` profile
 *   implies this).
 */
export type ConfirmMode = 'elicit' | 'deny' | 'allow';

/** Where a policy value came from. */
export type PolicySource = 'env' | 'file' | 'default';

/**
 * A non-fatal policy configuration issue: the config was still usable, but
 * something needs attention (an unknown `COMPUTER_USE_BLOCKED_ACTIONS`
 * entry, an unrecognised flag value, loopback HTTP without a token).
 * Warnings never block startup; they are surfaced in `system_info` and in
 * denial text so the model and the user both see them.
 */
export type PolicyWarning = {
	/**
	 * Stable machine-readable identifier minted by the loader, e.g.
	 * `UNKNOWN_BLOCKED_ACTION`, `UNRECOGNISED_FLAG`.
	 */
	code: string;
	/** Human-readable explanation, phrased for system_info and denials. */
	message: string;
	/** Where the offending value came from. */
	source: PolicySource;
	/** Optional actionable next step (an env var to set, a README section). */
	hint?: string | undefined;
};

/**
 * A fatal policy configuration issue: the config could not be honoured and
 * the server fell back (an invalid policy file falls back to `observe`).
 * Surfaced in `system_info` and in every denial issued under the fallback.
 */
export type PolicyError = {
	/** Stable machine-readable identifier minted by the loader. */
	code: string;
	/** What was rejected, phrased for system_info and denials. */
	message: string;
	/** Where the offending value came from. */
	source: PolicySource;
	/** Optional actionable next step. */
	hint?: string | undefined;
};

/**
 * Fully-resolved effective policy, produced by the loader (WS2.3) with
 * precedence: policy file → `%APPDATA%` default → legacy `COMPUTER_USE_*`
 * env vars → built-in defaults. Field names deliberately mirror the env
 * vars they replace so the `legacyEnv` parity tests read 1:1. All lists are
 * readonly: the loader builds them, consumers only read (a mutable array is
 * assignable to a readonly one, so builders are unaffected).
 */
export type PolicyConfig = {
	/** Active profile. `COMPUTER_USE_READONLY=1` maps to `observe`. */
	profile: PolicyProfile;
	/** Enabled toolsets (was `COMPUTER_USE_TOOLSETS`); default `['core']`. */
	toolsets: readonly Toolset[];
	/**
	 * App allowlist (was `COMPUTER_USE_ALLOWED_APPS`): bare and `exe:`
	 * entries match the process executable, `title:` entries match window
	 * titles. Empty list = the allowlist feature is off.
	 */
	allowedApps: readonly string[];
	/**
	 * Blocked entries (was `COMPUTER_USE_BLOCKED_ACTIONS`) in the form
	 * `tool` or `tool:action`; unknown entries become warnings, never errors.
	 */
	blockedActions: readonly string[];
	/** Was `COMPUTER_USE_ENABLE_SHELL` — gates run_powershell. */
	enableShell: boolean;
	/** Was `COMPUTER_USE_ENABLE_FS` — gates file_system. */
	enableFs: boolean;
	/**
	 * Was `COMPUTER_USE_FS_ROOT` — file_system confinement root; absent =
	 * no confinement beyond the tool's own checks.
	 */
	fsRoot?: string | undefined;
	/** Was `COMPUTER_USE_ENABLE_BROWSER_EVAL` — gates browser_eval. */
	enableBrowserEval: boolean;
	/** Was `COMPUTER_USE_ENABLE_RECORDING` — gates record_start. */
	enableRecording: boolean;
	/** Was `COMPUTER_USE_CDP_PORT` — Chrome DevTools Protocol port; default 9222. */
	cdpPort?: number | undefined;
	/** Was `COMPUTER_USE_DPI_SCALE` — manual DPI factor for fractional-scaling monitors. */
	dpiScale?: number | undefined;
	/** Was `COMPUTER_USE_AUDIT_LOG` — JSONL audit log path; absent = no audit log. */
	auditLog?: string | undefined;
	/** Audit failure behaviour; see `AuditMode`. Default `best-effort`. */
	auditMode: AuditMode;
	/**
	 * Was `COMPUTER_USE_ALLOWED_ORIGINS` — browser navigation origin
	 * allowlist; empty/absent = the default origin policy.
	 */
	allowedOrigins?: readonly string[] | undefined;
	/** Was `COMPUTER_USE_ALLOW_LOCAL_URLS` — permit loopback/local URLs. */
	allowLocalUrls: boolean;
	/** Was `COMPUTER_USE_ALLOW_PRIVATE_HOSTS` — permit private-network hosts. */
	allowPrivateHosts: boolean;
	/**
	 * Destructive-action consent mode; see `ConfirmMode`. The default is
	 * picked from the M0 client-capability probe.
	 */
	confirmMode: ConfirmMode;
	/**
	 * Non-fatal configuration issues collected during loading, surfaced in
	 * `system_info`. Empty when the config was clean.
	 */
	warnings: readonly PolicyWarning[];
};

// ─── Tool errors ───────────────────────────────────────────────────────────────

/**
 * Stable error codes reported by tool handlers through the registration
 * layer (WS2.2), which maps them to MCP `isError` + `structuredContent`.
 *
 * - `POLICY_DENIED` — refused by the policy (profile, toolset, blocked
 *   action, app allowlist). Denial text explains why and how to enable.
 * - `INVALID_INPUT` — arguments failed schema or semantic validation.
 * - `STALE_REF` — an element ref no longer matches the live UI (M5b);
 *   carries `suggestedNext`.
 * - `AMBIGUOUS` — a selector matched several targets; candidates are
 *   returned for disambiguation.
 * - `CONFIRM_REQUIRED` — the action needs user consent (M6) and the
 *   verdict was not `allow`.
 * - `BACKEND_UNAVAILABLE` — the input/capture backend (sidecar or nut) is
 *   down or failed to spawn.
 * - `PLATFORM_UNSUPPORTED` — the tool or action does not exist on this
 *   platform.
 * - `INTERNAL` — unexpected server error; retrying once is acceptable.
 */
export type ToolErrorCode =
	| 'POLICY_DENIED'
	| 'INVALID_INPUT'
	| 'STALE_REF'
	| 'AMBIGUOUS'
	| 'CONFIRM_REQUIRED'
	| 'BACKEND_UNAVAILABLE'
	| 'PLATFORM_UNSUPPORTED'
	| 'INTERNAL';

/**
 * Normalised tool failure. Handlers throw or return this shape; the
 * registration layer (WS2.2) converts it to a compact MCP error result.
 * `hint` and `suggestedNext` are LLM-facing: what went wrong and what to
 * try instead.
 */
export type ToolError = {
	/** Stable machine-readable failure category. */
	code: ToolErrorCode;
	/** What failed, phrased for the model. */
	message: string;
	/** Optional why-it-failed / how-to-avoid-it guidance. */
	hint?: string | undefined;
	/** Optional concrete next step (used by `STALE_REF` and `AMBIGUOUS`). */
	suggestedNext?: string | undefined;
};

/**
 * Any JSON-serialisable value — the vocabulary of `structuredContent`
 * payloads and audit records. Excludes functions, symbols and undefined
 * by construction. The recursive object member must stay an inline index
 * signature: a `Record<string, JsonValue>` there is eagerly resolved and
 * fails with TS2456 (circular type alias).
 */
export type JsonValue = string | number | boolean | null | JsonValue[] | {[key: string]: JsonValue};

/** A JSON object: every property value is JSON-serialisable. */
export type JsonObject = Record<string, JsonValue>;

// ─── Frozen constants ───────────────────────────────────────────────────────────

/**
 * Type-level assertion: instantiating with anything other than `never` is a
 * compile error (TS2559 "does not satisfy the constraint 'never'"). Used for
 * compile-time exhaustiveness checks.
 */
export type AssertNever<T extends never> = T;

/**
 * The 49 catalogued tool names, in the committed order of tools/list: the
 * five M7.2 consolidated v2 tools come after every v1 tool, and the seven
 * M8 tools (workflow_* then cdp_*) come after `batch`. `satisfies` rejects
 * any entry that is not a `ToolName`; `MissingToolNames` fails compilation
 * if a `ToolName` is missing here. Keep in sync with `ToolName`.
 */
export const TOOL_NAMES = [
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
	'snapshot',
	'act',
	'wait',
	'window',
	'app',
	'clipboard',
	'system',
	'batch',
	'workflow_run',
	'workflow_list',
	'workflow_save',
	'workflow_migrate',
	'cdp_snapshot',
	'cdp_act',
	'cdp_wait',
] as const satisfies readonly ToolName[];

/**
 * `never` when `TOOL_NAMES` covers every `ToolName`; a compile error
 * otherwise. Compiled as `AssertNever<Exclude<...>>`, so a name added to
 * `ToolName` but not to `TOOL_NAMES` breaks the build right here.
 */
export type MissingToolNames = AssertNever<Exclude<ToolName, (typeof TOOL_NAMES)[number]>>;

/**
 * The toolset enabled when the policy selects none
 * (`COMPUTER_USE_TOOLSETS` unset): the 19-tool `core` surface. Frozen —
 * changing it is a breaking change, not a refactor.
 */
export const DEFAULT_TOOLSET: Toolset = 'core';
