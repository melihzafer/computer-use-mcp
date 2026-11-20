import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {z} from 'zod';
import {assertActionAllowed, auditLog} from '../utils/guard.js';
import {jsonResult} from '../utils/response.js';

const execFileAsync = promisify(execFile);

/** Toast bildirimi için PowerShell WinRT scripti. */
function buildToastScript(title: string, message: string): string {
	// Tek tırnak kaçış: ' → ''
	const safeTitle = title.replace(/'/g, '\'\'');
	const safeMessage = message.replace(/'/g, '\'\'');

	// ocr.ts'teki WinRT yükleme kalıbını takip et
	return `
Add-Type -AssemblyName System.Runtime.WindowsRuntime

$helperSource = @"
using System;
using System.Runtime.InteropServices.WindowsRuntime;
using System.Threading.Tasks;
using Windows.Foundation;
public static class WinRTHelper2 {
    public static T Await<T>(IAsyncOperation<T> op) {
        return Task.Run(() => op.AsTask()).GetAwaiter().GetResult();
    }
}
"@
try {
    Add-Type -TypeDefinition $helperSource -Language CSharp -IgnoreWarnings -ErrorAction Stop 2>$null
} catch { }

[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null

$template = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent(
    [Windows.UI.Notifications.ToastTemplateType]::ToastText02
)

$toastXml = [xml]$template.GetXml()
$toastXml.toast.visual.binding.text[0].InnerText = '${safeTitle}'
$toastXml.toast.visual.binding.text[1].InnerText = '${safeMessage}'

$finalXml = [Windows.Data.Xml.Dom.XmlDocument]::new()
$finalXml.LoadXml($toastXml.OuterXml)

$toast = [Windows.UI.Notifications.ToastNotification]::new($finalXml)
$notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('computer-use-mcp')
$notifier.Show($toast)
Write-Output (ConvertTo-Json @{ ok = $true } -Compress)
`;
}

/** Yedek: System.Windows.Forms.NotifyIcon balon bildirimi. */
function buildBalloonScript(title: string, message: string): string {
	const safeTitle = title.replace(/'/g, '\'\'');
	const safeMessage = message.replace(/'/g, '\'\'');

	return `
Add-Type -AssemblyName System.Windows.Forms
$notify = [System.Windows.Forms.NotifyIcon]::new()
$notify.Icon = [System.Drawing.SystemIcons]::Information
$notify.Visible = $true
$notify.ShowBalloonTip(5000, '${safeTitle}', '${safeMessage}', [System.Windows.Forms.ToolTipIcon]::Info)
Start-Sleep -Seconds 1
$notify.Dispose()
Write-Output (ConvertTo-Json @{ ok = $true } -Compress)
`;
}

async function runScript(script: string): Promise<{ok: boolean; error?: string}> {
	try {
		const {stdout} = await execFileAsync(
			'powershell.exe',
			['-NoProfile', '-NonInteractive', '-STA', '-Command', script],
			{maxBuffer: 4 * 1024 * 1024, timeout: 10_000, windowsHide: true},
		);
		const raw = (stdout ?? '').trim();
		let parsed: Record<string, unknown> = {ok: true};
		try {
			parsed = JSON.parse(raw) as Record<string, unknown>;
		} catch {
			// Çıktı parse edilemese de başarılı say
		}

		return {ok: parsed.ok !== false};
	} catch (err: unknown) {
		const msg = err instanceof Error ? err.message : String(err);
		return {ok: false, error: msg};
	}
}

export function registerNotify(server: McpServer): void {
	server.registerTool(
		'notify',
		{
			title: 'Send Notification',
			description:
				'Show a desktop notification (toast) on Windows. '
				+ 'Falls back to a tray balloon if the toast API is unavailable. '
				+ 'Windows only.',
			inputSchema: z.object({
				title: z.string().describe('Notification title (short, e.g. "Task complete").'),
				message: z.string().describe('Notification body text.'),
			}).strict(),
			annotations: {readOnlyHint: false},
		},
		async (args) => {
			const {title, message} = args as {title: string; message: string};

			assertActionAllowed('notify');

			// Windows dışında nazik hata dön
			if (process.platform !== 'win32') {
				return jsonResult({
					ok: false,
					note: 'Desktop notifications are currently only supported on Windows (uses Windows.UI.Notifications WinRT API). On other platforms, display the message text directly.',
				});
			}

			// Toast dene
			const toastResult = await runScript(buildToastScript(title, message));
			if (toastResult.ok) {
				auditLog({tool: 'notify', outcome: 'allowed', detail: title.slice(0, 100)});
				return jsonResult({ok: true, method: 'toast'});
			}

			// Balon yedek
			const balloonResult = await runScript(buildBalloonScript(title, message));
			if (balloonResult.ok) {
				auditLog({tool: 'notify', outcome: 'allowed', detail: title.slice(0, 100)});
				return jsonResult({ok: true, method: 'balloon'});
			}

			return jsonResult({
				ok: false,
				note:
					`Toast failed: ${toastResult.error ?? 'unknown'}. `
					+ `Balloon also failed: ${balloonResult.error ?? 'unknown'}. `
					+ 'The notification could not be shown. '
					+ 'Ensure the server has a desktop session (not headless) and Windows notifications are enabled.',
			});
		},
	);
}
