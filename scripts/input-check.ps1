#Requires -Version 7.0
<#
.SYNOPSIS
    Proves that real pointer and keyboard input reach the embedded Qt widgets.

.DESCRIPTION
    The in-app acceptance pass can only observe its own IPC calls: it can click a
    button in the React UI, but it cannot press a mouse button inside the native
    child window. This script does exactly that, from outside:

      1. starts the shell with a DevTools port and attaches the Qt demo,
      2. reads the Qt trace to learn where the "+" button and the text field really
         are on screen (physical pixels, see traceWidgets()),
      3. brings the shell to the foreground and clicks the "+" button with the real
         mouse, then clicks the text field and types with the real keyboard,
      4. reads the Qt process's own diagnostic log to confirm the widget reacted,
      5. captures the workspace so the result is also visible to a human.

    Exit codes: 0 all checks passed, 2 a check failed, 1 the run could not execute.

.PARAMETER NoBuild
    Use the artefacts that are already built.

.PARAMETER Port
    DevTools port for the run (default 9333).

.EXAMPLE
    pnpm input-check
#>
param(
    [switch]$NoBuild,
    [int]$Port = 9333,
    [string]$QtDir = ''
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

function Write-Step([string]$text) {
    Write-Host ""
    Write-Host "==> $text" -ForegroundColor Cyan
}

$electron = Join-Path $root 'node_modules\electron\dist\electron.exe'
if (-not (Test-Path -LiteralPath $electron)) { throw 'electron is not installed. Run "pnpm install".' }

if (-not $NoBuild) {
    Write-Step 'Building'
    $buildArgs = @('-NoProfile', '-File', (Join-Path $PSScriptRoot 'build.ps1'))
    if (-not [string]::IsNullOrWhiteSpace($QtDir)) { $buildArgs += @('-QtDir', $QtDir) }
    & pwsh @buildArgs
    if ($LASTEXITCODE -ne 0) { throw "build.ps1 failed with exit code $LASTEXITCODE" }
}

$qtExe = Join-Path $root 'apps\qt-demo\build\bin\qt-demo.exe'
if (-not (Test-Path -LiteralPath $qtExe)) { throw "missing $qtExe - run a full build first" }

if (-not ('InputCheckNative' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class InputCheckNative {
    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)]
    public struct POINT { public int X, Y; }
    [StructLayout(LayoutKind.Sequential)]
    public struct GUITHREADINFO {
        public uint cbSize; public uint flags;
        public IntPtr hwndActive, hwndFocus, hwndCapture, hwndMenuOwner, hwndMoveSize, hwndCaret;
        public int left, top, right, bottom;
    }

    [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll")] public static extern IntPtr GetParent(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int cmd);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extra);
    [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
    [DllImport("user32.dll")] public static extern uint MapVirtualKey(uint code, uint mapType);
    [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT point);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder text, int count);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
    [DllImport("user32.dll")] public static extern bool GetGUIThreadInfo(uint threadId, ref GUITHREADINFO info);
    [DllImport("imm32.dll")] public static extern IntPtr ImmAssociateContext(IntPtr hWnd, IntPtr imc);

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
}
'@
}

[void][InputCheckNative]::SetProcessDpiAwarenessContext([IntPtr]-4)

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

$logPath = Join-Path $root '.tmp\input-check.log'
New-Item -ItemType Directory -Path (Split-Path -Parent $logPath) -Force | Out-Null
Remove-Item -LiteralPath $logPath -ErrorAction SilentlyContinue

Write-Step 'Starting the shell'
$env:DEMO_QT_EXE = $qtExe
# The Qt side prints the geometry and the input evidence this script reads back.
$env:QT_DEMO_TRACE_WIDGETS = '1'
$env:QT_DEMO_TRACE_INPUT = '1'
$env:DEMO_CONSOLE_LOG = '1'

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
await new Promise((r) => setTimeout(r, 2500));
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
$topHwnd = [InputCheckNative]::GetParent($hostHwnd)
if ($topHwnd -eq [IntPtr]::Zero) { $topHwnd = $hostHwnd }

New-Item -ItemType Directory -Path (Join-Path $root 'artifacts\screenshots') -Force | Out-Null

try {
    Write-Step 'Locating the widgets from the Qt trace'
    $deadline = (Get-Date).AddSeconds(10)
    $plus = $null
    $input = $null
    while ((Get-Date) -lt $deadline -and (-not $plus -or -not $input)) {
        $lines = @(Select-String -LiteralPath $logPath -Pattern 'widget plusButton|widget nameInput' -ErrorAction SilentlyContinue)
        foreach ($line in $lines) {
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
            }
        }
        if (-not $plus -or -not $input) { Start-Sleep -Milliseconds 400 }
    }
    if (-not $plus -or -not $input) { throw 'the Qt widget trace did not report plusButton/nameInput' }
    Write-Host ("        plusButton at {0},{1}   nameInput at {2},{3}" -f $plus.x, $plus.y, $input.x, $input.y)

    Write-Step 'Bringing the shell to the foreground'
    [InputCheckNative]::TapAlt()
    Start-Sleep -Milliseconds 120
    [void][InputCheckNative]::ShowWindow($topHwnd, 9)
    [void][InputCheckNative]::BringWindowToTop($topHwnd)
    [void][InputCheckNative]::SetForegroundWindow($topHwnd)
    Start-Sleep -Milliseconds 400
    $foregroundOk = [InputCheckNative]::GetForegroundWindow() -eq $topHwnd
    Add-Check 'shell window is foreground before input' $foregroundOk @{ foreground = ('0x{0:X}' -f [InputCheckNative]::GetForegroundWindow().ToInt64()) }

    Write-Step 'Clicking the "+" button with the real mouse'
    [void][InputCheckNative]::SetCursorPos($plus.x, $plus.y)
    Start-Sleep -Milliseconds 150
    $point = New-Object InputCheckNative+POINT
    $point.X = $plus.x
    $point.Y = $plus.y
    $hit = [InputCheckNative]::WindowFromPoint($point)
    $hitClass = [InputCheckNative]::ClassOf($hit)
    Add-Check 'the click point belongs to the embedded Qt window' ($hitClass -like 'Qt*QWindow*') @{ className = $hitClass }
    [InputCheckNative]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 60
    [InputCheckNative]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 500

    $counterLine = Select-String -LiteralPath $logPath -Pattern 'counter \d+ \(button clicked\)' -ErrorAction SilentlyContinue |
        Select-Object -Last 1
    Add-Check 'the Qt counter reacted to the click' ($null -ne $counterLine) @{ log = if ($counterLine) { $counterLine.Line.Trim() } else { '<no counter line>' } }

    Write-Step 'Typing into the Qt text field with the real keyboard'
    [void][InputCheckNative]::SetCursorPos($input.x, $input.y)
    Start-Sleep -Milliseconds 150
    [InputCheckNative]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 60
    [InputCheckNative]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 400

    # Keyboard focus is per input queue; the child lives in another process. When the
    # Qt side reports a focus window it means the bridge worked, so record which
    # window the foreground thread is actually typing into.
    [uint32]$hostPid = 0
    $topThread = [InputCheckNative]::GetWindowThreadProcessId($topHwnd, [ref]$hostPid)
    $info = New-Object InputCheckNative+GUITHREADINFO
    $info.cbSize = [Runtime.InteropServices.Marshal]::SizeOf($info)
    $focusClass = '<unavailable>'
    if ([InputCheckNative]::GetGUIThreadInfo($topThread, [ref]$info)) {
        $focusClass = [InputCheckNative]::ClassOf($info.hwndFocus)
    }
    Add-Check 'keyboard focus moved into the embedded Qt window' ($focusClass -like 'Qt*QWindow*') @{ focusClassName = $focusClass }

    $typed = 'embed'
    foreach ($ch in $typed.ToCharArray()) {
        $vk = [byte]([byte][char]$ch - 32)
        $scan = [byte][InputCheckNative]::MapVirtualKey([uint32]$vk, 0)
        [InputCheckNative]::keybd_event($vk, $scan, 0, [UIntPtr]::Zero)
        Start-Sleep -Milliseconds 30
        [InputCheckNative]::keybd_event($vk, $scan, 2, [UIntPtr]::Zero)
        Start-Sleep -Milliseconds 50
    }
    Start-Sleep -Milliseconds 500

    $lengthLine = Select-String -LiteralPath $logPath -Pattern 'text input length=(\d+)' -ErrorAction SilentlyContinue |
        Select-Object -Last 1
    $length = if ($lengthLine) { [int]([regex]::Match($lengthLine.Line, 'text input length=(\d+)').Groups[1].Value) } else { 0 }
    Add-Check 'the Qt text field received the keystrokes' ($length -ge $typed.Length) @{
        expectedLength = $typed.Length
        observedLength = $length
    }

    Write-Step 'Capturing the workspace'
    $shot = Join-Path $root 'artifacts\screenshots\13-input-routing.png'
    & pwsh -NoProfile -File (Join-Path $PSScriptRoot 'capture-window.ps1') -Hwnd ('0x{0:X}' -f $topHwnd.ToInt64()) -Out $shot -Foreground | Out-Null
    Write-Host ("        {0}" -f $shot)
} finally {
    # Kill the whole tree: Electron leaves helper processes behind, and any survivor
    # keeps the DevTools port and the log file busy for the next run.
    if (-not $shell.HasExited) {
        & taskkill /PID $shell.Id /T /F 2>&1 | Out-Null
        Start-Sleep -Milliseconds 500
    }
}

$passed = @($report.checks | Where-Object { $_.ok }).Count
$total = @($report.checks).Count
$report.summary = [ordered]@{ total = $total; passed = $passed; failed = $total - $passed }

$reportDir = Join-Path $root 'artifacts\test-report'
New-Item -ItemType Directory -Path $reportDir -Force | Out-Null
$reportPath = Join-Path $reportDir 'input-check.json'
$report | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $reportPath -Encoding utf8

Write-Host ""
Write-Host ("{0}/{1} real-input checks passed  |  report: {2}" -f $passed, $total, $reportPath) `
    -ForegroundColor $(if ($passed -eq $total) { 'Green' } else { 'Red' })

# Environment.Exit, not "exit": the redirected child streams keep a pipeline alive
# and the run would otherwise sit in teardown after printing its verdict.
[Environment]::Exit($(if ($passed -eq $total) { 0 } else { 2 }))
