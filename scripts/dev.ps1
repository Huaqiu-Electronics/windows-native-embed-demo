#Requires -Version 7.0
<#
.SYNOPSIS
    Development launcher: checks the environment, builds what is missing and
    starts the Electron shell.

.PARAMETER SkipBuild
    Start Electron without rebuilding.

.PARAMETER Autotest
    Run the scripted acceptance pass instead of the interactive UI.

.EXAMPLE
    pnpm dev
    pnpm dev -- -Autotest
#>
param(
    [switch]$SkipBuild,
    [switch]$Autotest,
    [switch]$QtDir = ''
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

$qtExe = Join-Path $root 'apps\qt-demo\build\bin\qt-demo.exe'
$addon = Join-Path $root 'packages\win32-host\build\Release\win32_host.node'
$shellDist = Join-Path $root 'apps\electron-shell\dist\main\index.js'

if (-not $SkipBuild) {
    & (Join-Path $PSScriptRoot 'build.ps1') -QtDir $QtDir
} else {
    Write-Host 'Skipping build (-SkipBuild)' -ForegroundColor DarkYellow
}

foreach ($required in @($qtExe, $addon, $shellDist)) {
    if (-not (Test-Path -LiteralPath $required)) {
        throw "missing build output: $required (run pnpm build)"
    }
}

$env:DEMO_QT_EXE = $qtExe
Write-Host ""
Write-Host "Launching Electron shell (Qt: $qtExe)" -ForegroundColor Green

$electron = Join-Path $root 'node_modules\.bin\electron.cmd'
$electronArgs = @('apps/electron-shell')
if ($Autotest) { $electronArgs += '--demo-autotest' }

& $electron @electronArgs
exit $LASTEXITCODE
