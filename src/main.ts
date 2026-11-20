#!/usr/bin/env node
import {execSync} from 'node:child_process';
import {realpathSync} from 'node:fs';
import {dirname} from 'node:path';
import {fileURLToPath} from 'node:url';

// Clear macOS quarantine attributes from native binaries before importing them
// This is needed for MCPB packages downloaded from the internet
if (process.platform === 'darwin') {
	try {
		const projectRoot = dirname(dirname(fileURLToPath(import.meta.url)));
		execSync(`xattr -cr "${projectRoot}/node_modules"`, {stdio: 'ignore'});
	} catch {
		// Ignore errors - xattr may not exist or may fail
	}
}

import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js';
import {StreamableHTTPServerTransport} from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import express from 'express';
import {createServer} from './index.js';
import {type PolicyLoadResult, loadPolicy} from './policy/engine.js';
import {
	createHttpSecurityMiddleware,
	resolveHttpSecurityConfig,
	type ResolvedHttpSecurityConfig,
} from './transport/httpSecurity.js';

// ─── CLI: pure helpers (exported for tests) ───────────────────────────────────

/**
 * `policy print` output: the effective policy JSON plus the fatal loader
 * errors that explain any fallback. Pure — formatting only, no I/O, no
 * env reads ({@link loadPolicy} owns resolution).
 */
export function formatPolicyPrint(result: PolicyLoadResult): string {
	return JSON.stringify({policy: {...result.policy}, errors: [...result.errors]}, null, 2);
}

/** One policy issue line: level, code, source, message and optional hint. */
function describeIssue(prefix: string, issue: {code: string; message: string; source: string; hint?: string | undefined}): string {
	const lines = [`${prefix} [${issue.code}] (${issue.source}) ${issue.message}`];
	if (issue.hint !== undefined) {
		lines.push(`  hint: ${issue.hint}`);
	}

	return lines.join('\n');
}

/**
 * `policy check` output: the warnings and fatal errors of a load result.
 * Pure — formatting only; {@link policyCheckOk} owns the exit-code rule.
 */
export function formatPolicyCheck(result: PolicyLoadResult): string {
	const {warnings} = result.policy;
	const {errors} = result;
	const lines = [
		`Policy check: ${errors.length === 0 ? 'OK' : 'FAILED'}`
		+ ` (${warnings.length} warning${warnings.length === 1 ? '' : 's'},`
		+ ` ${errors.length} fatal error${errors.length === 1 ? '' : 's'})`,
	];
	for (const warning of warnings) {
		lines.push(describeIssue('warning', warning));
	}

	for (const error of errors) {
		lines.push(describeIssue('error', error));
	}

	return lines.join('\n');
}

/** Exit-code rule for `policy check`: 0 only without fatal errors. */
export function policyCheckOk(result: PolicyLoadResult): boolean {
	return result.errors.length === 0;
}

/**
 * True when this module is the process entry point (`node dist/main.js`).
 * Guards the CLI bootstrap so importing main.ts for its pure helpers (the
 * CLI tests) never starts a server. Compares after realpath, with a
 * case-insensitive fallback for Windows drive-letter casing.
 */
export function isMainModule(argv: readonly string[] = process.argv, selfUrl: string = import.meta.url): boolean {
	const entry = argv[1];
	if (entry === undefined || entry === '') {
		return false;
	}

	let resolvedEntry = entry;
	try {
		resolvedEntry = realpathSync(entry);
	} catch {
		// A path that cannot be resolved still deserves a literal compare.
	}

	const self = fileURLToPath(selfUrl);
	if (self === resolvedEntry) {
		return true;
	}

	return process.platform === 'win32' && self.toLowerCase() === resolvedEntry.toLowerCase();
}

// ─── serve (default subcommand; behaviour identical to the pre-CLI main) ───────

function setupSignalHandlers(cleanup: () => Promise<void>): void {
	process.on('SIGINT', async () => {
		await cleanup();
		process.exit(0);
	});
	process.on('SIGTERM', async () => {
		await cleanup();
		process.exit(0);
	});
}

/**
 * Fail-closed security config: refuses to start (exit 1) when the bind/env
 * combination would leave the HTTP transport unauthenticated or unvalidated.
 */
function resolveHttpSecurityOrExit(input: {host: string; port: number}): ResolvedHttpSecurityConfig {
	try {
		return resolveHttpSecurityConfig({
			host: input.host,
			port: input.port,
			token: process.env.MCP_HTTP_TOKEN,
			allowedHostsEnv: process.env.MCP_HTTP_ALLOWED_HOSTS,
		});
	} catch (error) {
		console.error(`Refusing to start the HTTP transport: ${error instanceof Error ? error.message : String(error)}`);
		process.exit(1);
	}
}

async function serve(): Promise<void> {
	const transport = process.env.MCP_TRANSPORT || 'stdio';

	if (transport === 'stdio') {
		const server = createServer();
		setupSignalHandlers(async () => server.close());

		const stdioTransport = new StdioServerTransport();
		await server.connect(stdioTransport);
		console.error('Computer Use MCP server running on stdio');
	} else if (transport === 'http') {
		const app = express();

		const port = parseInt(process.env.PORT || '3000', 10);
		const host = process.env.HOST || '127.0.0.1';

		// Fail-closed security config: a non-loopback bind requires a strong
		// MCP_HTTP_TOKEN, a wildcard bind also requires MCP_HTTP_ALLOWED_HOSTS —
		// anything weaker exits instead of starting an open or unvalidated server.
		const security = resolveHttpSecurityOrExit({host, port});

		// Security BEFORE the body parser: unauthenticated or off-host requests
		// are rejected without ever paying for (or exploiting) JSON parsing.
		app.use(createHttpSecurityMiddleware(security));
		app.use(express.json());

		// Stateless: fresh server + transport per request — sharing either misroutes responses on concurrent requests with colliding JSON-RPC IDs (GHSA-345p-7cg4-v4c7).
		app.post('/mcp', async (req, res) => {
			const server = createServer();
			// Stateless mode: sessionIdGenerator omitted (exactOptionalPropertyTypes forbids explicit undefined)
			const httpTransport = new StreamableHTTPServerTransport({
				enableJsonResponse: true,
			});
			res.on('close', () => {
				void server.close();
			});
			// SDK 1.29 declares onclose as `(() => void) | undefined`, which exactOptionalPropertyTypes rejects against its own Transport interface
			await server.connect(httpTransport as Parameters<typeof server.connect>[0]);
			await httpTransport.handleRequest(req, res, req.body);
		});

		const httpServer = app.listen(port, host, () => {
			const authStatus = security.mcpToken ? 'enabled' : 'DISABLED (set MCP_HTTP_TOKEN to enable)';
			console.error(`Computer Use MCP server running on http://${host}:${port}/mcp`);
			console.error(`Auth: ${authStatus}`);
			console.error(`Host/Origin validation: allowed hosts: ${security.allowedHosts.join(', ')}`);
			for (const warning of security.warnings) {
				console.error(warning);
			}
		});

		setupSignalHandlers(async () => {
			httpServer.close();
		});
	} else {
		console.error(`Unknown transport: ${transport}. Use MCP_TRANSPORT=stdio or MCP_TRANSPORT=http`);
		process.exit(1);
	}
}

// ─── CLI dispatch ───────────────────────────────────────────────────────────────

const USAGE = `Usage: computer-use-mcp [serve] | policy print | policy check
  serve          Start the MCP server (default). MCP_TRANSPORT=stdio|http; HOST, PORT, MCP_HTTP_TOKEN and MCP_HTTP_ALLOWED_HOSTS for HTTP.
  policy print   Print the effective policy JSON (plus fatal loader errors) and exit.
  policy check   Report policy warnings and fatal errors; exit 1 on fatal errors.`;

/** Handle one CLI invocation. Exits the process on every path except `serve`. */
function runCli(): void {
	const [command, subcommand] = process.argv.slice(2);

	// No arguments (or an explicit `serve`) keeps the historical behaviour:
	// stdio by default, HTTP per the MCP_TRANSPORT/HOST/PORT env handling.
	if (command === undefined || command === 'serve') {
		void serve();
		return;
	}

	if (command === 'policy') {
		if (subcommand === 'print') {
			console.log(formatPolicyPrint(loadPolicy()));
			return;
		}

		if (subcommand === 'check') {
			const result = loadPolicy();
			if (policyCheckOk(result)) {
				console.log(formatPolicyCheck(result));
				return;
			}

			console.error(formatPolicyCheck(result));
			process.exit(1);
		}

		console.error(`Unknown policy subcommand: ${subcommand ?? '(none)'}.`);
		console.error(USAGE);
		process.exit(1);
	}

	console.error(`Unknown command: ${command}.`);
	console.error(USAGE);
	process.exit(1);
}

// Bootstrap only as the entry module: importing main.ts (the CLI tests, or
// bundlers that re-export pieces) must never start a server.
if (isMainModule()) {
	runCli();
}
