#Requires -Version 7.0
<#
.SYNOPSIS
    Reproduces and measures the native-child presentation after window lifecycle events.

.DESCRIPTION
    Attaches the Qt window, captures a baseline, then drives one transition at a time
    (minimize/restore, another app covering the shell, switching tabs away and back,
    resizing) and compares the workspace pixels against the baseline.

    A hit test proves routing and a widget paint log proves Qt ran; neither proves the
    composited result is correct. This script only looks at real pixels.

.PARAMETER Mode
    Compositor profile passed to the shell (A|B|C|D). Defaults to B.

.PARAMETER Scenario
    Comma separated: minimize,occlusion,tab,resize or all.

.EXAMPLE
    pnpm presentation-check
#>
param(
    [string]$Mode = 'B',
    [string]$Scenario = 'all',
    [int]$Port = 9371,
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
if (-not ('PresentationNative' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class PresentationNative {
    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int cmd);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extra);
    [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
}
'@
}

# A real click is the only reliable way to take the foreground back from another
# application: SetForegroundWindow is refused when the caller is not the foreground
# process, which is exactly the situation an occlusion test creates.
function Invoke-RealClick([IntPtr]$Handle, [int]$OffsetX, [int]$OffsetY) {
    $rect = New-Object PresentationNative+RECT
    if (-not [PresentationNative]::GetWindowRect($Handle, [ref]$rect)) { return $false }
    [void][PresentationNative]::SetCursorPos($rect.Left + $OffsetX, $rect.Top + $OffsetY)
    Start-Sleep -Milliseconds 120
    [PresentationNative]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)  # LEFTDOWN
    Start-Sleep -Milliseconds 60
    [PresentationNative]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)  # LEFTUP
    return $true
}

$screenshots = Join-Path $root 'artifacts\screenshots'
$reports = Join-Path $root 'artifacts\test-report'
New-Item -ItemType Directory -Path $screenshots, $reports -Force | Out-Null

function Get-RegionDiff {
    param([string]$BeforePath, [string]$AfterPath, $Rect, [double]$Dpr)
    $a = [System.Drawing.Bitmap]::FromFile($BeforePath)
    $b = [System.Drawing.Bitmap]::FromFile($AfterPath)
    try {
        $x = [Math]::Max(0, [int]($Rect.x * $Dpr))
        $y = [Math]::Max(0, [int]($Rect.y * $Dpr))
        $w = [Math]::Min([int]($Rect.width * $Dpr), [Math]::Min($a.Width, $b.Width) - $x)
        $h = [Math]::Min([int]($Rect.height * $Dpr), [Math]::Min($a.Height, $b.Height) - $y)
        $total = 0
        $changed = 0
        $marker = 0
        $dark = 0
        $black = 0
        $content = 0
        for ($py = $y; $py -lt ($y + $h); $py += 4) {
            for ($px = $x; $px -lt ($x + $w); $px += 4) {
                $ca = $a.GetPixel($px, $py)
                $cb = $b.GetPixel($px, $py)
                $total += 1
                $delta = [Math]::Max([Math]::Abs($ca.R - $cb.R), [Math]::Max([Math]::Abs($ca.G - $cb.G), [Math]::Abs($ca.B - $cb.B)))
                if ($delta -gt 24) { $changed += 1 }
                if ($cb.R -gt 200 -and $cb.G -lt 80 -and $cb.B -gt 200) { $marker += 1 }
                if ($cb.R -lt 45 -and $cb.G -lt 45 -and $cb.B -lt 45) { $dark += 1 }
                # An abandoned native surface is not "dark grey", it is unpainted:
                # pure black over a large area, which is what the lost pixels look like.
                if ($cb.R -lt 8 -and $cb.G -lt 8 -and $cb.B -lt 8) { $black += 1 }
                # How much of the surface carries actual content: text, card borders,
                # the clock, the GL highlight. Coverage is what a lost surface takes
                # away, and it stays constant while an animated widget inside it moves.
                if ([Math]::Max($cb.R, [Math]::Max($cb.G, $cb.B)) -gt 140) { $content += 1 }
            }
        }
        if ($total -eq 0) { return $null }
        return [ordered]@{
            samples         = $total
            changedFraction = [Math]::Round($changed / $total, 4)
            markerFraction  = [Math]::Round($marker / $total, 4)
            darkFraction    = [Math]::Round($dark / $total, 4)
            blackFraction   = [Math]::Round($black / $total, 4)
            contentFraction = [Math]::Round($content / $total, 4)
        }
    } finally {
        $a.Dispose(); $b.Dispose()
    }
}

function Invoke-Capture {
    param([string]$Hwnd, [string]$Out)
    & pwsh -NoProfile -File (Join-Path $root 'scripts\capture-window.ps1') -Hwnd $Hwnd -Out $Out -Foreground | Out-Null
}

$env:DEMO_COMPOSITOR_MODE = $Mode
$env:DEMO_QT_EXE = $qtExe
$env:QT_DEMO_PAINT_MARKER = '1'
$logDir = Join-Path $env:TEMP 'native-embed-presentation'
New-Item -ItemType Directory -Path $logDir -Force | Out-Null
$stdout = Join-Path $logDir "mode-$Mode.out.log"
$stderr = Join-Path $logDir "mode-$Mode.err.log"

$proc = Start-Process -FilePath $electron -ArgumentList 'apps/electron-shell', "--remote-debugging-port=$Port" `
    -NoNewWindow -PassThru -RedirectStandardOutput $stdout -RedirectStandardError $stderr

$scenarios = if ($Scenario -eq 'all') { @('minimize', 'occlusion', 'tab', 'resize') } else { $Scenario.Split(',') | ForEach-Object { $_.Trim() } }
$results = @()
$baseline = $null
$snapshot = $null

try {
    $ready = $false
    for ($i = 0; $i -lt 80; $i++) {
        try { $null = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/json/version" -TimeoutSec 2; $ready = $true; break } catch { Start-Sleep -Milliseconds 500 }
    }
    if (-not $ready) { throw 'DevTools port never opened' }

    Write-Step 'Attaching'
    $probe = (& node (Join-Path $root 'scripts\lib\gpu-probe.mjs') "$Port" 3000) | ConvertFrom-Json
    $snapshot = $probe.snapshot
    $hwnd = [IntPtr]::new([Convert]::ToInt64(($snapshot.windowHwnd -replace '^0x', ''), 16))

    $before = Join-Path $screenshots "lifecycle-$Mode-before.png"
    Invoke-Capture -Hwnd $snapshot.windowHwnd -Out $before
    Write-Host "    baseline: $before"

    # A baseline that does not contain the Qt paint marker means something is
    # covering the shell (a leftover window from an earlier run) -- or that this
    # compositor profile loses the native surface before the first transition, which
    # is exactly what mode C does. Either way every later comparison would be
    # meaningless, so record it as the result instead of pretending to measure.
    $baselineDiff = Get-RegionDiff -BeforePath $before -AfterPath $before -Rect $snapshot.workspace -Dpr ([double]$snapshot.devicePixelRatio)
    $baselineBroken = $baselineDiff.markerFraction -lt 0.0015
    if ($baselineBroken) {
        Write-Host "    baseline has no Qt pixels - the surface is already lost before any transition" -ForegroundColor Yellow
        $results += [ordered]@{
            scenario   = 'baseline'
            verdict    = 'wiped'
            lostArea   = 1
            diff       = $baselineDiff
            state      = [ordered]@{ state = $snapshot.state; attached = $snapshot.attached }
            foreground = ''
            screenshot = "artifacts/screenshots/lifecycle-$Mode-before.png"
            note       = 'baseline itself has no Qt pixels; transitions were not measured'
        }
    }

    $coverPids = @()

    foreach ($name in $(if ($baselineBroken) { @() } else { $scenarios })) {
        $after = Join-Path $screenshots "lifecycle-$Mode-after-$name.png"
        Write-Step "Scenario $name"
        switch ($name) {
            'minimize' {
                [void][PresentationNative]::ShowWindow($hwnd, 6)   # SW_MINIMIZE
                Start-Sleep -Milliseconds 1500
                [void][PresentationNative]::ShowWindow($hwnd, 9)   # SW_RESTORE
                [void][PresentationNative]::SetForegroundWindow($hwnd)
                Start-Sleep -Milliseconds 1800
            }
            'occlusion' {
                # A plain console window is the cover: unlike Notepad (single
                # instance, forwards to a resident process and therefore survives a
                # kill) it is one process, one window, and dies with Stop-Process.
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
                    [void][PresentationNative]::ShowWindow($coverHwnd, 3)  # SW_MAXIMIZE
                    [void][PresentationNative]::SetForegroundWindow($coverHwnd)
                }
                Start-Sleep -Milliseconds 1200
                # Click the shell like a user would; SetForegroundWindow alone is
                # refused after another app owns the foreground.
                [void](Invoke-RealClick -Handle $hwnd -OffsetX 500 -OffsetY 300)
                Start-Sleep -Milliseconds 1800
                [void][PresentationNative]::BringWindowToTop($hwnd)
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
                # Shrink and restore through the real window, i.e. the path a user takes.
                [void][PresentationNative]::SetWindowPos($hwnd, [IntPtr]::Zero, 160, 0, 900, 700, 0x0004)  # SWP_NOZORDER
                Start-Sleep -Milliseconds 1200
                [void][PresentationNative]::SetWindowPos($hwnd, [IntPtr]::Zero, 160, 0, 1280, 816, 0x0004)
                Start-Sleep -Milliseconds 1800
            }
        }

        Invoke-Capture -Hwnd $snapshot.windowHwnd -Out $after
        $dpr = [double]$snapshot.devicePixelRatio
        if ($dpr -le 0) { $dpr = 1.0 }
        $diff = Get-RegionDiff -BeforePath $before -AfterPath $after -Rect $snapshot.workspace -Dpr $dpr
        $state = (& node (Join-Path $root 'scripts\lib\cdp-eval.mjs') "$Port" "const s = await window.embedApi.getSnapshot(); return { state: s.state, attached: s.attached, hostVisible: s.hostVisible, expose: s.log.filter(e => /expose/i.test(e.message)).slice(-4).map(e => e.message) };" ) | ConvertFrom-Json
        # Verdict logic, in order:
        #   wiped -- the Qt paint marker is gone, so the surface is not drawn at all;
        #   dirty -- the marker is there but a large share of the drawn content is
        #            missing compared with the baseline;
        #   clean -- otherwise.
        # A plain pixel diff cannot be the criterion: the workspace carries a live GL
        # triangle now, so up to 2% of pixels legitimately differ every frame while
        # coverage stays at 3.0%. What a lost surface takes away is *coverage*, and
        # coverage is stable under animation.
        $contentRatio = if ($baselineDiff.contentFraction -gt 0) {
            [Math]::Round($diff.contentFraction / $baselineDiff.contentFraction, 4)
        } else { 0 }
        $lostArea = [Math]::Round(1 - $contentRatio, 4)
        $verdict = if ($diff.markerFraction -lt 0.0015) { 'wiped' } elseif ($contentRatio -lt 0.75) { 'dirty' } else { 'clean' }
        $foreground = [PresentationNative]::GetForegroundWindow().ToInt64()
        $results += [ordered]@{
            scenario    = $name
            verdict     = $verdict
            lostArea    = $lostArea
            diff        = $diff
            state       = $state
            foreground  = ('0x{0:X}' -f $foreground)
            screenshot  = "artifacts/screenshots/lifecycle-$Mode-after-$name.png"
        }
        Write-Host ("    content={0:P2} (baseline {1:P2}, ratio {2:P2}) marker={3:P2} -> {4}" -f $diff.contentFraction, $baselineDiff.contentFraction, $contentRatio, $diff.markerFraction, $verdict)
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
    if ($coverPids) {
        foreach ($coverPid in $coverPids) { Stop-Process -Id $coverPid -Force -ErrorAction SilentlyContinue }
    }
    $env:DEMO_COMPOSITOR_MODE = $null
    $env:QT_DEMO_PAINT_MARKER = $null
}

$report = [ordered]@{
    generatedAt = (Get-Date).ToString('o')
    mode = $Mode
    baseline = "artifacts/screenshots/lifecycle-$Mode-before.png"
    scenarios = $results
}
$outFile = Join-Path $reports "presentation-$Mode.json"
$report | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $outFile -Encoding utf8

Write-Step 'Result'
Write-Host ("{0,-10} {1,-8} {2}" -f 'scenario', 'verdict', 'lost area')
foreach ($r in $results) { Write-Host ("{0,-10} {1,-8} {2:P2}" -f $r.scenario, $r.verdict, $r.lostArea) }
Write-Host ""
Write-Host "report: $outFile"
