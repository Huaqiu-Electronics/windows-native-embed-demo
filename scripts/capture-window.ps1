# capture-window.ps1 -- screenshot a top-level window by HWND.
#
# Native child windows (the embedded Qt app) are not part of Chromium's compositor,
# so webContents.capturePage() cannot see them. Screen capture of the real window
# rectangle is the only honest way to prove what the user actually sees.
#
# Usage:
#   pwsh -File scripts/capture-window.ps1 -Hwnd 0x00123456 -Out artifacts/screenshots/x.png [-Foreground] [-Padding 8]

param(
    [Parameter(Mandatory = $true)][string]$Hwnd,
    [Parameter(Mandatory = $true)][string]$Out,
    [switch]$Foreground,
    [int]$Padding = 0
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

if (-not ('WinCapNative' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class WinCapNative {
    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int Left, Top, Right, Bottom; }

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool IsWindow(IntPtr hWnd);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool SetForegroundWindow(IntPtr hWnd);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint flags);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern IntPtr SetProcessDpiAwarenessContext(IntPtr value);

    [DllImport("dwmapi.dll")]
    public static extern int DwmGetWindowAttribute(IntPtr hWnd, int attribute, out RECT value, int size);

    // DWMWA_EXTENDED_FRAME_BOUNDS = 9: the visible frame, without the invisible
    // resize borders that GetWindowRect includes on a DWM-composited window.
    public static RECT VisibleBounds(IntPtr hWnd) {
        RECT extended;
        if (DwmGetWindowAttribute(hWnd, 9, out extended, Marshal.SizeOf(typeof(RECT))) == 0 &&
            extended.Right > extended.Left && extended.Bottom > extended.Top) {
            return extended;
        }
        RECT fallback;
        GetWindowRect(hWnd, out fallback);
        return fallback;
    }

    public static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);
    public static readonly IntPtr HWND_NOTOPMOST = new IntPtr(-2);
    public static readonly uint SWP_NOMOVE = 0x0002;
    public static readonly uint SWP_NOSIZE = 0x0001;
    public static readonly uint SWP_NOACTIVATE = 0x0010;
    public static readonly uint SWP_SHOWWINDOW = 0x0040;
    public static readonly IntPtr DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = new IntPtr(-4);
}
'@
}

# Make this process PerMonitorV2 so GetWindowRect returns real physical pixels.
[void][WinCapNative]::SetProcessDpiAwarenessContext([WinCapNative]::DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2)

$hwndValue = [Convert]::ToInt64(($Hwnd -replace '^0x', ''), 16)
$handle = [IntPtr]::new($hwndValue)

if (-not [WinCapNative]::IsWindow($handle)) {
    throw "window $Hwnd does not exist"
}

if ($Foreground) {
    [void][WinCapNative]::ShowWindow($handle, 9)   # SW_RESTORE
    # SetForegroundWindow is refused unless the caller owns the foreground, so
    # temporarily promote the window to topmost instead: that always works and
    # guarantees the captured pixels are this window's, not whatever overlaps it.
    [void][WinCapNative]::SetWindowPos(
        $handle,
        [WinCapNative]::HWND_TOPMOST,
        0, 0, 0, 0,
        ([WinCapNative]::SWP_NOMOVE -bor [WinCapNative]::SWP_NOSIZE -bor [WinCapNative]::SWP_NOACTIVATE -bor [WinCapNative]::SWP_SHOWWINDOW))
    [void][WinCapNative]::SetForegroundWindow($handle)
    Start-Sleep -Milliseconds 500
} else {
    Start-Sleep -Milliseconds 150
}

$rect = [WinCapNative]::VisibleBounds($handle)

$left = $rect.Left - $Padding
$top = $rect.Top - $Padding
$width = ($rect.Right - $rect.Left) + (2 * $Padding)
$height = ($rect.Bottom - $rect.Top) + (2 * $Padding)

if ($width -le 0 -or $height -le 0) {
    throw "window $Hwnd has an empty rectangle"
}

$outPath = [System.IO.Path]::GetFullPath($Out)
$outDir = [System.IO.Path]::GetDirectoryName($outPath)
if (-not (Test-Path -LiteralPath $outDir)) {
    New-Item -ItemType Directory -Path $outDir -Force | Out-Null
}

$bitmap = New-Object System.Drawing.Bitmap $width, $height
$graphics = [System.Drawing.Graphics]::FromImage($bitmap)
try {
    $graphics.CopyFromScreen($left, $top, 0, 0, (New-Object System.Drawing.Size $width, $height))
    $bitmap.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png)
} finally {
    $graphics.Dispose()
    $bitmap.Dispose()
    if ($Foreground) {
        [void][WinCapNative]::SetWindowPos(
            $handle,
            [WinCapNative]::HWND_NOTOPMOST,
            0, 0, 0, 0,
            ([WinCapNative]::SWP_NOMOVE -bor [WinCapNative]::SWP_NOSIZE -bor [WinCapNative]::SWP_NOACTIVATE))
    }
}

Write-Output "$outPath ($width x $height at $left,$top)"
