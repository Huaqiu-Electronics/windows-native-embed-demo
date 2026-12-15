#Requires -Version 7.0
<#
.SYNOPSIS
    Development launcher: checks the environment, builds what is missing and
    starts the Electron shell.

.PARAMETER SkipBuild
    Start Electron without rebuilding.

.PARAMETER Autotest
    Run the scripted acceptance pass instead of the interactive UI.

.PARAMETER QtDir
    Path to the Qt kit passed through to build.ps1 (Qt 6.5+ or Qt 5.15).

.EXAMPLE
    pnpm dev
    pnpm dev -- -Autotest
    pnpm dev -- -QtDir D:\Qt\5.15.2\msvc2019_64
#>
param(
    [switch]$SkipBuild,
    [switch]$Autotest,
    [string]$QtDir = ''
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

$env:DEMO_QT_EXE = if ($env:DEMO_QT_EXE) { $env:DEMO_QT_EXE } else { Join-Path $root 'apps\qt-demo\build\bin\qt-demo.exe' }
if (-not (Test-Path -LiteralPath $env:DEMO_QT_EXE)) {
    throw "missing Qt executable: $env:DEMO_QT_EXE (run pnpm build, or point DEMO_QT_EXE at your exe)"
}
$qtExe = $env:DEMO_QT_EXE
$addon = Join-Path $root 'packages\win32-host\build\Release\win32_host.node'
$shellDist = Join-Path $root 'apps\electron-shell\dist\main\index.js'

if (-not $SkipBuild) {
    # 数组 splatting 不会把 '-QtDir' 当参数名，只会当位置参数；这里用哈希表按名字绑定。
    $buildParams = @{}
    if ($QtDir) { $buildParams.QtDir = $QtDir }
    # 已经指定外部 Qt 程序时，不需要再构建 apps/qt-demo。
    if ($env:DEMO_QT_EXE -ne (Join-Path $root 'apps\qt-demo\build\bin\qt-demo.exe')) {
        $buildParams.SkipQt = $true
    }
    & (Join-Path $PSScriptRoot 'build.ps1') @buildParams
} else {
    Write-Host 'Skipping build (-SkipBuild)' -ForegroundColor DarkYellow
}

foreach ($required in @($qtExe, $addon, $shellDist)) {
    if (-not (Test-Path -LiteralPath $required)) {
        throw "missing build output: $required (run pnpm build)"
    }
}

Write-Host ""
Write-Host "Launching Electron shell (Qt: $qtExe)" -ForegroundColor Green

$electron = Join-Path $root 'node_modules\.bin\electron.cmd'
$electronArgs = @('apps/electron-shell')
if ($Autotest) { $electronArgs += '--demo-autotest' }

& $electron @electronArgs
exit $LASTEXITCODE
