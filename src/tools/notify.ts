import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {z} from 'zod';
import {runPowerShellJson} from '../platform/win/ps.js';
import {assertActionAllowed, auditLog} from '../utils/guard.js';
import {jsonResult} from '../utils/response.js';

/** Tüm bildirimlerin başına konan attribution öneki. */
export const NOTIFY_ATTRIBUTION = 'Computer Use MCP:';

/** Başlığa attribution öneki ekler (boş başlık güvenli şekilde ele alınır). */
export function attributedTitle(title: string): string {
	const trimmed = typeof title === 'string' ? title.trim() : '';
	return trimmed === '' ? NOTIFY_ATTRIBUTION : `${NOTIFY_ATTRIBUTION} ${trimmed}`;
}

/** STATIC WinRT toast script — başlık/mesaj CU_ARGS ile gelir. */
const TOAST_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$cuArgs = @()
if ($env:CU_ARGS) {
    $parsed = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($env:CU_ARGS)) | ConvertFrom-Json
    $cuArgs = @($parsed)
}
try {
    $req = $cuArgs[0]
    $titleText = [string]$req.title
    $messageText = [string]$req.message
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
    $toastXml.toast.visual.binding.text[0].InnerText = $titleText
    $toastXml.toast.visual.binding.text[1].InnerText = $messageText

    $finalXml = [Windows.Data.Xml.Dom.XmlDocument]::new()
    $finalXml.LoadXml($toastXml.OuterXml)

    $toast = [Windows.UI.Notifications.ToastNotification]::new($finalXml)
    $notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('computer-use-mcp')
    $notifier.Show($toast)
    $payload = [pscustomobject]@{ ok = $true }
} catch {
    $payload = [pscustomobject]@{ ok = $false; error = $_.Exception.Message }
}
Write-Output '<<CU_PS_JSON_BEGIN_V1>>'
Write-Output (ConvertTo-Json $payload -Compress -Depth 5)
Write-Output '<<CU_PS_JSON_END_V1>>'
`;

/** STATIC NotifyIcon balloon fallback — başlık/mesaj CU_ARGS ile gelir. */
const BALLOON_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$cuArgs = @()
if ($env:CU_ARGS) {
    $parsed = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($env:CU_ARGS)) | ConvertFrom-Json
    $cuArgs = @($parsed)
}
try {
    $req = $cuArgs[0]
    $titleText = [string]$req.title
    $messageText = [string]$req.message
    Add-Type -AssemblyName System.Windows.Forms
    $notify = [System.Windows.Forms.NotifyIcon]::new()
    $notify.Icon = [System.Drawing.SystemIcons]::Information
    $notify.Visible = $true
    $notify.ShowBalloonTip(5000, $titleText, $messageText, [System.Windows.Forms.ToolTipIcon]::Info)
    Start-Sleep -Seconds 1
    $notify.Dispose()
    $payload = [pscustomobject]@{ ok = $true }
} catch {
    $payload = [pscustomobject]@{ ok = $false; error = $_.Exception.Message }
}
Write-Output '<<CU_PS_JSON_BEGIN_V1>>'
Write-Output (ConvertTo-Json $payload -Compress -Depth 5)
Write-Output '<<CU_PS_JSON_END_V1>>'
`;

export type NotifyResult = {
	ok: boolean;
	method?: 'toast' | 'balloon';
	note?: string;
};

async function runNotifyScript(script: string, title: string, message: string): Promise<{ok: boolean; error?: string}> {
	try {
		const payload = await runPowerShellJson<{ok?: boolean; error?: string}>(script, [{title, message}]);
		return {ok: payload?.ok !== false};
	} catch (err: unknown) {
		const msg = err instanceof Error ? err.message : String(err);
		return {ok: false, error: msg};
	}
}

/**
 * Masaüstü bildirimi gösterir. Attribution eklemeyi KAPSAZ — çağıranlar
 * `attributedTitle()` ile başlığı hazırlamalıdır (notify aracı bunu yapar).
 * record_start / record_stop gibi diğer WS1.3 araçları da bunu kullanır.
 */
export async function showNotification(title: string, message: string): Promise<NotifyResult> {
	if (process.platform !== 'win32') {
		return {
			ok: false,
			note: 'Desktop notifications are currently only supported on Windows (uses Windows.UI.Notifications WinRT API). On other platforms, display the message text directly.',
		};
	}

	const toastResult = await runNotifyScript(TOAST_SCRIPT, title, message);
	if (toastResult.ok) {
		return {ok: true, method: 'toast'};
	}

	const balloonResult = await runNotifyScript(BALLOON_SCRIPT, title, message);
	if (balloonResult.ok) {
		return {ok: true, method: 'balloon'};
	}

	return {
		ok: false,
		note: `Toast failed: ${toastResult.error ?? 'unknown'}. `
			+ `Balloon also failed: ${balloonResult.error ?? 'unknown'}. `
			+ 'The notification could not be shown. '
			+ 'Ensure the server has a desktop session (not headless) and Windows notifications are enabled.',
	};
}

export function registerNotify(server: McpServer): void {
	server.registerTool(
		'notify',
		{
			title: 'Send Notification',
			description:
				'Show a desktop notification (toast) on Windows. '
				+ 'The title is prefixed with "Computer Use MCP:" for attribution. '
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

			const result = await showNotification(attributedTitle(title), message);
			if (result.ok) {
				auditLog({tool: 'notify', outcome: 'allowed', detail: title.slice(0, 100)});
				return jsonResult({ok: true, method: result.method});
			}

			return jsonResult({ok: false, note: result.note});
		},
	);
}
