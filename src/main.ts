#!/usr/bin/env node
import {execSync} from 'node:child_process';
import {timingSafeEqual} from 'node:crypto';
import {dirname} from 'node:path';
import {fileURLToPath} from 'node:url';

// Clear macOS quarantine attributes from native binaries before importing them
// This is needed for MCPB packages downloaded from the internet
if (process.platform === 'darwin') {
	try {
		const projectRoot = dirname(dirname(fileURLToPath(import.meta.url)));
		execSync(`xattr -cr "${projectRoot}/node_modules"`, {stdio: 'ignore'});
	} catch {
		// Ignore errors - xattr may not exist or may fail on some files
	}
}

import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js';
import {StreamableHTTPServerTransport} from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import express from 'express';
import {createServer} from './index.js';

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
 * Timing-safe Bearer token comparison.
 * Returns false immediately (without timing attack surface) if lengths differ.
 */
function isValidToken(provided: string, expected: string): boolean {
	const a = Buffer.from(provided, 'utf8');
	const b = Buffer.from(expected, 'utf8');
	if (a.length !== b.length) {
		return false;
	}

	return timingSafeEqual(a, b);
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
		app.use(express.json());

		const port = parseInt(process.env.PORT || '3000', 10);
		const host = process.env.HOST || '127.0.0.1';
		const mcpToken = process.env.MCP_HTTP_TOKEN;

		// Stateless: fresh server + transport per request — sharing either misroutes responses on concurrent requests with colliding JSON-RPC IDs (GHSA-345p-7cg4-v4c7).
		app.post('/mcp', async (req, res) => {
			// Bearer auth check
			if (mcpToken) {
				const authHeader = req.headers.authorization;
				const provided = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : '';
				if (!provided || !isValidToken(provided, mcpToken)) {
					res.status(401).json({jsonrpc: '2.0', error: {code: -32001, message: 'Unauthorized'}, id: null});
					return;
				}
			}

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
			const authStatus = mcpToken ? 'enabled' : 'DISABLED (set MCP_HTTP_TOKEN to enable)';
			console.error(`Computer Use MCP server running on http://${host}:${port}/mcp`);
			console.error(`Auth: ${authStatus}`);
			if (!mcpToken) {
				console.error('WARNING: HTTP transport has no authentication. Only use behind a reverse proxy or in a secured setup.');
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
