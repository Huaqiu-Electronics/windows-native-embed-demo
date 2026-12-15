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

.PARAMETER QtDir
    Path to the Qt kit to build apps/qt-demo against (Qt 5.15 by default, Qt 6.5+ is
    accepted too). When it is omitted, the script picks an installed kit itself,
    preferring Qt 5.15.

.PARAMETER OpenSslDir
    Folder holding libssl-1_1-x64.dll and libcrypto-1_1-x64.dll. Only used with a
    Qt 5.15 kit: Qt 5 has no TLS backend, so token validation needs OpenSSL 1.1 next
    to HQDFM.exe. Defaults to DEMO_OPENSSL_DIR, then the Qt kit itself.

.EXAMPLE
    pnpm build
    pnpm build -- -SkipQt
    pnpm build -- -QtDir D:\Qt\5.15.2\msvc2019_64
#>
param(
    [switch]$SkipQt,
    [switch]$SkipAddon,
    [switch]$SkipDeploy,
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

# Returns $null when the directory is not a usable Qt installation, otherwise its
# normalised path and major version. Qt 5 and Qt 6 keep their CMake packages in
# different folders, which is also how the two are told apart here.
function Test-QtKit([string]$dir) {
    if ([string]::IsNullOrWhiteSpace($dir)) { return $null }
    $trimmed = $dir.TrimEnd('\')
    if (Test-Path -LiteralPath (Join-Path $trimmed 'lib\cmake\Qt6\Qt6Config.cmake')) {
        return [pscustomobject]@{ Path = $trimmed; Major = 6 }
    }
    if (Test-Path -LiteralPath (Join-Path $trimmed 'lib\cmake\Qt5\Qt5Config.cmake')) {
        return [pscustomobject]@{ Path = $trimmed; Major = 5 }
    }
    return $null
}

# Finds a Qt installation to build apps/qt-demo against. Qt 5.15 is preferred: it is
# the kit the DFM team's toolchain pins, so the binary we hand them must be built the
# same way. Qt 6.5+ is the fallback for machines without Qt 5. The CMake side repeats
# the same preference.
function Resolve-QtDir([string]$explicitDir) {
    if (-not [string]::IsNullOrWhiteSpace($explicitDir)) {
        $kit = Test-QtKit $explicitDir
        if ($null -eq $kit) {
            throw "QtDir '$explicitDir' contains neither lib\cmake\Qt6\Qt6Config.cmake nor lib\cmake\Qt5\Qt5Config.cmake"
        }
        return $kit.Path
    }
    foreach ($candidate in @($env:Qt5_DIR, $env:QTDIR, $env:Qt6_DIR)) {
        $kit = Test-QtKit $candidate
        if ($null -ne $kit) { return $kit.Path }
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
                    $kit = Test-QtKit (Join-Path $_.FullName $kitName)
                    if ($null -ne $kit) {
                        [pscustomobject]@{ Path = $kit.Path; Major = $kit.Major; Version = $version }
                    }
                }
            }
    }

    $selected = @(
        @($kits | Where-Object { $_.Major -eq 5 -and $_.Version -ge [version]'5.15' } | Sort-Object Version -Descending) +
        @($kits | Where-Object { $_.Major -eq 6 -and $_.Version -ge [version]'6.5' } | Sort-Object Version -Descending)
    ) | Select-Object -First 1
    if ($null -ne $selected) { return $selected.Path }

    throw 'Qt was not found. Install Qt 5.15 (msvc2019_64) or Qt 6.5+ (msvc2022_64), set Qt5_DIR / Qt6_DIR / QTDIR, or pass -QtDir <path>, e.g. -QtDir D:\Qt\5.15.2\msvc2019_64'
}

function Invoke-External([string]$file, [string[]]$arguments, [string]$what) {
    & $file @arguments
    if ($LASTEXITCODE -ne 0) {
        throw "$what failed with exit code $LASTEXITCODE"
    }
}

# Qt 5.15 has no TLS backend of its own: QSslSocket needs OpenSSL 1.1.x next to the
# exe, otherwise token validation can only report "TLS initialization failed".
# Qt 6 official builds use Schannel, which is why this only matters for the Qt 5 kit.
# Sources, in order: DEMO_OPENSSL_DIR, the kit's own bin, the Qt installer's
# Tools\OpenSSL\Win_x64\bin.
function Deploy-OpenSsl([string]$qtDir, [string]$exeDir) {
    $names = @('libssl-1_1-x64.dll', 'libcrypto-1_1-x64.dll')
    $sources = @(
        $env:DEMO_OPENSSL_DIR,
        (Join-Path $qtDir 'bin'),
        (Join-Path $qtDir '..\..\Tools\OpenSSL\Win_x64\bin')
    ) | Where-Object { -not [string]::IsNullOrWhiteSpace($_) }
    foreach ($source in $sources) {
        $found = @($names | ForEach-Object { Join-Path $source $_ } | Where-Object { Test-Path -LiteralPath $_ })
        if ($found.Count -eq $names.Count) {
            foreach ($file in $found) { Copy-Item -LiteralPath $file -Destination $exeDir -Force }
            Write-Ok "OpenSSL runtime copied from $source"
            return $true
        }
    }
    return $false
}

# The Qt DLL an exe imports is stamped into its import table as plain ASCII.
function Get-QtMajorOf([string]$exePath) {
    $ascii = [System.Text.Encoding]::ASCII.GetString([System.IO.File]::ReadAllBytes($exePath))
    if ($ascii.Contains('Qt6Core.dll')) { return 6 }
    if ($ascii.Contains('Qt5Core.dll')) { return 5 }
    return 0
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

    $exe = Join-Path $buildDir 'bin\HQDFM.exe'
    if (-not (Test-Path -LiteralPath $exe)) { throw "expected $exe" }
    Write-Ok $exe

    if ((Get-QtMajorOf $exe) -eq 5 -and -not (Deploy-OpenSsl $qt (Split-Path -Parent $exe))) {
        Write-Warning 'Qt 5.15 needs OpenSSL 1.1 (libssl-1_1-x64.dll + libcrypto-1_1-x64.dll) next to HQDFM.exe for token validation; without it the session strip reports "TLS initialization failed". Point DEMO_OPENSSL_DIR at a folder that has both files (the real HQDFM install ships them) or pass -OpenSslDir.'
    }

    if (-not $SkipDeploy) {
        Write-Step 'Deploying the Qt runtime next to HQDFM.exe (windeployqt)'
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
Write-Host "  Qt app      apps\qt-demo\build\bin\HQDFM.exe"
Write-Host "  Native      packages\win32-host\build\Release\win32_host.node"
Write-Host "  Shell       apps\electron-shell\dist"
Write-Host "  Next        pnpm dev"
