// Library exports for programmatic usage
import {createRequire} from 'node:module';
import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {registerAll} from './tools/index.js';

// Read version from package.json at runtime so it stays in sync automatically
let packageVersion = '0.0.0';
try {
	const require = createRequire(import.meta.url);
	const pkg = require('../package.json') as {version: string};
	packageVersion = pkg.version;
} catch {
	// package.json paketi bulunamazsa varsayılan değeri kullan
}

export function createServer(): McpServer {
	const server = new McpServer({
		name: 'computer-use-mcp',
		version: packageVersion,
	});

	registerAll(server);

	return server;
}
