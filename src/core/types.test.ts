import {describe, expect, it} from 'vitest';
import type {ToolName} from './types.js';
import {DEFAULT_TOOLSET, TOOL_NAMES} from './types.js';

/**
 * The 49 catalogued names in committed order. Duplicated here on purpose:
 * this file drifts loudly (order, count, spelling) if src/core/types.ts
 * changes without the catalog following. The five M7.2 consolidated v2
 * tools (window / app / clipboard / system / batch) append after `wait`,
 * and the seven M8 tools (workflow_* then cdp_*) append after `batch`.
 */
const EXPECTED_NAMES: readonly ToolName[] = [
	'computer',
	'list_windows',
	'manage_window',
	'open_application',
	'clipboard_read',
	'clipboard_write',
	'system_info',
	'computer_batch',
	'list_ui_elements',
	'ocr',
	'list_displays',
	'macro_save',
	'macro_list',
	'macro_run',
	'record_start',
	'record_stop',
	'desktop_state',
	'wait_for',
	'annotated_screenshot',
	'fill_form',
	'multi_select',
	'virtual_desktop',
	'run_powershell',
	'manage_process',
	'notify',
	'registry_read',
	'file_system',
	'web_scrape',
	'browser_tabs',
	'browser_navigate',
	'browser_snapshot',
	'browser_click',
	'browser_type',
	'browser_eval',
	'snapshot',
	'act',
	'wait',
	'window',
	'app',
	'clipboard',
	'system',
	'batch',
	'workflow_run',
	'workflow_list',
	'workflow_save',
	'workflow_migrate',
	'cdp_snapshot',
	'cdp_act',
	'cdp_wait',
];

describe('TOOL_NAMES (frozen)', () => {
	it('lists the 49 catalogued tools in committed order', () => {
		expect([...TOOL_NAMES]).toEqual(EXPECTED_NAMES);
	});

	it('contains no duplicates', () => {
		expect(new Set(TOOL_NAMES).size).toBe(TOOL_NAMES.length);
	});

	it('is a readonly tuple of ToolName', () => {
		const names: readonly ToolName[] = TOOL_NAMES;
		expect(names).toHaveLength(49);
	});
});

describe('DEFAULT_TOOLSET (frozen)', () => {
	it('defaults to the core toolset', () => {
		expect(DEFAULT_TOOLSET).toBe('core');
	});
});
