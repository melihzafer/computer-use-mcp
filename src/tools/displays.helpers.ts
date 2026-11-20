/**
 * Pure helpers for the displays tool.
 * MUST NOT import @nut-tree-fork/nut-js — unit-testable without native modules.
 * The safe PowerShell runner (src/platform/win/ps.ts) only uses
 * node:child_process, so importing it here keeps this file native-free.
 */
import {PS_JSON_BEGIN, PS_JSON_END, runPowerShellJson} from '../platform/win/ps.js';

export type DisplayInfo = {
	id: number;
	name: string;
	x: number;
	y: number;
	width: number;
	height: number;
	primary: boolean;
	is_primary: boolean;
	/**
	 * Per-monitor DPI scale reported by Windows (physical = logical × scale).
	 * 1 at 100 % scaling; falls back to 1 when the OS did not report one.
	 */
	scale: number;
};

type RawScreen = {
	DeviceName?: string;
	X?: number;
	Y?: number;
	Width?: number;
	Height?: number;
	Primary?: boolean;
	Scale?: number;
};

/**
 * Normalize an already-parsed PowerShell AllScreens payload into DisplayInfo[].
 * Tolerant: skips entries with missing/invalid fields, never throws.
 * Coordinate system: AllScreens.Bounds uses physical pixels (the script is
 * Per-Monitor-V2 aware), so x/y/width/height are physical pixels.
 */
function normalizeDisplays(parsed: unknown): DisplayInfo[] {
	// PowerShell ConvertTo-Json returns a single object when there's only 1 screen
	const arr: unknown[] = Array.isArray(parsed) ? parsed : [parsed];

	const result: DisplayInfo[] = [];
	for (const [index, item] of arr.entries()) {
		if (typeof item !== 'object' || item === null) {
			continue;
		}

		const s = item as RawScreen;
		const x = typeof s.X === 'number' ? s.X : 0;
		const y = typeof s.Y === 'number' ? s.Y : 0;
		const width = typeof s.Width === 'number' ? s.Width : 0;
		const height = typeof s.Height === 'number' ? s.Height : 0;

		if (width <= 0 || height <= 0) {
			continue;
		}

		const primary = s.Primary === true;
		const scale = typeof s.Scale === 'number' && Number.isFinite(s.Scale) && s.Scale > 0 ? s.Scale : 1;
		result.push({
			id: index,
			name: typeof s.DeviceName === 'string' ? s.DeviceName : `Display ${index}`,
			x,
			y,
			width,
			height,
			primary,
			is_primary: primary,
			scale,
		});
	}

	return result;
}

/**
 * Parse the JSON produced by PowerShell AllScreens into DisplayInfo[].
 * Tolerant: skips entries with missing/invalid fields, never throws.
 * Coordinate system: AllScreens.Bounds uses physical pixels.
 */
export function parseDisplaysJson(raw: string): DisplayInfo[] {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw.trim());
	} catch {
		return [];
	}

	return normalizeDisplays(parsed);
}

/**
 * Static, Per-Monitor-V2-aware display enumeration script (WS1.4).
 *
 * Contract (src/platform/win/ps.ts): the script is fully STATIC — no dynamic
 * value is ever interpolated into it — and it frames its result with the
 * PS_JSON_BEGIN / PS_JSON_END sentinels (injected as compile-time constants). Statements are separated by real
 * newlines (the runner passes them via -EncodedCommand), so `foreach` blocks
 * stay intact; the old one-liner `powershell -Command "<joined>"` invocation
 * broke them.
 *
 * DPI awareness: the process opts into Per-Monitor-V2 before touching
 * Screen.AllScreens so bounds are reported in PHYSICAL pixels (falling back
 * to per-monitor v1, then the legacy SetProcessDPIAware on old Windows).
 * Each monitor's effective DPI is read via GetDpiForMonitor and emitted as
 * `Scale` (dpi / 96) so the JS side can convert physical ↔ logical.
 *
 * The PS_JSON_BEGIN / PS_JSON_END sentinel injection sites stay visible in
 * the script text as escaped `${...}` tokens in an inert comment, which lets
 * the unit test enforce they are the ONLY `${...}` tokens — i.e. that no
 * runtime value is ever interpolated into this script.
 */
export const DISPLAYS_PS_SCRIPT = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

[StructLayout(LayoutKind.Sequential)]
public struct CuPoint {
    public int X;
    public int Y;
}

public static class CuDpi {
    [DllImport("user32.dll")]
    public static extern bool SetProcessDPIAware();

    [DllImport("user32.dll")]
    public static extern bool SetProcessDpiAwarenessContext(IntPtr value);

    [DllImport("shcore.dll")]
    public static extern int SetProcessDpiAwareness(int value);

    [DllImport("user32.dll")]
    public static extern IntPtr MonitorFromPoint(CuPoint pt, uint flags);

    [DllImport("shcore.dll")]
    public static extern int GetDpiForMonitor(IntPtr hMonitor, int dpiType, out uint dpiX, out uint dpiY);
}
'@
# Per-Monitor-V2 first; fall back to per-monitor v1, then legacy awareness.
# Failures are non-fatal: on very old Windows the bounds come back logical
# and the JS side still works with scale=1.
$dpiAwareSet = $false
try {
    $dpiAwareSet = [CuDpi]::SetProcessDpiAwarenessContext([IntPtr]::new(-4))
} catch {
    $dpiAwareSet = $false
}
if (-not $dpiAwareSet) {
    try {
        [void][CuDpi]::SetProcessDpiAwareness(2)
        $dpiAwareSet = $true
    } catch {
        $dpiAwareSet = $false
    }
}
if (-not $dpiAwareSet) {
    try {
        [void][CuDpi]::SetProcessDPIAware()
    } catch {
        # Best effort only; bounds may be DPI-virtualized on legacy systems.
    }
}
Add-Type -AssemblyName System.Windows.Forms
$screens = [System.Windows.Forms.Screen]::AllScreens
$arr = @()
# JSON result framed with the compile-time sentinel constants. The escaped
# spellings below are inert comment text documenting exactly which tokens
# get interpolated (the unit test enforces these are the only two):
#   \${PS_JSON_BEGIN} = '${PS_JSON_BEGIN}'
#   \${PS_JSON_END} = '${PS_JSON_END}'
foreach ($s in $screens) {
    $pt = New-Object CuPoint
    $pt.X = $s.Bounds.X + 1
    $pt.Y = $s.Bounds.Y + 1
    $mon = [CuDpi]::MonitorFromPoint($pt, 2)
    $scale = 1.0
    $dpiX = 0
    $dpiY = 0
    try {
        $hr = [CuDpi]::GetDpiForMonitor($mon, 0, [ref]$dpiX, [ref]$dpiY)
        if ($hr -eq 0 -and $dpiX -gt 0) {
            $scale = [math]::Round($dpiX / 96.0, 4)
        }
    } catch {
        # Pre-Win8.1: no per-monitor DPI API; scale stays 1.
    }
    $arr += [PSCustomObject]@{
        DeviceName = $s.DeviceName
        X = $s.Bounds.X
        Y = $s.Bounds.Y
        Width = $s.Bounds.Width
        Height = $s.Bounds.Height
        Primary = $s.Primary
        Scale = $scale
    }
}
Write-Output '${PS_JSON_BEGIN}'
Write-Output (ConvertTo-Json -InputObject $arr -Depth 4 -Compress)
Write-Output '${PS_JSON_END}'
`;

/**
 * Enumerate Windows displays via the PMv2-aware static script and the safe
 * PowerShell runner. Rejects (typed PowerShellError) when PowerShell fails;
 * callers decide whether to fall back or surface the error.
 */
export async function listWindowsDisplays(): Promise<DisplayInfo[]> {
	const parsed = await runPowerShellJson(DISPLAYS_PS_SCRIPT);
	return normalizeDisplays(parsed);
}

/**
 * Return the display at the given 0-based index, or throw an actionable error.
 */
export function pickDisplay(displays: DisplayInfo[], index: number): DisplayInfo {
	const found = displays.find((d) => d.id === index);
	if (!found) {
		const validIds = displays.map((d) => d.id).join(', ');
		throw new Error(`Display index ${index} is not valid. Valid ids: [${validIds}]. `
			+ 'Call list_displays to see all connected monitors.');
	}

	return found;
}
