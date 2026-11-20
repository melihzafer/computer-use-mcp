import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {execFileSync} from 'node:child_process';
import {writeFileSync, readFileSync, unlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {z} from 'zod';
import {screen, imageToJimp} from '@nut-tree-fork/nut-js';
import sharp from 'sharp';
import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import {assertActionAllowed, auditLog} from '../utils/guard.js';
import {getSizeToApiScale} from './computer.helpers.js';
import {parseUiaJson, filterElements} from './uia.helpers.js';
import {
	physicalRectToApiRect,
	apiRectCenter,
	buildLegend,
	clampAnnotateMaxElements,
	type LegendEntry,
} from './annotate.helpers.js';

// İnteraktif kontrol tipleri (UIA filtresi için)
const INTERACTIVE_TYPES = [
	'button',
	'edit',
	'hyperlink',
	'menuitem',
	'checkbox',
	'radiobutton',
	'combobox',
	'listitem',
	'tabitem',
	'slider',
	'link',
	'custom',
];

// Ön plandaki pencere UIA betiği (annotate için)
function buildAnnotateUiaScript(maxElements: number): string {
	return `
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Windows.Forms
$ErrorActionPreference = 'Stop'

Add-Type @'
using System;
using System.Runtime.InteropServices;
public class NativeWin4 {
    [DllImport("user32.dll")]
    public static extern IntPtr GetForegroundWindow();
}
'@

try {
    $hwnd = [NativeWin4]::GetForegroundWindow()
    if ($hwnd -eq [IntPtr]::Zero) {
        Write-Output (ConvertTo-Json @{
            Elements = @()
            WindowTitle = $null
            ScreenPhysicalWidth = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds.Width
            ScreenPhysicalHeight = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds.Height
        } -Compress)
        exit 0
    }
    $win = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
    $windowTitle = $win.Current.Name
    $cond = [System.Windows.Automation.Condition]::TrueCondition
    $scope = [System.Windows.Automation.TreeScope]::Descendants
    $allEls = $win.FindAll($scope, $cond)

    $elements = @()
    $count = 0
    $maxEl = ${maxElements}

    foreach ($el in $allEls) {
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

/**
 * PNG dosyasına kırmızı numbered kutular çizen PowerShell betiği.
 * JSON dizisi olarak rect listesi komut satırı argümanı üzerinden geçer.
 */
function buildAnnotateDrawScript(
	inputPath: string,
	outputPath: string,
	rectsJson: string,
): string {
	// Argüman güvenliği: path'ler çift tırnaklı -Command içinde, tek tırnak yok
	const safIn = inputPath.replace(/\\/g, '\\\\').replace(/'/g, '\'\'');
	const safOut = outputPath.replace(/\\/g, '\\\\').replace(/'/g, '\'\'');
	// rectsJson yalnızca sayılar ve JSON sözdizimi içerir — XSS riski yok
	return `
Add-Type -AssemblyName System.Drawing

$inputPath = '${safIn}'
$outputPath = '${safOut}'
$rectsJson = '${rectsJson.replace(/'/g, '\'\'')}'

$rects = $rectsJson | ConvertFrom-Json

$bmp = [System.Drawing.Image]::FromFile($inputPath)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$pen = New-Object System.Drawing.Pen([System.Drawing.Color]::Red, 2)
$brush = [System.Drawing.Brushes]::Red
$bgBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(180, 0, 0, 0))
$font = New-Object System.Drawing.Font('Arial', 10, [System.Drawing.FontStyle]::Bold)

foreach ($r in $rects) {
    $x = [int]$r.x
    $y = [int]$r.y
    $w = [int]$r.w
    $h = [int]$r.h
    $idx = [string]$r.i

    # Sınırları görüntü içinde tut
    if ($x -lt 0) { $x = 0 }
    if ($y -lt 0) { $y = 0 }
    if ($x + $w -gt $bmp.Width) { $w = $bmp.Width - $x }
    if ($y + $h -gt $bmp.Height) { $h = $bmp.Height - $y }
    if ($w -lt 1) { $w = 1 }
    if ($h -lt 1) { $h = 1 }

    $g.DrawRectangle($pen, $x, $y, $w, $h)

    # Etiket arka planı ve metin
    $labelSize = $g.MeasureString($idx, $font)
    $lw = [int]$labelSize.Width + 2
    $lh = [int]$labelSize.Height + 2
    $lx = $x
    $ly = $y - $lh
    if ($ly -lt 0) { $ly = $y }
    $g.FillRectangle($bgBrush, $lx, $ly, $lw, $lh)
    $g.DrawString($idx, $font, $brush, [float]$lx, [float]$ly)
}

$pen.Dispose()
$bgBrush.Dispose()
$font.Dispose()
$g.Dispose()
$bmp.Save($outputPath, [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()
Write-Output 'OK'
`;
}

export function registerAnnotatedScreenshot(server: McpServer): void {
	server.registerTool(
		'annotated_screenshot',
		{
			title: 'Annotated Screenshot',
			description: 'Take a screenshot of the primary display with numbered red boxes over interactive elements, plus a text legend mapping each number to element name, type, and click coordinate. Coordinates in the legend are in the same space as the computer tool\'s left_click — pass them directly. Use this to identify what to click without guessing from a plain screenshot. Windows only for annotations; on other platforms returns a plain screenshot note.',
			inputSchema: z.object({
				max_elements: z.number()
					.optional()
					.describe('Maximum elements to annotate (default 40, cap 100). Fewer = faster and cleaner.'),
			}).strict(),
			annotations: {readOnlyHint: true},
		},
		async (args): Promise<CallToolResult> => {
			const {max_elements} = args as {max_elements?: number};

			assertActionAllowed('annotated_screenshot');

			// Windows dışında açıklayıcı mesaj döndür
			if (process.platform !== 'win32') {
				auditLog({tool: 'annotated_screenshot', outcome: 'allowed'});
				return {
					content: [{
						type: 'text',
						text: JSON.stringify({
							note: 'annotated_screenshot with UI element boxes is currently only supported on Windows. Use the computer tool\'s get_screenshot action instead, then identify elements by visual inspection.',
						}),
					}],
				};
			}

			const maxEl = clampAnnotateMaxElements(max_elements);

			// Geçici dosya yolları
			const ts = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
			const rawPngPath = join(tmpdir(), `annot-raw-${ts}.png`);
			const annotPngPath = join(tmpdir(), `annot-out-${ts}.png`);

			try {
				// 1. Ekran görüntüsü al — computer execute ile aynı yaklaşım
				const rawImage = imageToJimp(await screen.grab());
				const rawW = rawImage.getWidth();
				const rawH = rawImage.getHeight();
				const apiScale = getSizeToApiScale(rawW, rawH);

				// API boyutuna ölçekle
				if (apiScale < 1) {
					rawImage.resize(
						Math.floor(rawW * apiScale),
						Math.floor(rawH * apiScale),
					);
				}

				const apiW = rawImage.getWidth();
				const apiH = rawImage.getHeight();

				// 2. PNG geçici dosyaya yaz
				const pngBuffer = await rawImage.getBufferAsync('image/png');
				writeFileSync(rawPngPath, pngBuffer);

				// 3. UIA element taraması
				const [logicalW] = await Promise.all([screen.width()]);
				const uiaMaxRaw = Math.min(maxEl * 4, 800);
				const uiaScript = buildAnnotateUiaScript(uiaMaxRaw);

				let rawOutput = '';
				try {
					rawOutput = execFileSync('powershell.exe', [
						'-NoProfile',
						'-NonInteractive',
						'-STA',
						'-Command',
						uiaScript,
					], {
						maxBuffer: 32 * 1024 * 1024,
						timeout: 15_000,
						encoding: 'utf8',
						windowsHide: true,
					});
				} catch {
					// UIA başarısız — annotasyonsuz plain görüntü döndür
					const optimized = await sharp(rawPngPath).png({quality: 80, compressionLevel: 9}).toBuffer();
					auditLog({tool: 'annotated_screenshot', outcome: 'allowed'});
					return {
						content: [
							{
								type: 'text',
								text: JSON.stringify({
									image_width: apiW,
									image_height: apiH,
									element_count: 0,
									note: 'UI element enumeration failed (PowerShell timeout). Returning plain screenshot. Use list_ui_elements for diagnostics.',
									legend: 'No interactive elements found.',
								}),
							},
							{type: 'image', data: optimized.toString('base64'), mimeType: 'image/png'},
						],
					};
				}

				const parsed = parseUiaJson(rawOutput);
				const dpiScale = parsed.ScreenPhysicalWidth > 0
					? parsed.ScreenPhysicalWidth / logicalW
					: 1;

				const filtered = filterElements(parsed.Elements, {
					controlTypes: INTERACTIVE_TYPES,
					maxElements: maxEl,
				});

				// 4. Elemanları API rect'e dönüştür
				const legendEntries: LegendEntry[] = [];
				const rectData: {x: number; y: number; w: number; h: number; i: number}[] = [];

				for (let i = 0; i < filtered.length; i++) {
					const el = filtered[i]!;
					const rect = el.BoundingRectangle!;
					const apiRect = physicalRectToApiRect(rect, dpiScale, apiScale);
					const center = apiRectCenter(apiRect);

					const rawType = el.ControlType ?? el.LocalizedControlType ?? 'Unknown';
					const controlType = rawType.replace(/^ControlType\./i, '');
					const name = ((el.Name ?? '').trim() || (el.AutomationId ?? '').trim()) || controlType;

					legendEntries.push({
						index: i + 1,
						name,
						control_type: controlType,
						coordinate: center,
					});

					rectData.push({
						x: apiRect.x,
						y: apiRect.y,
						w: apiRect.width,
						h: apiRect.height,
						i: i + 1,
					});
				}

				// 5. Annotasyon — PowerShell System.Drawing
				let annotPngBuffer: Buffer;

				if (rectData.length > 0) {
					const rectsJson = JSON.stringify(rectData);
					const drawScript = buildAnnotateDrawScript(rawPngPath, annotPngPath, rectsJson);

					try {
						execFileSync('powershell.exe', [
							'-NoProfile',
							'-NonInteractive',
							'-Command',
							drawScript,
						], {
							maxBuffer: 4 * 1024 * 1024,
							timeout: 15_000,
							encoding: 'utf8',
							windowsHide: true,
						});
						annotPngBuffer = readFileSync(annotPngPath);
					} catch {
						// Çizim başarısız — plain görüntü kullan
						annotPngBuffer = readFileSync(rawPngPath);
					}
				} else {
					// Hiç element yoksa plain görüntü
					annotPngBuffer = readFileSync(rawPngPath);
				}

				// 6. Optimize et
				const optimized = await sharp(annotPngBuffer)
					.png({quality: 80, compressionLevel: 9})
					.toBuffer();

				const legend = buildLegend(legendEntries);

				auditLog({tool: 'annotated_screenshot', outcome: 'allowed'});

				return {
					content: [
						{
							type: 'text',
							text: JSON.stringify({
								image_width: apiW,
								image_height: apiH,
								element_count: legendEntries.length,
								legend,
							}),
						},
						{type: 'image', data: optimized.toString('base64'), mimeType: 'image/png'},
					],
				};
			} finally {
				// Geçici dosyaları temizle
				for (const p of [rawPngPath, annotPngPath]) {
					try {
						unlinkSync(p);
					} catch {/* ignore */}
				}
			}
		},
	);
}
