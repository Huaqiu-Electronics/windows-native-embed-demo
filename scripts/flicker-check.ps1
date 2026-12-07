#Requires -Version 7.0
<#
.SYNOPSIS
    Proves the embedded Qt pane never shows a blank frame while it is being used.

.DESCRIPTION
    The bug this guards against does not exist inside either process, so neither
    of them can see it: a child HWND has no redirection surface of its own, its
    pixels live in the host window's surface, and every frame the host commits is
    painted over the child. The window is only visible again once Qt repaints, so
    on the wire the defect looks like "the whole workspace is replaced by the
    page's own background for exactly one frame". It used to happen on every
    click and keystroke, because this shell writes a line to its event log for
    each of them.

    The only instrument that can see it is the composited desktop itself, which is
    what Desktop Duplication hands out (the same path OBS records through). BitBlt
    of the screen does not see it -- that was the reason the first two rounds of
    fixes looked "clean" while the pane still blinked.

    What the script does, from outside both processes:

      1. starts the shell, attaches the Qt demo, reads the Qt trace to learn the
         pane rectangle and the widget positions in physical pixels,
      2. records the desktop at 60 fps while it is idle, while the "+" button is
         clicked with the real mouse, and while the text field is typed into with
         the real keyboard,
      3. measures the mean luma of the pane in every recorded frame and counts the
         frames that fall far below the ordinary level -- those are the blank ones,
      4. checks the structural half of the fix: the host frame carries
         WS_CLIPCHILDREN while attached and gets its old style back on detach.

    ffmpeg is required for the recording. The script looks for it in
    $env:FLICKER_FFMPEG, then on PATH, then in the JianyingPro bundle (that is the
    copy this machine has). Pass -SkipVideo to run only the structural checks.

    Exit codes: 0 all checks passed, 2 a check failed, 1 the run could not execute.

.PARAMETER NoBuild
    Use the artefacts that are already built.

.PARAMETER Port
    DevTools port for the run (default 9444).

.PARAMETER MaxBlankFrames
    How many blank frames a single recording may still contain (default 0).

.PARAMETER SkipVideo
    Skip the recordings and check only the window styles.

.EXAMPLE
    pnpm flicker-check
#>
param(
    [switch]$NoBuild,
    [int]$Port = 9444,
    [int]$MaxBlankFrames = 0,
    [switch]$SkipVideo
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

function Write-Step([string]$text) {
    Write-Host ''
    Write-Host "==> $text" -ForegroundColor Cyan
}

$electron = Join-Path $root 'node_modules\electron\dist\electron.exe'
if (-not (Test-Path -LiteralPath $electron)) { throw 'electron is not installed. Run "pnpm install".' }

if (-not $NoBuild) {
    Write-Step 'Building'
    & pwsh -NoProfile -File (Join-Path $PSScriptRoot 'build.ps1')
    if ($LASTEXITCODE -ne 0) { throw "build.ps1 failed with exit code $LASTEXITCODE" }
}

$qtExe = Join-Path $root 'apps\qt-demo\build\bin\qt-demo.exe'
if (-not (Test-Path -LiteralPath $qtExe)) { throw "missing $qtExe - run a full build first" }

function Find-Ffmpeg {
    if (-not [string]::IsNullOrWhiteSpace($env:FLICKER_FFMPEG)) {
        if (Test-Path -LiteralPath $env:FLICKER_FFMPEG) { return $env:FLICKER_FFMPEG }
        throw "FLICKER_FFMPEG points at $env:FLICKER_FFMPEG, which does not exist"
    }
    $onPath = Get-Command ffmpeg -ErrorAction SilentlyContinue
    if ($onPath) { return $onPath.Source }
    $bundled = Get-ChildItem -Path "$env:LOCALAPPDATA\JianyingPro\Apps" -Filter ffmpeg.exe -Recurse -ErrorAction SilentlyContinue |
        Sort-Object FullName -Descending | Select-Object -First 1
    if ($bundled) { return $bundled.FullName }
    return $null
}

$ffmpeg = $null
if (-not $SkipVideo) {
    $ffmpeg = Find-Ffmpeg
    if (-not $ffmpeg) {
        throw 'ffmpeg is required for the recordings: put it on PATH, set FLICKER_FFMPEG, or pass -SkipVideo'
    }
    Write-Host "        ffmpeg: $ffmpeg"
} else {
    Write-Host '        video checks skipped (-SkipVideo)'
}

if (-not ('FlickerCheckNative' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class FlickerCheckNative {
    [StructLayout(LayoutKind.Sequential)]
    public struct POINT { public int X, Y; }

    [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll")] public static extern IntPtr GetParent(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int cmd);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int cx, int cy, uint flags);
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extra);
    [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
    [DllImport("user32.dll")] public static extern uint MapVirtualKey(uint code, uint mapType);
    [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")] private static extern IntPtr GetWindowLongPtr(IntPtr hWnd, int index);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder text, int count);

    public static long Style(IntPtr hWnd) { return GetWindowLongPtr(hWnd, -16).ToInt64(); }
    public const long WS_CLIPCHILDREN = 0x02000000L;

    public static string ClassOf(IntPtr hWnd) {
        if (hWnd == IntPtr.Zero) return "<null>";
        StringBuilder text = new StringBuilder(256);
        GetClassName(hWnd, text, 256);
        return text.ToString();
    }

    // Releases the foreground lock: SetForegroundWindow is ignored for a process
    // that does not own the foreground unless the user "just pressed a key".
    public static void TapAlt() {
        keybd_event(0x12, 0, 0, UIntPtr.Zero);
        keybd_event(0x12, 0, 2, UIntPtr.Zero);
    }

    public static void Click(int x, int y) {
        SetCursorPos(x, y);
        System.Threading.Thread.Sleep(40);
        mouse_event(0x0002, 0, 0, 0, UIntPtr.Zero);
        System.Threading.Thread.Sleep(40);
        mouse_event(0x0004, 0, 0, 0, UIntPtr.Zero);
    }

    public static void Type(string text) {
        foreach (char c in text) {
            byte vk = (byte)(char.ToUpperInvariant(c));
            byte scan = (byte)MapVirtualKey(vk, 0);
            keybd_event(vk, scan, 0, UIntPtr.Zero);
            System.Threading.Thread.Sleep(25);
            keybd_event(vk, scan, 2, UIntPtr.Zero);
            System.Threading.Thread.Sleep(45);
        }
    }
}
'@
}

[void][FlickerCheckNative]::SetProcessDpiAwarenessContext([IntPtr]-4)

$report = [ordered]@{
    generatedAt = (Get-Date).ToString('o')
    checks      = @()
}
function Add-Check([string]$name, [bool]$ok, $detail) {
    $report.checks += [pscustomobject]@{ name = $name; ok = $ok; detail = $detail }
    $mark = if ($ok) { 'PASS' } else { 'FAIL' }
    $colour = if ($ok) { 'Green' } else { 'Red' }
    Write-Host ("  {0} {1}" -f $mark, $name) -ForegroundColor $colour
    if ($null -ne $detail) { Write-Host ("        {0}" -f ($detail | ConvertTo-Json -Compress)) -ForegroundColor DarkGray }
}

$logPath = Join-Path $root '.tmp\flicker-check.log'
$videoDir = Join-Path $root '.tmp\flicker'
New-Item -ItemType Directory -Path (Split-Path -Parent $logPath) -Force | Out-Null
New-Item -ItemType Directory -Path $videoDir -Force | Out-Null
Get-ChildItem -LiteralPath $videoDir -Filter *.mkv -ErrorAction SilentlyContinue | Remove-Item -Force
Remove-Item -LiteralPath $logPath -ErrorAction SilentlyContinue

Write-Step 'Starting the shell'
$env:DEMO_QT_EXE = $qtExe
$env:DEMO_CONSOLE_LOG = '1'
$env:DEMO_COMPOSITOR_MODE = 'B'
# The Qt side prints the pane rectangle and the widget rectangles this script aims at.
$env:QT_DEMO_TRACE_WIDGETS = '1'
$env:QT_DEMO_TRACE_GEOMETRY = '1'
Remove-Item Env:QT_DEMO_TRACE_INPUT -ErrorAction SilentlyContinue
Remove-Item Env:QT_DEMO_NO_GL -ErrorAction SilentlyContinue

$shell = Start-Process -FilePath $electron `
    -ArgumentList 'apps/electron-shell', "--remote-debugging-port=$Port" `
    -PassThru -RedirectStandardOutput $logPath -RedirectStandardError "$logPath.err"

$cdp = Join-Path $PSScriptRoot 'lib\cdp-eval.mjs'
$snapshot = $null
try {
    Start-Sleep -Seconds 4
    Write-Step 'Attaching the Qt demo'
    $json = & node $cdp $Port @'
const tab = [...document.querySelectorAll('.tab')].find((b) => b.textContent.includes('Qt Workspace'));
tab?.click();
await new Promise((r) => setTimeout(r, 900));
await window.embedApi.launch();
await new Promise((r) => setTimeout(r, 3000));
const snapshot = await window.embedApi.attach();
await new Promise((r) => setTimeout(r, 3000));
return JSON.stringify({ hostHwnd: snapshot.hostHwnd, qtHwnd: snapshot.qtHwnd });
'@
    if (-not $json) { throw 'the shell did not answer over DevTools' }
    $snapshot = $json | ConvertFrom-Json
    Write-Host ("        host={0} qt={1}" -f $snapshot.hostHwnd, $snapshot.qtHwnd)
} catch {
    if (-not $shell.HasExited) { & taskkill /PID $shell.Id /T /F 2>&1 | Out-Null }
    throw
}

$hostHwnd = [IntPtr]::new([Convert]::ToInt64(($snapshot.hostHwnd -replace '^0x', ''), 16))
$topHwnd = [FlickerCheckNative]::GetParent($hostHwnd)
if ($topHwnd -eq [IntPtr]::Zero) { $topHwnd = $hostHwnd }

function Measure-BlankFrames([string]$video, [string]$crop) {
    # Mean luma of the pane, one line per frame. A frame whose mean collapses is a
    # frame in which the pane is filled with the flat page background instead of
    # the Qt UI; the threshold is derived from the recording itself so the check
    # does not depend on the exact palette of the theme.
    #
    # The metadata file is named relative to the recording directory on purpose:
    # a filter argument of the form file=C:\... splits at the colon, and the run
    # would sit there with an unconfigured graph instead of failing loudly.
    $leaf = Split-Path -Leaf $video
    $csv = "$leaf.csv"
    Push-Location $videoDir
    try {
        & $ffmpeg -hide_banner -loglevel error -nostdin -nostats -i $leaf `
            -vf "crop=$crop,format=gray,signalstats,metadata=print:key=lavfi.signalstats.YAVG:file=$csv" `
            -f null - | Out-Null
    } finally {
        Pop-Location
    }
    $values = @()
    foreach ($line in Get-Content -LiteralPath (Join-Path $videoDir $csv)) {
        if ($line -match 'YAVG=([0-9.]+)') { $values += [double]$Matches[1] }
    }
    if ($values.Count -eq 0) { throw "no frames decoded from $video" }
    $sorted = @($values | Sort-Object)
    $median = $sorted[[int]($sorted.Count / 2)]
    $threshold = [Math]::Min(20.0, $median * 0.75)
    $blank = @($values | Where-Object { $_ -lt $threshold })
    [pscustomobject]@{
        frames    = $values.Count
        blank     = $blank.Count
        min       = [Math]::Round(($values | Measure-Object -Minimum).Minimum, 2)
        median    = [Math]::Round($median, 2)
        threshold = [Math]::Round($threshold, 2)
        video     = (Split-Path -Leaf $video)
    }
}

function Start-Recording([string]$name, [int]$seconds) {
    $out = Join-Path $videoDir "$name.mkv"
    # Both streams go to files rather than being inherited: a recording started from
    # a script inherits whatever console the caller had, and when that console is a
    # pipe nobody drains, ffmpeg finishes the encode and then never exits. -nostdin
    # closes the other half of the same problem (it would otherwise keep a stdin
    # reader alive). Together they make Wait-ForExit mean what it says.
    $proc = Start-Process -FilePath $ffmpeg -PassThru -ArgumentList @(
        '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
        '-f', 'lavfi', '-i', 'ddagrab=framerate=60',
        '-vf', 'hwdownload,format=bgra',
        '-t', "$seconds", '-c:v', 'ffv1', '-pix_fmt', 'bgra', $out
    ) -RedirectStandardOutput (Join-Path $videoDir "$name.out") `
      -RedirectStandardError (Join-Path $videoDir "$name.err")
    return $proc
}

function Wait-Recording($proc, [int]$seconds) {
    # Belt and braces around the same problem: never block the run on a recording
    # that already wrote its frames.
    if (-not $proc.WaitForExit(($seconds + 25) * 1000)) {
        Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
        Start-Sleep -Milliseconds 300
    }
}

$video = @()
try {
    Write-Step 'Locating the pane and the widgets from the Qt trace'
    $deadline = (Get-Date).AddSeconds(12)
    $plus = $null
    $input = $null
    $pane = $null
    while ((Get-Date) -lt $deadline -and (-not $plus -or -not $input -or -not $pane)) {
        foreach ($line in @(Select-String -LiteralPath $logPath -Pattern 'widget plusButton|widget nameInput|geometry .*rect=' -ErrorAction SilentlyContinue)) {
            $text = $line.Line
            if ($text -match 'widget plusButton.*physical=(\d+),(\d+) sizePhysical=(\d+)x(\d+)') {
                $plus = [pscustomobject]@{
                    x = [int]$Matches[1] + [int]([int]$Matches[3] / 2)
                    y = [int]$Matches[2] + [int]([int]$Matches[4] / 2)
                }
            } elseif ($text -match 'widget nameInput.*physical=(\d+),(\d+) sizePhysical=(\d+)x(\d+)') {
                $input = [pscustomobject]@{
                    x = [int]$Matches[1] + [int]([int]$Matches[3] / 2)
                    y = [int]$Matches[2] + [int]([int]$Matches[4] / 2)
                }
            } elseif ($text -match 'geometry .*rect=(-?\d+),(-?\d+) (\d+)x(\d+)') {
                # GetWindowRect of the Qt window: exactly the region whose pixels the
                # host overwrites when it commits without clipping children.
                $pane = [pscustomobject]@{
                    x      = [int]$Matches[1]
                    y      = [int]$Matches[2]
                    width  = [int]$Matches[3]
                    height = [int]$Matches[4]
                }
            }
        }
        if (-not $plus -or -not $input -or -not $pane) { Start-Sleep -Milliseconds 400 }
    }
    if (-not $plus -or -not $input -or -not $pane) { throw 'the Qt trace did not report the pane or the widgets' }
    Write-Host ("        pane {0},{1} {2}x{3}   plusButton {4},{5}   nameInput {6},{7}" -f `
            $pane.x, $pane.y, $pane.width, $pane.height, $plus.x, $plus.y, $input.x, $input.y)

    Write-Step 'Bringing the shell to the foreground'
    [FlickerCheckNative]::TapAlt()
    Start-Sleep -Milliseconds 120
    [void][FlickerCheckNative]::ShowWindow($topHwnd, 9)
    [void][FlickerCheckNative]::BringWindowToTop($topHwnd)
    [void][FlickerCheckNative]::SetForegroundWindow($topHwnd)
    # Topmost for the duration of the run: the recordings read the desktop, and a
    # window that slides underneath another one would be recorded as blank.
    [void][FlickerCheckNative]::SetWindowPos($topHwnd, [IntPtr]::new(-1), 0, 0, 0, 0, 0x0001 -bor 0x0002 -bor 0x0010)
    Start-Sleep -Milliseconds 500
    Add-Check 'shell window is foreground before recording' ([FlickerCheckNative]::GetForegroundWindow() -eq $topHwnd) @{
        foreground = ('0x{0:X}' -f [FlickerCheckNative]::GetForegroundWindow().ToInt64())
    }

    $inset = 12
    $crop = '{0}:{1}:{2}:{3}' -f ($pane.width - 2 * $inset), ($pane.height - 2 * $inset), ($pane.x + $inset), ($pane.y + $inset)

    if (-not $SkipVideo) {
        Write-Step 'Recording the idle pane for 5 s'
        $proc = Start-Recording 'idle' 5
        Wait-Recording $proc 5
        $idle = Measure-BlankFrames (Join-Path $videoDir 'idle.mkv') $crop
        $video += $idle
        Add-Check 'idle pane shows no blank frame' ($idle.blank -le $MaxBlankFrames) $idle

        Write-Step 'Recording five real clicks on the "+" button'
        $proc = Start-Recording 'clicks' 6
        Start-Sleep -Milliseconds 900
        for ($i = 0; $i -lt 5; $i++) {
            [FlickerCheckNative]::Click($plus.x, $plus.y)
            Start-Sleep -Milliseconds 500
        }
        Wait-Recording $proc 6
        $clicks = Measure-BlankFrames (Join-Path $videoDir 'clicks.mkv') $crop
        $video += $clicks
        Add-Check 'clicks on the Qt button show no blank frame' ($clicks.blank -le $MaxBlankFrames) $clicks

        Write-Step 'Recording ten real keystrokes in the Qt text field'
        [FlickerCheckNative]::Click($input.x, $input.y)
        Start-Sleep -Milliseconds 400
        $proc = Start-Recording 'typing' 6
        Start-Sleep -Milliseconds 900
        [FlickerCheckNative]::Type('kkkkkkkkkk')
        Wait-Recording $proc 6
        $typing = Measure-BlankFrames (Join-Path $videoDir 'typing.mkv') $crop
        $video += $typing
        Add-Check 'typing in the Qt field shows no blank frame' ($typing.blank -le $MaxBlankFrames) $typing
    }

    Write-Step 'Checking the window styles the fix relies on'
    $attachedStyle = [FlickerCheckNative]::Style($topHwnd)
    Add-Check 'the host frame carries WS_CLIPCHILDREN while attached' (($attachedStyle -band [FlickerCheckNative]::WS_CLIPCHILDREN) -ne 0) @{
        className  = [FlickerCheckNative]::ClassOf($topHwnd)
        style      = ('0x{0:X8}' -f $attachedStyle)
        clipChild  = [bool](($attachedStyle -band [FlickerCheckNative]::WS_CLIPCHILDREN) -ne 0)
    }

    $null = & node $cdp $Port @'
const snapshot = await window.embedApi.detach();
await new Promise((r) => setTimeout(r, 1200));
return JSON.stringify({ state: snapshot.state });
'@
    Start-Sleep -Milliseconds 600
    $detachedStyle = [FlickerCheckNative]::Style($topHwnd)
    Add-Check 'the host frame gets its own style back on detach' (($detachedStyle -band [FlickerCheckNative]::WS_CLIPCHILDREN) -eq 0) @{
        style     = ('0x{0:X8}' -f $detachedStyle)
        clipChild = [bool](($detachedStyle -band [FlickerCheckNative]::WS_CLIPCHILDREN) -ne 0)
    }
} finally {
    if (-not $shell.HasExited) {
        & taskkill /PID $shell.Id /T /F 2>&1 | Out-Null
        Start-Sleep -Milliseconds 500
    }
}

$passed = @($report.checks | Where-Object { $_.ok }).Count
$total = @($report.checks).Count
$report.summary = [ordered]@{ total = $total; passed = $passed; failed = $total - $passed }
if ($video.Count -gt 0) { $report.recordings = $video }
$report.ffmpeg = $ffmpeg

$reportDir = Join-Path $root 'artifacts\test-report'
New-Item -ItemType Directory -Path $reportDir -Force | Out-Null
$reportPath = Join-Path $reportDir 'flicker-check.json'
$report | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $reportPath -Encoding utf8

Write-Host ''
Write-Host ("{0}/{1} blank-frame checks passed  |  report: {2}" -f $passed, $total, $reportPath) `
    -ForegroundColor $(if ($passed -eq $total) { 'Green' } else { 'Red' })

# Environment.Exit, not "exit": the redirected child streams keep a pipeline alive
# and the run would otherwise sit in teardown after printing its verdict.
[Environment]::Exit($(if ($passed -eq $total) { 0 } else { 2 }))


