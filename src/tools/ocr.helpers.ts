/**
 * Pure helpers for the OCR tool.
 * Bu dosya @nut-tree-fork/nut-js import ETMEZ — unit testlerde native modül olmadan çalışır.
 * The static OCR script is executed through the safe runner
 * (src/platform/win/ps.ts), which only uses node:child_process.
 */

import {clampRegion, getSizeToApiScale} from './computer.helpers.js';
import {PS_JSON_BEGIN, PS_JSON_END} from '../platform/win/ps.js';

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
	/**
	 * Engine-reported line confidence in [0, 1]; absent (or null) when the
	 * engine reports none — the Windows engine never does, the deep chrome
	 * engine always does. `mapOcrLinesToApi` normalises absence to null.
	 */
	confidence?: number | null;
};

export type OcrResult = {
	text: string;
	lines: OcrLineRaw[];
};

/** Normalized outcome of a run of OCR_PS_SCRIPT (never throws). */
export type CoercedOcrResult = {
	/** True only for a successful recognition payload. */
	ok: boolean;
	text: string;
	lines: OcrLineRaw[];
	language_used: string | null;
	/** Non-empty when ok is false; empty string when ok. */
	error: string;
	/** Installed OCR language tags, present on engine-creation failures. */
	available_languages: string[];
};

// ─── Region / box mapping ─────────────────────────────────────────────────────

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

// ─── Shared output-line mapping (M5a) ─────────────────────────────────────────

/** One output line of the ocr tool: text + center coordinate + box, all in API-image space. */
export type OcrOutputLine = {
	text: string;
	coordinate: [number, number];
	box: [number, number, number, number];
	/** null when the engine reports no confidence (windows); the engine's value otherwise. */
	confidence?: number | null;
};

/** Result of {@link mapOcrLinesToApi}. */
export type MappedOcrLines = {
	lines: OcrOutputLine[];
	/** Total lines recognized, before the cap. */
	line_count: number;
	/** Present when the cap dropped lines. */
	note?: string | undefined;
};

/**
 * Map recognized OCR lines (pixels of the OCR input image — the cropped
 * capture) into API-image space, capping at `maxLines`. Shared by the M1
 * PowerShell pipeline, the M5a sidecar pipeline and the deep (chrome)
 * pipeline so all three produce exactly the same output rows: text, center
 * coordinate, box, confidence (null when the engine reports none).
 */
export function mapOcrLinesToApi(
	lines: readonly OcrLineRaw[],
	originX: number,
	originY: number,
	captureToApi: number,
	maxLines: number,
): MappedOcrLines {
	const mapped = lines.map((line) => {
		const apiBox = mapBoxCaptureToApi(
			{
				x: line.x, y: line.y, width: line.width, height: line.height,
			},
			originX,
			originY,
			captureToApi,
		);
		const center = boxCenter(apiBox);
		return {
			text: line.text,
			coordinate: center,
			box: [apiBox.x, apiBox.y, apiBox.width, apiBox.height] as [number, number, number, number],
			// Windows satırları güven bildirmez → null; deep satırları motor değeri.
			confidence: line.confidence ?? null,
		};
	});

	const lineCount = mapped.length;
	if (lineCount > maxLines) {
		return {
			lines: mapped.slice(0, maxLines),
			line_count: lineCount,
			note: `${lineCount} lines found; showing first ${maxLines}. Full text is in the 'text' field.`,
		};
	}

	return {lines: mapped, line_count: lineCount};
}

// ─── BCP-47 pre-validation ────────────────────────────────────────────────────

const BCP47_PRIMARY_RE = /^[A-Za-z]{2,8}$/;
const BCP47_SUBTAG_RE = /^[A-Za-z0-9]{1,8}$/;
const BCP47_MAX_LENGTH = 35;

/**
 * Well-formedness check for a BCP-47 language tag (e.g. 'en-US', 'tr-TR',
 * 'zh-Hans-CN', 'es-419'). Deliberately conservative: it must never reject a
 * tag Windows would accept, while catching malformed user input before a
 * PowerShell round-trip. Private-use-only tags ('x-…') are rejected — the OCR
 * engine never accepts them.
 */
export function isValidBcp47(tag: string | null | undefined): boolean {
	if (typeof tag !== 'string') {
		return false;
	}

	const trimmed = tag.trim();
	if (trimmed === '' || trimmed.length > BCP47_MAX_LENGTH) {
		return false;
	}

	const subtags = trimmed.split('-');
	if (subtags.length === 0) {
		return false;
	}

	if (!BCP47_PRIMARY_RE.test(subtags[0] ?? '')) {
		return false;
	}

	for (const subtag of subtags.slice(1)) {
		if (!BCP47_SUBTAG_RE.test(subtag)) {
			return false;
		}
	}

	return true;
}

// ─── Static OCR script ────────────────────────────────────────────────────────

/**
 * The static Windows.Media.Ocr script (WS1.2), validated by the probe phase.
 *
 * CU_ARGS decodes to 2 values: [imagePath, languageTag].
 *   - languageTag '': OcrEngine.TryCreateFromUserProfileLanguages.
 *   - languageTag set: TryCreateFromLanguage; when the tag is well-formed but
 *     not installed, the script frames an error JSON carrying the installed
 *     recognizer tags in available_languages.
 *
 * WinRT IAsyncOperation calls are awaited via the AsTask reflection helper
 * (System.WindowsRuntimeSystemExtensions). Pipeline: StorageFile →
 * OpenReadAsync → BitmapDecoder → GetSoftwareBitmapAsync → RecognizeAsync.
 * Output is sentinel-framed JSON; any failure yields a framed
 * { error } payload instead of a silent empty result.
 */
export const OCR_PS_SCRIPT = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'

Add-Type -AssemblyName System.Runtime.WindowsRuntime

[Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime] | Out-Null
[Windows.Storage.Streams.IRandomAccessStreamWithContentType, Windows.Storage.Streams, ContentType = WindowsRuntime] | Out-Null
[Windows.Globalization.Language, Windows.Globalization, ContentType = WindowsRuntime] | Out-Null
[Windows.Media.Ocr.OcrEngine, Windows.Media.Ocr, ContentType = WindowsRuntime] | Out-Null
[Windows.Media.Ocr.OcrResult, Windows.Media.Ocr, ContentType = WindowsRuntime] | Out-Null
[Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType = WindowsRuntime] | Out-Null
[Windows.Graphics.Imaging.SoftwareBitmap, Windows.Graphics.Imaging, ContentType = WindowsRuntime] | Out-Null

$cuArgs = @()
if ($env:CU_ARGS) {
    $parsed = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($env:CU_ARGS)) | ConvertFrom-Json
    $cuArgs = @($parsed)
}

# WinRT IAsyncOperation<T> -> Task<T> via the AsTask extension method (reflection).
$cuAsTaskOperation = @([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.IsGenericMethodDefinition -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1'
})[0]

function Invoke-CuAwait([object]$operation, [type]$resultType) {
    $asTask = $cuAsTaskOperation.MakeGenericMethod($resultType)
    $netTask = $asTask.Invoke($null, @($operation))
    $null = $netTask.Wait(-1)
    return $netTask.Result
}

$cuOutput = $null

try {
    if ($cuArgs.Count -lt 2) {
        throw 'CU_ARGS must decode to 2 values: [imagePath, languageTag]'
    }
    $imagePath = [string]$cuArgs[0]
    $languageTag = [string]$cuArgs[1]

    $engine = $null
    if ($languageTag -ne '') {
        $lang = [Windows.Globalization.Language]::new($languageTag)
        $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($lang)
        if ($null -eq $engine) {
            $available = @([Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages)
            $tags = @($available | ForEach-Object { $_.LanguageTag })
            $cuOutput = @{
                error = 'Language ' + $languageTag + ' is not available for OCR. Available languages: ' + ($tags -join ', ') + '. Either install the language pack in Windows Settings or omit the language parameter to use the default.'
                available_languages = $tags
            }
        }
    } else {
        $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
        if ($null -eq $engine) {
            $cuOutput = @{
                error = 'No OCR engine could be created from the user profile languages. Install a language pack in Windows Settings > Time & Language > Language, or specify a language tag explicitly.'
                available_languages = @()
            }
        }
    }

    if ($null -eq $cuOutput) {
        $langUsed = $engine.RecognizerLanguage.LanguageTag

        $storageFile = Invoke-CuAwait ([Windows.Storage.StorageFile]::GetFileFromPathAsync($imagePath)) ([Windows.Storage.StorageFile])
        $stream = Invoke-CuAwait ($storageFile.OpenReadAsync()) ([Windows.Storage.Streams.IRandomAccessStreamWithContentType])
        $decoder = Invoke-CuAwait ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
        $softwareBitmap = Invoke-CuAwait ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
        $ocrResult = Invoke-CuAwait ($engine.RecognizeAsync($softwareBitmap)) ([Windows.Media.Ocr.OcrResult])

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
                if (($r.X + $r.Width) -gt $maxX) { $maxX = $r.X + $r.Width }
                if (($r.Y + $r.Height) -gt $maxY) { $maxY = $r.Y + $r.Height }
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

        $cuOutput = @{
            text = $ocrResult.Text
            lines = $lineObjects
            language_used = $langUsed
        }
    }
} catch {
    $msg = $_.Exception.Message
    if ($_.Exception.InnerException) { $msg = $_.Exception.InnerException.Message + ' (' + $msg + ')' }
    $cuOutput = @{ error = 'OCR failed: ' + $msg }
}

Write-Output '${PS_JSON_BEGIN}'
Write-Output (ConvertTo-Json $cuOutput -Depth 6 -Compress)
Write-Output '${PS_JSON_END}'
`;

/**
 * Build the CU_ARGS array for OCR_PS_SCRIPT: [imagePath, languageTag].
 * The language tag is trimmed; empty string means "user profile languages".
 */
export function buildOcrScriptArgs(imagePath: string, languageTag: string | undefined): unknown[] {
	return [imagePath, (languageTag ?? '').trim()];
}

// ─── Payload coercion ────────────────────────────────────────────────────────

function coerceStringArray(value: unknown): string[] {
	if (!Array.isArray(value)) {
		return [];
	}

	return value.filter((item): item is string => typeof item === 'string');
}

/**
 * Coerce the payload returned by runPowerShellJson(OCR_PS_SCRIPT, ...) into a
 * default-safe CoercedOcrResult. Never throws: malformed payloads degrade to
 * ok:false with a descriptive error, so the tool can surface the failure
 * instead of silently returning an empty result.
 */
export function coerceOcrResult(value: unknown): CoercedOcrResult {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		return {
			ok: false,
			text: '',
			lines: [],
			language_used: null,
			error: 'OCR script returned an unexpected payload shape.',
			available_languages: [],
		};
	}

	const obj = value as Record<string, unknown>;

	// Hata şekli — motor oluşturulamadı veya betik catch bloğuna düştü
	if (typeof obj.error === 'string' && obj.error !== '') {
		return {
			ok: false,
			text: '',
			lines: [],
			language_used: null,
			error: obj.error,
			available_languages: coerceStringArray(obj.available_languages),
		};
	}

	// Başarı şekli — text + lines zorunlu
	if (typeof obj.text !== 'string' || !Array.isArray(obj.lines)) {
		return {
			ok: false,
			text: '',
			lines: [],
			language_used: null,
			error: 'OCR script returned no text/lines payload.',
			available_languages: [],
		};
	}

	const lines: OcrLineRaw[] = [];
	for (const line of obj.lines) {
		if (typeof line !== 'object' || line === null || Array.isArray(line)) {
			continue;
		}

		const l = line as Record<string, unknown>;
		lines.push({
			text: typeof l.text === 'string' ? l.text : '',
			x: typeof l.x === 'number' ? l.x : 0,
			y: typeof l.y === 'number' ? l.y : 0,
			width: typeof l.width === 'number' ? l.width : 0,
			height: typeof l.height === 'number' ? l.height : 0,
		});
	}

	return {
		ok: true,
		text: obj.text,
		lines,
		language_used: typeof obj.language_used === 'string' ? obj.language_used : null,
		error: '',
		available_languages: [],
	};
}

// ─── Raw stdout parsing (legacy tolerant form) ───────────────────────────────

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

// Re-export getSizeToApiScale so ocr.ts can import from here too
export {getSizeToApiScale};
