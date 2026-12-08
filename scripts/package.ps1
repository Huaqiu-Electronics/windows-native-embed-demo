#Requires -Version 7.0
<#
.SYNOPSIS
    Produces a folder-distributable build and (optionally) proves it runs.

.DESCRIPTION
    Three things happen here, in order:

    1. Build (unless -SkipBuild).
    2. A Qt runtime is laid out under artifacts/qt-runtime: qt-demo.exe plus every
       DLL and plugin windeployqt decides it needs. This folder is what the packaged
       app ships as <resources>/qt-demo.
    3. electron-builder assembles artifacts/packaged/win-unpacked, which is a
       self-contained app: Electron, the shell bundles, the Node-API addon and the
       Qt runtime. No Node or Qt installation is required on the target machine.

    With -SmokeTest the packaged executable is started, driven through its DevTools
    endpoint (launch Qt -> attach Qt), screenshotted and closed. That is the only
    way to verify AC-20: the shipped binaries, not the dev tree.

.PARAMETER SkipBuild
    Package whatever is already built.

.PARAMETER SmokeTest
    Start the packaged app and verify the embedded window.

.PARAMETER QtDir
    Qt kit (Qt 6.5+ or Qt 5.15) to deploy from. Auto-detected when omitted.

.EXAMPLE
    pnpm package

.EXAMPLE
    pnpm package -- -SmokeTest
#>
param(
    [switch]$SkipBuild,
    [switch]$SmokeTest,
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

function Resolve-QtDir([string]$explicitDir) {
    if (-not [string]::IsNullOrWhiteSpace($explicitDir)) {
        if (Test-Path -LiteralPath (Join-Path $explicitDir 'bin\windeployqt.exe')) { return $explicitDir }
        throw "QtDir '$explicitDir' does not contain bin\windeployqt.exe"
    }
    foreach ($candidate in @($env:Qt6_DIR, $env:Qt5_DIR, $env:QTDIR)) {
        if (-not [string]::IsNullOrWhiteSpace($candidate)) {
            $trimmed = $candidate.TrimEnd('\')
            if (Test-Path -LiteralPath (Join-Path $trimmed 'bin\windeployqt.exe')) { return $trimmed }
        }
    }
    $qtRoots = @(Get-PSDrive -PSProvider FileSystem |
        ForEach-Object { Join-Path $_.Root 'Qt' } |
        Where-Object { Test-Path -LiteralPath $_ })
    $kits = foreach ($root in $qtRoots) {
        Get-ChildItem -Path $root -Directory -ErrorAction SilentlyContinue |
            Where-Object { $_.Name -match '^\d+\.\d+(\.\d+)?$' } |
            ForEach-Object {
                $version = [version]$_.Name
                foreach ($kitName in @('msvc2022_64', 'msvc2019_64')) {
                    $kit = Join-Path $_.FullName $kitName
                    if (Test-Path -LiteralPath (Join-Path $kit 'bin\windeployqt.exe')) {
                        [pscustomobject]@{ Path = $kit; Major = $version.Major; Version = $version }
                    }
                }
            }
    }
    $selected = @(
        @($kits | Where-Object { $_.Major -eq 6 -and $_.Version -ge [version]'6.5' } | Sort-Object Version -Descending) +
        @($kits | Where-Object { $_.Major -eq 5 -and $_.Version -ge [version]'5.15' } | Sort-Object Version -Descending)
    ) | Select-Object -First 1
    if ($null -ne $selected) { return $selected.Path }
    throw 'Qt was not found. Install Qt 6.5+ (msvc2022_64) or Qt 5.15 (msvc2019_64), set Qt6_DIR / Qt5_DIR / QTDIR, or pass -QtDir <path>.'
}

$started = Get-Date

# ------------------------------------------------------------------ 1. build
if (-not $SkipBuild) {
    Write-Step 'Building the demo'
    $buildArgs = @('-NoProfile', '-File', (Join-Path $PSScriptRoot 'build.ps1'))
    if (-not [string]::IsNullOrWhiteSpace($QtDir)) { $buildArgs += @('-QtDir', $QtDir) }
    & pwsh @buildArgs
    if ($LASTEXITCODE -ne 0) { throw "build.ps1 failed with exit code $LASTEXITCODE" }
}

# ---------------------------------------------------------- 2. Qt runtime layout
Write-Step 'Laying out the redistributable Qt runtime'
$qt = Resolve-QtDir $QtDir
Write-Ok "Qt: $qt"

$runtimeDir = Join-Path $root 'artifacts\qt-runtime'
if (Test-Path -LiteralPath $runtimeDir) { Remove-Item -LiteralPath $runtimeDir -Recurse -Force }
New-Item -ItemType Directory -Path $runtimeDir -Force | Out-Null

$qtExe = Join-Path $root 'apps\qt-demo\build\bin\qt-demo.exe'
if (-not (Test-Path -LiteralPath $qtExe)) { throw "missing $qtExe - run a full build first" }
Copy-Item -LiteralPath $qtExe -Destination $runtimeDir

$env:PATH = (Join-Path $qt 'bin') + ';' + $env:PATH
& (Join-Path $qt 'bin\windeployqt.exe') @(
    '--no-translations',
    '--no-system-d3d-compiler',
    '--no-opengl-sw',
    '--release',
    (Join-Path $runtimeDir 'qt-demo.exe')
)
if ($LASTEXITCODE -ne 0) { throw "windeployqt failed with exit code $LASTEXITCODE" }

$qwindows = Join-Path $runtimeDir 'platforms\qwindows.dll'
if (-not (Test-Path -LiteralPath $qwindows)) { throw "windeployqt did not deploy platforms\qwindows.dll into $runtimeDir" }
$runtimeFiles = Get-ChildItem -LiteralPath $runtimeDir -Recurse -File
$runtimeSize = [math]::Round((($runtimeFiles | Measure-Object Length -Sum).Sum / 1MB), 1)
Write-Ok "$($runtimeFiles.Count) files, $runtimeSize MB -> artifacts\qt-runtime"

# --------------------------------------------------------- 3. electron-builder
Write-Step 'Packaging with electron-builder (target: dir)'
$builder = Join-Path $root 'node_modules\.bin\electron-builder.cmd'
if (-not (Test-Path -LiteralPath $builder)) { throw 'electron-builder is not installed. Run "pnpm install".' }
if ([string]::IsNullOrWhiteSpace($env:ELECTRON_MIRROR)) {
    $env:ELECTRON_MIRROR = 'https://npmmirror.com/mirrors/electron/'
}
Push-Location (Join-Path $root 'apps\electron-shell')
try {
    & $builder '--win' 'dir' '--config' 'electron-builder.yml'
    if ($LASTEXITCODE -ne 0) { throw "electron-builder failed with exit code $LASTEXITCODE" }
} finally {
    Pop-Location
}

$unpacked = Join-Path $root 'artifacts\packaged\win-unpacked'
$packagedExe = Join-Path $unpacked 'Native Embed Demo.exe'
if (-not (Test-Path -LiteralPath $packagedExe)) { throw "expected $packagedExe" }
foreach ($required in @(
    'resources\native\win32_host.node',
    'resources\qt-demo\qt-demo.exe',
    'resources\qt-demo\platforms\qwindows.dll',
    'resources\app\dist\main\index.js',
    'resources\app\dist\index.html'
)) {
    $path = Join-Path $unpacked $required
    if (-not (Test-Path -LiteralPath $path)) { throw "packaged output is missing $required" }
    Write-Ok $required
}

# ------------------------------------------------------------- 4. smoke test
if ($SmokeTest) {
    Write-Step 'Smoke-testing the packaged application'
    $port = 9223
    $screenshots = Join-Path $root 'artifacts\screenshots'
    New-Item -ItemType Directory -Path $screenshots -Force | Out-Null
    $logOut = Join-Path $env:TEMP 'embed-demo-packaged.out.log'
    $logErr = Join-Path $env:TEMP 'embed-demo-packaged.err.log'

    $process = Start-Process -FilePath $packagedExe `
        -ArgumentList "--remote-debugging-port=$port" `
        -PassThru -RedirectStandardOutput $logOut -RedirectStandardError $logErr
    try {
        $payload = & node (Join-Path $PSScriptRoot 'smoke-packaged.mjs') $port
        if ($LASTEXITCODE -ne 0) { throw 'smoke-packaged.mjs failed' }
        $result = $payload | ConvertFrom-Json
        Write-Ok "state=$($result.state) host=$($result.host) qt=$($result.qt)"
        if ($result.state -ne 'ATTACHED') { throw "packaged app did not reach ATTACHED (state=$($result.state))" }

        Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class SmokeWin {
  [DllImport("user32.dll")] public static extern IntPtr GetParent(IntPtr hWnd);
}
'@ -ErrorAction SilentlyContinue
        $hostHandle = [IntPtr]::new([Convert]::ToInt64($result.host.Substring(2), 16))
        $top = [SmokeWin]::GetParent($hostHandle)
        $topHandle = '0x' + $top.ToInt64().ToString('X8')
        & pwsh -NoProfile -File (Join-Path $PSScriptRoot 'capture-window.ps1') `
            -Hwnd $topHandle -Out (Join-Path $screenshots '11-packaged-app.png') -Foreground
        if ($LASTEXITCODE -ne 0) { throw 'screenshot of the packaged app failed' }
    } finally {
        if (-not $process.HasExited) {
            Stop-Process -Id $process.Id -Force -ErrorAction SilentlyContinue
        }
    }
}

$elapsed = (Get-Date) - $started
Write-Host ""
Write-Host "Packaging complete in $([int]$elapsed.TotalSeconds)s" -ForegroundColor Green
Write-Host "  App         artifacts\packaged\win-unpacked\Native Embed Demo.exe"
Write-Host "  Qt runtime  artifacts\qt-runtime"
if ($SmokeTest) {
    Write-Host "  Screenshot  artifacts\screenshots\11-packaged-app.png"
}
Write-Host "  Next        run the exe above from any folder (no Node/Qt needed)"
