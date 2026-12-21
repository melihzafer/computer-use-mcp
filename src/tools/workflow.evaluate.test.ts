import {describe, expect, it} from 'vitest';
import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import {makeWorkflowEvaluator} from './workflow.evaluate.js';

type Handler = (args: unknown, extra: unknown) => Promise<CallToolResult>;

function structured(value: Record<string, unknown>): Handler {
	return async () => ({content: [{type: 'text', text: JSON.stringify(value)}], structuredContent: value});
}

function makeHandlers(overrides: Record<string, Handler> = {}): ReadonlyMap<string, never> {
	const base: Record<string, Handler> = {
		list_windows: structured({
			windows: [
				{title: 'Calculator', is_active: false},
				{title: 'cu-mcp-live-test CLICKED', is_active: true},
			],
			count: 2,
		}),
		clipboard_read: structured({text: 'Hello Clipboard'}),
		ocr: structured({text: 'Save As dialog is open', line_count: 1}),
		...overrides,
	};
	return new Map(Object.entries(base)) as unknown as ReadonlyMap<string, never>;
}

describe('makeWorkflowEvaluator', () => {
	it('window_title checks the ACTIVE window title (case-insensitive substring)', async () => {
		const evaluate = makeWorkflowEvaluator(makeHandlers());
		expect(await evaluate({source: 'window_title', contains: 'clicked'}, undefined)).toBe(true);
		expect(await evaluate({source: 'window_title', contains: 'Calculator'}, undefined)).toBe(false);
	});

	it('window_title falls back to every title when no window reports active', async () => {
		const evaluate = makeWorkflowEvaluator(makeHandlers({
			list_windows: structured({windows: [{title: 'Notepad', is_active: false}], count: 1}),
		}));
		expect(await evaluate({source: 'window_title', contains: 'notepad'}, undefined)).toBe(true);
	});

	it('clipboard_text and screen read their handlers', async () => {
		const evaluate = makeWorkflowEvaluator(makeHandlers());
		expect(await evaluate({source: 'clipboard_text', contains: 'hello'}, undefined)).toBe(true);
		expect(await evaluate({source: 'screen', contains: 'save as'}, undefined)).toBe(true);
		expect(await evaluate({source: 'screen', contains: 'Open File'}, undefined)).toBe(false);
	});

	it('not_contains must be absent; contains and not_contains combine with AND', async () => {
		const evaluate = makeWorkflowEvaluator(makeHandlers());
		expect(await evaluate({source: 'clipboard_text', not_contains: 'secret'}, undefined)).toBe(true);
		expect(await evaluate({source: 'clipboard_text', not_contains: 'hello'}, undefined)).toBe(false);
		expect(await evaluate({source: 'clipboard_text', contains: 'hello', not_contains: 'secret'}, undefined)).toBe(true);
		expect(await evaluate({source: 'clipboard_text', contains: 'hello', not_contains: 'clipboard'}, undefined)).toBe(false);
	});

	it('a missing handler is a typed error, never a silent pass', async () => {
		const handlers = new Map() as unknown as ReadonlyMap<string, never>;
		const evaluate = makeWorkflowEvaluator(handlers);
		await expect(evaluate({source: 'screen', contains: 'x'}, undefined)).rejects.toMatchObject({code: 'INTERNAL'});
	});

	it('a handler error result is surfaced, not treated as empty text', async () => {
		const evaluate = makeWorkflowEvaluator(makeHandlers({
			clipboard_read: async () => ({isError: true, content: [{type: 'text', text: 'clipboard unavailable'}]}),
		}));
		await expect(evaluate({source: 'clipboard_text', not_contains: 'x'}, undefined)).rejects.toMatchObject({code: 'BACKEND_UNAVAILABLE'});
	});
});
