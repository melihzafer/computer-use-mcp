/**
 * Pure helpers for the OCR tool.
 * Bu dosya @nut-tree-fork/nut-js import ETMEZ — unit testlerde native modül olmadan çalışır.
 */

import {clampRegion, getSizeToApiScale} from './computer.helpers.js';

export type OcrBox = {
	x: number;
	y: number;
	width: number;
	height: number;
};

export type OcrLineRaw = {
	text: string;
	x: number;
	y: number;
	width: number;
	height: number;
};

export type OcrResult = {
	text: string;
	lines: OcrLineRaw[];
};

/**
 * Map a region given in API-image coordinates to capture-pixel coordinates.
 * Returns the clamped capture-space region and the capture-space origin (x, y).
 *
 * captureToApi = getSizeToApiScale(capW, capH)
 * region coords are divided by captureToApi to go from API space → capture space.
 */
export function mapRegionApiToCapture(
	region: [number, number, number, number],
	captureToApi: number,
	capW: number,
	capH: number,
): [number, number, number, number] {
	// API-space → capture-space: divide by captureToApi (i.e. multiply by 1/captureToApi)
	const captureScale = 1 / captureToApi;
	const rawRegion: [number, number, number, number] = [
		Math.round(region[0] * captureScale),
		Math.round(region[1] * captureScale),
		Math.round(region[2] * captureScale),
		Math.round(region[3] * captureScale),
	];
	return clampRegion(rawRegion, capW, capH);
}

/**
 * Map a bounding box from cropped-capture-pixel space back to API-image space.
 *
 * originX, originY: the top-left of the crop region in capture-pixel space.
 * captureToApi: getSizeToApiScale(capW, capH) — scale from capture to API image.
 */
export function mapBoxCaptureToApi(
	box: OcrBox,
	originX: number,
	originY: number,
	captureToApi: number,
): OcrBox {
	return {
		x: Math.round((box.x + originX) * captureToApi),
		y: Math.round((box.y + originY) * captureToApi),
		width: Math.round(box.width * captureToApi),
		height: Math.round(box.height * captureToApi),
	};
}

/**
 * Compute the center [x, y] of a bounding box (API-image space).
 */
export function boxCenter(box: OcrBox): [number, number] {
	return [
		Math.round(box.x + (box.width / 2)),
		Math.round(box.y + (box.height / 2)),
	];
}

/**
 * Parse the JSON output produced by the PowerShell OCR script.
 * Tolerant: tries JSON.parse first, falls back to extracting a JSON block
 * from output that may contain PowerShell noise before/after.
 */
export function parseOcrJson(raw: string): OcrResult {
	const trimmed = raw.trim();

	// 1. Doğrudan parse
	try {
		return validateOcrResult(JSON.parse(trimmed) as unknown);
	} catch {
		// fall through
	}

	// 2. İlk { ... } bloğunu çıkar (PowerShell bazen öncesine mesaj yazar)
	const start = trimmed.indexOf('{');
	const end = trimmed.lastIndexOf('}');
	if (start !== -1 && end > start) {
		try {
			return validateOcrResult(JSON.parse(trimmed.slice(start, end + 1)) as unknown);
		} catch {
			// fall through
		}
	}

	throw new Error(`OCR script returned unparseable output. Raw (first 500 chars): ${trimmed.slice(0, 500)}`);
}

function validateOcrResult(value: unknown): OcrResult {
	if (typeof value !== 'object' || value === null) {
		throw new Error('Expected object');
	}

	const obj = value as Record<string, unknown>;

	if (typeof obj.text !== 'string') {
		throw new Error('Missing text field');
	}

	if (!Array.isArray(obj.lines)) {
		throw new Error('Missing lines array');
	}

	const lines: OcrLineRaw[] = (obj.lines as unknown[]).map((line, i) => {
		if (typeof line !== 'object' || line === null) {
			throw new Error(`Line ${i} is not an object`);
		}

		const l = line as Record<string, unknown>;
		return {
			text: typeof l.text === 'string' ? l.text : '',
			x: typeof l.x === 'number' ? l.x : 0,
			y: typeof l.y === 'number' ? l.y : 0,
			width: typeof l.width === 'number' ? l.width : 0,
			height: typeof l.height === 'number' ? l.height : 0,
		};
	});

	return {text: obj.text, lines};
}

/**
 * Build the PowerShell script string that runs Windows.Media.Ocr on imagePath.
 * languageTag: BCP-47 tag (e.g. 'en-US'), or undefined to use user profile languages.
 * Returns a PowerShell script that writes JSON to stdout.
 */
export function buildOcrScript(imagePath: string, languageTag: string | undefined): string {
	// Tırnak işaretleri için güvenli PowerShell string kaçışı
	const escapedPath = imagePath.replace(/'/g, '\'\'');
	const langLine = languageTag
		? `$langTag = '${languageTag.replace(/'/g, '\'\'')}'; `
		: '$langTag = $null; ';

	// C# ile WinRT async beklemek için yardımcı sınıf ekliyoruz.
	// Add-Type tek seferlik; PowerShell yeniden tanımlamayı yoksayar.
	return `
Add-Type -AssemblyName System.Runtime.WindowsRuntime

# WinRT IAsyncOperation beklemek için C# yardımcı metodu
$helperSource = @"
using System;
using System.Runtime.InteropServices.WindowsRuntime;
using System.Threading.Tasks;
using Windows.Foundation;
public static class WinRTHelper {
    public static T Await<T>(IAsyncOperation<T> op) {
        return Task.Run(() => op.AsTask()).GetAwaiter().GetResult();
    }
    public static void AwaitAction(IAsyncAction op) {
        Task.Run(() => op.AsTask()).GetAwaiter().GetResult();
    }
}
"@
try {
    Add-Type -TypeDefinition $helperSource -Language CSharp -IgnoreWarnings -ErrorAction Stop 2>$null
} catch {
    # Zaten tanımlıysa yoksay
}

[Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime] | Out-Null
[Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime] | Out-Null
[Windows.Globalization.Language, Windows.Foundation, ContentType = WindowsRuntime] | Out-Null
[Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType = WindowsRuntime] | Out-Null

${langLine}

# OCR motorunu oluştur
if ($langTag) {
    $lang = [Windows.Globalization.Language]::new($langTag)
    $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($lang)
    if (-not $engine) {
        # Dil bulunamadı; mevcut dilleri listele
        $available = [Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages
        $langList = ($available | ForEach-Object { $_.LanguageTag }) -join ', '
        Write-Host (ConvertTo-Json @{ error = "Language '$langTag' is not available for OCR. Available languages: $langList. Either install the language pack in Windows Settings or omit the language parameter to use the default."; available_languages = @($available | ForEach-Object { $_.LanguageTag }) } -Compress)
        exit 0
    }
} else {
    $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
    if (-not $engine) {
        Write-Host (ConvertTo-Json @{ error = "No OCR engine could be created from the user profile languages. Install a language pack in Windows Settings > Time & Language > Language, or specify a language tag explicitly."; available_languages = @() } -Compress)
        exit 0
    }
}

$langUsed = $engine.RecognizerLanguage.LanguageTag

# Dosyayı WinRT StorageFile olarak aç
$storageFile = [WinRTHelper]::Await([Windows.Storage.StorageFile]::GetFileFromPathAsync('${escapedPath}'))

# Görüntüyü SoftwareBitmap olarak oku
$stream = [WinRTHelper]::Await($storageFile.OpenReadAsync())
$decoder = [WinRTHelper]::Await([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream))
$softwareBitmap = [WinRTHelper]::Await($decoder.GetSoftwareBitmapAsync())

# OCR yap
$ocrResult = [WinRTHelper]::Await($engine.RecognizeAsync($softwareBitmap))

# Sonuçları topla
$allText = $ocrResult.Text
$lineObjects = @()

foreach ($line in $ocrResult.Lines) {
    $lineText = $line.Text
    # Satır bbox'ını kelimelerin union'ından hesapla
    $minX = [double]::MaxValue
    $minY = [double]::MaxValue
    $maxX = [double]::MinValue
    $maxY = [double]::MinValue
    foreach ($word in $line.Words) {
        $r = $word.BoundingRect
        if ($r.X -lt $minX) { $minX = $r.X }
        if ($r.Y -lt $minY) { $minY = $r.Y }
        if ($r.X + $r.Width -gt $maxX) { $maxX = $r.X + $r.Width }
        if ($r.Y + $r.Height -gt $maxY) { $maxY = $r.Y + $r.Height }
    }
    if ($minX -eq [double]::MaxValue) { $minX = 0; $minY = 0; $maxX = 0; $maxY = 0 }
    $lineObjects += @{
        text = $lineText
        x = [math]::Round($minX)
        y = [math]::Round($minY)
        width = [math]::Round($maxX - $minX)
        height = [math]::Round($maxY - $minY)
    }
}

$output = @{
    text = $allText
    lines = $lineObjects
    language_used = $langUsed
}

Write-Host (ConvertTo-Json $output -Compress -Depth 5)
`;
}

// Re-export getSizeToApiScale so ocr.ts can import from here too
export {getSizeToApiScale};
