/**
 * Policy-aware server proxy (M2.5 / WS2.5 assembly).
 *
 * The single seam between the 34 legacy tool modules and the catalog-driven
 * registration layer (WS2.2). The tool modules keep calling
 * `server.registerTool(name, config, handler)` exactly as in M2, but the
 * object they call it on is this proxy, which:
 *
 * - looks the name up in `TOOL_CATALOG` and skips registration when the
 *   platform, the toolset or the policy flags deny the tool (invisible =
 *   absent from tools/list, never a runtime surprise);
 * - delegates every visible registration to `registerCataloguedTool`, so the
 *   catalog title/description win, the four MCP hints merge with the catalog
 *   on top, the caller's inputSchema is handed to the SDK untouched, and the
 *   handler runs behind the M6 confirm broker + rate limiter + ToolError
 *   mapping — no wrapped or merged logic is duplicated here;
 * - owns the per-server shared state every registration must agree on: one
 *   confirm-grant store (grants remembered for this server process) and the
 *   optional per-tier rate limiter, both passed down to each registration;
 * - returns an inert handle: no call site in `registerAll` reads the
 *   `RegisteredTool` the SDK's `registerTool` would return.
 *
 * Uncatalogued names fail closed: they are skipped, not forwarded. The
 * catalog is the committed source of truth for the surface, so a name
 * outside it is drift, not a feature.
 */

import type {McpServer, RegisteredTool, ToolCallback} from '@modelcontextprotocol/sdk/server/mcp.js';
import type {AnySchema, ZodRawShapeCompat} from '@modelcontextprotocol/sdk/server/zod-compat.js';
import type {ToolAnnotations} from '@modelcontextprotocol/sdk/types.js';
import {TOOL_CATALOG} from './catalog.js';
import {type CatalogToolHandler, registerCataloguedTool} from './register.js';
import {type ConfirmFn, type ConfirmGrants, createConfirmGrants} from '../safety/confirm.js';
import type {RateLimiter} from '../safety/rateLimit.js';
import type {Platform, PolicyConfig, ToolCatalogEntry} from './types.js';

// ─── The legacy default surface ────────────────────────────────────────────────

/**
 * The unrestricted policy that preserves the M2 surface when no explicit
 * policy governs registration (`registerAll` without `options.policy`):
 * every toolset enabled, every explicit enable flag on — all 34 catalogued
 * tools register, NOT the loader's core-only standard default.
 *
 * This object only drives REGISTRATION. Call-time enforcement is unchanged
 * (guard.ts + the legacy `COMPUTER_USE_*` env vars); the tier gates in
 * policy/target.ts are deliberately not consulted here.
 */
export const LEGACY_DEFAULT_POLICY: PolicyConfig = {
	profile: 'unrestricted',
	toolsets: ['all'],
	allowedApps: [],
	blockedActions: [],
	enableShell: true,
	enableFs: true,
	enableBrowserEval: true,
	enableRecording: true,
	auditMode: 'best-effort',
	allowLocalUrls: false,
	allowPrivateHosts: false,
	confirmMode: 'allow',
	warnings: [],
};

// ─── The proxy ─────────────────────────────────────────────────────────────────

/** Options for {@link createPolicyAwareServer}. */
export type PolicyAwareServerOptions = {
	/** Effective policy; decides which catalogued tools register. */
	policy: PolicyConfig;
	/** Platform filter; defaults to `process.platform`. */
	platform?: Platform | undefined;
	/**
	 * Confirm-broker override handed to every registration (tests inject
	 * `allowAllConfirm` or a scripted verdict). Default since M6: the
	 * real broker (safety/confirm.ts) driven by `policy.confirmMode`,
	 * the server's elicitation surface and the shared grants below.
	 */
	confirm?: ConfirmFn | undefined;
	/**
	 * Grant store the default broker remembers in, shared by every
	 * registration on this server (grants live for the server process).
	 * One fresh store per proxy when absent.
	 */
	grants?: ConfirmGrants | undefined;
	/**
	 * Per-tier token buckets shared by every registration; absent = v1
	 * parity (no rate limits).
	 */
	rateLimiter?: RateLimiter | undefined;
};

/**
 * The `McpServer` surface the tool modules use — exactly `registerTool`,
 * with the SDK's own signature. A real `McpServer` satisfies it
 * structurally; the proxy implements it deliberately narrowly.
 */
export type ToolRegistrar = Pick<McpServer, 'registerTool'>;

/**
 * Inert stand-in for the SDK's `RegisteredTool` handle. Nothing in
 * `registerAll`'s call sites reads the value `registerTool` returns, so the
 * proxy never fabricates a live one (the SDK handle's enable/disable/update
 * would bypass the interceptor anyway).
 */
const INERT_HANDLE: RegisteredTool = {
	handler: () => ({content: []}),
	enabled: true,
	// Inert by design: each method is a no-op expression, not a live handle.
	enable: () => undefined,
	disable: () => undefined,
	update: () => undefined,
	remove: () => undefined,
};

/** name → entry lookup, built once per proxy from the frozen catalog. */
function catalogByName(): Map<string, ToolCatalogEntry> {
	return new Map(TOOL_CATALOG.map((entry) => [entry.name as string, entry]));
}

/**
 * Wrap `server` in a policy-aware registrar. Every `registerTool` call on
 * the returned object is routed through `registerCataloguedTool`: denied or
 * wrong-platform entries are skipped silently, visible entries get the
 * catalog metadata with the caller's untouched inputSchema, and the handler
 * runs behind the M6 call-time guards (confirm broker + optional per-tier
 * rate limiter + ToolError mapping).
 *
 * The shared per-server state lives HERE, not per registration: one
 * confirm-grant store (a remembered browser origin or file path is known
 * to every catalogued tool on this server) and the optional rate limiter
 * (one budget per tier across tools). An explicit `options.confirm`
 * override still wins per call site.
 */
export function createPolicyAwareServer(server: McpServer, options: PolicyAwareServerOptions): ToolRegistrar {
	const {policy} = options;
	const platform: Platform = options.platform ?? (process.platform as Platform);
	const entryByName = catalogByName();
	// One grant store per server process, shared by every registration:
	// grants must outlive the single registerTool call that earned them.
	const grants: ConfirmGrants = options.grants ?? createConfirmGrants();

	return {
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
			const entry = entryByName.get(name);
			if (entry === undefined) {
				// Fail closed: the catalog owns the surface (types.ts: one
				// entry per ToolName, no more, no fewer). An uncatalogued
				// name is drift; it must not silently bypass the policy.
				return INERT_HANDLE;
			}

			registerCataloguedTool(server, entry, handler as unknown as CatalogToolHandler, {
				policy,
				platform,
				// The caller keeps owning the schema; the interceptor never
				// inspects it (register.ts: "handed to the SDK untouched").
				inputSchema: config.inputSchema!,
				annotations: config.annotations,
				// M6 wiring: every registration agrees on the shared grant
				// store and the optional per-tier limiter. `options.confirm`
				// may be undefined — register.ts then defaults to the real
				// broker bound to the server's elicitation surface and
				// these grants.
				confirm: options.confirm,
				grants,
				rateLimiter: options.rateLimiter,
			});
			return INERT_HANDLE;
		},
	};
}
