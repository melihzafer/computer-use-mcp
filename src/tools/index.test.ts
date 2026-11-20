import {
	afterEach, beforeEach, describe, expect, it, vi,
} from 'vitest';
import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {LEGACY_DEFAULT_POLICY} from '../core/serverProxy.js';
import {TOOL_CATALOG} from '../core/catalog.js';
import {
	TOOL_NAMES, type Platform, type PolicyConfig, type Toolset,
} from '../core/types.js';
import {registerAll} from './index.js';
import {COMPAT_ENV, V1_ALIASES} from './v2/consolidated.js';

/**
 * M2.5 / WS2.5 assembly expectations for `registerAll`:
 *
 * - without `options.policy` the LEGACY default preserves the M2+M7+M8
 *   surface: all 49 catalogued tools (37 v1 + 5 consolidated v2 + 7 M8
 *   workflow/CDP), in the
 *   committed order — NOT the loader's core-only standard default (the
 *   e2e tools/list expectation pins this surface, so the default must not
 *   shrink it);
 * - an EXPLICIT policy filters: core-only keeps the 19 core tools (the
 *   14 v1 names plus their 5 M7.2 v2 spellings), and the flag-gated tools
 *   (run_powershell / file_system / browser_eval) stay absent until their
 *   enable flags are set;
 * - the M7.3 startup log names the v1 alias count on stderr.
 *
 * Platform is pinned to win32 so both expectations hold on every OS; the
 * registering server is a recording fake (registering builds zod schemas
 * only — no platform side effects).
 */

// ─── Fixtures ───────────────────────────────────────────────────────────────────

/** Minimal policy literal; only the fields under test vary. */
function makePolicy({toolsets, enableShell = false}: {toolsets: readonly Toolset[]; enableShell?: boolean}): PolicyConfig {
	return {
		profile: 'standard',
		toolsets,
		allowedApps: [],
		blockedActions: [],
		enableShell,
		enableFs: false,
		enableBrowserEval: false,
		enableRecording: false,
		auditMode: 'best-effort',
		allowLocalUrls: false,
		allowPrivateHosts: false,
		confirmMode: 'elicit',
		warnings: [],
	};
}

/** A server that records registerTool names instead of serving them. */
function makeFakeServer(): {server: McpServer; names: string[]} {
	const names: string[] = [];
	const server = {
		registerTool(name: string) {
			names.push(name);
		},
	};

	return {server: server as unknown as McpServer, names};
}

// ─── The legacy default keeps the M2 surface ────────────────────────────────────

describe('registerAll without a policy (legacy default)', () => {
	it('registers all 49 tools in TOOL_NAMES order', () => {
		const {server, names} = makeFakeServer();

		registerAll(server, {platform: 'win32'});

		// M2 behaviour-parity plus M7.2, extended by M8: the unrestricted
		// legacy policy keeps the full 49-tool surface (37 v1 + 5
		// consolidated v2 + 7 workflow/CDP) the e2e tools/list test
		// commits to.
		expect(names).toEqual([...TOOL_NAMES]);
	});

	it('logs the v1 alias count at startup (stderr, not stdout)', () => {
		const {server} = makeFakeServer();
		const stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined);

		try {
			registerAll(server, {platform: 'win32'});

			// M7.3: the operator-visible sign the compatibility surface is
			// on — the unrestricted policy keeps all seven v1 aliases
			// (list_windows, manage_window, open_application,
			// clipboard_read, clipboard_write, system_info,
			// computer_batch).
			expect(stderr).toHaveBeenCalledWith('computer-use-mcp: registered 7 v1 aliases (compat=v1)');
		} finally {
			stderr.mockRestore();
		}
	});

	it('registers every catalogued tool for the current platform when called with no options', () => {
		const {server, names} = makeFakeServer();

		registerAll(server);

		// The no-options path (what createServer's default and the e2e
		// drive) applies the legacy policy on process.platform: every
		// catalogued tool declaring the current platform registers. On
		// win32 that is exactly the committed 49-tool surface.
		const expected = TOOL_CATALOG
			.filter((entry) => entry.platforms.includes(process.platform as Platform))
			.map((entry) => entry.name);
		expect(names).toEqual(expected);
	});
});

// ─── Explicit policies filter ───────────────────────────────────────────────────

describe('registerAll with an explicit policy', () => {
	it('filters to the 19 core tools under a core-only standard policy', () => {
		const {server, names} = makeFakeServer();

		registerAll(server, {policy: makePolicy({toolsets: ['core']}), platform: 'win32'});

		// M7.3: nothing is deleted — the 14 v1 core names stay registered
		// as aliases, and their five M7.2 v2 spellings register after
		// every v1 tool, exactly as TOOL_NAMES commits.
		expect(names).toEqual([
			'computer',
			'list_windows',
			'manage_window',
			'open_application',
			'clipboard_read',
			'clipboard_write',
			'system_info',
			'computer_batch',
			'list_displays',
			'fill_form',
			'multi_select',
			'snapshot',
			'act',
			'wait',
			'window',
			'app',
			'clipboard',
			'system',
			'batch',
		]);
	});

	it('keeps run_powershell absent until enableShell is set', () => {
		const {server, names} = makeFakeServer();
		registerAll(server, {policy: makePolicy({toolsets: ['all']}), platform: 'win32'});
		expect(names).not.toContain('run_powershell');
		expect(names).not.toContain('file_system');
		expect(names).not.toContain('browser_eval');

		const {server: enabledServer, names: enabledNames} = makeFakeServer();
		registerAll(enabledServer, {policy: makePolicy({toolsets: ['all'], enableShell: true}), platform: 'win32'});
		expect(enabledNames).toContain('run_powershell');
		// The other flag gates stay closed.
		expect(enabledNames).not.toContain('file_system');
		expect(enabledNames).not.toContain('browser_eval');
	});

	it('drops tools that do not declare the platform', () => {
		const {server, names} = makeFakeServer();

		registerAll(server, {policy: makePolicy({toolsets: ['core', 'perception']}), platform: 'linux'});

		expect(names).not.toContain('ocr');
		expect(names).not.toContain('list_ui_elements');
		// The M5b sidecar trio is win32-only core: dropped off-Windows.
		expect(names).not.toContain('snapshot');
		expect(names).not.toContain('act');
		expect(names).not.toContain('wait');
		// Everywhere-platform core tools survive the filter.
		expect(names).toContain('computer');
		expect(names).toContain('list_displays');
	});

	it('exposes the legacy default policy for callers that need the M2 surface', () => {
		// The exported constant IS the registration policy used by the
		// no-options path — pinned here so an accidental change to the
		// default surface fails loudly.
		expect(LEGACY_DEFAULT_POLICY.profile).toBe('unrestricted');
		expect(LEGACY_DEFAULT_POLICY.toolsets).toEqual(['all']);
		expect(LEGACY_DEFAULT_POLICY.enableShell).toBe(true);
		expect(LEGACY_DEFAULT_POLICY.enableFs).toBe(true);
		expect(LEGACY_DEFAULT_POLICY.enableBrowserEval).toBe(true);
	});
});

// ─── M8.5: COMPUTER_USE_COMPAT ──────────────────────────────────────────────────

describe('registerAll v1 alias compatibility', () => {
	let savedCompat: string | undefined;

	beforeEach(() => {
		savedCompat = process.env[COMPAT_ENV];
		// eslint-disable-next-line @typescript-eslint/no-dynamic-delete -- ortam değişkeni gerçekten kaldırılmalı, "undefined" atanmaz.
		delete process.env[COMPAT_ENV];
	});

	afterEach(() => {
		if (savedCompat === undefined) {
			// eslint-disable-next-line @typescript-eslint/no-dynamic-delete -- yukarıdaki gibi: değişken kaldırılır.
			delete process.env[COMPAT_ENV];
		} else {
			process.env[COMPAT_ENV] = savedCompat;
		}
	});

	it('keeps all seven aliases by default (the 2.0.x v1 mode)', () => {
		const {server, names} = makeFakeServer();
		registerAll(server, {platform: 'win32'});

		for (const alias of Object.keys(V1_ALIASES)) {
			expect(names, alias).toContain(alias);
		}

		expect(names).toHaveLength(49);
		expect(names).toEqual([...TOOL_NAMES]);
	});

	it('hides exactly the seven aliases when compat is off, keeping the other 42 tools', () => {
		process.env[COMPAT_ENV] = 'off';
		const {server, names} = makeFakeServer();
		registerAll(server, {platform: 'win32'});

		for (const alias of Object.keys(V1_ALIASES)) {
			expect(names, alias).not.toContain(alias);
		}

		// 49 committed tools minus the seven aliases — the five v2 tools,
		// the seven M8 tools AND every non-aliased v1 tool stay registered.
		expect(names).toHaveLength(42);
		expect(names).toEqual(TOOL_NAMES.filter((name) => !(name in V1_ALIASES)));
		for (const v2 of ['window', 'app', 'clipboard', 'system', 'batch']) {
			expect(names).toContain(v2);
		}

		expect(names).toContain('computer');
		expect(names).toContain('snapshot');
	});

	it('treats off/none/0 (trimmed, case-insensitive) as hidden', () => {
		for (const value of ['off', 'OFF', ' Off ', 'none', 'NONE', ' 0 ']) {
			process.env[COMPAT_ENV] = value;
			const {server, names} = makeFakeServer();
			registerAll(server, {platform: 'win32'});
			expect(names, value).not.toContain('list_windows');
			expect(names, value).toHaveLength(42);
		}
	});

	it('treats v1 explicitly (and blank) as the default', () => {
		for (const value of ['v1', 'V1', '']) {
			process.env[COMPAT_ENV] = value;
			const {server, names} = makeFakeServer();
			registerAll(server, {platform: 'win32'});
			expect(names, value).toContain('list_windows');
			expect(names, value).toHaveLength(49);
		}
	});

	it('logs both the alias count and the compat mode to stderr', () => {
		const {server} = makeFakeServer();
		const stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined);

		try {
			registerAll(server, {platform: 'win32'});
			expect(stderr).toHaveBeenCalledWith('computer-use-mcp: registered 7 v1 aliases (compat=v1)');

			process.env[COMPAT_ENV] = 'off';
			const {server: offServer} = makeFakeServer();
			registerAll(offServer, {platform: 'win32'});
			expect(stderr).toHaveBeenCalledWith('computer-use-mcp: registered 0 v1 aliases (compat=off)');
		} finally {
			stderr.mockRestore();
		}
	});

	it('never mutates the catalog or the alias map when aliases are hidden', () => {
		const catalogBefore = JSON.stringify(TOOL_CATALOG);
		const aliasesBefore = JSON.stringify(V1_ALIASES);
		process.env[COMPAT_ENV] = 'off';
		const {server} = makeFakeServer();
		registerAll(server, {platform: 'win32'});

		expect(JSON.stringify(TOOL_CATALOG)).toBe(catalogBefore);
		expect(JSON.stringify(V1_ALIASES)).toBe(aliasesBefore);
	});
});
