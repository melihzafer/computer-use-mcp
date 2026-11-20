import {describe, expect, it} from 'vitest';
import {TOOL_CATALOG} from './catalog.js';
import type {ToolName, Toolset} from './types.js';
import {TOOL_NAMES} from './types.js';

/**
 * The M2.1 expectations, duplicated here on purpose so this file drifts
 * loudly (order, toolset mapping, platform split, action keys, untrusted
 * set) if the catalog changes without the spec following.
 */

/** Toolset minus 'all' — 'all' enables every toolset, no single tool is in it. */
type CatalogToolset = Exclude<Toolset, 'all'>;

/** The four MCP hints every catalog entry must declare. */
const HINT_KEYS = ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'] as const;

/** Every value the frozen `Toolset` union allows. */
const VALID_TOOLSETS = new Set<string>([
	'core',
	'perception',
	'browser',
	'workflow',
	'process',
	'shell',
	'fs',
	'web',
	'registry',
	'notify',
	'vdesktop',
	'all',
]);

/** Every value the frozen `Platform` union allows. */
const VALID_PLATFORMS = new Set<string>(['win32', 'darwin', 'linux']);

/** Every value the frozen `ActionTier` union allows. */
const VALID_TIERS = new Set<string>([
	'read',
	'write',
	'destructive',
	'network',
	'shell',
	'filesystem',
	'browser',
	'registry',
	'process',
	'recording',
]);

/** The M2.1 + M5b + M7.2 + M8 toolset mapping, duplicated from the spec (49 tools). */
const EXPECTED_TOOLSETS: Readonly<Record<ToolName, CatalogToolset>> = {
	computer: 'core',
	list_windows: 'core',
	manage_window: 'core',
	open_application: 'core',
	clipboard_read: 'core',
	clipboard_write: 'core',
	system_info: 'core',
	computer_batch: 'core',
	list_displays: 'core',
	fill_form: 'core',
	multi_select: 'core',
	snapshot: 'core',
	act: 'core',
	wait: 'core',
	window: 'core',
	app: 'core',
	clipboard: 'core',
	system: 'core',
	batch: 'core',
	workflow_run: 'workflow',
	workflow_list: 'workflow',
	workflow_save: 'workflow',
	workflow_migrate: 'workflow',
	cdp_snapshot: 'browser',
	cdp_act: 'browser',
	cdp_wait: 'browser',
	list_ui_elements: 'perception',
	ocr: 'perception',
	desktop_state: 'perception',
	wait_for: 'perception',
	annotated_screenshot: 'perception',
	macro_save: 'workflow',
	macro_list: 'workflow',
	macro_run: 'workflow',
	record_start: 'workflow',
	record_stop: 'workflow',
	browser_tabs: 'browser',
	browser_navigate: 'browser',
	browser_snapshot: 'browser',
	browser_click: 'browser',
	browser_type: 'browser',
	browser_eval: 'browser',
	manage_process: 'process',
	run_powershell: 'shell',
	file_system: 'fs',
	web_scrape: 'web',
	registry_read: 'registry',
	notify: 'notify',
	virtual_desktop: 'vdesktop',
};

/**
 * Tools whose implementation is Windows-only (UIA, Windows OCR, registry,
 * virtual desktops, PowerShell, recording, the M5b sidecar trio and the M8
 * CDP trio). Everything else is cross-platform per the M2.1 mapping.
 */
const WINDOWS_ONLY_TOOLS: readonly ToolName[] = [
	'list_ui_elements',
	'ocr',
	'desktop_state',
	'wait_for',
	'annotated_screenshot',
	'record_start',
	'record_stop',
	'virtual_desktop',
	'run_powershell',
	'registry_read',
	'snapshot',
	'act',
	'wait',
	'cdp_snapshot',
	'cdp_act',
	'cdp_wait',
];

const WINDOWS_ONLY_PLATFORMS: readonly string[] = ['win32'];
const ALL_PLATFORMS: readonly string[] = ['win32', 'darwin', 'linux'];

/**
 * The action keys each tool's input schema actually accepts ('*' for tools
 * without an action parameter; wait_for's keys are its `condition` values,
 * which the tool logs as `action`). Duplicated from the tool modules so a
 * schema change without a catalog update fails here. The M7.2 consolidated
 * tools mirror their v1 schema actions exactly (window = manage_window's
 * split plus 'list'; clipboard has read/write; app/system/batch are flat).
 * The M8 workflow_* tools and cdp_snapshot/cdp_wait are flat; cdp_act has
 * four mutation actions plus the read-only 'wait' action.
 */
const EXPECTED_ACTION_KEYS: Readonly<Record<ToolName, readonly string[]>> = {
	computer: [
		'key',
		'type',
		'mouse_move',
		'left_click',
		'left_click_drag',
		'right_click',
		'middle_click',
		'double_click',
		'triple_click',
		'scroll',
		'hold_key',
		'left_mouse_down',
		'left_mouse_up',
		'wait',
		'zoom',
		'get_screenshot',
		'get_cursor_position',
	],
	list_windows: ['*'],
	manage_window: ['focus', 'minimize', 'maximize', 'restore', 'close', 'move', 'resize'],
	open_application: ['*'],
	clipboard_read: ['*'],
	clipboard_write: ['*'],
	system_info: ['*'],
	computer_batch: ['*'],
	window: ['list', 'focus', 'minimize', 'maximize', 'restore', 'close', 'move', 'resize'],
	app: ['*'],
	clipboard: ['read', 'write'],
	system: ['*'],
	batch: ['*'],
	list_ui_elements: ['*'],
	ocr: ['*'],
	list_displays: ['*'],
	macro_save: ['*'],
	macro_list: ['*'],
	macro_run: ['*'],
	record_start: ['*'],
	record_stop: ['*'],
	desktop_state: ['*'],
	wait_for: ['window_exists', 'window_focused', 'element_exists', 'text_present'],
	annotated_screenshot: ['*'],
	fill_form: ['*'],
	multi_select: ['*'],
	virtual_desktop: ['create', 'close', 'next', 'previous'],
	run_powershell: ['*'],
	manage_process: ['list', 'kill'],
	notify: ['*'],
	registry_read: ['read', 'list'],
	file_system: ['read', 'list', 'search', 'write'],
	web_scrape: ['*'],
	browser_tabs: ['list', 'activate', 'new'],
	browser_navigate: ['*'],
	browser_snapshot: ['*'],
	browser_click: ['*'],
	browser_type: ['*'],
	browser_eval: ['*'],
	snapshot: ['*'],
	act: ['click', 'type', 'set_value', 'invoke', 'select', 'toggle', 'focus'],
	wait: ['*'],
	workflow_run: ['*'],
	workflow_list: ['*'],
	workflow_save: ['*'],
	workflow_migrate: ['*'],
	cdp_snapshot: ['*'],
	cdp_act: ['click', 'type', 'set_value', 'focus', 'wait'],
	cdp_wait: ['*'],
};

/**
 * The exact fenced set from the M2.1 spec plus the M5b snapshot, the M7.2
 * clipboard and the four M8 tools (catalog order). `clipboard`'s read
 * action returns exactly the text clipboard_read does; the CDP trio can
 * return page-authored text and workflow_run's trace echoes step output.
 */
const EXPECTED_UNTRUSTED_TOOLS: readonly ToolName[] = [
	'clipboard_read',
	'list_ui_elements',
	'ocr',
	'file_system',
	'web_scrape',
	'browser_snapshot',
	'snapshot',
	'clipboard',
	'workflow_run',
	'cdp_snapshot',
	'cdp_act',
	'cdp_wait',
];

/**
 * The M7.3 alias marking, duplicated from V1_ALIASES in
 * src/tools/v2/consolidated.ts: every replaced v1 tool keeps its full
 * schema and handler, and its description carries the
 * `[deprecated → <v2 name>]` prefix that steers the model to the v2
 * spelling in tools/list, the manifest and the README.
 */
const EXPECTED_ALIAS_PREFIXES: Readonly<Record<string, ToolName>> = {
	list_windows: 'window',
	manage_window: 'window',
	open_application: 'app',
	clipboard_read: 'clipboard',
	clipboard_write: 'clipboard',
	system_info: 'system',
	computer_batch: 'batch',
};

describe('TOOL_CATALOG (M2.1 + M7 + M8)', () => {
	it('lists 49 entries in registerAll order', () => {
		expect(TOOL_CATALOG).toHaveLength(49);
		expect(TOOL_CATALOG.map((entry) => entry.name)).toEqual([...TOOL_NAMES]);
	});

	it('has one unique entry per name', () => {
		const names = TOOL_CATALOG.map((entry) => entry.name);
		expect(new Set(names).size).toBe(names.length);
	});

	it('every entry declares all four MCP hints as booleans', () => {
		for (const entry of TOOL_CATALOG) {
			for (const hint of HINT_KEYS) {
				expect(typeof entry.annotations[hint], `${entry.name}: ${hint}`).toBe('boolean');
			}
		}
	});

	it('toolsets match the M2.1 mapping and are valid', () => {
		for (const entry of TOOL_CATALOG) {
			expect(VALID_TOOLSETS.has(entry.toolset), `${entry.name}: toolset '${entry.toolset}'`).toBe(true);
			expect(entry.toolset, entry.name).toBe(EXPECTED_TOOLSETS[entry.name]);
		}
	});

	it('the core toolset is exactly the 19 default tools', () => {
		const coreNames = TOOL_CATALOG.filter((entry) => entry.toolset === 'core').map((entry) => entry.name);
		const expectedCore = TOOL_NAMES.filter((name) => EXPECTED_TOOLSETS[name] === 'core');
		expect(coreNames).toHaveLength(19);
		expect(coreNames).toEqual(expectedCore);
	});

	it('toolset counts cover all 49 tools', () => {
		const counts = new Map<string, number>();
		for (const entry of TOOL_CATALOG) {
			counts.set(entry.toolset, (counts.get(entry.toolset) ?? 0) + 1);
		}

		expect(Object.fromEntries(counts)).toEqual({
			core: 19,
			perception: 5,
			workflow: 9,
			browser: 9,
			process: 1,
			shell: 1,
			fs: 1,
			web: 1,
			registry: 1,
			notify: 1,
			vdesktop: 1,
		});
	});

	it('platforms match the win32-only / cross-platform split and are valid', () => {
		const windowsOnly = new Set<string>(WINDOWS_ONLY_TOOLS);
		for (const entry of TOOL_CATALOG) {
			expect(entry.platforms.length, `${entry.name}: empty platforms`).toBeGreaterThan(0);
			for (const platform of entry.platforms) {
				expect(VALID_PLATFORMS.has(platform), `${entry.name}: platform '${platform}'`).toBe(true);
			}

			expect([...entry.platforms], entry.name).toEqual(windowsOnly.has(entry.name) ? WINDOWS_ONLY_PLATFORMS : ALL_PLATFORMS);
		}
	});

	it('every actionTiers key matches its tool schema and every tier value is valid', () => {
		for (const entry of TOOL_CATALOG) {
			const keys = Object.keys(entry.actionTiers);
			expect([...keys].sort(), entry.name).toEqual([...EXPECTED_ACTION_KEYS[entry.name]].sort());
			for (const tier of Object.values(entry.actionTiers)) {
				expect(VALID_TIERS.has(tier), `${entry.name}: tier '${tier}'`).toBe(true);
			}
		}
	});

	it('untrustedOutput marks exactly the twelve fenced tools', () => {
		const untrusted = TOOL_CATALOG.filter((entry) => entry.untrustedOutput).map((entry) => entry.name);
		expect(untrusted).toEqual(EXPECTED_UNTRUSTED_TOOLS);
	});

	it('the M7.2 v2 descriptions do NOT carry the deprecated prefix', () => {
		// The v2 names are the replacements, not aliases: only the v1
		// spellings carry the [deprecated → x] steering.
		for (const v2Name of ['window', 'app', 'clipboard', 'system', 'batch'] as const) {
			const entry = TOOL_CATALOG.find((candidate) => candidate.name === v2Name);
			expect(entry, v2Name).toBeDefined();
			expect(entry!.description.startsWith('[deprecated'), v2Name).toBe(false);
		}
	});

	it('every replaced v1 alias carries its [deprecated → <v2 name>] prefix', () => {
		for (const [alias, v2Name] of Object.entries(EXPECTED_ALIAS_PREFIXES)) {
			const entry = TOOL_CATALOG.find((candidate) => candidate.name === alias);
			expect(entry, alias).toBeDefined();
			expect(entry!.description.startsWith(`[deprecated → ${v2Name}]`), alias).toBe(true);
		}

		// Exactly the seven replaced aliases carry a prefix — no other
		// catalog description is mis-marked as deprecated.
		const marked = TOOL_CATALOG
			.filter((entry) => entry.description.startsWith('[deprecated →'))
			.map((entry) => entry.name);
		expect(marked).toEqual(Object.keys(EXPECTED_ALIAS_PREFIXES));
	});

	it('every entry has a non-empty title and description', () => {
		for (const entry of TOOL_CATALOG) {
			expect(entry.title.trim(), `${entry.name}: title`).not.toBe('');
			expect(entry.description.trim(), `${entry.name}: description`).not.toBe('');
		}
	});
});
