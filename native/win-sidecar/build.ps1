# Builds the native Windows sidecar (sidecar.exe) with the in-box C# 5 compiler.
# No SDK, no MSBuild, no NuGet; requires only .NET Framework 4.x (inbox).
#
# M5a added UIA (UIAutomationClient/UIAutomationTypes + WindowsBase for
# System.Windows.Rect) and WinRT OCR (per-namespace winmds from
# %WINDIR%\System32\WinMetadata, System.Runtime.WindowsRuntime for the
# projection and the System.Runtime facade from the .NET Framework targeting
# pack). Everything resolves from inbox locations by wildcard.
#
# On success the binary is left here AND installed into
# <repo>/dist/native/win-sidecar/sidecar.exe — the path the compiled client
# (dist/platform/win/sidecarClient.js) resolves first and the only location
# a published package (`files: ["dist"]`) ships.
#
# Usage:
#   powershell -NoProfile -ExecutionPolicy Bypass -File native/win-sidecar/build.ps1
#
# Exits 0 on success, with the csc.exe exit code on a compile failure, or 1
# when the dist install fails.

$ErrorActionPreference = 'Stop'

$root = $PSScriptRoot
if (-not $root) { $root = Split-Path -Parent $MyInvocation.MyCommand.Path }

$csc = Join-Path $env:windir 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path $csc)) {
    Write-Host "ERROR: csc.exe not found at '$csc'" -ForegroundColor Red
    exit 1
}

$gac = Join-Path $env:windir 'Microsoft.NET\assembly\GAC_MSIL'
$winmd = Join-Path $env:windir 'System32\WinMetadata'

# GAC assemblies live under a version+public-key directory, so resolve by
# wildcard (v4.0_* covers any token).
function Resolve-GacDll([string]$name) {
    $hit = Get-Item (Join-Path $gac "$name\v4.0_*\$name.dll") -ErrorAction SilentlyContinue |
        Select-Object -First 1
    if ($hit) { return $hit.FullName }
    return $null
}

# winmds reference the System.Runtime contract; the targeting-pack facade
# satisfies it. The verified path is the v4.8 pack; older packs are fallbacks.
$runtimeFacade = $null
$refAsmRoot = Join-Path ${env:ProgramFiles(x86)} 'Reference Assemblies\Microsoft\Framework\.NETFramework'
foreach ($v in @('v4.8', 'v4.7.2', 'v4.6.2', 'v4.6.1', 'v4.5')) {
    $candidate = Join-Path $refAsmRoot "$v\Facades\System.Runtime.dll"
    if (Test-Path $candidate) { $runtimeFacade = $candidate; break }
}

$refs = @('System.Web.Extensions.dll', 'System.Drawing.dll', 'System.Core.dll')
$missing = @()

foreach ($n in @('UIAutomationClient', 'UIAutomationTypes', 'WindowsBase',
                 'System.Runtime.WindowsRuntime')) {
    $p = Resolve-GacDll $n
    if ($p) { $refs += $p } else { $missing += "GAC_MSIL\$n\<version>\$n.dll" }
}

foreach ($n in @('Windows.Foundation', 'Windows.Globalization', 'Windows.Graphics',
                 'Windows.Media', 'Windows.Storage')) {
    $p = Join-Path $winmd "$n.winmd"
    if (Test-Path $p) { $refs += $p } else { $missing += $p }
}

if ($runtimeFacade) { $refs += $runtimeFacade } else { $missing += "$refAsmRoot\v4.8\Facades\System.Runtime.dll" }

if ($missing.Count -gt 0) {
    Write-Host ("ERROR: missing build references:`n  " + ($missing -join "`n  ")) -ForegroundColor Red
    exit 1
}

$cscArgs = @('/nologo', '/langversion:5', '/platform:x64', '/target:exe', '/out:sidecar.exe')
foreach ($r in $refs) { $cscArgs += "/r:$r" }
$cscArgs += '*.cs'

# Print the exact command so builds are reproducible from any log.
Write-Host ("csc " + ($cscArgs -join ' '))

Push-Location $root
try {
    & $csc @cscArgs
    $exit = $LASTEXITCODE
}
finally {
    Pop-Location
}

if ($exit -ne 0) {
    Write-Host "Build FAILED (csc exit code $exit)." -ForegroundColor Red
    exit $exit
}

# Install the binary where the compiled client resolves it first. The
# published package ships only dist/, so without this copy a packaged
# install would have no sidecar to spawn. The build output here stays too.
$packageRoot = Split-Path -Parent (Split-Path -Parent $root)
$distDir = Join-Path $packageRoot 'dist\native\win-sidecar'
$builtExe = Join-Path $root 'sidecar.exe'
$installedExe = Join-Path $distDir 'sidecar.exe'

try {
    New-Item -ItemType Directory -Force -Path $distDir | Out-Null
    Copy-Item -LiteralPath $builtExe -Destination $distDir -Force
} catch {
    Write-Host "ERROR: failed to install sidecar.exe into '$distDir': $($_.Exception.Message)" -ForegroundColor Red
    exit 1
}

if (-not (Test-Path -LiteralPath $installedExe)) {
    Write-Host "ERROR: installed sidecar.exe is missing at '$installedExe'" -ForegroundColor Red
    exit 1
}

Write-Host "Built $builtExe"
Write-Host "Installed $installedExe"
exit 0
