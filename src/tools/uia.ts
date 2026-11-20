import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {execFileSync} from 'node:child_process';
import {z} from 'zod';
import {screen} from '@nut-tree-fork/nut-js';
import {assertActionAllowed, auditLog} from '../utils/guard.js';
import {jsonResult} from '../utils/response.js';
import {getSizeToApiScale} from './computer.helpers.js';
import {
	parseUiaJson,
	filterElements,
	toProcessedElement,
} from './uia.helpers.js';

// PowerShell UIA betiği: UIAutomationClient ile pencere elemanlarını listeler.
// STA thread modeli gerekli olduğu için -STA bayrağı kullanılır.
function buildPowerShellScript(titleFilter: string | undefined, maxElements: number): string {
	// Pencere başlığı için güvenli bir PowerShell string değişkeni
	const safeTitleFilter = titleFilter
		? titleFilter.replace(/'/g, '\'\'')
		: '';

	return `
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$ErrorActionPreference = 'Stop'

# Foreground pencere handle'ını almak için P/Invoke tanımı
Add-Type @'
using System;
using System.Runtime.InteropServices;
public class NativeWin {
    [DllImport("user32.dll")]
    public static extern IntPtr GetForegroundWindow();
}
'@

try {
    $root = [System.Windows.Automation.AutomationElement]::RootElement
    $titleFilter = '${safeTitleFilter}'

    # Hedef AutomationElement'i belirle
    if ($titleFilter -ne '') {
        # Başlığa göre pencere ara (büyük/küçük harf duyarsız substring)
        $cond = [System.Windows.Automation.Condition]::TrueCondition
        $windows = $root.FindAll([System.Windows.Automation.TreeScope]::Children, $cond)
        $targetWindow = $null
        foreach ($w in $windows) {
            $wName = $w.Current.Name
            if ($wName -and $wName.ToLower().Contains($titleFilter.ToLower())) {
                $targetWindow = $w
                break
            }
        }
        if ($null -eq $targetWindow) {
            Write-Output (ConvertTo-Json @{
                Elements = @()
                WindowTitle = $null
                ScreenPhysicalWidth = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds.Width
                ScreenPhysicalHeight = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds.Height
                Error = "No window found matching title: $titleFilter"
            } -Compress)
            exit 0
        }
    } else {
        # Ön plandaki pencereyi al
        $hwnd = [NativeWin]::GetForegroundWindow()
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
    }

    $windowTitle = $targetWindow.Current.Name

    # Tüm alt elemanları bul (ControlView)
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
        } catch {
            # Tek bir elemandaki hata diğerlerini engellemez
        }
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

export function registerUia(server: McpServer): void {
	server.registerTool(
		'list_ui_elements',
		{
			title: 'List UI Elements',
			description: 'List clickable UI elements (buttons, fields, links, menu items) of a window as text with names and coordinates. PREFER THIS over guessing pixel coordinates from a screenshot: call this, find the element by name, then click its coordinate with the computer tool. Windows only; falls back to a note elsewhere.',
			inputSchema: z.object({
				title: z.string()
					.optional()
					.describe('Window title (case-insensitive substring) to inspect. If omitted, the foreground window is used.'),
				max_elements: z.number()
					.optional()
					.describe('Maximum number of elements to return (default 200, hard cap 500). Keep small to reduce output.'),
				control_types: z.array(z.string())
					.optional()
					.describe('Filter by control type, e.g. [\'Button\',\'Edit\',\'Hyperlink\',\'MenuItem\',\'CheckBox\',\'RadioButton\',\'Text\',\'ComboBox\',\'ListItem\',\'TabItem\',\'Tree\',\'Slider\']. Defaults to a sensible interactive subset.'),
			}).strict(),
			annotations: {readOnlyHint: true},
		},
		async (args) => {
			const {title, max_elements, control_types} = args as {
				title?: string;
				max_elements?: number;
				control_types?: string[];
			};

			assertActionAllowed('list_ui_elements');

			// Windows dışı platformlarda çalışma zamanı hatası vermek yerine bilgi mesajı döndür
			if (process.platform !== 'win32') {
				return jsonResult({
					window_title: null,
					element_count: 0,
					elements: [],
					note: 'UI element listing via UIAutomation is currently only supported on Windows. On this platform, use get_screenshot from the computer tool to see the screen and interact via coordinates instead.',
				});
			}

			const maxEl = Math.min(max_elements ?? 200, 500);
			const script = buildPowerShellScript(title, maxEl);

			let rawOutput: string;
			try {
				rawOutput = execFileSync('powershell.exe', [
					'-NoProfile',
					'-NonInteractive',
					'-STA',
					'-Command',
					script,
				], {
					maxBuffer: 32 * 1024 * 1024, // 32 MB yeterli olmalı
					timeout: 15_000,
					encoding: 'utf8',
					windowsHide: true,
				});
			} catch (err: unknown) {
				const msg = err instanceof Error ? err.message : String(err);
				// Timeout veya PowerShell yoksa açıklayıcı hata döndür
				if (msg.includes('ETIMEDOUT') || msg.includes('timed out')) {
					throw new Error('PowerShell timed out while enumerating UI elements. '
						+ 'The window may have a very deep element tree. '
						+ 'Try specifying a specific window title or reducing max_elements. '
						+ 'As a fallback, use get_screenshot from the computer tool.');
				}

				throw new Error(`PowerShell failed to enumerate UI elements: ${msg}. `
					+ 'Ensure powershell.exe is available. '
					+ 'As a fallback, use get_screenshot from the computer tool to see the screen.');
			}

			const parsed = parseUiaJson(rawOutput);

			// Hata mesajı varsa modele ilet
			const errorMsg = (parsed as Record<string, unknown>).Error as string | undefined;

			// Nut-js'ten mantıksal ekran boyutunu al (koordinat dönüşümü için)
			const [logicalW, logicalH] = await Promise.all([screen.width(), screen.height()]);
			const apiScale = getSizeToApiScale(logicalW, logicalH);
			const dpiScale = parsed.ScreenPhysicalWidth > 0
				? parsed.ScreenPhysicalWidth / logicalW
				: 1;

			// Elemanları filtrele ve dönüştür
			const filtered = filterElements(parsed.Elements, {
				controlTypes: control_types,
				maxElements: maxEl,
			});

			const elements = filtered.map((el) => toProcessedElement(el, dpiScale, apiScale));

			auditLog({tool: 'list_ui_elements', outcome: 'allowed'});

			if (elements.length === 0) {
				const noElementsNote = errorMsg
					? `PowerShell reported: ${errorMsg}. `
					: '';
				return jsonResult({
					window_title: parsed.WindowTitle ?? null,
					element_count: 0,
					elements: [],
					note: `${noElementsNote}No matching UI elements found. Try: (1) use list_windows to verify the window title and pass it as the title parameter; (2) broaden control_types; (3) use get_screenshot from the computer tool to see the current screen.`,
				});
			}

			return jsonResult({
				window_title: parsed.WindowTitle ?? null,
				element_count: elements.length,
				elements,
				note: 'Coordinates are in the same space as screenshots — pass them to the computer tool\'s left_click. Verify with a screenshot after the first click on DPI-scaled or multi-monitor displays.',
			});
		},
	);
}
