import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {z} from 'zod';
import {clipboard, getActiveWindow} from '@nut-tree-fork/nut-js';
import {
	assertActionAllowed,
	assertActiveAppAllowed,
	auditLog,
	hasAppAllowlist,
} from '../utils/guard.js';
import {getForegroundProcessExe} from '../utils/foreground.js';
import {jsonResult} from '../utils/response.js';
import {fencedJsonResult, sanitizeUntrustedText} from '../safety/untrusted.js';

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
			// M6: pano içeriği herhangi bir kaynaktan gelebilir — güvenilmeyen
			// metin olarak fence'lenir, olası gizli kalıntılar redakte edilir.
			// Şema aynı kalır: {text: string}.
			return fencedJsonResult({text: sanitizeUntrustedText(text)}, 'clipboard_read');
		},
	);

	// ─── clipboard_write ───────────────────────────────────────────────────────
	server.registerTool(
		'clipboard_write',
		{
			title: 'Clipboard Write',
			description: 'Write text to the clipboard. STRONGLY preferred over typing for long text, multi-line text, or text with special characters/unicode — write here then paste with ctrl+v (cmd+v on macOS). When COMPUTER_USE_ALLOWED_APPS is set, the write is only permitted while an allowed application is focused (the paste target).',
			inputSchema: z.object({
				text: z.string().describe('Text to place on the clipboard'),
			}).strict(),
			annotations: {readOnlyHint: false},
		},
		async (args) => {
			const {text} = args as {text: string};

			assertActionAllowed('clipboard_write');

			// Per-app allowlist gate (WS1.4): clipboard content is pasted into the
			// focused application, so the write is treated as an input action and
			// fails closed when the foreground app is not on the allowlist.
			if (hasAppAllowlist()) {
				let activeTitle: string | null = null;
				try {
					const activeWin = await getActiveWindow();
					activeTitle = await activeWin.getTitle();
				} catch {/* null on failure — assertActiveAppAllowed fails closed */}

				// M1 F1: real foreground executable so `exe:`/bare entries match
				// the process identity, not a spoofable window title. The outer
				// hasAppAllowlist() gate above guarantees the feature is ON here.
				const exe = await getForegroundProcessExe();
				assertActiveAppAllowed('clipboard_write', undefined, activeTitle, exe);
			}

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
