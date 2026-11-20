import {type Server} from 'node:http';
import {createServer, request as httpRequest} from 'node:http';
import express, {type Express} from 'express';
import {
	afterEach, describe, expect, it,
} from 'vitest';
import {
	buildAllowedHosts,
	createHttpSecurityMiddleware,
	extractBearerToken,
	hostMatchesAllowed,
	isLoopbackHost,
	isValidToken,
	originMatchesAllowed,
	parseHostHeader,
	resolveHttpSecurityConfig,
	type HttpSecurityConfig,
} from './httpSecurity.js';

// ─── Pure helpers ───────────────────────────────────────────────────────────────

describe('isLoopbackHost', () => {
	it('accepts loopback forms', () => {
		expect(isLoopbackHost('127.0.0.1')).toBe(true);
		expect(isLoopbackHost('127.5.6.7')).toBe(true);
		expect(isLoopbackHost('localhost')).toBe(true);
		expect(isLoopbackHost('LOCALHOST')).toBe(true);
		expect(isLoopbackHost('::1')).toBe(true);
		expect(isLoopbackHost('[::1]')).toBe(true);
	});

	it('rejects non-loopback hosts', () => {
		expect(isLoopbackHost('0.0.0.0')).toBe(false);
		expect(isLoopbackHost('192.168.1.5')).toBe(false);
		expect(isLoopbackHost('example.com')).toBe(false);
	});
});

describe('parseHostHeader', () => {
	it('parses host:port', () => {
		expect(parseHostHeader('EXAMPLE.com:8443')).toEqual({host: 'example.com', port: 8443});
	});

	it('parses a bare host without port', () => {
		expect(parseHostHeader('example.com')).toEqual({host: 'example.com', port: null});
	});

	it('parses bracketed IPv6 forms', () => {
		expect(parseHostHeader('[::1]:3000')).toEqual({host: '[::1]', port: 3000});
		expect(parseHostHeader('[::1]')).toEqual({host: '[::1]', port: null});
	});

	it('returns null for empty or invalid input', () => {
		expect(parseHostHeader('')).toBeNull();
		expect(parseHostHeader('   ')).toBeNull();
		expect(parseHostHeader('::1')).toBeNull(); // unbracketed IPv6 is not a valid Host form
		expect(parseHostHeader('not a host!')).toBeNull();
	});
});

describe('buildAllowedHosts', () => {
	it('gives a loopback bind the full loopback trio', () => {
		expect(buildAllowedHosts('127.0.0.1', 3000)).toEqual(['127.0.0.1:3000', 'localhost:3000', '[::1]:3000']);
	});

	it('does not add the trio for a non-loopback bind', () => {
		expect(buildAllowedHosts('192.168.1.5', 3000)).toEqual(['192.168.1.5:3000']);
	});

	it('adds MCP_HTTP_ALLOWED_HOSTS extras, with or without ports', () => {
		const hosts = buildAllowedHosts('127.0.0.1', 3000, 'mcp.example.com, lan.box:8443, [::1]:9000');
		expect(hosts).toContain('mcp.example.com:3000'); // portless extra → server port
		expect(hosts).toContain('lan.box:8443');
		expect(hosts).toContain('[::1]:9000');
	});

	it('normalizes case and brackets', () => {
		expect(buildAllowedHosts('LOCALHOST', 3000)).toContain('localhost:3000');
		expect(buildAllowedHosts('::1', 3000)).toContain('[::1]:3000');
	});

	it('skips blank extra entries', () => {
		expect(buildAllowedHosts('127.0.0.1', 3000, ' , ')).toEqual(['127.0.0.1:3000', 'localhost:3000', '[::1]:3000']);
	});
});

describe('hostMatchesAllowed', () => {
	const allowed = buildAllowedHosts('127.0.0.1', 3000);

	it('matches an exact host:port', () => {
		expect(hostMatchesAllowed('127.0.0.1:3000', allowed)).toBe(true);
		expect(hostMatchesAllowed('localhost:3000', allowed)).toBe(true);
	});

	it('matches case-insensitively', () => {
		expect(hostMatchesAllowed('LOCALHOST:3000', allowed)).toBe(true);
	});

	it('rejects a portless Host against a portful allowed entry (strict port matching)', () => {
		expect(hostMatchesAllowed('127.0.0.1', allowed)).toBe(false);
		expect(hostMatchesAllowed('localhost', allowed)).toBe(false);
	});

	it('rejects a wrong explicit port', () => {
		expect(hostMatchesAllowed('localhost:9999', allowed)).toBe(false);
		expect(hostMatchesAllowed('127.0.0.1:3000', allowed)).toBe(true);
	});

	it('rejects foreign hosts', () => {
		expect(hostMatchesAllowed('evil.example:3000', allowed)).toBe(false);
		expect(hostMatchesAllowed('127.0.0.2:3000', allowed)).toBe(false);
	});

	it('matches bracketed IPv6 only with the exact port', () => {
		expect(hostMatchesAllowed('[::1]:3000', allowed)).toBe(true);
		expect(hostMatchesAllowed('[::1]', allowed)).toBe(false);
	});

	it('matches a portless allowed entry only against a portless Host', () => {
		expect(hostMatchesAllowed('localhost:3000', ['localhost'])).toBe(false);
		expect(hostMatchesAllowed('localhost', ['localhost'])).toBe(true);
	});

	it('rejects missing, empty and invalid headers', () => {
		expect(hostMatchesAllowed(undefined, allowed)).toBe(false);
		expect(hostMatchesAllowed('', allowed)).toBe(false);
		expect(hostMatchesAllowed('!!!', allowed)).toBe(false);
	});
});

describe('originMatchesAllowed', () => {
	const allowed = buildAllowedHosts('127.0.0.1', 3000);

	it('accepts same-host origins over http and https', () => {
		expect(originMatchesAllowed('http://127.0.0.1:3000', allowed)).toBe(true);
		expect(originMatchesAllowed('https://localhost:3000', allowed)).toBe(true);
	});

	it('rejects an origin without a port (strict port matching)', () => {
		expect(originMatchesAllowed('http://localhost', allowed)).toBe(false);
		expect(originMatchesAllowed('http://127.0.0.1', allowed)).toBe(false);
	});

	it('rejects foreign origins', () => {
		expect(originMatchesAllowed('http://evil.example:3000', allowed)).toBe(false);
	});

	it('rejects invalid or empty origins', () => {
		expect(originMatchesAllowed('not a url', allowed)).toBe(false);
		expect(originMatchesAllowed('', allowed)).toBe(false);
		expect(originMatchesAllowed(undefined, allowed)).toBe(false);
	});
});

describe('extractBearerToken', () => {
	it('extracts Bearer tokens', () => {
		expect(extractBearerToken('Bearer abc123')).toBe('abc123');
		expect(extractBearerToken('bearer x')).toBe('x');
	});

	it('returns empty for missing or non-bearer headers', () => {
		expect(extractBearerToken(undefined)).toBe('');
		expect(extractBearerToken('')).toBe('');
		expect(extractBearerToken('Basic xyz')).toBe('');
	});
});

describe('isValidToken', () => {
	it('accepts the correct token', () => {
		expect(isValidToken('secret', 'secret')).toBe(true);
	});

	it('rejects wrong, padded and empty tokens', () => {
		expect(isValidToken('wrong', 'secret')).toBe(false);
		expect(isValidToken('secret ', 'secret')).toBe(false);
		expect(isValidToken('', 'secret')).toBe(false);
	});

	it('handles multi-byte tokens', () => {
		expect(isValidToken('şifrë', 'şifrë')).toBe(true);
		expect(isValidToken('şifre', 'şifrë')).toBe(false);
	});
});

describe('resolveHttpSecurityConfig', () => {
	const noAuthWarning = 'WARNING: HTTP transport has no authentication. Only use behind a reverse proxy or in a secured setup.';

	it('allows a loopback bind without a token (existing behavior) and warns about missing auth', () => {
		for (const host of ['127.0.0.1', '127.5.6.7', 'localhost', '::1', '[::1]']) {
			const config = resolveHttpSecurityConfig({host, port: 3000});
			expect(config.mcpToken, `host=${host}`).toBeUndefined();
			expect(config.validateHostHeaders, `host=${host}`).toBe(true);
			expect(config.warnings, `host=${host}`).toEqual([noAuthWarning]);
			expect(config.allowedHosts, `host=${host}`).toEqual(buildAllowedHosts(host, 3000));
		}
	});

	it('keeps loopback-with-token working: auth on, validation on, no warnings', () => {
		const config = resolveHttpSecurityConfig({host: '127.0.0.1', port: 3000, token: 'secret-token'});
		expect(config.mcpToken).toBe('secret-token');
		expect(config.validateHostHeaders).toBe(true);
		expect(config.warnings).toEqual([]);
		expect(config.allowedHosts).toEqual(['127.0.0.1:3000', 'localhost:3000', '[::1]:3000']);
	});

	it('throws for a non-loopback bind without a token, naming MCP_HTTP_TOKEN', () => {
		expect(() => resolveHttpSecurityConfig({host: '192.168.1.5', port: 3000})).toThrow(/MCP_HTTP_TOKEN/);
		expect(() => resolveHttpSecurityConfig({host: 'example.com', port: 3000})).toThrow(/MCP_HTTP_TOKEN/);
	});

	it('throws for a wildcard bind (0.0.0.0, ::, empty) without a token', () => {
		for (const host of ['0.0.0.0', '::', '', '[::]']) {
			expect(() => resolveHttpSecurityConfig({host, port: 3000}), `host=${host}`).toThrow(/MCP_HTTP_TOKEN/);
		}
	});

	it('throws for a token shorter than 32 bytes on a non-loopback bind (31 fails, 32 passes)', () => {
		expect(() => resolveHttpSecurityConfig({host: '192.168.1.5', port: 3000, token: 'a'.repeat(31)})).toThrow(/MCP_HTTP_TOKEN/);
		const config = resolveHttpSecurityConfig({host: '192.168.1.5', port: 3000, token: 'a'.repeat(32)});
		expect(config.mcpToken).toBe('a'.repeat(32));
		expect(config.validateHostHeaders).toBe(true);
		expect(config.warnings).toEqual([]);
	});

	it('treats a whitespace-only token as missing', () => {
		expect(() => resolveHttpSecurityConfig({host: '0.0.0.0', port: 3000, token: '   '})).toThrow(/MCP_HTTP_TOKEN/);
	});

	it('throws for a wildcard bind without MCP_HTTP_ALLOWED_HOSTS even with a strong token', () => {
		for (const host of ['0.0.0.0', '::', '']) {
			expect(() => resolveHttpSecurityConfig({host, port: 3000, token: 'a'.repeat(32)}), `host=${host}`).toThrow(/MCP_HTTP_ALLOWED_HOSTS/);
		}
	});

	it('validates Host/Origin for a wildcard bind with a token and MCP_HTTP_ALLOWED_HOSTS', () => {
		const config = resolveHttpSecurityConfig({
			host: '0.0.0.0',
			port: 3000,
			token: 'a'.repeat(32),
			allowedHostsEnv: 'mcp.example.com, lan.box:8443',
		});
		expect(config.mcpToken).toBe('a'.repeat(32));
		expect(config.validateHostHeaders).toBe(true);
		expect(config.allowedHosts).toContain('mcp.example.com:3000'); // portless extra → server port
		expect(config.allowedHosts).toContain('lan.box:8443');
	});

	it('validates Host/Origin for a non-loopback bind with a strong token', () => {
		const config = resolveHttpSecurityConfig({host: '192.168.1.5', port: 3000, token: 'a'.repeat(32)});
		expect(config.validateHostHeaders).toBe(true);
		expect(config.allowedHosts).toEqual(['192.168.1.5:3000']);
	});
});

// ─── Middleware order (real express app on an ephemeral port) ───────────────────

type ConfigFactory = (port: number) => HttpSecurityConfig;

let server: Server | undefined;

function buildApp(config: HttpSecurityConfig): Express {
	const app = express();
	// Order is the contract under test: security BEFORE the body parser.
	app.use(createHttpSecurityMiddleware(config));
	app.use(express.json());
	app.post('/mcp', (req, res) => {
		res.json({ok: true, body: req.body ?? null});
	});
	return app;
}

async function startApp(configFactory: ConfigFactory): Promise<string> {
	server = createServer();
	await new Promise<void>((resolve) => {
		server!.listen(0, '127.0.0.1', () => {
			resolve();
		});
	});

	const addr = server.address();
	const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
	server.on('request', buildApp(configFactory(port)));
	return `http://127.0.0.1:${port}`;
}

async function postJson(url: string, headers: Record<string, string>, body: string): Promise<{status: number; body: string}> {
	return new Promise((resolve, reject) => {
		const req = httpRequest(url, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				'Content-Length': String(Buffer.byteLength(body)),
				...headers,
			},
		}, (res) => {
			let data = '';
			res.on('data', (chunk: Buffer) => {
				data += chunk.toString('utf8');
			});
			res.on('end', () => {
				resolve({status: res.statusCode ?? 0, body: data});
			});
		});
		req.on('error', reject);
		req.end(body);
	});
}

afterEach(() => {
	server?.closeAllConnections();
	server?.close();
	server = undefined;
});

describe('http security middleware order', () => {
	it('rejects an unauthorized request before the body parser runs (garbage body → 401, not 400)', async () => {
		const base = await startApp((port) => ({
			allowedHosts: buildAllowedHosts('127.0.0.1', port),
			validateHostHeaders: true,
			mcpToken: 'secret-token',
		}));

		const {status} = await postJson(`${base}/mcp`, {Authorization: 'Bearer wrong'}, '{this is not json!!');
		expect(status).toBe(401);
	});

	it('rejects a disallowed Host before auth (bad host + bad token → 403)', async () => {
		const base = await startApp((port) => ({
			allowedHosts: buildAllowedHosts('127.0.0.1', port),
			validateHostHeaders: true,
			mcpToken: 'secret-token',
		}));

		const {status, body} = await postJson(`${base}/mcp`, {Host: 'evil.example:1234', Authorization: 'Bearer wrong'}, '{"a":1}');
		expect(status).toBe(403);
		expect(body).toContain('Host header not allowed');
	});

	it('rejects a disallowed Origin even with a valid token', async () => {
		const base = await startApp((port) => ({
			allowedHosts: buildAllowedHosts('127.0.0.1', port),
			validateHostHeaders: true,
			mcpToken: 'secret-token',
		}));

		const {status} = await postJson(`${base}/mcp`, {Authorization: 'Bearer secret-token', Origin: 'http://evil.example'}, '{"a":1}');
		expect(status).toBe(403);
		expect(status).not.toBe(200);
	});

	it('accepts a matching Origin (browser same-host flow)', async () => {
		const base = await startApp((port) => ({
			allowedHosts: buildAllowedHosts('127.0.0.1', port),
			validateHostHeaders: true,
			mcpToken: 'secret-token',
		}));
		const port = Number(new URL(base).port);

		const {status} = await postJson(`${base}/mcp`, {Authorization: 'Bearer secret-token', Origin: `http://127.0.0.1:${port}`}, '{"a":1}');
		expect(status).toBe(200);
	});

	it('accepts requests with no Origin header (SDK / curl clients)', async () => {
		const base = await startApp((port) => ({
			allowedHosts: buildAllowedHosts('127.0.0.1', port),
			validateHostHeaders: true,
			mcpToken: 'secret-token',
		}));

		const {status} = await postJson(`${base}/mcp`, {Authorization: 'Bearer secret-token'}, '{"a":1}');
		expect(status).toBe(200);
	});

	it('parses the body only after auth passes (valid token + garbage body → 400 from the parser)', async () => {
		const base = await startApp((port) => ({
			allowedHosts: buildAllowedHosts('127.0.0.1', port),
			validateHostHeaders: true,
			mcpToken: 'secret-token',
		}));

		const {status} = await postJson(`${base}/mcp`, {Authorization: 'Bearer secret-token'}, '{oops');
		expect(status).toBe(400);
	});

	it('loopback-without-token keeps working (valid JSON → 200 with parsed body)', async () => {
		const base = await startApp((port) => ({
			allowedHosts: buildAllowedHosts('127.0.0.1', port),
			validateHostHeaders: true,
		}));

		const {status, body} = await postJson(`${base}/mcp`, {}, '{"hello":"world"}');
		expect(status).toBe(200);
		const parsed = JSON.parse(body) as {ok: boolean; body: {hello: string}};
		expect(parsed.ok).toBe(true);
		expect(parsed.body).toEqual({hello: 'world'});
	});

	it('accepts the loopback trio on the exact port and rejects a portless Host header', async () => {
		const base = await startApp((port) => ({
			allowedHosts: buildAllowedHosts('127.0.0.1', port),
			validateHostHeaders: true,
		}));
		const port = Number(new URL(base).port);

		expect((await postJson(`${base}/mcp`, {Host: `127.0.0.1:${port}`}, '{}')).status).toBe(200);
		expect((await postJson(`${base}/mcp`, {Host: `localhost:${port}`}, '{}')).status).toBe(200);
		expect((await postJson(`${base}/mcp`, {Host: `[::1]:${port}`}, '{}')).status).toBe(200);
		expect((await postJson(`${base}/mcp`, {Host: 'localhost'}, '{}')).status).toBe(403);
	});

	it('rejects a Host header with a wrong port', async () => {
		const base = await startApp((port) => ({
			allowedHosts: buildAllowedHosts('127.0.0.1', port),
			validateHostHeaders: true,
		}));

		const {status} = await postJson(`${base}/mcp`, {Host: '127.0.0.1:1'}, '{}');
		expect(status).toBe(403);
	});

	it('skips Host/Origin checks when validateHostHeaders=false (escape hatch for hand-built configs)', async () => {
		const base = await startApp(() => ({
			allowedHosts: [],
			validateHostHeaders: false,
		}));

		const {status} = await postJson(`${base}/mcp`, {Host: 'anything.example'}, '{"a":1}');
		expect(status).toBe(200);
	});
});
