#Requires -Version 7.0
<#
.SYNOPSIS
    Produces a folder-distributable build and (optionally) proves it runs.

.DESCRIPTION
    Three things happen here, in order:

    1. Build (unless -SkipBuild).
    2. A Qt runtime is laid out under artifacts/qt-runtime: HQDFM.exe plus every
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
    Qt kit (Qt 5.15 by default, Qt 6.5+ accepted) to deploy from. Auto-detected when
    omitted, matching the major version the executable was built against.

.PARAMETER OpenSslDir
    Folder holding libssl-1_1-x64.dll and libcrypto-1_1-x64.dll, laid out next to
    HQDFM.exe so that token validation works under Qt 5 (no built-in TLS backend).
    Defaults to DEMO_OPENSSL_DIR, then the Qt kit itself.

.EXAMPLE
    pnpm package

.EXAMPLE
    pnpm package -- -SmokeTest
#>
param(
    [switch]$SkipBuild,
    [switch]$SmokeTest,
    [string]$QtDir = '',
    [string]$OpenSslDir = ''
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root
if (-not [string]::IsNullOrWhiteSpace($OpenSslDir)) { $env:DEMO_OPENSSL_DIR = $OpenSslDir }

function Write-Step([string]$text) {
    Write-Host ""
    Write-Host "==> $text" -ForegroundColor Cyan
}

function Write-Ok([string]$text) {
    Write-Host "    $text" -ForegroundColor DarkGray
}

function Resolve-QtDir([string]$explicitDir, [int]$PreferMajor = 0) {
    if (-not [string]::IsNullOrWhiteSpace($explicitDir)) {
        if (Test-Path -LiteralPath (Join-Path $explicitDir 'bin\windeployqt.exe')) { return $explicitDir }
        throw "QtDir '$explicitDir' does not contain bin\windeployqt.exe"
    }
    $envOrder = if ($PreferMajor -eq 6) { @($env:Qt6_DIR, $env:Qt5_DIR, $env:QTDIR) } else { @($env:Qt5_DIR, $env:Qt6_DIR, $env:QTDIR) }
    foreach ($candidate in $envOrder) {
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
    # windeployqt must match the Qt major version the exe imports, otherwise it
    # refuses the binary ("does not seem to be a Qt executable"), so the kit that
    # built the exe wins over the Qt5-default preference.
    $preferredMajor = if ($PreferMajor -eq 6) { 6 } else { 5 }
    $otherMajor = if ($preferredMajor -eq 6) { 5 } else { 6 }
    $selected = @(
        @($kits | Where-Object { $_.Major -eq $preferredMajor } | Sort-Object Version -Descending) +
        @($kits | Where-Object { $_.Major -eq $otherMajor } | Sort-Object Version -Descending)
    ) | Select-Object -First 1
    if ($null -ne $selected) { return $selected.Path }
    throw 'Qt was not found. Install Qt 5.15 (msvc2019_64) or Qt 6.5+ (msvc2022_64), set Qt5_DIR / Qt6_DIR / QTDIR, or pass -QtDir <path>.'
}

# The Qt DLL an exe imports is stamped into its import table as plain ASCII, so a
# byte scan is enough to tell which kit built it.
function Get-QtMajorOf([string]$exePath) {
    $ascii = [System.Text.Encoding]::ASCII.GetString([System.IO.File]::ReadAllBytes($exePath))
    if ($ascii.Contains('Qt6Core.dll')) { return 6 }
    if ($ascii.Contains('Qt5Core.dll')) { return 5 }
    throw "$exePath does not import Qt5Core.dll or Qt6Core.dll - not a Qt executable"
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

$qtExe = Join-Path $root 'apps\qt-demo\build\bin\HQDFM.exe'
if (-not (Test-Path -LiteralPath $qtExe)) { throw "missing $qtExe - run a full build first" }
$qtMajor = Get-QtMajorOf $qtExe
$qt = Resolve-QtDir $QtDir $qtMajor
Write-Ok "Qt: $qt (exe imports Qt$qtMajor)"

$runtimeDir = Join-Path $root 'artifacts\qt-runtime'
if (Test-Path -LiteralPath $runtimeDir) { Remove-Item -LiteralPath $runtimeDir -Recurse -Force }
New-Item -ItemType Directory -Path $runtimeDir -Force | Out-Null

Copy-Item -LiteralPath $qtExe -Destination $runtimeDir

$env:PATH = (Join-Path $qt 'bin') + ';' + $env:PATH
& (Join-Path $qt 'bin\windeployqt.exe') @(
    '--no-translations',
    '--no-system-d3d-compiler',
    '--no-opengl-sw',
    '--release',
    (Join-Path $runtimeDir 'HQDFM.exe')
)
if ($LASTEXITCODE -ne 0) { throw "windeployqt failed with exit code $LASTEXITCODE" }

$qwindows = Join-Path $runtimeDir 'platforms\qwindows.dll'
if (-not (Test-Path -LiteralPath $qwindows)) { throw "windeployqt did not deploy platforms\qwindows.dll into $runtimeDir" }

# Qt 5 has no TLS backend of its own; without OpenSSL 1.1 next to the exe, token
# validation ships as "TLS initialization failed" for the DFM team.
if ($qtMajor -eq 5) {
    $sslNames = @('libssl-1_1-x64.dll', 'libcrypto-1_1-x64.dll')
    $sslSources = @(
        $env:DEMO_OPENSSL_DIR,
        (Join-Path $qt 'bin'),
        (Join-Path $qt '..\..\Tools\OpenSSL\Win_x64\bin')
    ) | Where-Object { -not [string]::IsNullOrWhiteSpace($_) }
    $sslCopied = $false
    foreach ($source in $sslSources) {
        $found = @($sslNames | ForEach-Object { Join-Path $source $_ } | Where-Object { Test-Path -LiteralPath $_ })
        if ($found.Count -eq $sslNames.Count) {
            foreach ($file in $found) { Copy-Item -LiteralPath $file -Destination $runtimeDir -Force }
            Write-Ok "OpenSSL runtime copied from $source"
            $sslCopied = $true
            break
        }
    }
    if (-not $sslCopied) {
        Write-Warning 'Qt 5.15 needs OpenSSL 1.1 (libssl-1_1-x64.dll + libcrypto-1_1-x64.dll) next to HQDFM.exe; pass -OpenSslDir or set DEMO_OPENSSL_DIR. Until then the packaged app reports "TLS initialization failed" for token validation.'
    }
}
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
    'resources\qt-demo\HQDFM.exe',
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
