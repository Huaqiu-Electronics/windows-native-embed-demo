#Requires -Version 7.0
<#
.SYNOPSIS
    Proves that a DOM WebGL canvas and the Qt window's OpenGL surface can animate in
    the same tab, and keep animating across window lifecycle transitions.

.DESCRIPTION
    Both sides count the frames they actually drew. One sample of each counter before
    and after a transition is enough to tell "still animating" from "frozen": the
    numbers have to keep climbing, no matter which window came and went.

    Pixels are checked by the presentation script; this one answers a different
    question, so it only looks at frame counters plus one screenshot per step.

.PARAMETER Mode
    Compositor profile passed to the shell (A|B|C|D). Defaults to B.

.EXAMPLE
    pnpm gl-coexist
#>
param(
    [string]$Mode = 'B',
    [string]$Scenario = 'all',
    [int]$Port = 9373,
    [int]$SampleMs = 1200,
    [switch]$NoBuild
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

function Write-Step([string]$text) {
    Write-Host ""
    Write-Host "==> $text" -ForegroundColor Cyan
}

$electron = Join-Path $root 'node_modules\electron\dist\electron.exe'
$qtExe = Join-Path $root 'apps\qt-demo\build\bin\HQDFM.exe'
if (-not (Test-Path -LiteralPath $electron)) { throw 'electron is not installed' }
if (-not (Test-Path -LiteralPath $qtExe)) { throw "missing $qtExe - run a full build first" }

if (-not $NoBuild) {
    & pwsh -NoProfile -File (Join-Path $PSScriptRoot 'build.ps1') -SkipAddon -SkipDeploy
    if ($LASTEXITCODE -ne 0) { throw 'build failed' }
}

Add-Type -AssemblyName System.Drawing
if (-not ('GlCheckNative' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class GlCheckNative {
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int cmd);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extra);
    [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
}
'@
}

function Invoke-RealClick([IntPtr]$Handle, [int]$OffsetX, [int]$OffsetY) {
    $rect = New-Object GlCheckNative+RECT
    if (-not [GlCheckNative]::GetWindowRect($Handle, [ref]$rect)) { return $false }
    [void][GlCheckNative]::SetCursorPos($rect.Left + $OffsetX, $rect.Top + $OffsetY)
    Start-Sleep -Milliseconds 120
    [GlCheckNative]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 60
    [GlCheckNative]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
    return $true
}

$screenshots = Join-Path $root 'artifacts\screenshots'
$reports = Join-Path $root 'artifacts\test-report'
New-Item -ItemType Directory -Path $screenshots, $reports -Force | Out-Null

function Invoke-Capture {
    param([string]$Hwnd, [string]$Out)
    & pwsh -NoProfile -File (Join-Path $root 'scripts\capture-window.ps1') -Hwnd $Hwnd -Out $Out -Foreground | Out-Null
}

# One round trip that returns both counters: the Qt window is asked to ping, which
# answers with its GL frame count, and the renderer's WebGL loop is read from the
# global the badge keeps.
$sampleBody = @'
const snapshot = await window.embedApi.ping();
const dom = window.__domGl ?? null;
return {
  state: snapshot.state,
  attached: snapshot.attached,
  hostVisible: snapshot.hostVisible,
  qt: snapshot.qtGl,
  dom: dom ? { frames: dom.frames, vendor: dom.vendor, renderer: dom.renderer, version: dom.version, error: dom.error, contextLost: dom.contextLost } : null,
};
'@

function Get-GlSample {
    param([int]$Port)
    $json = & node (Join-Path $root 'scripts\lib\cdp-eval.mjs') "$Port" $sampleBody
    if ($LASTEXITCODE -ne 0) { throw 'gl sample failed' }
    return $json | ConvertFrom-Json
}

$env:DEMO_COMPOSITOR_MODE = $Mode
$env:DEMO_QT_EXE = $qtExe
$env:QT_DEMO_PAINT_MARKER = '1'
$logDir = Join-Path $env:TEMP 'native-embed-gl'
New-Item -ItemType Directory -Path $logDir -Force | Out-Null
$stdout = Join-Path $logDir "mode-$Mode.out.log"
$stderr = Join-Path $logDir "mode-$Mode.err.log"

$proc = Start-Process -FilePath $electron -ArgumentList 'apps/electron-shell', "--remote-debugging-port=$Port" `
    -NoNewWindow -PassThru -RedirectStandardOutput $stdout -RedirectStandardError $stderr

$scenarios = if ($Scenario -eq 'all') { @('attach', 'minimize', 'occlusion', 'tab', 'resize') } else { $Scenario.Split(',') | ForEach-Object { $_.Trim() } }
$results = @()
$snapshot = $null
$coverPids = @()

try {
    $ready = $false
    for ($i = 0; $i -lt 80; $i++) {
        try { $null = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/json/version" -TimeoutSec 2; $ready = $true; break } catch { Start-Sleep -Milliseconds 500 }
    }
    if (-not $ready) { throw 'DevTools port never opened' }

    Write-Step 'Attaching'
    $probe = (& node (Join-Path $root 'scripts\lib\gpu-probe.mjs') "$Port" 2500) | ConvertFrom-Json
    $snapshot = $probe.snapshot
    $hwnd = [IntPtr]::new([Convert]::ToInt64(($snapshot.windowHwnd -replace '^0x', ''), 16))

    $first = Get-GlSample -Port $Port
    if ($first.state -ne 'ATTACHED') { throw "Qt did not attach (state=$($first.state))" }
    Write-Host ("    qt gl : {0}" -f ($first.qt.renderer))
    Write-Host ("    dom gl: {0}" -f ($first.dom.renderer))

    foreach ($name in $scenarios) {
        Write-Step "Scenario $name"
        switch ($name) {
            'attach' {
                # Nothing to do: the window has just been attached, this sample pair
                # measures the steady state directly after the transition.
            }
            'minimize' {
                [void][GlCheckNative]::ShowWindow($hwnd, 6)   # SW_MINIMIZE
                Start-Sleep -Milliseconds 1500
                [void][GlCheckNative]::ShowWindow($hwnd, 9)   # SW_RESTORE
                [void][GlCheckNative]::SetForegroundWindow($hwnd)
                Start-Sleep -Milliseconds 1800
            }
            'occlusion' {
                $cover = Start-Process -FilePath $env:ComSpec -ArgumentList '/k' -PassThru
                $coverPids += $cover.Id
                $coverHwnd = [IntPtr]::Zero
                for ($i = 0; $i -lt 20; $i++) {
                    Start-Sleep -Milliseconds 150
                    $cover.Refresh()
                    if ($cover.HasExited) { break }
                    if ($cover.MainWindowHandle -ne [IntPtr]::Zero) { $coverHwnd = $cover.MainWindowHandle; break }
                }
                if ($coverHwnd -ne [IntPtr]::Zero) {
                    [void][GlCheckNative]::ShowWindow($coverHwnd, 3)  # SW_MAXIMIZE
                    [void][GlCheckNative]::SetForegroundWindow($coverHwnd)
                }
                Start-Sleep -Milliseconds 1200
                [void](Invoke-RealClick -Handle $hwnd -OffsetX 500 -OffsetY 300)
                Start-Sleep -Milliseconds 1800
                [void][GlCheckNative]::BringWindowToTop($hwnd)
                Stop-Process -Id $cover.Id -Force -ErrorAction SilentlyContinue
                Start-Sleep -Milliseconds 600
            }
            'tab' {
                & node (Join-Path $root 'scripts\lib\cdp-eval.mjs') "$Port" "const t=[...document.querySelectorAll('button')].find(b=>/Another Tab/.test(b.textContent)); t.click(); return 'ok';" | Out-Null
                Start-Sleep -Milliseconds 1200
                & node (Join-Path $root 'scripts\lib\cdp-eval.mjs') "$Port" "const t=[...document.querySelectorAll('button')].find(b=>/Qt Workspace/.test(b.textContent)); t.click(); return 'ok';" | Out-Null
                Start-Sleep -Milliseconds 1800
            }
            'resize' {
                [void][GlCheckNative]::SetWindowPos($hwnd, [IntPtr]::Zero, 160, 0, 900, 700, 0x0004)
                Start-Sleep -Milliseconds 1200
                [void][GlCheckNative]::SetWindowPos($hwnd, [IntPtr]::Zero, 160, 0, 1280, 816, 0x0004)
                Start-Sleep -Milliseconds 1800
            }
        }

        $before = Get-GlSample -Port $Port
        Start-Sleep -Milliseconds $SampleMs
        $after = Get-GlSample -Port $Port

        $qtDelta = if ($before.qt -and $after.qt) { [int]$after.qt.frames - [int]$before.qt.frames } else { -1 }
        $domDelta = if ($before.dom -and $after.dom) { [int]$after.dom.frames - [int]$before.dom.frames } else { -1 }
        # A 60 Hz surface over a 1.2 s window should draw ~70 frames; anything that is
        # merely non-zero is accepted, a stalled surface (0) never is.
        $ok = $qtDelta -gt 0 -and $domDelta -gt 0 -and
              -not [string]::IsNullOrWhiteSpace($after.qt.renderer) -and
              [string]::IsNullOrEmpty($after.qt.error) -and
              $after.dom.contextLost -eq $false

        $shot = Join-Path $screenshots "gl-$Mode-after-$name.png"
        Invoke-Capture -Hwnd $snapshot.windowHwnd -Out $shot

        $results += [ordered]@{
            scenario   = $name
            pass       = $ok
            qtDelta    = $qtDelta
            domDelta   = $domDelta
            state      = $after.state
            qt         = $after.qt
            dom        = $after.dom
            screenshot = "artifacts/screenshots/gl-$Mode-after-$name.png"
        }
        Write-Host ("    qt +{0} frames, dom +{1} frames -> {2}" -f $qtDelta, $domDelta, ($(if ($ok) { 'PASS' } else { 'FAIL' })))
    }
} finally {
    try { & node (Join-Path $root 'scripts\lib\cdp-eval.mjs') "$Port" "await window.embedApi.close(); return 'closing';" | Out-Null } catch { }
    Start-Sleep -Seconds 2
    if (-not $proc.HasExited) { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue }
    if ($snapshot -and $snapshot.pid) { Stop-Process -Id ([int]$snapshot.pid) -Force -ErrorAction SilentlyContinue }
    # The binary is HQDFM.exe now, so match on the full path: a real HQDFM install
    # that happens to be running must never be swept up by this cleanup.
    Get-Process -Name 'HQDFM' -ErrorAction SilentlyContinue |
        Where-Object { try { $_.Path -eq $qtExe } catch { $false } } |
        Stop-Process -Force -ErrorAction SilentlyContinue
    foreach ($coverPid in $coverPids) { Stop-Process -Id $coverPid -Force -ErrorAction SilentlyContinue }
    $env:DEMO_COMPOSITOR_MODE = $null
    $env:QT_DEMO_PAINT_MARKER = $null
}

$passed = @($results | Where-Object { $_.pass }).Count
$report = [ordered]@{
    generatedAt = (Get-Date).ToString('o')
    mode        = $Mode
    qtGl        = if ($results.Count -gt 0) { $results[0].qt } else { $null }
    domGl       = if ($results.Count -gt 0) { $results[0].dom } else { $null }
    passed      = $passed
    total       = $results.Count
    scenarios   = $results
}
$outFile = Join-Path $reports "gl-coexist-$Mode.json"
$report | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $outFile -Encoding utf8

Write-Step 'Result'
Write-Host ("{0,-10} {1,-6} {2,-10} {3}" -f 'scenario', 'pass', 'qt frames', 'dom frames')
foreach ($r in $results) { Write-Host ("{0,-10} {1,-6} {2,-10} {3}" -f $r.scenario, $r.pass, $r.qtDelta, $r.domDelta) }
Write-Host ""
Write-Host "report: $outFile"
if ($passed -ne $results.Count) { exit 1 }
