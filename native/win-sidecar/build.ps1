# Builds the native Windows sidecar (sidecar.exe) with the in-box C# 5 compiler.
# No SDK, no MSBuild, no NuGet; requires only .NET Framework 4.x (inbox).
#
# Usage:
#   powershell -NoProfile -ExecutionPolicy Bypass -File native/win-sidecar/build.ps1
#
# Exits 0 on success, or with the csc.exe exit code on failure.

$ErrorActionPreference = 'Stop'

$root = $PSScriptRoot
if (-not $root) { $root = Split-Path -Parent $MyInvocation.MyCommand.Path }

$csc = Join-Path $env:windir 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path $csc)) {
    Write-Host "ERROR: csc.exe not found at '$csc'" -ForegroundColor Red
    exit 1
}

Push-Location $root
try {
    & $csc /nologo /langversion:5 /platform:x64 /target:exe /out:sidecar.exe /r:System.Web.Extensions.dll /r:System.Drawing.dll /r:System.Core.dll *.cs
    $exit = $LASTEXITCODE
}
finally {
    Pop-Location
}

if ($exit -ne 0) {
    Write-Host "Build FAILED (csc exit code $exit)." -ForegroundColor Red
    exit $exit
}

Write-Host "Built $(Join-Path $root 'sidecar.exe')"
exit 0
