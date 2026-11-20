// Library exports for programmatic usage
import {createRequire} from 'node:module';
import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import type {JsonObject} from './core/types.js';
import type {PolicyConfig} from './core/types.js';
import {SERVER_INSTRUCTIONS} from './instructions.js';
import {type PolicyLoadResult, loadPolicy} from './policy/engine.js';
import {registerAll} from './tools/index.js';
import {estopStatus} from './tools/system.js';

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
	 * registration keeps the legacy surface (all 37 catalogued tools,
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
			+ 'Registration filtering applies only when an explicit policy is passed to createServer; the default keeps the legacy 37-tool surface.',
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
 * Build the computer-use MCP server.
 *
 * - an explicit `options.policy` governs registration through the
 *   policy-aware proxy (tools denied by platform/toolset/flags are absent
 *   from tools/list);
 * - without one, registration keeps the legacy surface (all 37
 *   catalogued tools) via `registerAll`'s legacy default, and the loader's
 *   effective policy is still resolved for the resources below;
 * - `instructions` routes the model (src/instructions.ts);
 * - the `policy://effective` and `status` resources expose the effective
 *   policy, its warnings/errors, the platform and the auth mode.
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

	return server;
}
