#Requires -Version 7.0
<#
.SYNOPSIS
    Reports everything this demo needs, and whether each piece is present.

.DESCRIPTION
    Exit code 0 = ready to build. Exit code 1 = at least one blocking problem.

.EXAMPLE
    pnpm doctor
#>
param(
    [string]$QtDir = ''
)

$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

$script:problems = 0

function Write-Check([string]$name, [bool]$ok, [string]$detail, [switch]$Fatal) {
    $mark = if ($ok) { 'PASS' } else { 'FAIL' }
    $color = if ($ok) { 'Green' } else { 'Red' }
    Write-Host ("[{0}] {1,-28} {2}" -f $mark, $name, $detail) -ForegroundColor $color
    if (-not $ok -and $Fatal) { $script:problems++ }
}

Write-Host 'Windows native embed demo — environment check' -ForegroundColor Cyan
Write-Host ("  repository: {0}" -f $root)
Write-Host ''

# ------------------------------------------------------------------- OS / Node
$os = Get-CimInstance Win32_OperatingSystem
Write-Check 'Windows' ($os.Caption -like '*Windows*') ("{0} {1} (build {2}, {3})" -f $os.Caption, $os.Version, $os.BuildNumber, $env:PROCESSOR_ARCHITECTURE)
Write-Check 'Architecture' ($env:PROCESSOR_ARCHITECTURE -eq 'AMD64') ("{0} — the demo is x64 only" -f $env:PROCESSOR_ARCHITECTURE) -Fatal

$node = Get-Command node -ErrorAction SilentlyContinue
Write-Check 'Node.js' ($null -ne $node) ($(if ($node) { & node --version } else { 'not found' })) -Fatal
$pnpm = Get-Command pnpm -ErrorAction SilentlyContinue
Write-Check 'pnpm' ($null -ne $pnpm) ($(if ($pnpm) { & pnpm --version } else { 'not found' })) -Fatal

# ------------------------------------------------------------------------ MSVC
$vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
$vsPath = ''
if (Test-Path -LiteralPath $vswhere) {
    $vsPath = & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
}
Write-Check 'C++ compiler (MSVC)' (-not [string]::IsNullOrWhiteSpace($vsPath)) ($(if ($vsPath) { $vsPath } else { 'Visual Studio with the C++ workload not found' })) -Fatal

# ------------------------------------------------------------------------ CMake
$cmake = Get-Command cmake -ErrorAction SilentlyContinue
Write-Check 'CMake' ($null -ne $cmake) ($(if ($cmake) { (& cmake --version | Select-Object -First 1) } else { 'not found' })) -Fatal
$ninja = Get-Command ninja -ErrorAction SilentlyContinue

# --------------------------------------------------------------------------- Qt
# Qt 5.15 is the default (the DFM team's toolchain); Qt 6.5+ is accepted too. The
# CMake side and scripts/build.ps1 repeat the same preference order.
function Resolve-Qt([string]$explicitDir) {
    if (-not [string]::IsNullOrWhiteSpace($explicitDir)) {
        if (Test-Path -LiteralPath (Join-Path $explicitDir 'lib\cmake\Qt6\Qt6Config.cmake')) { return $explicitDir.TrimEnd('\') }
        if (Test-Path -LiteralPath (Join-Path $explicitDir 'lib\cmake\Qt5\Qt5Config.cmake')) { return $explicitDir.TrimEnd('\') }
        return ''
    }
    foreach ($candidate in @($env:Qt5_DIR, $env:Qt6_DIR, $env:QTDIR)) {
        if (-not [string]::IsNullOrWhiteSpace($candidate)) {
            $trimmed = $candidate.TrimEnd('\')
            if (Test-Path -LiteralPath (Join-Path $trimmed 'lib\cmake\Qt6\Qt6Config.cmake')) { return $trimmed }
            if (Test-Path -LiteralPath (Join-Path $trimmed 'lib\cmake\Qt5\Qt5Config.cmake')) { return $trimmed }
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
                foreach ($kit in @('msvc2022_64', 'msvc2019_64')) {
                    $path = Join-Path $_.FullName $kit
                    $isQt6 = Test-Path -LiteralPath (Join-Path $path 'lib\cmake\Qt6\Qt6Config.cmake')
                    $isQt5 = Test-Path -LiteralPath (Join-Path $path 'lib\cmake\Qt5\Qt5Config.cmake')
                    if ($isQt6 -or $isQt5) {
                        [pscustomobject]@{ Path = $path; Major = $version.Major; Version = $version }
                    }
                }
            }
    }
    $selected = @(
        @($kits | Where-Object { $_.Major -eq 5 -and $_.Version -ge [version]'5.15' } | Sort-Object Version -Descending) +
        @($kits | Where-Object { $_.Major -eq 6 -and $_.Version -ge [version]'6.5' } | Sort-Object Version -Descending)
    ) | Select-Object -First 1
    if ($null -ne $selected) { return $selected.Path }
    return ''
}

$qt = Resolve-Qt $QtDir
Write-Check 'Qt (x64 MSVC kit)' (-not [string]::IsNullOrWhiteSpace($qt)) ($(if ($qt) { $qt } else { 'not found — install Qt 5.15 or Qt 6.5+, set Qt5_DIR/Qt6_DIR or pass -QtDir' })) -Fatal

$widgets = ''
if ($qt) {
    $widgets = @(
        (Join-Path $qt 'lib\Qt6Widgets.lib'),
        (Join-Path $qt 'lib\Qt5Widgets.lib')
    ) | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
}
Write-Check 'Qt Widgets' (-not [string]::IsNullOrWhiteSpace($widgets)) ($(if ($widgets) { $widgets } else { 'Qt6Widgets.lib / Qt5Widgets.lib not found' })) -Fatal
$windeployqt = ''
if ($qt) { $windeployqt = Join-Path $qt 'bin\windeployqt.exe' }
Write-Check 'windeployqt' (Test-Path -LiteralPath $windeployqt) ($(if (Test-Path -LiteralPath $windeployqt) { $windeployqt } else { 'not found next to the Qt kit' }))

# -------------------------------------------------------------------- artefacts
$deps = Test-Path -LiteralPath (Join-Path $root 'node_modules')
Write-Check 'pnpm install' $deps ($(if ($deps) { 'node_modules present' } else { 'run pnpm install' })) -Fatal

$electronExe = Join-Path $root 'node_modules\electron\dist\electron.exe'
Write-Check 'Electron runtime' (Test-Path -LiteralPath $electronExe) ($(if (Test-Path -LiteralPath $electronExe) { & (Join-Path $root 'node_modules\.bin\electron.cmd') --version } else { 'electron binary not downloaded (pnpm approve-builds)' }))

$addonPath = Join-Path $root 'packages\win32-host\build\Release\win32_host.node'
$addonOk = Test-Path -LiteralPath $addonPath
$addonDetail = if ($addonOk) { 'built' } else { 'not built yet — pnpm build' }
if ($addonOk) {
    try {
        $loaded = & node -e "const m=require(process.argv[1]); process.stdout.write(Object.keys(m).length + ' exports')" $addonPath 2>&1
        $addonDetail = "built ($loaded)"
    } catch {
        $addonOk = $false
        $addonDetail = 'present but failed to load'
    }
}
Write-Check 'Native addon' $addonOk $addonDetail

$qtExe = Join-Path $root 'apps\qt-demo\build\bin\HQDFM.exe'
Write-Check 'Qt application' (Test-Path -LiteralPath $qtExe) ($(if (Test-Path -LiteralPath $qtExe) { 'built' } else { 'not built yet — pnpm build' }))

$shellMain = Join-Path $root 'apps\electron-shell\dist\main\index.js'
Write-Check 'Electron bundles' (Test-Path -LiteralPath $shellMain) ($(if (Test-Path -LiteralPath $shellMain) { 'built' } else { 'not built yet — pnpm build' }))

Write-Host ''
if ($script:problems -eq 0) {
    Write-Host 'Environment looks usable.' -ForegroundColor Green
    exit 0
}
Write-Host "$($script:problems) blocking problem(s) found." -ForegroundColor Red
exit 1
