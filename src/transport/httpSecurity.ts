/**
 * Pure, testable security helpers for the HTTP (Streamable HTTP) transport.
 *
 * Covers the three pre-body gates that must run BEFORE express.json():
 *   1. Host header validation (DNS-rebinding defense — the Host must name the
 *      address this server actually binds to, or an MCP_HTTP_ALLOWED_HOSTS entry)
 *   2. Origin header validation (browser clients must be same-host)
 *   3. Bearer token auth (timing-safe; loopback deployments without a token
 *      keep working — the middleware simply skips the auth step)
 *
 * resolveHttpSecurityConfig() resolves bind/env inputs into that middleware
 * config fail-closed: non-loopback or wildcard binds need a strong
 * MCP_HTTP_TOKEN, and wildcard binds also need MCP_HTTP_ALLOWED_HOSTS —
 * anything weaker throws instead of starting an unauthenticated or
 * unvalidated server.
 */

import {timingSafeEqual} from 'node:crypto';
import type {NextFunction, Request, Response} from 'express';

// ─── Loopback detection ────────────────────────────────────────────────────────

/** True for loopback bind names: 127.0.0.0/8, ::1, localhost. */
export function isLoopbackHost(host: string): boolean {
	const h = host.trim().toLowerCase().replace(/^\[/, '').replace(/\]$/, '');
	if (h === 'localhost' || h === '::1') {
		return true;
	}

	return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

/** True for wildcard bind names: 0.0.0.0, ::, [::] or '' (binds all interfaces). */
function isWildcardBindHost(host: string): boolean {
	const h = host.trim().toLowerCase().replace(/^\[/, '').replace(/\]$/, '');
	return h === '' || h === '0.0.0.0' || h === '::';
}

// ─── Host/Origin parsing ────────────────────────────────────────────────────────

export type ParsedHost = {host: string; port: number | null};

/**
 * Parse a Host header value ('localhost:3000', '[::1]:3000', '127.0.0.1').
 * Returns null for empty/invalid input. IPv6 literals keep their brackets.
 */
export function parseHostHeader(value: string): ParsedHost | null {
	const v = value.trim().toLowerCase();
	if (v.length === 0) {
		return null;
	}

	const v6 = /^\[([0-9a-f:.]+)\](?::(\d+))?$/.exec(v);
	if (v6) {
		return {host: `[${v6[1]!}]`, port: v6[2] !== undefined ? Number(v6[2]) : null};
	}

	const v4name = /^([a-z0-9._-]+)(?::(\d+))?$/.exec(v);
	if (v4name) {
		return {host: v4name[1]!, port: v4name[2] !== undefined ? Number(v4name[2]) : null};
	}

	return null;
}

/**
 * Build the Host allowlist for this server:
 * - the bind address itself (e.g. '127.0.0.1:3000')
 * - when the bind is loopback, the full loopback trio with the same port
 *   (127.0.0.1, localhost, [::1]) so any local spelling works
 * - every extra entry from MCP_HTTP_ALLOWED_HOSTS (comma-separated; each may
 *   be 'name' or 'name:port' — no port means the server's port)
 */
export function buildAllowedHosts(bindHost: string, port: number, extraCsv?: string): string[] {
	const entries: string[] = [];

	const push = (rawHost: string, entryPort: number): void => {
		let host = rawHost.trim().toLowerCase();
		if (host.length === 0) {
			return;
		}

		// Strip optional brackets, then re-add them for IPv6 literals
		host = host.replace(/^\[/, '').replace(/\]$/, '');
		const bracketed = host.includes(':') ? `[${host}]` : host;
		const entry = `${bracketed}:${entryPort}`;
		if (!entries.includes(entry)) {
			entries.push(entry);
		}
	};

	push(bindHost, port);
	if (isLoopbackHost(bindHost)) {
		push('127.0.0.1', port);
		push('localhost', port);
		push('::1', port);
	}

	for (const extra of (extraCsv ?? '').split(',')) {
		const trimmed = extra.trim();
		if (trimmed.length === 0) {
			continue;
		}

		const parsed = parseHostHeader(trimmed);
		push(parsed?.host ?? trimmed, parsed?.port ?? port);
	}

	return entries;
}

/**
 * True when a Host header matches the allowlist. Matching is strict on the
 * port: buildAllowedHosts always emits host:port entries (a portless extra
 * from MCP_HTTP_ALLOWED_HOSTS is defaulted to the server's port), so the
 * Host header must match one exactly — a portless header never matches a
 * portful entry, and a wrong explicit port is rejected.
 * Missing/undefined header never matches.
 */
export function hostMatchesAllowed(header: string | undefined, allowedHosts: string[]): boolean {
	if (header === undefined) {
		return false;
	}

	const parsed = parseHostHeader(header);
	if (parsed === null) {
		return false;
	}

	for (const entry of allowedHosts) {
		const allowed = parseHostHeader(entry);
		if (allowed === null || allowed.host !== parsed.host || allowed.port !== parsed.port) {
			continue;
		}

		return true;
	}

	return false;
}

/**
 * True when an Origin header matches the allowlist (its host part, port
 * included when the Origin states one). Invalid/empty Origin never matches.
 * Requests without an Origin header are allowed — they are non-browser
 * clients (curl, SDKs) and the Host check already ran.
 */
export function originMatchesAllowed(origin: string | undefined, allowedHosts: string[]): boolean {
	if (origin === undefined || origin.trim().length === 0) {
		return false;
	}

	let url: URL;
	try {
		url = new URL(origin);
	} catch {
		return false;
	}

	const originHost = url.port ? `${url.hostname}:${url.port}` : url.hostname;
	return hostMatchesAllowed(originHost, allowedHosts);
}

// ─── Bearer auth ───────────────────────────────────────────────────────────────

/** Extract the token from an Authorization header ('Bearer x' → 'x'; else ''). */
export function extractBearerToken(authorization: string | undefined): string {
	if (authorization === undefined) {
		return '';
	}

	const m = /^Bearer\s+(.+)$/i.exec(authorization.trim());
	return m ? m[1]!.trim() : '';
}

/**
 * Timing-safe Bearer token comparison.
 * Returns false immediately (without timing attack surface) if lengths differ.
 */
export function isValidToken(provided: string, expected: string): boolean {
	const a = Buffer.from(provided, 'utf8');
	const b = Buffer.from(expected, 'utf8');
	if (a.length !== b.length || a.length === 0) {
		return false;
	}

	return timingSafeEqual(a, b);
}

// ─── Middleware ────────────────────────────────────────────────────────────────

export type HttpSecurityConfig = {
	/** Allowed Host header values (from buildAllowedHosts). */
	allowedHosts: string[];
	/** Skip Host/Origin checks (escape hatch for hand-built configs; resolveHttpSecurityConfig always validates). */
	validateHostHeaders: boolean;
	/** Bearer token; when unset, auth is skipped (loopback-without-token stays working). */
	mcpToken?: string | undefined;
};

/**
 * Express middleware enforcing Host → Origin → Bearer, in that order, all
 * BEFORE any body parsing. Register it before express.json() so rejected
 * requests never pay for (or exploit) body parsing.
 */
export function createHttpSecurityMiddleware(config: HttpSecurityConfig) {
	return (req: Request, res: Response, next: NextFunction): void => {
		if (config.validateHostHeaders) {
			if (!hostMatchesAllowed(req.headers.host, config.allowedHosts)) {
				res.status(403).json({
					jsonrpc: '2.0',
					error: {code: -32002, message: 'Forbidden: Host header not allowed (add the name to MCP_HTTP_ALLOWED_HOSTS)'},
					id: null,
				});
				return;
			}

			const {origin} = req.headers;
			if (origin !== undefined && !originMatchesAllowed(origin, config.allowedHosts)) {
				res.status(403).json({
					jsonrpc: '2.0',
					error: {code: -32002, message: 'Forbidden: Origin not allowed'},
					id: null,
				});
				return;
			}
		}

		if (config.mcpToken !== undefined && config.mcpToken.length > 0) {
			const provided = extractBearerToken(req.headers.authorization);
			if (!isValidToken(provided, config.mcpToken)) {
				res.status(401).json({
					jsonrpc: '2.0',
					error: {code: -32001, message: 'Unauthorized'},
					id: null,
				});
				return;
			}
		}

		next();
	};
}

// ─── Fail-closed config resolution ────────────────────────────────────────────

/** Middleware config plus operator-facing startup warnings. */
export type ResolvedHttpSecurityConfig = HttpSecurityConfig & {
	/** Human-readable warnings for the operator (main prints them at startup). */
	warnings: string[];
};

/** Minimum bearer token size (in bytes) for binds reachable from the network. */
const MIN_TOKEN_BYTES = 32;

/**
 * Pure, fail-closed resolution of the HTTP security config from bind/env inputs.
 *
 * - Loopback bind (127.0.0.0/8, ::1, localhost) without a token: allowed —
 *   loopback-only deployments keep working; warnings carry the no-auth notice.
 * - Non-loopback or wildcard bind (0.0.0.0, ::, [::], ''): requires a token of
 *   at least 32 bytes, else throws with a message naming MCP_HTTP_TOKEN.
 * - Wildcard bind: also requires MCP_HTTP_ALLOWED_HOSTS so Host/Origin
 *   validation is never silently disabled, else throws.
 * - The returned config always validates Host/Origin headers.
 */
export function resolveHttpSecurityConfig(input: {
	host: string;
	port: number;
	token?: string | undefined;
	allowedHostsEnv?: string | undefined;
}): ResolvedHttpSecurityConfig {
	const host = input.host.trim();
	const wildcard = isWildcardBindHost(host);
	const loopback = !wildcard && isLoopbackHost(host);

	// A whitespace-only token counts as missing.
	const trimmedToken = input.token?.trim() ?? '';
	const token = trimmedToken.length > 0 ? trimmedToken : undefined;
	const tokenBytes = token === undefined ? 0 : Buffer.byteLength(token, 'utf8');

	if (!loopback) {
		if (token === undefined) {
			throw new Error(`MCP_HTTP_TOKEN is required: HOST '${host}' is not a loopback bind, so the HTTP transport would be reachable from the network without authentication. Set MCP_HTTP_TOKEN (at least ${MIN_TOKEN_BYTES} bytes) or bind HOST to 127.0.0.1 / localhost / ::1.`);
		}

		if (tokenBytes < MIN_TOKEN_BYTES) {
			throw new Error(`MCP_HTTP_TOKEN is too short: ${tokenBytes} bytes for a network-reachable bind (HOST '${host}'), need at least ${MIN_TOKEN_BYTES}. Generate one with e.g. openssl rand -hex 32.`);
		}
	}

	if (wildcard && (input.allowedHostsEnv ?? '').trim().length === 0) {
		throw new Error(`MCP_HTTP_ALLOWED_HOSTS is required: HOST '${host}' is a wildcard bind, so Host/Origin validation cannot be derived from the bind address and must not be silently disabled. Set MCP_HTTP_ALLOWED_HOSTS (comma-separated host[:port] entries) or bind a specific HOST.`);
	}

	const warnings: string[] = [];
	if (token === undefined) {
		warnings.push('WARNING: HTTP transport has no authentication. Only use behind a reverse proxy or in a secured setup.');
	}

	return {
		allowedHosts: buildAllowedHosts(host, input.port, input.allowedHostsEnv),
		validateHostHeaders: true,
		mcpToken: token,
		warnings,
	};
}
