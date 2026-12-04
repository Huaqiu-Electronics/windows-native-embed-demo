#Requires -Version 7.0
<#
.SYNOPSIS
    Removes every generated artefact: bundles, native build output, Qt build tree
    and the generated files under artifacts/.

.PARAMETER KeepScreenshots
    Keep artifacts/screenshots and artifacts/test-report (useful when only the
    code changed).

.EXAMPLE
    pnpm clean
#>
param(
    [switch]$KeepScreenshots
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

$targets = @(
    'apps/electron-shell/dist',
    'apps/qt-demo/build',
    'packages/win32-host/build',
    'packages/win32-host/dist',
    'packages/win32-host/*.tgz',
    'artifacts/qt-runtime',
    'artifacts/packaged'
)

foreach ($target in $targets) {
    $items = Get-ChildItem -Path $target -ErrorAction SilentlyContinue
    if ($items) {
        Remove-Item -Path $target -Recurse -Force -ErrorAction SilentlyContinue
        Write-Host "removed $target" -ForegroundColor DarkGray
    }
}

if (-not $KeepScreenshots) {
    foreach ($directory in @('artifacts/screenshots', 'artifacts/test-report')) {
        if (Test-Path -LiteralPath $directory) {
            Remove-Item -LiteralPath $directory -Recurse -Force
            Write-Host "removed $directory" -ForegroundColor DarkGray
        }
    }
}

Write-Host 'Clean complete.' -ForegroundColor Green
