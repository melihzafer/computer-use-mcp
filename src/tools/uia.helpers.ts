/**
 * Pure helpers for the list_ui_elements tool (UIA / UIAutomation) and the
 * shared static UIA script used by list_ui_elements / desktop_state /
 * wait_for / annotated_screenshot.
 *
 * This file MUST NOT import @nut-tree-fork/nut-js or run any PowerShell so
 * it stays fully unit-testable without native modules or a display. The
 * static script below is executed through the safe runner
 * (src/platform/win/ps.ts), which only uses node:child_process.
 *
 * Hard-won PowerShell invariants baked into UIA_PS_SCRIPT:
 *   - CacheRequest.TreeScope must be Subtree; Descendants/Children poison
 *     subsequent `.Current` reads.
 *   - `$null = $cr.Activate()` / `$null = $cr.Pop()` so the return value
 *     does not leak into the pipeline.
 *   - ControlType is a sealed class with static fields, NOT an enum:
 *     names resolve via GetField(name, Public|Static|IgnoreCase); an
 *     unresolved name is skipped. [Enum]::Parse fails.
 *   - OrCondition requires >= 2 conditions; a single control type must be
 *     passed as the bare PropertyCondition.
 *   - Control types are filtered by FindAll BEFORE the cap is applied, and
 *     the payload always carries the target window's Hwnd.
 *   - Dynamic values travel as base64(UTF-8 JSON) in the CU_ARGS env var,
 *     never interpolated into the script text — U+2019 and friends cannot
 *     break out of a string literal.
 */
import {PS_JSON_BEGIN, PS_JSON_END} from '../platform/win/ps.js';
import {desktopToImage, type Frame} from '../core/screenspace.js';
import type {SidecarUiaElement} from '../platform/win/sidecarClient.js';

// ─── Types ────────────────────────────────────────────────────────────────────

/** Raw rectangle as returned by UIAutomation BoundingRectangle (physical pixels). */
export type PhysicalRect = {
	X: number;
	Y: number;
	Width: number;
	Height: number;
};

/**
 * One element row emitted by the PowerShell script, before conversion.
 * Sidecar-mapped rows (M5a) use the same shape and additionally carry the
 * element's `RuntimeId` so identity survives the mapping.
 */
export type RawUiaElement = {
	Name?: string | null | undefined;
	ControlType?: string | null | undefined;
	LocalizedControlType?: string | null | undefined;
	BoundingRectangle?: PhysicalRect | null | undefined;
	IsEnabled?: boolean | null | undefined;
	AutomationId?: string | null | undefined;
	/** UIA RuntimeId (the sidecar's non-empty int[]) — never set by M1 script rows. */
	RuntimeId?: number[] | undefined;
};

/**
 * Metadata block emitted alongside the element array by the PS script.
 * `Hwnd` is the target window's native handle (0 when unknown) and `Error`
 * is set when the script reported a soft failure (no window, etc.).
 */
export type UiaScriptOutput = {
	Elements: RawUiaElement[];
	WindowTitle?: string | null;
	ScreenPhysicalWidth: number;
	ScreenPhysicalHeight: number;
	Hwnd: number;
	Error?: string;
};

/** Early-exit "query" shape emitted by the PS script when a query is given. */
export type UiaFoundOutput = {
	Found: boolean;
	MatchName: string | null;
	Hwnd: number;
	Error?: string;
};

/** Fully processed element ready to be returned to the model. */
export type ProcessedElement = {
	name: string;
	control_type: string;
	coordinate: [number, number];
	enabled: boolean;
	automation_id?: string;
};

// ─── Canonical control type lists ─────────────────────────────────────────────

/**
 * Canonical interactive control types — the single source of truth for
 * desktop_state, annotated_screenshot and wait_for's element_exists.
 * Text-only types (text, tree) are deliberately excluded: they are not
 * clickable.
 */
export const INTERACTIVE_CONTROL_TYPES = [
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
	'custom',
] as const;

/**
 * Default control types for list_ui_elements when the caller passes none.
 * Superset of INTERACTIVE_CONTROL_TYPES plus readable text containers.
 */
export const DEFAULT_CONTROL_TYPES = [
	...INTERACTIVE_CONTROL_TYPES,
	'text',
	'tree',
] as const;

// ─── Static UIA script ────────────────────────────────────────────────────────

/**
 * The ONE static UIA script shared by every tool (WS1.2).
 *
 * CU_ARGS decodes to 5 values: [mode, titleFilter, cap, controlTypes, query].
 *   - mode 'title' + non-empty titleFilter: inspect the first top-level window
 *     whose name contains the filter (case-insensitive). Otherwise: the
 *     foreground window.
 *   - query '': full enumeration shape (Elements + metadata, capped).
 *   - query non-empty: early-exit shape ({Found, MatchName, Hwnd}) — the
 *     first cached element name containing the query wins.
 *   - controlTypes: names resolved via ControlType static fields; FindAll
 *     filters by them BEFORE the cap is applied.
 *
 * Both output shapes are framed with the PS_JSON_BEGIN/PS_JSON_END sentinels
 * (compile-time constants — the script stays fully static).
 */
export const UIA_PS_SCRIPT = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'

Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Windows.Forms

Add-Type @'
using System;
using System.Runtime.InteropServices;
public class CuNativeWin {
    [DllImport("user32.dll")]
    public static extern IntPtr GetForegroundWindow();
}
'@

$cuArgs = @()
if ($env:CU_ARGS) {
    $parsed = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($env:CU_ARGS)) | ConvertFrom-Json
    $cuArgs = @($parsed)
}

$query = ''
$cuOutput = $null

try {
    if ($cuArgs.Count -lt 5) {
        throw 'CU_ARGS must decode to 5 values: [mode, titleFilter, cap, controlTypes, query]'
    }

    $mode = [string]$cuArgs[0]
    $titleFilter = [string]$cuArgs[1]
    $cap = [int]$cuArgs[2]
    $controlTypes = @($cuArgs[3])
    $query = [string]$cuArgs[4]
    $windowHwnd = [long]0
    $windowTitle = $null
    $targetWindow = $null

    if ($cap -lt 1) { $cap = 1 }

    if ($mode -eq 'title' -and $titleFilter -ne '') {
        $root = [System.Windows.Automation.AutomationElement]::RootElement
        $topLevel = $root.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)
        $needle = $titleFilter.ToLowerInvariant()
        foreach ($w in $topLevel) {
            $wName = $w.Current.Name
            if ($wName -and $wName.ToLowerInvariant().Contains($needle)) {
                $targetWindow = $w
                break
            }
        }
        if ($null -eq $targetWindow) {
            $cuOutput = @{
                Elements = @()
                WindowTitle = $null
                ScreenPhysicalWidth = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds.Width
                ScreenPhysicalHeight = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds.Height
                Hwnd = [long]0
                Error = 'No window found matching title: ' + $titleFilter
            }
        } else {
            $windowTitle = $targetWindow.Current.Name
            try { $windowHwnd = [long]$targetWindow.Current.NativeWindowHandle } catch { $windowHwnd = [long]0 }
        }
    } else {
        $hwnd = [CuNativeWin]::GetForegroundWindow()
        if ($hwnd -eq [IntPtr]::Zero) {
            $cuOutput = @{
                Elements = @()
                WindowTitle = $null
                ScreenPhysicalWidth = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds.Width
                ScreenPhysicalHeight = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds.Height
                Hwnd = [long]0
                Error = 'GetForegroundWindow returned null; no foreground window detected.'
            }
        } else {
            $windowHwnd = [long]$hwnd
            $targetWindow = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
            $windowTitle = $targetWindow.Current.Name
        }
    }

    if ($null -eq $cuOutput) {
        # ControlType is a sealed class with static fields, not an enum:
        # resolve names via reflection (case-insensitive); unknown -> skip.
        $typeConditions = @()
        $ctFlags = [System.Reflection.BindingFlags]::Public -bor [System.Reflection.BindingFlags]::Static -bor [System.Reflection.BindingFlags]::IgnoreCase
        foreach ($t in $controlTypes) {
            $typeName = ([string]$t).Trim()
            if ($typeName -eq '') { continue }
            $field = [System.Windows.Automation.ControlType].GetField($typeName, $ctFlags)
            if ($null -eq $field) { continue }
            $typeConditions += New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, $field.GetValue($null))
        }

        # OrCondition needs >= 2 conditions; a single type is the bare PropertyCondition.
        $findAllCondition = [System.Windows.Automation.Condition]::TrueCondition
        if ($typeConditions.Count -eq 1) {
            $findAllCondition = $typeConditions[0]
        } elseif ($typeConditions.Count -gt 1) {
            $findAllCondition = New-Object System.Windows.Automation.OrCondition($typeConditions)
        }

        $cacheRequest = New-Object System.Windows.Automation.CacheRequest
        $cacheRequest.Add([System.Windows.Automation.AutomationElement]::NameProperty)
        $cacheRequest.Add([System.Windows.Automation.AutomationElement]::ControlTypeProperty)
        $cacheRequest.Add([System.Windows.Automation.AutomationElement]::LocalizedControlTypeProperty)
        $cacheRequest.Add([System.Windows.Automation.AutomationElement]::BoundingRectangleProperty)
        $cacheRequest.Add([System.Windows.Automation.AutomationElement]::IsEnabledProperty)
        $cacheRequest.Add([System.Windows.Automation.AutomationElement]::AutomationIdProperty)
        $cacheRequest.TreeScope = [System.Windows.Automation.TreeScope]::Subtree
        $cacheRequest.TreeFilter = [System.Windows.Automation.Condition]::TrueCondition

        $null = $cacheRequest.Activate()
        try {
            $matched = $targetWindow.FindAll([System.Windows.Automation.TreeScope]::Descendants, $findAllCondition)
        } finally {
            $null = $cacheRequest.Pop()
        }

        if ($query -ne '') {
            $needle = $query.ToLowerInvariant()
            $found = $false
            $matchName = $null
            foreach ($el in $matched) {
                try {
                    $cached = $el.Cached
                    $elName = $cached.Name
                    if ($elName -and $elName.ToLowerInvariant().Contains($needle)) {
                        $found = $true
                        $matchName = $elName
                        break
                    }
                } catch { }
            }
            $cuOutput = @{ Found = $found; MatchName = $matchName; Hwnd = $windowHwnd }
        } else {
            $elements = @()
            foreach ($el in $matched) {
                if ($elements.Count -ge $cap) { break }
                try {
                    $cached = $el.Cached
                    $rect = $cached.BoundingRectangle
                    $elements += @{
                        Name = $cached.Name
                        ControlType = $cached.ControlType.ProgrammaticName
                        LocalizedControlType = $cached.LocalizedControlType
                        BoundingRectangle = @{
                            X = [int]$rect.X
                            Y = [int]$rect.Y
                            Width = [int]$rect.Width
                            Height = [int]$rect.Height
                        }
                        IsEnabled = $cached.IsEnabled
                        AutomationId = $cached.AutomationId
                    }
                } catch { }
            }
            $primaryScreen = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
            $cuOutput = @{
                Elements = $elements
                WindowTitle = $windowTitle
                ScreenPhysicalWidth = $primaryScreen.Width
                ScreenPhysicalHeight = $primaryScreen.Height
                Hwnd = $windowHwnd
            }
        }
    }
} catch {
    if ($query -ne '') {
        $cuOutput = @{ Found = $false; MatchName = $null; Error = $_.Exception.Message }
    } else {
        $cuOutput = @{
            Elements = @()
            WindowTitle = $null
            ScreenPhysicalWidth = 1920
            ScreenPhysicalHeight = 1080
            Hwnd = [long]0
            Error = $_.Exception.Message
        }
    }
}

Write-Output '${PS_JSON_BEGIN}'
Write-Output (ConvertTo-Json $cuOutput -Depth 6 -Compress)
Write-Output '${PS_JSON_END}'
`;

// ─── CU_ARGS builder ──────────────────────────────────────────────────────────

/** Which window the script should inspect. */
export type UiaScriptMode = 'title' | 'foreground';

export type UiaScriptArgsInput = {
	mode: UiaScriptMode;
	/** Case-insensitive substring; only used when mode is 'title'. */
	titleFilter?: string | undefined;
	/** Max elements for the enumeration shape (clamped to >= 1). */
	cap?: number | undefined;
	/** Control type names; empty array means "all control types". */
	controlTypes?: readonly string[] | undefined;
	/** Non-empty switches the script to the early-exit Found/MatchName shape. */
	query?: string | undefined;
};

/**
 * Clamp the element cap into the [1, 5000] range the script accepts.
 * Invalid values fall back to 1 (the script clamps < 1 too — belt and braces).
 */
export function clampUiaCap(value: number | undefined): number {
	if (value === undefined || !Number.isFinite(value)) {
		return 1;
	}

	return Math.min(5000, Math.max(1, Math.floor(value)));
}

/**
 * Build the CU_ARGS array for UIA_PS_SCRIPT. Dynamic values travel through
 * the env channel as JSON — the script text itself stays byte-identical for
 * every call, so hostile strings (U+2019 quotes, backticks) cannot break
 * out of a PowerShell literal.
 */
export function buildUiaScriptArgs(input: UiaScriptArgsInput): unknown[] {
	const mode: UiaScriptMode = input.mode === 'title' ? 'title' : 'foreground';
	const titleFilter = mode === 'title' ? (input.titleFilter ?? '') : '';
	const controlTypes = input.controlTypes === undefined
		? []
		: input.controlTypes.filter((t) => typeof t === 'string' && t.trim() !== '');

	return [
		mode,
		titleFilter,
		clampUiaCap(input.cap),
		controlTypes,
		input.query ?? '',
	];
}

// ─── Coordinate conversion ────────────────────────────────────────────────────

/**
 * Convert a UIAutomation BoundingRectangle (physical screen pixels) to a
 * coordinate pair in API-image space (the same space the `computer` tool uses).
 *
 * Two forms (M3.6):
 *
 * - FRAME FORM (canonical): `physicalCenterToApiCoordinate(rect, frame)` with
 *   a core/screenspace Frame over the physical desktop grid
 *   (tools/screenspace.helpers.ts → physicalScreenshotFrame). The linear map
 *   `origin + center / frame.scale` with frame.scale = apiScale / dpiScale is
 *   EXACTLY the v1 `center / dpiScale × apiScale` pipeline — one authoritative
 *   conversion, no per-file arithmetic. Every production consumer (uia.ts,
 *   annotate.ts, macros.ts, state.ts) passes a frame. Negative-origin
 *   displays (a secondary left of / above the primary) need no special case:
 *   the frame origin handles them.
 * - SCALE FORM (legacy v1-parity reference): `physicalCenterToApiCoordinate(rect,
 *   dpiScale, apiScale)`. No production caller since the state.ts migration;
 *   kept because its tests pin the exact v1 formula the frame form must keep
 *   reproducing.
 *
 * Assumptions / limitations (unchanged from v1):
 *   - dpiScale is derived from (primaryScreenPhysicalWidth / logicalWidth) —
 *     see deriveDpiScale in tools/screenspace.helpers.ts. Correct for the
 *     primary monitor at 100 % or a uniform DPI setting; on mixed-DPI
 *     multi-monitor setups an element on a differently-scaled secondary is
 *     approximated.
 *   - The model is advised to verify with a screenshot + crosshair on first use.
 */
export function physicalCenterToApiCoordinate(rect: PhysicalRect, frame: Frame): [number, number];
export function physicalCenterToApiCoordinate(rect: PhysicalRect, dpiScale: number, apiScale: number): [number, number];
export function physicalCenterToApiCoordinate(
	rect: PhysicalRect,
	frameOrDpiScale: Frame | number,
	legacyApiScale?: number,
): [number, number] {
	// Fiziksel merkez piksel hesabı
	const physCenterX = rect.X + (rect.Width / 2);
	const physCenterY = rect.Y + (rect.Height / 2);

	if (typeof frameOrDpiScale === 'number') {
		// Legacy ölçek formu (state.ts yolu): v1 formülü birebir.
		const apiScale = legacyApiScale ?? 1;
		return [
			Math.round((physCenterX / frameOrDpiScale) * apiScale),
			Math.round((physCenterY / frameOrDpiScale) * apiScale),
		];
	}

	// Frame formu: tek doğrusal eşleme — core/screenspace.
	const image = desktopToImage({x: physCenterX, y: physCenterY}, frameOrDpiScale);
	return [Math.round(image.x), Math.round(image.y)];
}

// ─── JSON parsing / coercion ──────────────────────────────────────────────────

const FALLBACK_SCREEN_WIDTH = 1920;
const FALLBACK_SCREEN_HEIGHT = 1080;

/**
 * Normalize any parsed UIA script payload (both shapes come back as plain
 * objects) into a default-safe UiaScriptOutput. Never throws.
 */
function normalizeUiaScriptOutput(value: unknown): UiaScriptOutput {
	const fallback: UiaScriptOutput = {
		Elements: [],
		WindowTitle: null,
		ScreenPhysicalWidth: FALLBACK_SCREEN_WIDTH,
		ScreenPhysicalHeight: FALLBACK_SCREEN_HEIGHT,
		Hwnd: 0,
	};

	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		return fallback;
	}

	const obj = value as Record<string, unknown>;

	const elements: RawUiaElement[] = [];
	if (Array.isArray(obj.Elements)) {
		for (const el of obj.Elements) {
			if (typeof el === 'object' && el !== null && !Array.isArray(el)) {
				elements.push(el as RawUiaElement);
			}
		}
	}

	const output: UiaScriptOutput = {
		Elements: elements,
		WindowTitle: typeof obj.WindowTitle === 'string' ? obj.WindowTitle : null,
		ScreenPhysicalWidth: typeof obj.ScreenPhysicalWidth === 'number' ? obj.ScreenPhysicalWidth : fallback.ScreenPhysicalWidth,
		ScreenPhysicalHeight: typeof obj.ScreenPhysicalHeight === 'number' ? obj.ScreenPhysicalHeight : fallback.ScreenPhysicalHeight,
		Hwnd: typeof obj.Hwnd === 'number' ? obj.Hwnd : 0,
	};

	if (typeof obj.Error === 'string' && obj.Error !== '') {
		output.Error = obj.Error;
	}

	return output;
}

/**
 * Coerce the payload returned by runPowerShellJson(UIA_PS_SCRIPT, ...) into a
 * default-safe UiaScriptOutput. Never throws: a malformed payload degrades to
 * the empty fallback instead of crashing the tool.
 */
export function coerceUiaOutput(value: unknown): UiaScriptOutput {
	return normalizeUiaScriptOutput(value);
}

/**
 * Coerce the early-exit Found/MatchName payload into a default-safe
 * UiaFoundOutput. Never throws.
 */
export function coerceUiaFoundOutput(value: unknown): UiaFoundOutput {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		return {Found: false, MatchName: null, Hwnd: 0};
	}

	const obj = value as Record<string, unknown>;
	const result: UiaFoundOutput = {
		Found: obj.Found === true,
		MatchName: typeof obj.MatchName === 'string' ? obj.MatchName : null,
		Hwnd: typeof obj.Hwnd === 'number' ? obj.Hwnd : 0,
	};

	if (typeof obj.Error === 'string' && obj.Error !== '') {
		result.Error = obj.Error;
	}

	return result;
}

/**
 * Tolerantly parse the JSON emitted by the PowerShell UIA script (raw stdout
 * form, including the sentinel frame). Returns a default-safe object on any
 * parse or shape error so the caller never has to handle exceptions.
 * Carries the script's Error and Hwnd fields through.
 */
export function parseUiaJson(raw: string): UiaScriptOutput {
	if (!raw || typeof raw !== 'string') {
		return normalizeUiaScriptOutput(null);
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(raw.trim());
	} catch {
		return normalizeUiaScriptOutput(null);
	}

	return normalizeUiaScriptOutput(parsed);
}

// ─── Filtering ────────────────────────────────────────────────────────────────

/**
 * Decide whether a raw element's ControlType string matches the requested list.
 * Comparison is case-insensitive; the filter list may use spaces or not.
 * The ControlType from UIA may look like "ControlType.Button" or just "Button".
 */
function matchesControlType(rawType: string | null | undefined, filter: readonly string[]): boolean {
	if (!rawType) {
		return false;
	}

	// UIAutomation kullanıcı alanından gelen tam adı normalize et
	const normalized = rawType
		.replace(/^ControlType\./i, '')
		.replace(/\s+/g, '')
		.toLowerCase();

	return filter.some((f) => f.replace(/\s+/g, '').toLowerCase() === normalized);
}

/**
 * Return whether a BoundingRectangle is usable (non-zero, on-screen).
 * We allow rectangles that start slightly off-screen (e.g. partial clip) but
 * reject ones whose top-left is so far off that they are clearly phantom elements.
 */
function isRectVisible(rect: PhysicalRect | null | undefined): boolean {
	if (!rect) {
		return false;
	}

	if (rect.Width <= 0 || rect.Height <= 0) {
		return false;
	}

	// Çok uzak ekran dışı elemanları filtrele (-32768 sistem tarafından kullanılır)
	if (rect.X < -10000 || rect.Y < -10000) {
		return false;
	}

	return true;
}

export type FilterOptions = {
	controlTypes?: readonly string[] | undefined;
	maxElements?: number | undefined;
};

/**
 * Filter, deduplicate-by-position, and cap a list of raw UIA elements.
 * Elements are rejected if:
 *   - Their BoundingRectangle is zero-size or off-screen.
 *   - They have neither a Name nor an AutomationId (invisible to the model).
 *   - Their ControlType is not in the requested set.
 * The control-type filter is applied BEFORE the cap: results are capped at
 * min(maxElements, 500) matching elements, not raw tree positions.
 */
export function filterElements(elements: RawUiaElement[], options: FilterOptions): RawUiaElement[] {
	const {controlTypes, maxElements = 200} = options;
	const cap = Math.min(maxElements, 500);
	const filter = controlTypes && controlTypes.length > 0
		? controlTypes
		: DEFAULT_CONTROL_TYPES;

	const result: RawUiaElement[] = [];
	for (const el of elements) {
		if (result.length >= cap) {
			break;
		}

		if (!isRectVisible(el.BoundingRectangle)) {
			continue;
		}

		const name = (el.Name ?? '').trim();
		const automationId = (el.AutomationId ?? '').trim();
		if (!name && !automationId) {
			continue;
		}

		const rawType = el.ControlType ?? el.LocalizedControlType;
		if (!matchesControlType(rawType, filter)) {
			continue;
		}

		result.push(el);
	}

	return result;
}

// ─── Element transformation ────────────────────────────────────────────────────

/**
 * Shared processing tail: name/control_type/enabled/automation_id.
 * Pure data shaping — no coordinate math (M3.6 extracted so the frame form
 * and the legacy scale form stay in lockstep).
 */
function processElementCore(el: RawUiaElement, coordinate: [number, number]): ProcessedElement {
	// ControlType'ı temiz bir etiket haline getir (ör. "ControlType.Button" → "Button")
	const rawType = el.ControlType ?? el.LocalizedControlType ?? 'Unknown';
	const control_type = rawType.replace(/^ControlType\./i, '');

	// Name boşsa AutomationId'yi isim olarak kullan
	const resolvedName = ((el.Name ?? '').trim() || (el.AutomationId ?? '').trim());

	const processed: ProcessedElement = {
		name: resolvedName,
		control_type,
		coordinate,
		enabled: el.IsEnabled !== false,
	};

	if (el.AutomationId?.trim()) {
		processed.automation_id = el.AutomationId.trim();
	}

	return processed;
}

/**
 * Convert a filtered RawUiaElement into the final ProcessedElement shape,
 * applying coordinate conversion.
 *
 * Two forms (M3.6): the FRAME form (canonical — uia.ts and state.ts pass a
 * physicalScreenshotFrame) and the legacy SCALE form, a v1-parity reference
 * with no production caller since the state.ts migration; its tests pin the
 * exact v1 formula the frame form must keep reproducing. Both produce
 * identical values; see {@link physicalCenterToApiCoordinate}.
 */
export function toProcessedElement(el: RawUiaElement, frame: Frame): ProcessedElement;
export function toProcessedElement(el: RawUiaElement, dpiScale: number, apiScale: number): ProcessedElement;
export function toProcessedElement(
	el: RawUiaElement,
	frameOrDpiScale: Frame | number,
	legacyApiScale?: number,
): ProcessedElement {
	const rect = el.BoundingRectangle!;
	const coordinate = typeof frameOrDpiScale === 'number'
		? physicalCenterToApiCoordinate(rect, frameOrDpiScale, legacyApiScale ?? 1)
		: physicalCenterToApiCoordinate(rect, frameOrDpiScale);
	return processElementCore(el, coordinate);
}

// ─── Sidecar mapping (M5a) ─────────────────────────────────────────────────────

/**
 * Map one validated sidecar UIA element (platform/win/sidecarClient) onto
 * the M1 script's element row ({@link RawUiaElement}), so the shared
 * filter/convert/frame tail runs byte-identically on both backends. The
 * sidecar client already normalizes UIA's routine nulls to ''; whatever
 * prefix form the sidecar's controlType carries ('ControlType.Button' or
 * 'Button') survives, because every consumer strips the prefix itself.
 * The element's `runtimeId` — the non-empty int[] the real C# sidecar
 * emits — is carried over (copied, never aliased) so the row keeps the
 * element's identity for act-method addressing; M1 script rows simply
 * never set the field.
 */
export function sidecarElementToRaw(element: SidecarUiaElement): RawUiaElement {
	return {
		Name: element.name,
		ControlType: element.controlType,
		LocalizedControlType: element.localizedControlType,
		// bounds:null (empty/off-screen/unreadable rect) -> null: isRectVisible drops the row.
		BoundingRectangle: element.bounds === null
			? null
			: {
				X: element.bounds.x,
				Y: element.bounds.y,
				Width: element.bounds.width,
				Height: element.bounds.height,
			},
		IsEnabled: element.enabled,
		AutomationId: element.automationId,
		// Kimlik aynen taşınır: kopya dizi, kaynak sonradan değişse bile satır kararlı.
		// runtimeId:null -> alan hiç set edilmez (M1 script satırlarıyla aynı).
		...(element.runtimeId === null ? {} : {RuntimeId: [...element.runtimeId]}),
	};
}

/** Map every validated sidecar element onto the M1 row shape, preserving order. */
export function sidecarElementsToRaw(elements: readonly SidecarUiaElement[]): RawUiaElement[] {
	return elements.map((element) => sidecarElementToRaw(element));
}
