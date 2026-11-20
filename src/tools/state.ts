import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {execFileSync} from 'node:child_process';
import {z} from 'zod';
import {getWindows, getActiveWindow, screen} from '@nut-tree-fork/nut-js';
import {assertActionAllowed, auditLog} from '../utils/guard.js';
import {jsonResult} from '../utils/response.js';
import {getSizeToApiScale} from './computer.helpers.js';
import {parseUiaJson, filterElements, toProcessedElement} from './uia.helpers.js';
import {clampMaxElements, INTERACTIVE_CONTROL_TYPES} from './state.helpers.js';

// Ön plandaki pencere için UIA betik — uia.ts'deki buildPowerShellScript ile aynı yapı
function buildStateUiaScript(maxElements: number): string {
	return `
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Windows.Forms

$ErrorActionPreference = 'Stop'

Add-Type @'
using System;
using System.Runtime.InteropServices;
public class NativeWin2 {
    [DllImport("user32.dll")]
    public static extern IntPtr GetForegroundWindow();
}
'@

try {
    $hwnd = [NativeWin2]::GetForegroundWindow()
    if ($hwnd -eq [IntPtr]::Zero) {
        Write-Output (ConvertTo-Json @{
            Elements = @()
            WindowTitle = $null
            ScreenPhysicalWidth = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds.Width
            ScreenPhysicalHeight = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds.Height
            Error = 'GetForegroundWindow returned null; no foreground window detected.'
        } -Compress)
        exit 0
    }
    $targetWindow = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
    $windowTitle = $targetWindow.Current.Name

    $cond = [System.Windows.Automation.Condition]::TrueCondition
    $scope = [System.Windows.Automation.TreeScope]::Descendants
    $allElements = $targetWindow.FindAll($scope, $cond)

    $elements = @()
    $count = 0
    $maxEl = ${maxElements}

    foreach ($el in $allElements) {
        if ($count -ge $maxEl) { break }
        try {
            $cur = $el.Current
            $rect = $cur.BoundingRectangle
            $elements += @{
                Name = $cur.Name
                ControlType = $cur.ControlType.ProgrammaticName
                LocalizedControlType = $cur.LocalizedControlType
                BoundingRectangle = @{
                    X = [int]$rect.X
                    Y = [int]$rect.Y
                    Width = [int]$rect.Width
                    Height = [int]$rect.Height
                }
                IsEnabled = $cur.IsEnabled
                AutomationId = $cur.AutomationId
            }
            $count++
        } catch {}
    }

    $primaryScreen = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds

    Write-Output (ConvertTo-Json @{
        Elements = $elements
        WindowTitle = $windowTitle
        ScreenPhysicalWidth = $primaryScreen.Width
        ScreenPhysicalHeight = $primaryScreen.Height
    } -Depth 5 -Compress)
} catch {
    Write-Output (ConvertTo-Json @{
        Elements = @()
        WindowTitle = $null
        ScreenPhysicalWidth = 1920
        ScreenPhysicalHeight = 1080
        Error = $_.Exception.Message
    } -Compress)
}
`;
}

export function registerDesktopState(server: McpServer): void {
	server.registerTool(
		'desktop_state',
		{
			title: 'Desktop State',
			description: 'One-call desktop overview: active window title, list of all open windows (with positions in screenshot pixel space), and interactive UI elements of the focused window. Use this as a fast alternative to multiple round-trips (get_screenshot + list_windows + list_ui_elements). Windows-only for UI elements; window list works everywhere.',
			inputSchema: z.object({
				include_elements: z.boolean()
					.optional()
					.describe('Include focused window\'s interactive UI elements (default true).'),
				max_elements: z.number()
					.optional()
					.describe('Maximum UI elements to return (default 60, cap 200).'),
			}).strict(),
			annotations: {readOnlyHint: true},
		},
		async (args) => {
			const {include_elements = true, max_elements} = args as {
				include_elements?: boolean;
				max_elements?: number;
			};

			assertActionAllowed('desktop_state');

			// Nut-js ekran ölçeği (koordinat dönüşümü için)
			const [logicalW, logicalH] = await Promise.all([screen.width(), screen.height()]);
			const apiScale = getSizeToApiScale(logicalW, logicalH);

			// Aktif pencere başlığı
			let activeTitle: string | null = null;
			try {
				const activeWin = await getActiveWindow();
				activeTitle = await activeWin.getTitle();
			} catch {
				// Aktif pencere tespiti best-effort
			}

			// Tüm açık pencereleri listele
			let openWindows: {title: string; x: number; y: number; width: number; height: number; is_active: boolean}[] = [];
			try {
				const windows = await getWindows();
				const mapWindow = async (win: Awaited<ReturnType<typeof getWindows>>[number]) => {
					try {
						const title = await win.getTitle();
						if (!title || title.trim() === '') {
							return null;
						}

						const region = await win.getRegion();
						return {
							title,
							x: Math.round(region.left * apiScale),
							y: Math.round(region.top * apiScale),
							width: Math.round(region.width * apiScale),
							height: Math.round(region.height * apiScale),
							is_active: activeTitle !== null && title === activeTitle,
						};
					} catch {
						return null;
					}
				};

				const resolved = await Promise.all(windows.map(mapWindow));
				openWindows = resolved.filter((w): w is NonNullable<typeof w> => w !== null);
			} catch {
				// Pencere listesi başarısız olursa boş döndür
			}

			// Windows dışında UI element taraması yapma
			if (!include_elements || process.platform !== 'win32') {
				auditLog({tool: 'desktop_state', outcome: 'allowed'});
				return jsonResult({
					active_window_title: activeTitle,
					open_windows: openWindows,
					...(process.platform !== 'win32' && include_elements
						? {note: 'UI element inspection via UIAutomation is only supported on Windows.'}
						: {}),
				});
			}

			// Odaklanmış pencere için UIA taraması
			const maxEl = clampMaxElements(max_elements);
			// Daha fazla eleman getir, sonra filtrele ve kes
			const rawMax = Math.min(maxEl * 4, 800);
			const script = buildStateUiaScript(rawMax);

			let rawOutput = '';
			try {
				rawOutput = execFileSync('powershell.exe', [
					'-NoProfile',
					'-NonInteractive',
					'-STA',
					'-Command',
					script,
				], {
					maxBuffer: 32 * 1024 * 1024,
					timeout: 15_000,
					encoding: 'utf8',
					windowsHide: true,
				});
			} catch {
				// PowerShell başarısız olursa element listesi olmadan döndür
				auditLog({tool: 'desktop_state', outcome: 'allowed'});
				return jsonResult({
					active_window_title: activeTitle,
					open_windows: openWindows,
					focused_elements: [],
					element_count: 0,
					note: 'UI element enumeration failed (PowerShell timeout or unavailable). Use list_ui_elements for diagnostics.',
				});
			}

			const parsed = parseUiaJson(rawOutput);
			const dpiScale = parsed.ScreenPhysicalWidth > 0
				? parsed.ScreenPhysicalWidth / logicalW
				: 1;

			const filtered = filterElements(parsed.Elements, {
				controlTypes: [...INTERACTIVE_CONTROL_TYPES],
				maxElements: maxEl,
			});

			const totalBeforeFilter = parsed.Elements.length;
			const truncated = totalBeforeFilter >= rawMax || filtered.length >= maxEl;

			const elements = filtered.map((el) => {
				const processed = toProcessedElement(el, dpiScale, apiScale);
				// Sadece temel alanları döndür (desktop_state için minimal çıktı)
				return {
					name: processed.name,
					control_type: processed.control_type,
					coordinate: processed.coordinate,
					enabled: processed.enabled,
				};
			});

			auditLog({tool: 'desktop_state', outcome: 'allowed'});

			return jsonResult({
				active_window_title: activeTitle,
				open_windows: openWindows,
				focused_elements: elements,
				element_count: elements.length,
				...(truncated ? {elements_truncated: true} : {}),
				...(parsed.WindowTitle ? {focused_window_title: parsed.WindowTitle} : {}),
			});
		},
	);
}
