import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {z} from 'zod';
import {clipboard} from '@nut-tree-fork/nut-js';
import {assertActionAllowed, auditLog} from '../utils/guard.js';
import {jsonResult} from '../utils/response.js';

export function registerClipboard(server: McpServer): void {
	// ─── clipboard_read ────────────────────────────────────────────────────────
	server.registerTool(
		'clipboard_read',
		{
			title: 'Clipboard Read',
			description: 'Read the current text content of the clipboard.',
			inputSchema: z.object({}).strict(),
			annotations: {readOnlyHint: true},
		},
		async () => {
			assertActionAllowed('clipboard_read');
			const text = await clipboard.getContent();
			auditLog({tool: 'clipboard_read', outcome: 'allowed'});
			return jsonResult({text});
		},
	);

	// ─── clipboard_write ───────────────────────────────────────────────────────
	server.registerTool(
		'clipboard_write',
		{
			title: 'Clipboard Write',
			description: 'Write text to the clipboard. STRONGLY preferred over typing for long text, multi-line text, or text with special characters/unicode — write here then paste with ctrl+v (cmd+v on macOS).',
			inputSchema: z.object({
				text: z.string().describe('Text to place on the clipboard'),
			}).strict(),
			annotations: {readOnlyHint: false},
		},
		async (args) => {
			const {text} = args as {text: string};

			assertActionAllowed('clipboard_write');
			await clipboard.setContent(text);
			auditLog({tool: 'clipboard_write', outcome: 'allowed'});

			return jsonResult({
				ok: true,
				length: text.length,
				hint: 'Now press ctrl+v (cmd+v on macOS) with the computer tool to paste.',
			});
		},
	);
}
