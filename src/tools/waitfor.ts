import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {execFileSync} from 'node:child_process';
import {z} from 'zod';
import {getWindows, getActiveWindow} from '@nut-tree-fork/nut-js';
import {setTimeout as sleep} from 'node:timers/promises';
import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import {assertActionAllowed, auditLog} from '../utils/guard.js';
import {jsonResult} from '../utils/response.js';
import {
	clampWaitParams,
	titleMatchesPredicate,
	anyTitleMatches,
} from './waitfor.helpers.js';

// Focused penceredeki element arama için minimal UIA betiği
function buildWaitForUiaScript(query: string, interactiveOnly: boolean): string {
	const safeQuery = query.replace(/'/g, '\'\'');
	const controlTypePart = interactiveOnly
		? `$controlTypes = @('ControlType.Button','ControlType.Edit','ControlType.Hyperlink',
          'ControlType.MenuItem','ControlType.CheckBox','ControlType.RadioButton',
          'ControlType.ComboBox','ControlType.ListItem','ControlType.TabItem',
          'ControlType.Slider','ControlType.Link','ControlType.Custom')
      $ctMatch = $false
      foreach ($ct in $controlTypes) {
          if ($cur.ControlType.ProgrammaticName -eq $ct) { $ctMatch = $true; break }
      }
      if (-not $ctMatch) { continue }`
		: '';

	return `
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Windows.Forms
$ErrorActionPreference = 'Stop'

Add-Type @'
using System;
using System.Runtime.InteropServices;
public class NativeWin3 {
    [DllImport("user32.dll")]
    public static extern IntPtr GetForegroundWindow();
}
'@

try {
    $hwnd = [NativeWin3]::GetForegroundWindow()
    if ($hwnd -eq [IntPtr]::Zero) {
        Write-Output (ConvertTo-Json @{ Found = $false; MatchName = $null; Error = 'No foreground window' } -Compress)
        exit 0
    }
    $win = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
    $cond = [System.Windows.Automation.Condition]::TrueCondition
    $scope = [System.Windows.Automation.TreeScope]::Descendants
    $allEls = $win.FindAll($scope, $cond)
    $q = '${safeQuery}'.ToLower()
    foreach ($el in $allEls) {
        try {
            $cur = $el.Current
            ${controlTypePart}
            $elName = $cur.Name
            if ($elName -and $elName.ToLower().Contains($q)) {
                Write-Output (ConvertTo-Json @{ Found = $true; MatchName = $elName } -Compress)
                exit 0
            }
        } catch {}
    }
    Write-Output (ConvertTo-Json @{ Found = $false; MatchName = $null } -Compress)
} catch {
    Write-Output (ConvertTo-Json @{ Found = $false; MatchName = $null; Error = $_.Exception.Message } -Compress)
}
`;
}

async function getWindowTitles(): Promise<string[]> {
	try {
		const windows = await getWindows();
		const getTitleSafe = async (win: (typeof windows)[number]) => {
			try {
				return await win.getTitle();
			} catch {
				return null;
			}
		};

		const titles = await Promise.all(windows.map(getTitleSafe));
		return titles.filter((t): t is string => typeof t === 'string' && t.trim() !== '');
	} catch {
		return [];
	}
}

async function getActiveWindowTitle(): Promise<string | null> {
	try {
		const win = await getActiveWindow();
		const title = await win.getTitle();
		return title || null;
	} catch {
		return null;
	}
}

function runUiaSearch(query: string, interactiveOnly: boolean): {found: boolean; matchName?: string} {
	try {
		const script = buildWaitForUiaScript(query, interactiveOnly);
		const raw = execFileSync('powershell.exe', [
			'-NoProfile',
			'-NonInteractive',
			'-STA',
			'-Command',
			script,
		], {
			maxBuffer: 8 * 1024 * 1024,
			timeout: 10_000,
			encoding: 'utf8',
			windowsHide: true,
		});

		const line = raw.trim().split('\n')[0] ?? '';
		let obj: Record<string, unknown>;
		try {
			obj = JSON.parse(line) as Record<string, unknown>;
		} catch {
			return {found: false};
		}

		const matchName = typeof obj.MatchName === 'string' ? obj.MatchName : undefined;
		return matchName !== undefined
			? {found: Boolean(obj.Found), matchName}
			: {found: Boolean(obj.Found)};
	} catch {
		return {found: false};
	}
}

type WaitCondition = 'window_exists' | 'window_focused' | 'element_exists' | 'text_present';

/** Koşulu bir kez kontrol eder. Eşleşme varsa {matched: true, detail} döner. */
async function checkCondition(
	condition: WaitCondition,
	query: string,
): Promise<{matched: boolean; detail?: string}> {
	switch (condition) {
		case 'window_exists': {
			const titles = await getWindowTitles();
			if (anyTitleMatches(titles, query)) {
				const detail = titles.find((t) => titleMatchesPredicate(t, query));
				return detail !== undefined ? {matched: true, detail} : {matched: true};
			}

			return {matched: false};
		}

		case 'window_focused': {
			const title = await getActiveWindowTitle();
			if (title && titleMatchesPredicate(title, query)) {
				return {matched: true, detail: title};
			}

			return {matched: false};
		}

		case 'element_exists': {
			if (process.platform === 'win32') {
				const result = runUiaSearch(query, true);
				if (result.found) {
					return result.matchName !== undefined
						? {matched: true, detail: result.matchName}
						: {matched: true};
				}
			}

			return {matched: false};
		}

		case 'text_present': {
			if (process.platform === 'win32') {
				const result = runUiaSearch(query, false);
				if (result.found) {
					return result.matchName !== undefined
						? {matched: true, detail: result.matchName}
						: {matched: true};
				}
			}

			return {matched: false};
		}
	}
}

/**
 * Recursive polling — no-await-in-loop'u önlemek için döngü yerine öz-çağrı kullanır.
 */
async function pollUntil(
	condition: WaitCondition,
	query: string,
	startMs: number,
	deadlineMs: number,
	intervalMs: number,
	timeoutS: number,
): Promise<CallToolResult> {
	const check = await checkCondition(condition, query);
	const elapsedS = (Date.now() - startMs) / 1000;
	const waited_s = Math.round(elapsedS * 10) / 10;

	if (check.matched) {
		return jsonResult({
			matched: true,
			waited_s,
			detail: check.detail ?? query,
		});
	}

	if (Date.now() >= deadlineMs) {
		return jsonResult({
			matched: false,
			waited_s: timeoutS,
			hint: `Condition '${condition}' with query '${query}' was not met within ${timeoutS}s. Try increasing timeout_s, checking the query spelling, or taking a get_screenshot to see current state.`,
		});
	}

	const remaining = deadlineMs - Date.now();
	await sleep(Math.min(intervalMs, remaining));
	return pollUntil(condition, query, startMs, deadlineMs, intervalMs, timeoutS);
}

export function registerWaitFor(server: McpServer): void {
	server.registerTool(
		'wait_for',
		{
			title: 'Wait For',
			description: 'Poll until a UI condition is true — replaces blind sleeps. Conditions: window_exists (any window title contains query), window_focused (focused window title contains query), element_exists (interactive element with matching name in focused window), text_present (any element name/text containing query in focused window). Returns {matched, waited_s, detail/hint}. Never throws on timeout.',
			inputSchema: z.object({
				condition: z.enum([
					'window_exists',
					'window_focused',
					'element_exists',
					'text_present',
				]).describe('Condition to wait for.'),
				query: z.string()
					.describe('Case-insensitive substring to match against window title or element name.'),
				timeout_s: z.number()
					.optional()
					.describe('Timeout in seconds (default 10, max 30).'),
				interval_ms: z.number()
					.optional()
					.describe('Poll interval in milliseconds (default 500, min 100).'),
			}).strict(),
			annotations: {readOnlyHint: true},
		},
		async (args) => {
			const {condition, query, timeout_s, interval_ms} = args as {
				condition: WaitCondition;
				query: string;
				timeout_s?: number;
				interval_ms?: number;
			};

			assertActionAllowed('wait_for');

			const {timeout_s: timeoutS, interval_ms: intervalMs} = clampWaitParams(timeout_s, interval_ms);
			const startMs = Date.now();
			const deadlineMs = startMs + (timeoutS * 1000);

			const result = await pollUntil(condition, query, startMs, deadlineMs, intervalMs, timeoutS);
			auditLog({tool: 'wait_for', action: condition, outcome: 'allowed'});
			return result;
		},
	);
}
