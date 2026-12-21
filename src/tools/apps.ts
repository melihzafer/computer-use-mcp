import {errorMessage} from '../core/errors.js';
import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {z} from 'zod';
import {execFileSync, spawn} from 'node:child_process';
import {existsSync} from 'node:fs';
import {runPowerShellJson} from '../platform/win/ps.js';
import {assertActionAllowed, auditLog, getAllowedApps} from '../utils/guard.js';
import {jsonResult} from '../utils/response.js';

/** STATIC script — app yolu CU_ARGS ile gelir; PowerShell metnine girmez. */
const START_PROCESS_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$cuArgs = @()
if ($env:CU_ARGS) {
    $parsed = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($env:CU_ARGS)) | ConvertFrom-Json
    $cuArgs = @($parsed)
}
try {
    $req = $cuArgs[0]
    $app = [string]$req.app
    Start-Process -FilePath $app -ErrorAction Stop
    $payload = [pscustomobject]@{ ok = $true }
} catch {
    $payload = [pscustomobject]@{ ok = $false; error = $_.Exception.Message }
}
Write-Output '<<CU_PS_JSON_BEGIN_V1>>'
Write-Output (ConvertTo-Json $payload -Compress -Depth 5)
Write-Output '<<CU_PS_JSON_END_V1>>'
`;

/**
 * open_application girdisini doğrular ve normalize eder.
 * - UNC yolları (`\\\\server\\share`, `//server/share`) reddedilir.
 * - Yalnızca `http:`/`https:` URI şemalarına izin verilir; `shell:`, `file:`,
 *   `javascript:`, `data:`, `cmd:`, `powershell:` vb. reddedilir.
 * - Windows sürücü yolları (`C:\\...`) URI sanılmayıp yol olarak kabul edilir.
 * - `-` ile başlayan girdiler komut satırı argüman enjeksiyonunu önlemek için reddedilir.
 */
export function validateApplicationInput(application: string): string {
	if (typeof application !== 'string' || application.trim() === '') {
		throw new Error('application must not be empty.');
	}

	// eslint-disable-next-line no-control-regex
	if (/[\x00-\x1F\x7F]/.test(application)) {
		throw new Error('application must not contain control characters or newlines.');
	}

	const app = application.trim();

	if (app.startsWith('-')) {
		throw new Error('application must not start with "-" (argument injection risk).');
	}

	if (app.startsWith('\\\\') || app.startsWith('//')) {
		throw new Error(`Refusing to open UNC/network path "${app}". Use a local path or a http(s):// URL.`);
	}

	// `C:\foo` / `C:/foo` bir URI değil, Windows yoludur.
	const isDrivePath = /^[A-Za-z]:[\\/]/.test(app);
	if (!isDrivePath) {
		const schemeMatch = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(app);
		if (schemeMatch) {
			const scheme = schemeMatch[1]!.toLowerCase();
			const isWebUrl = (scheme === 'http' || scheme === 'https') && /^https?:\/\//i.test(app);
			if (!isWebUrl) {
				throw new Error(`Refusing to open URI with scheme "${scheme}". `
					+ 'Only http:// and https:// URLs are allowed; shell:, file:, javascript:, data:, '
					+ 'cmd: and powershell: handlers are blocked.');
			}
		}
	}

	return app;
}

export function registerApps(server: McpServer): void {
	server.registerTool(
		'open_application',
		{
			title: 'Open Application',
			description: 'Open an application, file, or URL. Pass an application name (e.g. \'notepad\', \'Google Chrome\'), an absolute path to an executable or file, or an http(s):// URL. UNC paths and shell/URI handlers are blocked.',
			inputSchema: z.object({
				application: z.string()
					.describe('Application name (e.g. "notepad", "Google Chrome"), absolute path to an executable/file, or http(s):// URL'),
			}).strict(),
			annotations: {readOnlyHint: false},
		},
		async (args) => {
			const {application} = args as {application: string};

			assertActionAllowed('open_application');

			const app = validateApplicationInput(application);

			try {
				if (process.platform === 'win32') {
					const result = await runPowerShellJson<{ok: boolean; error?: string}>(
						START_PROCESS_SCRIPT,
						[{app}],
					);
					if (!result?.ok) {
						throw new Error(typeof result.error === 'string' ? result.error : 'Start-Process failed');
					}
				} else if (process.platform === 'darwin') {
					if (/^https?:\/\//i.test(app)) {
						execFileSync('open', [app]);
					} else {
						execFileSync('open', ['-a', app]);
					}
				} else if (/^https?:\/\//i.test(app) || existsSync(app)) {
					// Linux: URL veya var olan dosya yolu
					execFileSync('xdg-open', [app]);
				} else {
					// Linux: binary'yi doğrudan başlat. 'error' olayını bekle; eksik
					// binary temiz bir araç hatası olarak dönsün (unhandled crash olmasın).
					await new Promise<void>((resolve, reject) => {
						let settled = false;
						const child = spawn(app, [], {detached: true, stdio: 'ignore'});
						child.once('error', (err: Error) => {
							if (settled) {
								return;
							}

							settled = true;
							reject(new Error(`Could not start '${app}': ${err.message}`));
						});
						child.once('spawn', () => {
							if (settled) {
								return;
							}

							settled = true;
							child.unref();
							resolve();
						});
					});
				}
			} catch (err) {
				throw new Error(`Could not open '${app}'. `
					+ 'Check the name is correct (e.g. \'notepad\', \'chrome\'), try the full path, '
					+ 'or open it via the Start menu using the computer tool. '
					+ `Original error: ${errorMessage(err)}`);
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
