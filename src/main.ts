#!/usr/bin/env node
import {execSync} from 'node:child_process';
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
import {
	createHttpSecurityMiddleware,
	resolveHttpSecurityConfig,
	type ResolvedHttpSecurityConfig,
} from './transport/httpSecurity.js';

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

(async () => {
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
})();
