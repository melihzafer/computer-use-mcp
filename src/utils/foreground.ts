/**
 * Foreground-process identity for the per-app allowlist (M1 F1).
 *
 * The allowlist gate (guard.ts) needs the REAL executable of the focused
 * window so `exe:` and bare entries match a process identity instead of a
 * spoofable window title. On Windows that identity is resolved with a fully
 * STATIC PowerShell script run through the safe runner
 * (src/platform/win/ps.ts): GetForegroundWindow → GetWindowThreadProcessId
 * (P/Invoke) → Get-Process → {exe, path}. The script takes no dynamic values,
 * so nothing is ever interpolated into the script text; the result arrives
 * sentinel-framed as JSON.
 *
 * Failure contract: this module NEVER throws and NEVER blocks the caller —
 * on non-win32, on any runner/script failure or on an unusable payload it
 * resolves `undefined`, and the guard fails closed for `exe:` entries.
 */
import {
	PS_JSON_BEGIN,
	PS_JSON_END,
	runPowerShellJson,
} from '../platform/win/ps.js';

/**
 * STATIC foreground-process script (see file header). The only ${...} tokens
 * are the compile-time sentinel constants; every dynamic behaviour lives in
 * the OS APIs it calls. Output shape: {exe, path} on success, {exe:null,
 * path:null, error} on failure. `exe` is the executable FILE name (e.g.
 * 'notepad.exe') when the process path is readable, falling back to the
 * process name without extension.
 */
export const FOREGROUND_EXE_PS_SCRIPT = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'

Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class CuForegroundWin {
    [DllImport("user32.dll")]
    public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")]
    public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
}
'@

$cuOutput = $null
try {
    $hwnd = [CuForegroundWin]::GetForegroundWindow()
    if ($hwnd -eq [IntPtr]::Zero) {
        $cuOutput = @{ exe = $null; path = $null; error = 'GetForegroundWindow returned null; no foreground window detected.' }
    } else {
        $procId = [uint32]0
        $null = [CuForegroundWin]::GetWindowThreadProcessId($hwnd, [ref]$procId)
        if ($procId -eq 0) {
            $cuOutput = @{ exe = $null; path = $null; error = 'GetWindowThreadProcessId failed; the foreground window could not be mapped to a process.' }
        } else {
            $proc = Get-Process -Id $procId -ErrorAction Stop
            $exeName = $null
            $procPath = $null
            try { $procPath = $proc.Path } catch { $procPath = $null }
            if ($procPath) { $exeName = [System.IO.Path]::GetFileName($procPath) }
            if (-not $exeName) { $exeName = [string]$proc.ProcessName }
            $cuOutput = @{ exe = $exeName; path = $procPath }
        }
    }
} catch {
    $cuOutput = @{ exe = $null; path = $null; error = $_.Exception.Message }
}

Write-Output '${PS_JSON_BEGIN}'
Write-Output (ConvertTo-Json $cuOutput -Depth 4 -Compress)
Write-Output '${PS_JSON_END}'
`;

/** Coerced shape of the script payload. `null` fields mean "unknown". */
export type ForegroundProcessInfo = {
	exe: string | null;
	path: string | null;
	error?: string;
};

/**
 * Coerce the raw script payload into a default-safe ForegroundProcessInfo.
 * Never throws: a malformed payload degrades to {exe: null, path: null} with
 * an error note so callers can tell "unknown" from "valid".
 */
export function coerceForegroundInfo(value: unknown): ForegroundProcessInfo {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		return {exe: null, path: null, error: 'unexpected foreground-process payload'};
	}

	const obj = value as Record<string, unknown>;
	const exe = typeof obj.exe === 'string' && obj.exe.trim() !== '' ? obj.exe.trim() : null;
	const path = typeof obj.path === 'string' && obj.path.trim() !== '' ? obj.path.trim() : null;

	const info: ForegroundProcessInfo = {exe, path};
	if (typeof obj.error === 'string' && obj.error !== '') {
		info.error = obj.error;
	}

	return info;
}

/**
 * Resolve the executable file name (e.g. 'notepad.exe') of the foreground
 * process on Windows. Resolves `undefined` on any other platform and on every
 * failure mode (spawn error, timeout, missing sentinels, malformed JSON, no
 * foreground window, unreadable process) — the caller treats "unknown" as
 * fail-closed. Cheap: a single short-lived PowerShell run, only invoked by
 * call sites that already confirmed an app allowlist is configured.
 */
export async function getForegroundProcessExe(): Promise<string | undefined> {
	if (process.platform !== 'win32') {
		return undefined;
	}

	try {
		const payload = await runPowerShellJson(FOREGROUND_EXE_PS_SCRIPT, [], {timeout: 5_000});
		const info = coerceForegroundInfo(payload);
		if (info.exe !== null && info.error === undefined) {
			return info.exe;
		}

		return undefined;
	} catch {
		return undefined;
	}
}
