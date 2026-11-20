import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {z} from 'zod';
import {execFileSync, spawn} from 'node:child_process';
import {existsSync} from 'node:fs';
import {assertActionAllowed, auditLog, getAllowedApps} from '../utils/guard.js';
import {jsonResult} from '../utils/response.js';

export function registerApps(server: McpServer): void {
	server.registerTool(
		'open_application',
		{
			title: 'Open Application',
			description: 'Open an application, file, or URL. Pass an application name (e.g. \'notepad\', \'Google Chrome\'), an absolute path to an executable or file, or an http(s):// URL.',
			inputSchema: z.object({
				application: z.string()
					.describe('Application name (e.g. "notepad", "Google Chrome"), absolute path to an executable/file, or http(s):// URL'),
			}).strict(),
			annotations: {readOnlyHint: false},
		},
		async (args) => {
			const {application} = args as {application: string};

			assertActionAllowed('open_application');

			// Validate: reject empty strings and strings with control characters or newlines
			if (!application || application.trim() === '') {
				throw new Error('application must not be empty.');
			}

			// eslint-disable-next-line no-control-regex
			if (/[\x00-\x1F\x7F]/.test(application)) {
				throw new Error('application must not contain control characters or newlines.');
			}

			const app = application.trim();

			try {
				if (process.platform === 'win32') {
					// Single-quoted PowerShell string — '' escapes a literal single quote.
					// $ and backtick are inert inside single quotes, so no injection risk.
					const psArg = `Start-Process -FilePath '${app.replace(/'/g, '\'\'')}'`;
					execFileSync('powershell.exe', [
						'-NoProfile',
						'-NonInteractive',
						'-Command',
						psArg,
					]);
				} else if (process.platform === 'darwin') {
					if (/^https?:\/\//i.test(app)) {
						execFileSync('open', [app]);
					} else {
						execFileSync('open', ['-a', app]);
					}
				} else if (/^https?:\/\//i.test(app) || existsSync(app)) {
					// Linux: URL or existing file path
					execFileSync('xdg-open', [app]);
				} else {
					// Linux: try spawning the binary directly (detached so it keeps running)
					const child = spawn(app, [], {detached: true, stdio: 'ignore'});
					child.unref();
				}
			} catch (err) {
				throw new Error(`Could not open '${app}'. `
					+ 'Check the name is correct (e.g. \'notepad\', \'chrome\'), try the full path, '
					+ 'or open it via the Start menu using the computer tool. '
					+ `Original error: ${err instanceof Error ? err.message : String(err)}`);
			}

			auditLog({tool: 'open_application', outcome: 'allowed'});

			// Allowlist aktifse, sonraki input aksiyonlarının bu uygulamanın
			// penceresi odaklanana kadar engelleneceği konusunda modeli bilgilendir
			const allowedApps = getAllowedApps();
			const allowlistNote = allowedApps.length > 0
				? `Input (clicks, typing, keys) will only work once a window whose title contains one of the allowed substrings (${allowedApps.join(', ')}) is focused. `
				+ 'After the app opens, verify with a screenshot and use manage_window with action "focus" if needed.'
				: undefined;

			return jsonResult({
				ok: true,
				application: app,
				hint: 'App may take a few seconds to start. Take a screenshot to confirm it opened.',
				...(allowlistNote !== undefined ? {allowlist_note: allowlistNote} : {}),
			});
		},
	);
}
