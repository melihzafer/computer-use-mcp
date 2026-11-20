/**
 * The M7.2 consolidated v2 surface and the M7.3 v1-alias bookkeeping that
 * mirrors it.
 *
 * Five v2 tools — `window`, `app`, `clipboard`, `system`, `batch` — collapse
 * the seven core v1 tools the V2 plan consolidates. They are NOT new
 * implementations: each registers with its own strict flat schema and
 * catalog metadata, then adapts every call onto the CAPTURED v1 handler
 * (`list_windows` / `manage_window`, `open_application`, `clipboard_read` /
 * `clipboard_write`, `system_info`, `computer_batch`). Nothing is deleted —
 * the v1 tools keep their full schemas and handlers, only their catalog
 * descriptions carry a `[deprecated → <v2 name>]` prefix that steers the
 * model to the v2 spelling.
 *
 * Why adapters instead of new code: the v1 handlers already own the
 * platform dispatch, the app allowlist, the audit log and the M6 untrusted
 * fencing. The v2 layer adds only the routing surface, so every fix to a
 * v1 handler lands in both spellings. Registration goes through the same
 * policy-aware registrar as the v1 tools, so the catalog's per-action
 * tiers (window `close` is the one destructive core action) drive the M6
 * confirm broker exactly as they do for `manage_window`.
 *
 * {@link V1_ALIASES} is the machine-readable twin of the catalog's
 * `[deprecated → x]` prefixes; {@link visibleV1Aliases} filters it through
 * the same visibility rule the registration proxy applies, and
 * `registerAll` logs the count at startup ("registered N v1 aliases") so
 * operators can see the compatibility surface is on.
 *
 * M8.5 adds the `COMPUTER_USE_COMPAT` off switch. In 2.0.x the default mode
 * is `v1` (aliases on — behaviour parity with M7.3). `off` / `none` / `0`
 * hides the seven aliases from tools/list: {@link recordHandlers} still
 * CAPTURES their handlers (every v2 adapter routes through them) but skips
 * the downstream registration for alias names only. The catalog is never
 * mutated — hiding is purely a registration-time filter.
 */

import type {RegisteredTool, ToolCallback} from '@modelcontextprotocol/sdk/server/mcp.js';
import type {AnySchema, ZodRawShapeCompat} from '@modelcontextprotocol/sdk/server/zod-compat.js';
import type {ToolAnnotations} from '@modelcontextprotocol/sdk/types.js';
import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import {z} from 'zod';
import {TOOL_CATALOG} from '../../core/catalog.js';
import {toolError} from '../../core/errors.js';
import type {CatalogToolHandler} from '../../core/register.js';
import {type ToolRegistrar} from '../../core/serverProxy.js';
import type {
	Platform,
	PolicyConfig,
	ToolCatalogEntry,
	ToolName,
} from '../../core/types.js';
import {isToolEnabled} from '../../policy/target.js';
import {batchStepSchema} from '../batch.js';

// ─── The v1 alias map (M7.3) ──────────────────────────────────────────────────

/**
 * The seven v1 tools the M7.2 consolidation replaces, mapped onto their v2
 * names — the machine-readable twin of the `[deprecated → <v2 name>]`
 * prefixes their catalog descriptions carry (nothing is deleted; the v1
 * schemas and handlers stay registered as aliases). Key order is the
 * catalog order of the v1 names.
 */
export const V1_ALIASES = {
	list_windows: 'window',
	manage_window: 'window',
	open_application: 'app',
	clipboard_read: 'clipboard',
	clipboard_write: 'clipboard',
	system_info: 'system',
	computer_batch: 'batch',
} as const satisfies Readonly<Record<string, ToolName>>;

/** One v1 alias name (a key of {@link V1_ALIASES}). */
export type V1AliasName = keyof typeof V1_ALIASES;

// ─── Compatibility mode (M8.5) ─────────────────────────────────────────────────

/** Env var selecting the v1 alias compatibility surface. */
export const COMPAT_ENV = 'COMPUTER_USE_COMPAT';

/** Resolved compatibility mode: `v1` keeps the aliases, `off` hides them. */
export type CompatMode = 'v1' | 'off';

/** Spellings of {@link COMPAT_ENV} that hide the v1 alias surface. */
const COMPAT_OFF_VALUES: ReadonlySet<string> = new Set(['off', 'none', '0']);

/**
 * Parse `COMPUTER_USE_COMPAT`:
 * - `off` / `none` / `0` (trimmed, case-insensitive) → `off` (aliases hidden);
 * - unset, blank, `v1`, or any other value → `v1` (the 2.0.x default —
 *   aliases stay registered, behaviour parity with M7.3).
 */
export function parseCompatMode(raw: string | undefined): CompatMode {
	if (raw === undefined) {
		return 'v1';
	}

	return COMPAT_OFF_VALUES.has(raw.trim().toLowerCase()) ? 'off' : 'v1';
}

/** Read the compatibility mode from `env` (defaults to `process.env`). */
export function compatModeFromEnv(env: NodeJS.ProcessEnv = process.env): CompatMode {
	return parseCompatMode(env[COMPAT_ENV]);
}

/** The alias names as a set — the registration filter reads this only. */
const ALIAS_NAMES: ReadonlySet<string> = new Set<string>(Object.keys(V1_ALIASES));

/** Is `name` one of the seven deprecated v1 aliases? */
export function isV1Alias(name: string): boolean {
	return ALIAS_NAMES.has(name);
}

/** name → catalog entry, built once from the frozen catalog. */
const ENTRY_BY_NAME: ReadonlyMap<string, ToolCatalogEntry> = new Map(TOOL_CATALOG.map((entry) => [entry.name as string, entry]));

/**
 * The v1 aliases that actually REGISTER under this policy on this platform —
 * the same visibility rule the registration proxy applies (platform declared
 * + `isToolEnabled`), restricted to the alias set. `registerAll` logs this
 * count at startup; tests pin it against the proxy's own decisions.
 *
 * M8.5: an `off` compatibility mode suppresses the whole alias set, so the
 * count the startup log reports matches what was really registered.
 */
export function visibleV1Aliases(policy: PolicyConfig, platform: Platform, mode: CompatMode = 'v1'): readonly V1AliasName[] {
	if (mode === 'off') {
		return [];
	}

	return Object.keys(V1_ALIASES).filter((alias): alias is V1AliasName => {
		const entry = ENTRY_BY_NAME.get(alias);
		return entry !== undefined
			&& entry.platforms.includes(platform)
			&& isToolEnabled(policy, entry.name, entry.toolset);
	});
}

// The default export of this module: the alias-visibility helper operators
// and tests reach for when they only need the M7.3 bookkeeping.
export default visibleV1Aliases;

// ─── Handler capture ───────────────────────────────────────────────────────────

/**
 * {@link recordHandlers}' result: the forwarding proxy the v1 modules keep
 * registering against, plus the handlers they registered, keyed by tool
 * name. The map is exposed read-only — `registerConsolidatedV2` consumes it,
 * nobody mutates it afterwards.
 */
export type RecordingRegistrar = ToolRegistrar & {handlers: ReadonlyMap<string, CatalogToolHandler>};

/**
 * Inert stand-in for the SDK's `RegisteredTool`. A suppressed alias has no
 * downstream handle; nothing in `registerAll` reads it (same reasoning as
 * `serverProxy.ts`'s INERT_HANDLE).
 */
const SUPPRESSED_HANDLE: RegisteredTool = {
	handler: () => ({content: []}),
	enabled: true,
	enable: () => undefined,
	disable: () => undefined,
	update: () => undefined,
	remove: () => undefined,
};

/**
 * Wrap `registrar` in a recording proxy: every `registerTool` call is
 * forwarded untouched (the policy-aware proxy downstream still owns
 * visibility, catalog metadata and the M6 guards) while the handler is
 * stored by name FIRST — the capture happens before any policy filtering,
 * so the v2 adapters can always reach the v1 handlers even when the v1
 * alias itself is not visible under the effective policy.
 *
 * M8.5: in `off` mode the downstream call is skipped for the seven alias
 * names ONLY. Capture still happens first, so the v2 adapters keep working;
 * the catalog is untouched and every non-alias tool registers normally.
 */
export function recordHandlers(registrar: ToolRegistrar, mode: CompatMode = 'v1'): RecordingRegistrar {
	const handlers = new Map<string, CatalogToolHandler>();
	const recording: ToolRegistrar = {
		registerTool<OutputArgs extends ZodRawShapeCompat | AnySchema, InputArgs extends undefined | ZodRawShapeCompat | AnySchema = undefined>(
			name: string,
			config: {
				title?: string;
				description?: string;
				inputSchema?: InputArgs;
				outputSchema?: OutputArgs;
				annotations?: ToolAnnotations;
				_meta?: Record<string, unknown>;
			},
			handler: ToolCallback<InputArgs>,
		): RegisteredTool {
			// The SDK callback and the catalog handler contract agree at
			// runtime (parsed args + request extra); the cast mirrors the
			// single seam cast in serverProxy.ts, in the other direction.
			// Capture FIRST — before the compat filter and before any policy
			// filtering downstream.
			handlers.set(name, handler as unknown as CatalogToolHandler);

			if (mode === 'off' && isV1Alias(name)) {
				return SUPPRESSED_HANDLE;
			}

			return registrar.registerTool(name, config, handler);
		},
	};

	return Object.assign(recording, {handlers});
}

// ─── The v2 call adapters ──────────────────────────────────────────────────────

/**
 * One v2 adapter: receives the SDK-parsed v2 arguments and the request
 * extra, and returns (or throws) exactly what a catalogued handler may —
 * the registration layer maps ToolErrors and compactifies results the same
 * way it does for every v1 tool.
 */
type V2Handler = (args: Record<string, unknown>, extra: unknown) => Promise<CallToolResult>;

/**
 * Call one captured v1 handler, failing closed when the module that owns it
 * never registered (a wiring failure, not a model error).
 */
async function callV1(
	handlers: ReadonlyMap<string, CatalogToolHandler>,
	name: V1AliasName,
	args: Record<string, unknown>,
	extra: unknown,
): Promise<CallToolResult> {
	const handler = handlers.get(name);
	if (handler === undefined) {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError('INTERNAL', `The '${name}' handler behind this consolidated tool is unavailable.`);
	}

	// The captured v1 handlers return full CallToolResults (jsonResult /
	// fencedJsonResult); the adapter passes them through unchanged.
	return await handler(args, extra) as CallToolResult;
}

/** INVALID_INPUT with a fixed shape — the v2 cross-field rejections. */
function requireString(value: unknown, tool: string, field: string, hint: string): string {
	if (typeof value !== 'string' || value.trim() === '') {
		// eslint-disable-next-line @typescript-eslint/only-throw-error
		throw toolError(
			'INVALID_INPUT',
			`${tool} requires a non-empty ${field}.`,
			{hint},
		);
	}

	return value;
}

/** `window`: list observes; every other action manages one window by title. */
function windowAdapter(handlers: ReadonlyMap<string, CatalogToolHandler>): V2Handler {
	return async (args, extra) => {
		const action = typeof args.action === 'string' ? args.action : '';
		if (action === 'list') {
			return callV1(handlers, 'list_windows', {}, extra);
		}

		const title = requireString(
			args.title,
			`window action '${action}'`,
			'title',
			'Call window with action "list" first, then pass the exact title of one window.',
		);

		const forward: Record<string, unknown> = {action, title};
		if (Array.isArray(args.coordinate)) {
			forward.coordinate = args.coordinate;
		}

		if (Array.isArray(args.size)) {
			forward.size = args.size;
		}

		return callV1(handlers, 'manage_window', forward, extra);
	};
}

/** `app`: one application name, path or http(s):// URL. */
function appAdapter(handlers: ReadonlyMap<string, CatalogToolHandler>): V2Handler {
	return async (args, extra) => {
		const application = requireString(
			args.application,
			'app',
			'application (name, absolute path, or http(s):// URL)',
			'Pass a well-known application name like "notepad", the full path to an executable or file, or an http(s):// URL.',
		);
		return callV1(handlers, 'open_application', {application}, extra);
	};
}

/** `clipboard`: read returns the current text; write requires the text. */
function clipboardAdapter(handlers: ReadonlyMap<string, CatalogToolHandler>): V2Handler {
	return async (args, extra) => {
		if (args.action === 'read') {
			return callV1(handlers, 'clipboard_read', {}, extra);
		}

		const text = requireString(
			args.text,
			'clipboard write',
			'text',
			'Pass the text to place on the clipboard, then paste with ctrl+v (cmd+v on macOS) via the computer tool.',
		);
		return callV1(handlers, 'clipboard_write', {text}, extra);
	};
}

/** `system`: the session-start probe, no arguments. */
function systemAdapter(handlers: ReadonlyMap<string, CatalogToolHandler>): V2Handler {
	return async (_args, extra) => callV1(handlers, 'system_info', {}, extra);
}

/** `batch`: the v1 sequence runner, request context (extra) forwarded. */
function batchAdapter(handlers: ReadonlyMap<string, CatalogToolHandler>): V2Handler {
	return async (args, extra) => {
		// The strict schema admits only these two keys; the explicit copy
		// keeps junk from ever riding along into the v1 handler.
		const forward: Record<string, unknown> = {};
		if (Array.isArray(args.actions)) {
			forward.actions = args.actions;
		}

		if (typeof args.stop_on_error === 'boolean') {
			forward.stop_on_error = args.stop_on_error;
		}

		return callV1(handlers, 'computer_batch', forward, extra);
	};
}

// ─── The v2 schemas (strict and flat) ──────────────────────────────────────────

const coordinateSchema = z.array(z.number()).length(2);

const windowInputSchema = z.object({
	action: z.enum(['list', 'focus', 'minimize', 'maximize', 'restore', 'close', 'move', 'resize'])
		.describe('Action to perform: "list" every open window, or act on ONE window by title (focus, minimize, maximize, restore, close, move, resize).'),
	title: z.string().optional()
		.describe('Window title to find — required for every action except "list". Case-insensitive; an exact title match is tried first and an ambiguous substring match is rejected (call "list" first for the exact title).'),
	coordinate: coordinateSchema.optional()
		.describe('[x, y] — required for the move action. Same pixel space as screenshots from the computer tool.'),
	size: coordinateSchema.optional()
		.describe('[width, height] — required for the resize action. Same pixel space as screenshots from the computer tool.'),
}).strict();

const appInputSchema = z.object({
	application: z.string()
		.describe('Application name (e.g. "notepad", "Google Chrome"), absolute path to an executable/file, or http(s):// URL. UNC paths and non-web URI schemes are blocked.'),
}).strict();

const clipboardInputSchema = z.object({
	action: z.enum(['read', 'write'])
		.describe('read: return the current clipboard text. write: place text on the clipboard — strongly preferred over typing long or special-character text.'),
	text: z.string().optional()
		.describe('The text to place on the clipboard — required for the write action.'),
}).strict();

const systemInputSchema = z.object({}).strict();

const batchInputSchema = z.object({
	actions: z.array(batchStepSchema).min(1).max(50)
		.describe('Ordered list of computer actions to execute (1–50). Same fields as the computer tool.'),
	stop_on_error: z.boolean().optional()
		.describe('Stop execution on the first failed step (default true). Set false to collect all errors and continue.'),
}).strict();

// ─── Registration ─────────────────────────────────────────────────────────────

type V2Registration = {
	/** The v2 catalog name — one of the five M7.2 consolidated tools. */
	readonly name: ToolName;
	readonly inputSchema: typeof windowInputSchema | typeof appInputSchema | typeof clipboardInputSchema | typeof systemInputSchema | typeof batchInputSchema;
	readonly makeHandler: (handlers: ReadonlyMap<string, CatalogToolHandler>) => V2Handler;
};

const V2_REGISTRATIONS: readonly V2Registration[] = [
	{name: 'window', inputSchema: windowInputSchema, makeHandler: windowAdapter},
	{name: 'app', inputSchema: appInputSchema, makeHandler: appAdapter},
	{name: 'clipboard', inputSchema: clipboardInputSchema, makeHandler: clipboardAdapter},
	{name: 'system', inputSchema: systemInputSchema, makeHandler: systemAdapter},
	{name: 'batch', inputSchema: batchInputSchema, makeHandler: batchAdapter},
];

/**
 * Register the five consolidated v2 tools on `registrar` — the same
 * policy-aware proxy the v1 tools went through, so platform/toolset
 * filtering, the catalog metadata, the M6 confirm broker and the optional
 * rate limiter all apply unchanged. `handlers` is the capture from
 * {@link recordHandlers}: the v2 tools are pure routing over those v1
 * handlers, and a missing capture fails closed at call time.
 *
 * Catalog drift fails closed like the proxy does: a v2 name without a
 * catalog entry is skipped (absent from tools/list), never a crash.
 */
export function registerConsolidatedV2(registrar: ToolRegistrar, handlers: ReadonlyMap<string, CatalogToolHandler>): void {
	for (const {name, inputSchema, makeHandler} of V2_REGISTRATIONS) {
		const entry = ENTRY_BY_NAME.get(name);
		if (entry === undefined) {
			continue;
		}

		registrar.registerTool(
			name,
			{
				title: entry.title,
				description: entry.description,
				annotations: entry.annotations,
				inputSchema,
			},
			makeHandler(handlers),
		);
	}
}
