// Library exports for programmatic usage
import {createRequire} from 'node:module';
import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {allowedOriginsFromEnv} from './browser/cdpSession.js';
import {TOOL_CATALOG} from './core/catalog.js';
import type {JsonObject} from './core/types.js';
import type {PolicyConfig} from './core/types.js';
import {SERVER_INSTRUCTIONS} from './instructions.js';
import {type PolicyLoadResult, loadPolicy} from './policy/engine.js';
import {sharedCdpStatus} from './browser/cdpTools.js';
import {registerAll} from './tools/index.js';
import {estopStatus} from './tools/system.js';
import {runWorkflowList} from './tools/workflow.js';

// Read version from package.json at runtime so it stays in sync automatically
let packageVersion = '0.0.0';
try {
	const require = createRequire(import.meta.url);
	const pkg = require('../package.json') as {version: string};
	packageVersion = pkg.version;
} catch {
	// package.json paketi bulunamazsa varsayılan değeri kullan
}

/** Options for {@link createServer}. */
export type CreateServerOptions = {
	/**
	 * Explicit effective policy. Supplied: the policy-aware proxy filters
	 * the registered tools (platform, toolsets, enable flags). Absent:
	 * registration keeps the legacy surface (all 42 catalogued tools,
	 * platform permitting) instead of the loader's core-only standard
	 * default — the e2e tools/list expectation pins that surface — while
	 * the loaded policy is still resolved and exposed through the
	 * policy://effective and status resources.
	 */
	policy?: PolicyConfig | undefined;
};

/** Effective-policy resource URI served on every server. */
const POLICY_URI = 'policy://effective';

/** Server-status resource URI served on every server. */
const STATUS_URI = 'status://current';

/** Tool-catalog resource URI served on every server (M7.4). */
const CATALOG_URI = 'catalog://tools';

/** Workflow-store listing resource URI served on every server (M8). */
const WORKFLOWS_URI = 'workflows://list';

/** CDP session status resource URI served on every server (M8). */
const CDP_STATUS_URI = 'cdp://status';

/**
 * Transport auth mode derived from the environment, for the status
 * resource. stdio needs no auth; HTTP is either token-guarded or running
 * unauthenticated on loopback (httpSecurity's fail-closed rules own the
 * real enforcement — this is reporting, not validation).
 */
function authModeFromEnv(env: NodeJS.ProcessEnv): string {
	if ((env.MCP_TRANSPORT ?? 'stdio') === 'http') {
		return env.MCP_HTTP_TOKEN !== undefined && env.MCP_HTTP_TOKEN !== '' ? 'http-token' : 'http-unauthenticated';
	}

	return 'stdio';
}

/** The status resource payload: platform, auth mode, effective policy, e-stop. */
function statusPayload(loaded: PolicyLoadResult, registration: 'legacy-default' | 'policy'): JsonObject {
	return {
		server: 'computer-use-mcp',
		version: packageVersion,
		platform: process.platform,
		authMode: authModeFromEnv(process.env),
		// Honest surfacing: which rule governed REGISTRATION on this server.
		registrationSurface: registration,
		// PolicyConfig is JSON-serialisable by construction (readonly
		// arrays, string/boolean fields); the cast is for the JsonValue
		// vocabulary type, not for runtime safety.
		policy: {...loaded.policy} as unknown as JsonObject,
		policyErrors: [...loaded.errors] as unknown as JsonObject[],
		// The e-stop block (M6): the same read `system_info` serves, so
		// a host can poll the operator's OFF switch without a tool call.
		estop: estopStatus(),
	};
}

/**
 * Register the two server resources (M2.5): `policy://effective` (the
 * loader's result — policy plus fatal errors) and `status` (platform, auth
 * mode, the effective policy with its warnings).
 */
function registerStatusResources(server: McpServer, loaded: PolicyLoadResult, registration: 'legacy-default' | 'policy'): void {
	server.registerResource('policy', POLICY_URI, {
		title: 'Effective policy',
		description: 'The effective policy resolved from the policy file, the legacy COMPUTER_USE_* environment variables and the built-in defaults, plus the fatal loader errors that explain any fallback. '
			+ 'Registration filtering applies only when an explicit policy is passed to createServer; the default keeps the legacy 42-tool surface.',
		mimeType: 'application/json',
	}, async () => ({
		contents: [{
			uri: POLICY_URI,
			mimeType: 'application/json',
			text: JSON.stringify({policy: {...loaded.policy}, errors: [...loaded.errors]}, null, 2),
		}],
	}));

	server.registerResource('status', STATUS_URI, {
		title: 'Server status',
		description: 'Server status JSON: platform, transport auth mode, the registration surface, the effective policy (with warnings), fatal policy errors, and the e-stop block (latch, hotkey, stop file) reporting whether the operator halted this server.',
		mimeType: 'application/json',
	}, async () => ({
		contents: [{
			uri: STATUS_URI,
			mimeType: 'application/json',
			text: JSON.stringify(statusPayload(loaded, registration), null, 2),
		}],
	}));
}

/**
 * Register the tool-catalog resource (M7.4): `catalog://tools` serves the
 * full 42-entry catalog — one {name, toolset, readOnly} row per tool in
 * registration order. This is the WHOLE catalog, not the visible
 * surface: platform/policy filtering decides which of these appear in
 * tools/list, and the difference between the two lists is exactly what
 * a client can diagnose here.
 */
function registerCatalogResource(server: McpServer): void {
	server.registerResource('catalog', CATALOG_URI, {
		title: 'Tool catalog',
		description: 'Every catalogued tool (name, toolset, readOnly) in registration order — the full surface before platform/policy filtering. Compare with tools/list to see what the effective policy disabled.',
		mimeType: 'application/json',
	}, async () => ({
		contents: [{
			uri: CATALOG_URI,
			mimeType: 'application/json',
			text: JSON.stringify({
				count: TOOL_CATALOG.length,
				tools: TOOL_CATALOG.map((entry) => ({
					name: entry.name,
					toolset: entry.toolset,
					readOnly: entry.annotations.readOnlyHint,
				})),
			}, null, 2),
		}],
	}));
}

/**
 * Register the two M8 resources: `workflows://list` (the saved-workflow
 * store as JSON, from the very same `runWorkflowList` the `workflow_list`
 * tool uses — so the resource is a read of the store, never a second
 * implementation) and `cdp://status` (the configured debug endpoint, the
 * effective origin allowlist and the shared CDP session's state).
 */
function registerWorkflowAndCdpResources(server: McpServer, loaded: PolicyLoadResult): void {
	server.registerResource('workflows', WORKFLOWS_URI, {
		title: 'Saved workflows',
		description: 'JSON list of the saved workflows-v2 documents in the workflow store (name, description, parameters, step count and fingerprint flag), with any unreadable or invalid files reported per file. The same result the workflow_list tool serves.',
		mimeType: 'application/json',
	}, async () => {
		const listed = runWorkflowList({}, {});
		return {
			contents: [{
				uri: WORKFLOWS_URI,
				mimeType: 'application/json',
				text: JSON.stringify(listed.structuredContent, null, 2),
			}],
		};
	});

	server.registerResource('cdp-status', CDP_STATUS_URI, {
		title: 'CDP status',
		description: 'CDP wiring status JSON: the local DevTools debug endpoint (COMPUTER_USE_CDP_PORT, default 9222), the effective browser-origin allowlist, and the shared CDP session state (status, page URL, ref/snapshot counts). Reporting only — it does not connect or change any session.',
		mimeType: 'application/json',
	}, async () => ({
		contents: [{
			uri: CDP_STATUS_URI,
			mimeType: 'application/json',
			text: JSON.stringify({
				debugEndpoint: `http://127.0.0.1:${process.env.COMPUTER_USE_CDP_PORT ?? '9222'}`,
				allowedOrigins: loaded.policy.allowedOrigins ?? allowedOriginsFromEnv() ?? [],
				// The shared session's own reporter, so the resource and the
				// cdp_* tools can never disagree about connection state.
				session: sharedCdpStatus(),
			} as unknown as JsonObject, null, 2),
		}],
	}));
}

/**
 * The `computer-use` prompt (M7.4): the session bootstrap a client can
 * pull explicitly (`prompts/get`) instead of relying on the initialize
 * instructions. User-role, task-agnostic, and routed to the v2 names —
 * the same rules SERVER_INSTRUCTIONS pins, framed as a first task.
 */
const COMPUTER_USE_PROMPT = 'Drive this desktop with computer-use-mcp. '
	+ 'Call system (v1 alias system_info) first to learn the OS, displays, active window and policy, '
	+ 'then computer get_screenshot to see the screen. '
	+ 'On Windows prefer the refs-first loop: snapshot the foreground window, act on refs (act {ref: "e12", action: "click"}), wait for UI changes; fall back to list_ui_elements or annotated_screenshot coordinates only when refs fail. '
	+ 'Windows: window with action "list", then the exact title. '
	+ 'Apps: app (name, path, or http(s):// URL). '
	+ 'Text: clipboard write, then paste. '
	+ 'Sequences: batch runs up to 50 computer actions in one call. '
	+ 'Gated tools may be denied by the effective policy — read policy://effective before changing configuration.';

/**
 * The `workflows` prompt (M8): the four-step save/migrate/run guide a
 * client can pull explicitly (`prompts/get`). User-role and task-agnostic,
 * framed around the real tool names and their two non-obvious contracts:
 * a recorded environment fingerprint fails CLOSED, and re-saving a name
 * ARCHIVES the old file as `.bak` rather than deleting it.
 */
const WORKFLOWS_PROMPT = 'Use the workflows-v2 tools to record and replay desktop tasks. '
	+ 'Start with workflow_list to see the saved .json documents (name, description, parameters, step count). '
	+ 'To bring over an old macro, call workflow_migrate with its saved name or an inline v1 json document — migration is in-memory only, nothing is written; pass the returned document to workflow_save to persist it under a name that matches document.name. '
	+ 'workflow_save validates strictly before writing, writes atomically, and ARCHIVES the previous version as <name>.json.<timestamp>.bak instead of deleting it — never expect a save to erase history. '
	+ 'Run a saved workflow with workflow_run {name, parameters} or an inline one with workflow_run {workflow}; the result reports ok, a step-by-step trace and typed errors. '
	+ 'A workflow that recorded an environment fingerprint FAILS CLOSED with FINGERPRINT_MISMATCH unless the current environment confirms it — investigate the mismatch instead of silently retrying; set allow_fingerprint_mismatch:true only when you deliberately accept that risk, and say so. '
	+ 'Read workflows://list for the current store and cdp://status for the browser wiring before a browser-backed run.';

/** Register the `computer-use` and `workflows` prompts. */
function registerPrompts(server: McpServer): void {
	server.registerPrompt('computer-use', {
		title: 'Computer use',
		description: 'Bootstrap a computer-use session: the routing guide for observing and driving the desktop, as a user message.',
	}, async () => ({
		messages: [{
			role: 'user',
			content: {type: 'text', text: COMPUTER_USE_PROMPT},
		}],
	}));

	server.registerPrompt('workflows', {
		title: 'Workflows',
		description: 'Guide for listing, migrating, saving and running workflows-v2 documents, including the fail-closed fingerprint guard and the .bak archive on re-save.',
	}, async () => ({
		messages: [{
			role: 'user',
			content: {type: 'text', text: WORKFLOWS_PROMPT},
		}],
	}));
}

/**
 * Build the computer-use MCP server.
 *
 * - an explicit `options.policy` governs registration through the
 *   policy-aware proxy (tools denied by platform/toolset/flags are absent
 *   from tools/list);
 * - without one, registration keeps the legacy surface (all 42
 *   catalogued tools) via `registerAll`'s legacy default, and the loader's
 *   effective policy is still resolved for the resources below;
 * - `instructions` routes the model (src/instructions.ts);
 * - the `policy://effective`, `status`, `catalog://tools`,
 *   `workflows://list` and `cdp://status` resources expose the effective
 *   policy, its warnings/errors, the platform, the auth mode, the full
 *   tool catalog, the saved workflows and the CDP wiring;
 * - the `computer-use` and `workflows` prompts serve the session and
 *   workflow bootstraps.
 */
export function createServer(options?: CreateServerOptions): McpServer {
	const explicit = options?.policy;
	const loaded: PolicyLoadResult = explicit === undefined
		? loadPolicy()
		// An explicit policy is already fully resolved; there is nothing
		// the loader could add to it (and nothing fatal to report).
		: {policy: explicit, errors: []};

	const server = new McpServer({
		name: 'computer-use-mcp',
		version: packageVersion,
	}, {
		instructions: SERVER_INSTRUCTIONS,
	});

	registerAll(server, explicit === undefined ? undefined : {policy: explicit});
	registerStatusResources(server, loaded, explicit === undefined ? 'legacy-default' : 'policy');
	registerCatalogResource(server);
	registerWorkflowAndCdpResources(server, loaded);
	registerPrompts(server);

	return server;
}
