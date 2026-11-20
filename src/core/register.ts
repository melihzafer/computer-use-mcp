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
 * - The wrapped handler guards every call (M6): the per-tier rate limiter
 *   first (when one is installed), then the confirm broker — the default
 *   is the real M6 broker from safety/confirm.ts (policy-driven
 *   elicitation, fail closed), with the v1 all-allow stub still
 *   injectable for tests. The wrapper maps verdicts to compact
 *   `isError` results, maps thrown or returned `ToolError`s the same
 *   way, and compactifies plain-object returns. A handler that built a
 *   full `CallToolResult` gets it back unchanged — no double encoding.
 *
 * Framework-light: no zod (the caller's schema is passed through, only its
 * SDK type alias is referenced), no catalog import, no env or fs access.
 */

import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import type {AnySchema, ZodRawShapeCompat} from '@modelcontextprotocol/sdk/server/zod-compat.js';
import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import {isToolEnabled} from '../policy/target.js';
import {
	createConfirmBroker, type ConfirmGrants, elicitationSurfaceOf, type ConfirmFn,
} from '../safety/confirm.js';
import {type RateLimitDecision, type RateLimiter, rateLimitTierFor} from '../safety/rateLimit.js';
import {isToolError, toToolErrorResult, toolError} from './errors.js';
import type {
	ActionTier,
	JsonObject,
	McpToolAnnotations,
	Platform,
	PolicyConfig,
	ToolCatalogEntry,
} from './types.js';

// The confirm contract lives in safety/confirm.ts since M6 (the broker
// owns the verdict shape); re-exported here so the registration surface
// keeps its historical one-stop import point.
export type {
	ConfirmDenialCode, ConfirmFn, ConfirmRequest, ConfirmVerdict,
} from '../safety/confirm.js';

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

/**
 * v1-parity stub: every call is allowed, matching the pre-M6
 * no-confirmation behaviour. The wrapper consults it only when it is
 * explicitly injected ({@link CatalogToolRegistrationOptions.confirm});
 * the M6 default is the real broker from safety/confirm.ts.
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
	/**
	 * Consent broker override (tests inject {@link allowAllConfirm} or a
	 * scripted verdict). Default since M6: the real broker
	 * (safety/confirm.ts) driven by `policy.confirmMode` and the
	 * registration `server`'s elicitation surface.
	 */
	confirm?: ConfirmFn | undefined;
	/**
	 * Grant store the default broker remembers in; share one instance
	 * across registrations to share grants. A fresh per-tool store when
	 * absent (production always routes through the proxy, which owns one
	 * store per server).
	 */
	grants?: ConfirmGrants | undefined;
	/**
	 * Per-tier token buckets consumed before the handler; absent = v1
	 * parity (no limits). Share one instance across registrations.
	 */
	rateLimiter?: RateLimiter | undefined;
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
 * The action's policy tier for one call: the explicit `action` row when
 * the catalog has one, else the reserved `'*'` row. `undefined` on
 * catalog drift — the rate limiter then skips the call (it is a safety
 * net; the confirm broker and the call-time guard stay the boundaries).
 */
function actionTierOf(entry: ToolCatalogEntry, action: string | undefined): ActionTier | undefined {
	return (action === undefined ? undefined : entry.actionTiers[action]) ?? entry.actionTiers['*'];
}

/**
 * The retry hint for a throttled call: concrete wait when the bucket
 * reports one, a general refill note otherwise.
 */
function rateLimitHint(decision: RateLimitDecision): string {
	if (decision.retryAfterMs === undefined) {
		return 'The tier budget refills over time; retry later or continue with other work first.';
	}

	const seconds = Math.max(1, Math.ceil(decision.retryAfterMs / 1000));
	return `Wait about ${seconds}s and retry, or continue with actions in other tiers; the budget refills over time.`;
}

/**
 * Wrap a catalogued handler. Per call, all inside one protective
 * try/catch so a guard failure can never throw past the wrapper:
 *
 * 1. Rate limiter (when one is installed): the call's tier bucket is
 *    consumed BEFORE anything runs; an over-budget call becomes a
 *    `POLICY_DENIED` result with a retry hint and the handler never
 *    runs. Tiers without a bucket (browser/registry/process/recording)
 *    and an absent limiter allow freely — v1 parity.
 * 2. Confirm broker: a denial becomes a `CONFIRM_REQUIRED` result (or
 *    `POLICY_DENIED` when the verdict says the policy refused) and the
 *    handler never runs.
 * 3. The handler itself; a returned `ToolError` maps exactly like a
 *    thrown one.
 * 4. Any failure (broker, limiter, handler) maps through
 *    `toToolErrorResult`: `ToolError`s keep their code/hint/
 *    suggestedNext, anything else becomes `INTERNAL` with fixed copy —
 *    never a stack, and never an accidental allow.
 * 5. Normal results: a full `CallToolResult` passes through untouched;
 *    plain data becomes compact JSON.
 */
function wrapCataloguedHandler(
	entry: ToolCatalogEntry,
	handler: CatalogToolHandler,
	confirm: ConfirmFn,
	rateLimiter: RateLimiter | undefined,
): (args: Record<string, unknown>, extra: unknown) => Promise<CallToolResult> {
	return async (args: Record<string, unknown>, extra: unknown): Promise<CallToolResult> => {
		const action = typeof args.action === 'string' ? args.action : undefined;
		const target = action === undefined ? `'${entry.name}'` : `'${entry.name}:${action}'`;

		try {
			if (rateLimiter !== undefined) {
				const tier = actionTierOf(entry, action);
				const limitTier = tier === undefined ? undefined : rateLimitTierFor(tier);
				if (limitTier !== undefined) {
					const decision = rateLimiter.tryConsume(limitTier);
					if (!decision.allowed) {
						return toToolErrorResult(toolError(
							'POLICY_DENIED',
							`${target} is over the '${limitTier}' action-tier rate budget for this server.`,
							{hint: rateLimitHint(decision)},
						));
					}
				}
			}

			const verdict = await confirm({tool: entry.name, action, args});
			if (!verdict.allow) {
				const code = verdict.code ?? 'CONFIRM_REQUIRED';
				const message = code === 'POLICY_DENIED'
					? `${target} was denied by the effective policy.`
					: `${target} needs user confirmation, which was not granted.`;
				return toToolErrorResult(toolError(code, message, {hint: verdict.reason}));
			}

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
 *
 * Call-time guards since M6: the optional per-tier rate limiter, and the
 * confirm broker — `options.confirm` when injected, else the real M6
 * broker bound to `policy.confirmMode`, the registration server's
 * elicitation surface and the shared (or a fresh) grant store.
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

	const confirm = options.confirm ?? createConfirmBroker({
		server: elicitationSurfaceOf(server),
		policy: options.policy,
		grants: options.grants,
	});

	server.registerTool(
		entry.name,
		{
			title: entry.title,
			description: entry.description,
			annotations: mergeAnnotations(options.annotations, entry.annotations),
			inputSchema: options.inputSchema,
		},
		wrapCataloguedHandler(entry, handler, confirm, options.rateLimiter),
	);
}
