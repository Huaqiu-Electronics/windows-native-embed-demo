#Requires -Version 7.0
<#
.SYNOPSIS
    Builds every artefact the demo needs: the Qt application, the Node-API addon,
    the TypeScript wrapper and the three Electron bundles.

.PARAMETER SkipQt
    Skip the Qt application (useful while iterating on the Electron UI).

.PARAMETER SkipAddon
    Skip the native addon rebuild.

.PARAMETER SkipDeploy
    Skip windeployqt (the Qt DLLs are then expected to be on PATH).

.EXAMPLE
    pnpm build
    pnpm build -- -SkipQt
#>
param(
    [switch]$SkipQt,
    [switch]$SkipAddon,
    [switch]$SkipDeploy,
    [string]$QtDir = ''
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

function Write-Step([string]$text) {
    Write-Host ""
    Write-Host "==> $text" -ForegroundColor Cyan
}

function Write-Ok([string]$text) {
    Write-Host "    $text" -ForegroundColor DarkGray
}

# Imports the MSVC environment of the newest Visual Studio with the C++ workload
# into the current PowerShell session so cmake/ninja can find cl.exe.
function Import-VcVars {
    $vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
    if (-not (Test-Path -LiteralPath $vswhere)) {
        throw 'vswhere.exe not found. Install Visual Studio 2022 (or newer) with the "Desktop development with C++" workload.'
    }
    $installPath = & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
    if ([string]::IsNullOrWhiteSpace($installPath)) {
        throw 'No Visual Studio installation with the MSVC x64 toolset was found.'
    }
    $vcvars = Join-Path $installPath 'VC\Auxiliary\Build\vcvars64.bat'
    if (-not (Test-Path -LiteralPath $vcvars)) {
        throw "vcvars64.bat not found under $installPath"
    }
    Write-Ok "vcvars: $vcvars"
    cmd /c "`"$vcvars`" >nul 2>&1 && set" | ForEach-Object {
        if ($_ -match '^([^=]+)=(.*)$') {
            Set-Item -Path ("env:" + $matches[1]) -Value $matches[2] -ErrorAction SilentlyContinue
        }
    }
    if (-not (Get-Command cl.exe -ErrorAction SilentlyContinue)) {
        throw 'cl.exe is still not on PATH after importing the MSVC environment.'
    }
}

# Finds a Qt 6 msvc2022_64 installation.
function Resolve-QtDir([string]$explicitDir) {
    if (-not [string]::IsNullOrWhiteSpace($explicitDir)) {
        if (Test-Path -LiteralPath (Join-Path $explicitDir 'lib\cmake\Qt6\Qt6Config.cmake')) { return $explicitDir }
        throw "QtDir '$explicitDir' does not contain lib\cmake\Qt6\Qt6Config.cmake"
    }
    foreach ($candidate in @($env:Qt6_DIR, $env:QTDIR)) {
        if (-not [string]::IsNullOrWhiteSpace($candidate)) {
            $trimmed = $candidate.TrimEnd('\')
            if (Test-Path -LiteralPath (Join-Path $trimmed 'lib\cmake\Qt6\Qt6Config.cmake')) { return $trimmed }
        }
    }
    $roots = Get-ChildItem -Path 'C:\Qt' -Directory -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -match '^6\.' } |
        Sort-Object { [version]($_.Name) } -Descending
    foreach ($versionDir in $roots) {
        $kit = Join-Path $versionDir.FullName 'msvc2022_64'
        if (Test-Path -LiteralPath (Join-Path $kit 'lib\cmake\Qt6\Qt6Config.cmake')) { return $kit }
        $kit = Join-Path $versionDir.FullName 'msvc2019_64'
        if (Test-Path -LiteralPath (Join-Path $kit 'lib\cmake\Qt6\Qt6Config.cmake')) { return $kit }
    }
    throw 'Qt 6 (msvc2022_64) was not found. Set Qt6_DIR, or pass -QtDir <path>, e.g. -QtDir C:\Qt\6.8.3\msvc2022_64'
}

function Invoke-External([string]$file, [string[]]$arguments, [string]$what) {
    & $file @arguments
    if ($LASTEXITCODE -ne 0) {
        throw "$what failed with exit code $LASTEXITCODE"
    }
}

$started = Get-Date

# ---------------------------------------------------------------- pre-flight
Write-Step 'Checking toolchain'
foreach ($tool in @('node', 'pnpm')) {
    if (-not (Get-Command $tool -ErrorAction SilentlyContinue)) { throw "$tool is not on PATH" }
    Write-Ok "$tool $(& $tool --version)"
}
if (-not (Test-Path -LiteralPath (Join-Path $root 'node_modules'))) {
    throw 'node_modules is missing. Run "pnpm install" first.'
}
$shellDist = Join-Path $root 'apps\electron-shell\dist'
$nodeModulesBin = Join-Path $root 'node_modules\.bin'

# --------------------------------------------------------------- native addon
if (-not $SkipAddon) {
    Write-Step 'Building win32_host.node (node-gyp)'
    Push-Location (Join-Path $root 'packages\win32-host')
    try {
        Invoke-External 'node' @((Join-Path $root 'node_modules\node-gyp\bin\node-gyp.js'), 'rebuild') 'node-gyp rebuild'
    } finally {
        Pop-Location
    }
    $addon = Join-Path $root 'packages\win32-host\build\Release\win32_host.node'
    if (-not (Test-Path -LiteralPath $addon)) { throw "expected $addon after the native build" }
    Write-Ok $addon
}

Write-Step 'Compiling win32-host TypeScript wrapper'
Invoke-External (Join-Path $nodeModulesBin 'tsc.cmd') @('-p', 'packages/win32-host/tsconfig.json') 'tsc (win32-host)'
Write-Ok 'packages/win32-host/dist'

# --------------------------------------------------------------- Qt application
if (-not $SkipQt) {
    Write-Step 'Building the Qt application (CMake + Ninja)'
    Import-VcVars
    $qt = Resolve-QtDir $QtDir
    Write-Ok "Qt: $qt"

    $buildDir = Join-Path $root 'apps\qt-demo\build'
    Invoke-External 'cmake' @(
        '-S', 'apps/qt-demo',
        '-B', $buildDir,
        '-G', 'Ninja',
        '-DCMAKE_BUILD_TYPE=RelWithDebInfo',
        "-DCMAKE_PREFIX_PATH=$qt"
    ) 'cmake configure'
    Invoke-External 'cmake' @('--build', $buildDir) 'cmake build'

    $exe = Join-Path $buildDir 'bin\qt-demo.exe'
    if (-not (Test-Path -LiteralPath $exe)) { throw "expected $exe" }
    Write-Ok $exe

    if (-not $SkipDeploy) {
        Write-Step 'Deploying the Qt runtime next to qt-demo.exe (windeployqt)'
        $windeployqt = Join-Path $qt 'bin\windeployqt.exe'
        if (-not (Test-Path -LiteralPath $windeployqt)) { throw "windeployqt.exe not found in $qt\bin" }
        $env:PATH = (Join-Path $qt 'bin') + ';' + $env:PATH
        Invoke-External $windeployqt @(
            '--no-translations',
            '--no-system-d3d-compiler',
            '--no-opengl-sw',
            '--release',
            $exe
        ) 'windeployqt'
    }
}

# ------------------------------------------------------------- Electron bundles
Write-Step 'Bundling Electron main / preload / renderer (esbuild)'
Invoke-External 'node' @('scripts/bundle.mjs') 'esbuild bundles'
Write-Ok $shellDist

# ---------------------------------------------------------------------- summary
$elapsed = (Get-Date) - $started
Write-Host ""
Write-Host "Build complete in $([int]$elapsed.TotalSeconds)s" -ForegroundColor Green
Write-Host "  Qt app      apps\qt-demo\build\bin\qt-demo.exe"
Write-Host "  Native      packages\win32-host\build\Release\win32_host.node"
Write-Host "  Shell       apps\electron-shell\dist"
Write-Host "  Next        pnpm dev"
