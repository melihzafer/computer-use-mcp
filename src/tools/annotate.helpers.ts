/**
 * Pure helpers for the annotated_screenshot tool.
 * Bu dosya @nut-tree-fork/nut-js veya node:child_process içermez.
 * The static draw script is executed through the safe runner
 * (src/platform/win/ps.ts), which only uses node:child_process.
 */
import type {PhysicalRect} from './uia.helpers.js';
import {desktopToImage, type Frame} from '../core/screenspace.js';
import {desktopSizeToImage} from './screenspace.helpers.js';
import {PS_JSON_BEGIN, PS_JSON_END} from '../platform/win/ps.js';

// ─── Types ────────────────────────────────────────────────────────────────────

/** API-image koordinat uzayında dörtgen (annotasyon için). */
export type ApiRect = {
	x: number;
	y: number;
	width: number;
	height: number;
};

export type AnnotationElement = {
	name: string;
	control_type: string;
	api_rect: ApiRect;
	center: [number, number];
};

export type LegendEntry = {
	index: number;
	name: string;
	control_type: string;
	coordinate: [number, number];
};

// ─── max_elements clamping ────────────────────────────────────────────────────

/**
 * max_elements değerini [1, 100] aralığına sıkıştır.
 * Verilmezse varsayılan 40 döner.
 */
export function clampAnnotateMaxElements(value: number | undefined): number {
	if (value === undefined || !Number.isFinite(value)) {
		return 40;
	}

	return Math.min(100, Math.max(1, Math.floor(value)));
}

// ─── Static System.Drawing draw script ────────────────────────────────────────

/**
 * PNG dosyasına kırmızı numbered kutular çizen statik PowerShell betiği.
 *
 * CU_ARGS 3 değer çözümler: [inputPath, outputPath, rects] — rects,
 * {x, y, w, h, i} nesnelerinin dizisidir ve env kanalından JSON olarak gider;
 * script metnine asla enterpole edilmez. Bir hata olursa betik sentinel
 * yazmadan sonlanır ve güvenli koşucu (runPowerShellJson) tipli hata fırlatır;
 * çağıran taraf plain görüntüye geri düşer.
 */
export const ANNOTATE_DRAW_PS_SCRIPT = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'

Add-Type -AssemblyName System.Drawing

$cuArgs = @()
if ($env:CU_ARGS) {
    $parsed = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($env:CU_ARGS)) | ConvertFrom-Json
    $cuArgs = @($parsed)
}

if ($cuArgs.Count -lt 3) {
    throw 'CU_ARGS must decode to 3 values: [inputPath, outputPath, rects]'
}

$inputPath = [string]$cuArgs[0]
$outputPath = [string]$cuArgs[1]
$rects = @($cuArgs[2])

$bmp = [System.Drawing.Image]::FromFile($inputPath)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$pen = New-Object System.Drawing.Pen([System.Drawing.Color]::Red, 2)
$brush = [System.Drawing.Brushes]::Red
$bgBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(180, 0, 0, 0))
$font = New-Object System.Drawing.Font('Arial', 10, [System.Drawing.FontStyle]::Bold)

try {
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
} finally {
    $pen.Dispose()
    $bgBrush.Dispose()
    $font.Dispose()
    $g.Dispose()
}

$bmp.Save($outputPath, [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()

Write-Output '${PS_JSON_BEGIN}'
Write-Output (ConvertTo-Json @{ ok = $true } -Compress)
Write-Output '${PS_JSON_END}'
`;

// ─── Coordinate transform ─────────────────────────────────────────────────────

/**
 * Fiziksel piksel BoundingRectangle'ı API-image piksel ApiRect'e dönüştürür.
 *
 * M3.6: dönüşüm core/screenspace frame'i üzerinden — frame.scale
 * (görüntü pikseli / fiziksel masaüstü pikseli = apiScale / dpiScale), tek
 * doğrusal eşleme. v1'in elle `÷ dpiScale → × apiScale` zinciriyle özdeş
 * değerler; negatif kökenli ikincil monitörler frame.origin'den gelir,
 * özel durum yok.
 */
export function physicalRectToApiRect(
	rect: PhysicalRect,
	frame: Frame,
): ApiRect {
	const topLeft = desktopToImage({x: rect.X, y: rect.Y}, frame);
	const size = desktopSizeToImage({width: rect.Width, height: rect.Height}, frame);

	return {
		x: Math.round(topLeft.x),
		y: Math.round(topLeft.y),
		width: Math.max(1, Math.round(size.width)),
		height: Math.max(1, Math.round(size.height)),
	};
}

/**
 * ApiRect'in merkezini hesapla (API-image uzayı, integer).
 */
export function apiRectCenter(rect: ApiRect): [number, number] {
	return [
		Math.round(rect.x + (rect.width / 2)),
		Math.round(rect.y + (rect.height / 2)),
	];
}

// ─── Legend formatting ────────────────────────────────────────────────────────

/**
 * Tek bir legend satırı oluştur.
 * Format: "1. OK (Button) — click [140, 215]"
 */
export function formatLegendLine(entry: LegendEntry): string {
	return `${entry.index}. ${entry.name} (${entry.control_type}) — click [${entry.coordinate[0]}, ${entry.coordinate[1]}]`;
}

/**
 * Tüm legend satırlarını birleştir.
 */
export function buildLegend(entries: LegendEntry[]): string {
	if (entries.length === 0) {
		return 'No interactive elements found.';
	}

	return entries.map((e) => formatLegendLine(e)).join('\n');
}
