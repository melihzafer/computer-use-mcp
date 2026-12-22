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
	createSidecarHotkeyWiring,
	estopResumeMarkerPath,
	Estop,
	installProcessEstop,
	type EstopOptions,
	type EstopSidecarClient,
} from './safety/estop.js';
import {SidecarClient} from './platform/win/sidecarClient.js';
import {getComputerExecutor} from './tools/computer.execute.js';
import {estopStatus, type EstopStatus} from './tools/system.js';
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

// ─── CLI: e-stop commands (M6; pure helpers exported for tests) ────────────────

/** One parsed CLI invocation; `error` carries the operator-facing message. */
export type CliCommand =
	| {kind: 'serve'}
	| {kind: 'policy-print'}
	| {kind: 'policy-check'}
	| {kind: 'estop-resume'}
	| {kind: 'estop-status'}
	| {kind: 'error'; message: string};

/**
 * Pure argv parse for the CLI: `[serve]`, `policy print|check` and
 * `estop resume|status`. Unknown commands and subcommands resolve to
 * `{kind: 'error'}` with the historical message, so {@link runCli}
 * only dispatches and never re-derives diagnostics.
 */
export function parseCliCommand(argv: readonly string[]): CliCommand {
	const [command, subcommand] = argv;
	switch (command) {
		case undefined:
		case 'serve':
			return {kind: 'serve'};

		case 'policy':
			if (subcommand === 'print') {
				return {kind: 'policy-print'};
			}

			if (subcommand === 'check') {
				return {kind: 'policy-check'};
			}

			return {kind: 'error', message: `Unknown policy subcommand: ${subcommand ?? '(none)'}.`};

		case 'estop':
			if (subcommand === 'resume') {
				return {kind: 'estop-resume'};
			}

			if (subcommand === 'status') {
				return {kind: 'estop-status'};
			}

			return {kind: 'error', message: `Unknown estop subcommand: ${subcommand ?? '(none)'}.`};

		default:
			return {kind: 'error', message: `Unknown command: ${command}.`};
	}
}

/**
 * `estop status` output: pure formatting of an {@link EstopStatus} —
 * the latch (clear / ENGAGED by source), the hotkey (disabled when the
 * keys resolve to null, "not registered" when the wiring never armed),
 * the stop file, the resume path while ENGAGED, and — when the file
 * sits on disk without a latched stop — the note that the next
 * checkpoint still engages it.
 */
export function formatEstopStatus(status: EstopStatus): string {
	const lines: string[] = [
		status.stopped
			? `E-stop: ENGAGED by ${status.stopped_source ?? 'unknown'}`
			: 'E-stop: clear',
	];

	if (status.hotkey === null) {
		lines.push('Hotkey: disabled (COMPUTER_USE_ESTOP_HOTKEY)');
	} else {
		lines.push(`Hotkey: ${status.hotkey}${status.hotkey_registered ? '' : ' (not registered)'}`);
	}

	lines.push(`Stop file: ${status.stop_file_present ? 'present' : 'absent'} (${status.stop_file})`);

	if (status.stopped) {
		lines.push(`Resume: rename the stop file to ${estopResumeMarkerPath(status.stop_file)}`
			+ ' (deleting it does NOT resume), or run: computer-use-mcp estop resume');
	}

	if (!status.stopped && status.stop_file_present) {
		lines.push('Pending: the stop file is on disk but the latch is still clear — the server engages it at its next checkpoint. Delete the file before then to cancel the stop.');
	}

	return lines.join('\n');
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

/** Injectable seams of {@link armServeEstop}; every default is the production one. */
export type ServeEstopDeps = {
	/** Platform gate for the sidecar hotkey and SIGBREAK; defaults to process.platform. */
	platform?: NodeJS.Platform | undefined;
	/** Sidecar client adapted into the hotkey wiring (win32 only); defaults to a fresh SidecarClient. */
	client?: EstopSidecarClient | undefined;
	/** Construct-and-arm hook; defaults to {@link installProcessEstop}. */
	install?: ((options: EstopOptions) => Estop) | undefined;
	/** Held-input release the engage observer runs; defaults to the process executor's cleanup. */
	release?: (() => Promise<void>) | undefined;
};

/** The default engage cleanup: whatever the process executor holds, release. */
async function releaseProcessHeldInput(): Promise<void> {
	await (await getComputerExecutor()).releaseHeldInput();
}

/**
 * Arm the process e-stop for serve (M6): win32 wires the sidecar hotkey
 * (the provided client, else a fresh {@link SidecarClient}) whose fire
 * engages the stop by `hotkey`; every platform installs an ARMED estop
 * as the process singleton via {@link installProcessEstop}; and the
 * engage observer releases held input through the process executor —
 * best-effort, a failing release never undoes the latch. Returns the
 * armed estop; `close()` belongs to the caller (serve's signal cleanup).
 */
export function armServeEstop(deps: ServeEstopDeps = {}): Estop {
	const platform = deps.platform ?? process.platform;
	const install = deps.install ?? installProcessEstop;
	const releaseHeld = deps.release ?? releaseProcessHeldInput;

	// The sidecar hotkey is a win32 trigger: no client is even
	// constructed on any other platform.
	const client = platform === 'win32' ? deps.client ?? new SidecarClient() : undefined;

	// The wiring's onHotkey closes over the estop install returns below.
	// A holder keeps the binding `const` while staying populated before a
	// fire can ever reach engage.
	const estopRef: {current: Estop | undefined} = {current: undefined};
	const hotkey = client === undefined
		? undefined
		: createSidecarHotkeyWiring(client, {
			onHotkey(keys) {
				estopRef.current?.engage('hotkey', keys);
			},
		});

	const armed = install({
		platform,
		hotkey,
		onStop() {
			// Best-effort by contract: the latch is the source of truth.
			void releaseHeld().catch(() => {
				// A broken release path never breaks (or undoes) the stop.
			});
		},
	});
	estopRef.current = armed;

	return armed;
}

/** Cleanup that hangs must not keep an orphaned server alive. */
const SHUTDOWN_GRACE_MS = 2000;

/**
 * Stops the stdio server when its client goes away. The SDK transport does not
 * watch for the end of stdin, and the sidecar and e-stop timers keep the event
 * loop busy, so without this every closed client would leave a server running.
 */
export function exitWhenClientLeaves(
	stdin: NodeJS.ReadableStream,
	cleanup: () => Promise<void>,
	exit: (code: number) => void = (code) => {
		process.exit(code);
	},
): void {
	let stopping = false;
	const stop = (): void => {
		if (stopping) {
			return;
		}

		stopping = true;
		const timer = setTimeout(() => {
			exit(0);
		}, SHUTDOWN_GRACE_MS);
		void cleanup().catch(() => undefined).finally(() => {
			clearTimeout(timer);
			exit(0);
		});
	};

	stdin.once('end', stop);
	stdin.once('close', stop);
}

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
	// M6: arm the operator's e-stop FIRST — the hotkey (win32 sidecar),
	// the stop-file backstop and SIGBREAK latch the process singleton
	// every step and action checkpoint consults from here on.
	const estop = armServeEstop();
	const transport = process.env.MCP_TRANSPORT || 'stdio';

	if (transport === 'stdio') {
		const server = createServer();
		const cleanup = async (): Promise<void> => {
			estop.close();
			await server.close();
		};

		setupSignalHandlers(cleanup);

		const stdioTransport = new StdioServerTransport();
		await server.connect(stdioTransport);
		exitWhenClientLeaves(process.stdin, cleanup);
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
			estop.close();
			httpServer.close();
		});
	} else {
		console.error(`Unknown transport: ${transport}. Use MCP_TRANSPORT=stdio or MCP_TRANSPORT=http`);
		process.exit(1);
	}
}

// ─── CLI dispatch ───────────────────────────────────────────────────────────────

const USAGE = `Usage: computer-use-mcp [serve] | policy print | policy check | estop resume | estop status
  serve          Start the MCP server (default). MCP_TRANSPORT=stdio|http; HOST, PORT, MCP_HTTP_TOKEN and MCP_HTTP_ALLOWED_HOSTS for HTTP.
  policy print   Print the effective policy JSON (plus fatal loader errors) and exit.
  policy check   Report policy warnings and fatal errors; exit 1 on fatal errors.
  estop resume   Rename the e-stop stop file onto its .resumed marker so a stopped server can resume. Exit 1 when there is no stop file.
  estop status   Print the e-stop status (latch, hotkey, stop file, resume path) and exit.`;

/** Handle one CLI invocation. Exits the process on every path except `serve`. */
function runCli(): void {
	const command = parseCliCommand(process.argv.slice(2));

	switch (command.kind) {
		case 'serve':
			void serve();
			return;

		case 'policy-print':
			console.log(formatPolicyPrint(loadPolicy()));
			return;

		case 'policy-check': {
			const result = loadPolicy();
			if (policyCheckOk(result)) {
				console.log(formatPolicyCheck(result));
				return;
			}

			console.error(formatPolicyCheck(result));
			process.exit(1);
			return;
		}

		case 'estop-resume': {
			// Resume is HUMAN-ONLY and out of band: a fresh unarmed estop
			// resolves the same env stop file, and the rename is its whole job.
			const estop = new Estop();
			try {
				estop.resumeByRenamingStopFile();
			} catch (error) {
				console.error(error instanceof Error ? error.message : String(error));
				process.exit(1);
				return;
			}

			console.log(`E-stop resume: renamed ${estop.stopFile} to ${estop.markerFile}.`);
			console.log('A running server picks the marker up at its next checkpoint; a stopped one on its next start.');
			return;
		}

		case 'estop-status':
			console.log(formatEstopStatus(estopStatus()));
			return;

		case 'error':
			console.error(command.message);
			console.error(USAGE);
			process.exit(1);
	}
}

// Bootstrap only as the entry module: importing main.ts (the CLI tests, or
// bundlers that re-export pieces) must never start a server.
if (isMainModule()) {
	runCli();
}
