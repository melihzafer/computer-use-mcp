import {describe, expect, it} from 'vitest';
import {SERVER_INSTRUCTIONS} from './instructions.js';

/**
 * M2.5 / WS2.5 expectations for the server instructions: a short
 * (~300-token) routing guide distilled from the computer tool's
 * description, within a token budget so clients can embed it in every
 * session prompt without bloat.
 */

describe('SERVER_INSTRUCTIONS', () => {
	it('is a short routing guide within the ~300-token budget', () => {
		// ~300 tokens ≈ 1200-1600 characters of prose. The bounds keep the
		// guide from either evaporating or silently growing unboundedly.
		expect(SERVER_INSTRUCTIONS.length).toBeGreaterThan(600);
		expect(SERVER_INSTRUCTIONS.length).toBeLessThan(2000);
	});

	it('keeps the computer tool routing rules (derived from tools/computer.ts)', () => {
		const keys = [
			'system_info',
			'open_application',
			'clipboard_write',
			'list_windows',
			'manage_window',
			'computer_batch',
			'screenshot',
			'crosshair',
			'list_displays',
		];
		for (const key of keys) {
			expect(SERVER_INSTRUCTIONS).toContain(key);
		}
	});

	it('routes the Windows refs-first loop before coordinates (M5b)', () => {
		// snapshot → act → wait is the preferred Windows interaction
		// order, and the guide must say refs before coordinates.
		const keys = ['snapshot', 'act', 'wait'];
		for (const key of keys) {
			expect(SERVER_INSTRUCTIONS).toContain(key);
		}

		expect(SERVER_INSTRUCTIONS.indexOf('snapshot')).toBeLessThan(SERVER_INSTRUCTIONS.indexOf('list_ui_elements'));
	});

	it('routes to the policy resources for gated tools', () => {
		expect(SERVER_INSTRUCTIONS).toContain('policy://effective');
		expect(SERVER_INSTRUCTIONS).toContain('run_powershell');
		expect(SERVER_INSTRUCTIONS).toContain('web_scrape');
	});
});
