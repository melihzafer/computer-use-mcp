/**
 * Catalog-driven tool registration (M2.2 / WS2.2).
 *
 * The thin layer between the catalog (WS2.1) and `McpServer.registerTool`:
 *
 * - `visibleCatalogEntries` decides REGISTRATION: an entry appears in
 *   tools/list only on a platform it declares, and only when
 *   `isToolEnabled` (WS2.3, policy/target.ts) accepts it for the effective
 *   policy. Toolset membership, the `'all'` wildcard and the
 *   run_powershell / file_system / browser_eval flag gates all live in
 *   policy — deliberately not duplicated here.
 * - `registerCataloguedTool` skips invisible entries silently (absent from
 *   tools/list, never a runtime surprise), registers with the catalog's
 *   title/description, merges the four MCP hints with any caller hints
 *   (the catalog wins on all four), and hands the caller's input schema to
 *   the SDK untouched.
 * - The wrapped handler routes every call through the confirm-broker option
 *   (an always-allow stub until M6 — v1 parity), maps thrown or returned
 *   `ToolError`s to compact `isError` results, and compactifies plain-object
 *   returns. A handler that built a full `CallToolResult` gets it back
 *   unchanged — no double encoding.
 *
 * Framework-light: no zod (the caller's schema is passed through, only its
 * SDK type alias is referenced), no catalog import, no env or fs access.
 */

import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import type {AnySchema, ZodRawShapeCompat} from '@modelcontextprotocol/sdk/server/zod-compat.js';
import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import {isToolEnabled} from '../policy/target.js';
import {isToolError, toToolErrorResult, toolError} from './errors.js';
import type {
	JsonObject,
	McpToolAnnotations,
	Platform,
	PolicyConfig,
	ToolCatalogEntry,
	ToolName,
} from './types.js';

// ─── Registration inputs the catalog cannot supply ───────────────────────────

/**
 * Anything the SDK's `registerTool` accepts as `inputSchema` — a zod raw
 * shape or a full object schema. Type-only SDK alias: this module never
 * imports zod and never inspects the schema; callers keep owning it.
 */
export type ToolInputSchema = ZodRawShapeCompat | AnySchema;

/**
 * Handler contract behind a catalogued tool. Receives the SDK-parsed
 * arguments and request context, and returns a full `CallToolResult`
 * (passed through unchanged), plain JSON data (compactified), or a
 * `ToolError` (mapped like a thrown one). Throwing anything is equally
 * fine — `ToolError`s keep their shape, everything else becomes `INTERNAL`.
 */
export type CatalogToolHandler = (args: Record<string, unknown>, extra: unknown) => unknown;

/** What the confirm broker is asked about one call (M6 replaces the stub). */
export type ConfirmRequest = {
	/** Catalogued tool being called. */
	tool: ToolName;
	/** The call's `action` argument, when the tool has one. */
	action?: string | undefined;
};

/** Broker verdict: only `allow` lets the call run. */
export type ConfirmVerdict = {
	allow: boolean;
	/** Human-readable denial reason, surfaced as the error hint. */
	reason?: string | undefined;
};

/** Consent broker (M6): receives every call's tool + action and decides. */
export type ConfirmFn = (request: ConfirmRequest) => Promise<ConfirmVerdict>;

/**
 * v1-parity stub: every call is allowed, matching today's no-confirmation
 * behaviour until the M6 broker arrives. The wrapper always consults the
 * broker, so M6 only swaps this default for a deciding implementation.
 */
export const allowAllConfirm: ConfirmFn = async () => ({allow: true});

/** Per-tool registration inputs the catalog cannot supply. */
export type CatalogToolRegistrationOptions = {
	/** Effective policy (WS2.3 loader output); decides visibility with the platform. */
	policy: PolicyConfig;
	/** Current platform (`process.platform`); entries not declaring it are skipped. */
	platform: Platform;
	/** Caller-owned input schema, handed to the SDK untouched. */
	inputSchema: ToolInputSchema;
	/** Extra annotation hints; the catalog wins on the four MCP hint keys. */
	annotations?: McpToolAnnotations | undefined;
	/** Consent broker; {@link allowAllConfirm} (v1 parity) until M6. */
	confirm?: ConfirmFn | undefined;
};

// ─── Visibility ────────────────────────────────────────────────────────────────

/**
 * Entries that should be REGISTERED under this policy on this platform:
 * `entry.platforms` must declare the platform and `isToolEnabled` must
 * accept the tool. Toolset membership, the `'all'` wildcard and the
 * shell/fs/eval flag gates are policy's business (policy/target.ts), not
 * duplicated here. Order is preserved — the committed tools/list order.
 */
export function visibleCatalogEntries(
	entries: readonly ToolCatalogEntry[],
	policy: PolicyConfig,
	platform: Platform,
): ToolCatalogEntry[] {
	return entries.filter((entry) => entry.platforms.includes(platform) && isToolEnabled(policy, entry.name, entry.toolset));
}

// ─── Result shaping ────────────────────────────────────────────────────────────

/** Structural check: the handler already built a full MCP result. */
function isCallToolResult(value: unknown): value is CallToolResult {
	return typeof value === 'object' && value !== null && Array.isArray((value as {content?: unknown}).content);
}

/** Structural check for a plain JSON object (the compactify case). */
function isJsonObject(value: unknown): value is JsonObject {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Normal-result shaping for wrapped handlers:
 *
 * - a full `CallToolResult` (content/structuredContent) passes through
 *   untouched — no double encoding;
 * - a plain object becomes one compact JSON text block (no pretty-printing;
 *   the catalog-era replacement for `jsonResult`'s 2-space indent) plus
 *   the same object as `structuredContent`;
 * - anything else (string, number, null, undefined) becomes the text block
 *   alone.
 */
function normalizeResult(result: unknown): CallToolResult {
	if (isCallToolResult(result)) {
		return result;
	}

	const text = JSON.stringify(result) ?? 'null';
	if (isJsonObject(result)) {
		return {
			content: [{type: 'text', text}],
			structuredContent: result,
		};
	}

	return {content: [{type: 'text', text}]};
}

/** Catalog hints win on the four MCP hint keys; nothing else is merged in. */
function mergeAnnotations(caller: McpToolAnnotations | undefined, catalog: McpToolAnnotations): McpToolAnnotations {
	return {...caller, ...catalog};
}

// ─── The interceptor ────────────────────────────────────────────────────────────

/**
 * Wrap a catalogued handler. Per call:
 *
 * 1. Confirm broker — always consulted (M6 swaps the stub for a real
 *    decision; today every verdict is allow, v1 parity). A denial becomes
 *    a `CONFIRM_REQUIRED` error result and the handler never runs.
 * 2. The handler itself; a returned `ToolError` maps exactly like a
 *    thrown one.
 * 3. Failures map through `toToolErrorResult`: `ToolError`s keep their
 *    code/hint/suggestedNext, anything else becomes `INTERNAL` with fixed
 *    copy — never a stack.
 * 4. Normal results: a full `CallToolResult` passes through untouched;
 *    plain data becomes compact JSON.
 */
function wrapCataloguedHandler(
	entry: ToolCatalogEntry,
	handler: CatalogToolHandler,
	confirm: ConfirmFn,
): (args: Record<string, unknown>, extra: unknown) => Promise<CallToolResult> {
	return async (args: Record<string, unknown>, extra: unknown): Promise<CallToolResult> => {
		const action = typeof args.action === 'string' ? args.action : undefined;
		const verdict = await confirm({tool: entry.name, action});
		if (!verdict.allow) {
			const target = action === undefined ? `'${entry.name}'` : `'${entry.name}:${action}'`;
			return toToolErrorResult(toolError(
				'CONFIRM_REQUIRED',
				`${target} needs user confirmation, which was not granted.`,
				{hint: verdict.reason},
			));
		}

		try {
			const result = await handler(args, extra);
			if (isToolError(result)) {
				return toToolErrorResult(result);
			}

			return normalizeResult(result);
		} catch (error) {
			return toToolErrorResult(error);
		}
	};
}

/**
 * Register one catalogued tool through the interceptor. Invisible entries
 * (wrong platform, or the policy denies the tool) are skipped silently —
 * the M2 exit behaviour: absent from tools/list, never a runtime surprise.
 * Visible entries register with the catalog's title/description, the
 * merged four-hint annotations (catalog wins) and the caller's untouched
 * input schema.
 */
export function registerCataloguedTool(
	server: McpServer,
	entry: ToolCatalogEntry,
	handler: CatalogToolHandler,
	options: CatalogToolRegistrationOptions,
): void {
	if (visibleCatalogEntries([entry], options.policy, options.platform).length === 0) {
		return;
	}

	server.registerTool(
		entry.name,
		{
			title: entry.title,
			description: entry.description,
			annotations: mergeAnnotations(options.annotations, entry.annotations),
			inputSchema: options.inputSchema,
		},
		wrapCataloguedHandler(entry, handler, options.confirm ?? allowAllConfirm),
	);
}
