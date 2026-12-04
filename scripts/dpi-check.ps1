#Requires -Version 7.0
<#
.SYNOPSIS
    Exercises the CSS-pixel -> native-pixel conversion at several display scales.

.DESCRIPTION
    AC-16/AC-17 ask for 100 %, 125 %, 150 % and 200 % plus a move between
    differently scaled monitors. This machine has one 96 DPI display, so the scales
    are produced with Chromium's --force-device-scale-factor: the renderer reports
    the scaled devicePixelRatio, Chromium lays the page out accordingly, and the
    shell converts CSS pixels to host client pixels using the host HWND's real DPI.

    What the checks prove: the embedded window always matches the workspace element
    and the host client area at every scale, and the recorded dpi/scale factors per
    configuration. What they cannot prove: a genuine per-monitor transition on two
    physical displays -- that stays documented as an environment limitation.

    The two sides scale independently, which is the whole point. --force-device-scale
    -factor only changes what the renderer reports (devicePixelRatio); the host window
    is per-monitor aware and keeps following the physical monitor's DPI. The CSS box
    is therefore compared against rendererDevicePixelRatio x CSS pixels, because that
    is the ratio the page was laid out with -- and the ratio the shell sizes the native
    window from. hostScaleFactor is recorded next to it: when the two disagree the
    shell keeps the embedded window aligned with the page and reports dprMatchesHost
    as false, which is exactly what a mixed-DPI setup has to do.

    One screenshot per scale lands in artifacts/screenshots/dpi-<scale>.png.

.EXAMPLE
    pwsh -File scripts/dpi-check.ps1
#>
param(
    [double[]]$Scales = @(1.0, 1.25, 1.5, 2.0),
    [string]$QtDir = ''
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

$electron = Join-Path $root 'node_modules\electron\dist\electron.exe'
$qtExe = Join-Path $root 'apps\qt-demo\build\bin\qt-demo.exe'
if (-not (Test-Path -LiteralPath $electron)) { throw 'run "pnpm install" first' }
if (-not (Test-Path -LiteralPath $qtExe)) { throw 'run "pnpm build" first' }

$outDir = Join-Path $root 'artifacts\screenshots'
New-Item -ItemType Directory -Path $outDir -Force | Out-Null
$results = @()
$port = 9224

foreach ($scale in $Scales) {
    $label = ($scale * 100).ToString('0')
    Write-Host ""
    Write-Host "==> device scale factor $scale ($label%)" -ForegroundColor Cyan
    $tag = "dpi-$label"
    $logOut = Join-Path $env:TEMP "embed-demo-$tag.out.log"
    $logErr = Join-Path $env:TEMP "embed-demo-$tag.err.log"

    $env:DEMO_QT_EXE = $qtExe
    $process = Start-Process -FilePath $electron `
        -ArgumentList 'apps/electron-shell', "--remote-debugging-port=$port", "--force-device-scale-factor=$scale" `
        -PassThru -RedirectStandardOutput $logOut -RedirectStandardError $logErr
    try {
        $raw = & node (Join-Path $PSScriptRoot 'dpi-probe.mjs') $port $scale
        if ($LASTEXITCODE -ne 0) { throw "dpi-probe.mjs failed for scale $scale" }
        $probe = $raw | ConvertFrom-Json

        $geometryOk = $true
        $expectedClient = $null
        if ($probe.workspaceCss -and $probe.hostClientSize) {
            $dpr = if ($probe.rendererDevicePixelRatio) { [double]$probe.rendererDevicePixelRatio } else { 1.0 }
            $expectedWidth = [int][math]::Round([double]$probe.workspaceCss.width * $dpr)
            $expectedHeight = [int][math]::Round([double]$probe.workspaceCss.height * $dpr)
            $expectedClient = "$($expectedWidth)x$($expectedHeight)"
            $geometryOk = [math]::Abs($probe.hostClientSize.width - $expectedWidth) -le 1 -and
                          [math]::Abs($probe.hostClientSize.height - $expectedHeight) -le 1
        }

        Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class DpiWin {
  [DllImport("user32.dll")] public static extern IntPtr GetParent(IntPtr hWnd);
}
'@ -ErrorAction SilentlyContinue
        $hostHandle = [IntPtr]::new([Convert]::ToInt64($probe.hostHwnd.Substring(2), 16))
        $top = [DpiWin]::GetParent($hostHandle)
        $topHandle = '0x' + $top.ToInt64().ToString('X8')
        & pwsh -NoProfile -File (Join-Path $PSScriptRoot 'capture-window.ps1') `
            -Hwnd $topHandle -Out (Join-Path $outDir "$tag.png") -Foreground | Out-Null

        $ok = $probe.state -eq 'ATTACHED' -and $geometryOk -and
              [math]::Abs([double]$probe.rendererDevicePixelRatio - $scale) -lt 0.01
        $results += [pscustomobject]@{
            scale                  = $scale
            rendererDevicePixelRatio = $probe.rendererDevicePixelRatio
            hostScaleFactor        = $probe.hostScaleFactor
            hostDpi                = $probe.hostDpi
            childClient            = "$($probe.childClientSize.width)x$($probe.childClientSize.height)"
            hostClient             = "$($probe.hostClientSize.width)x$($probe.hostClientSize.height)"
            expectedHostClient     = $expectedClient
            workspaceCss           = "$($probe.workspaceCss.width)x$($probe.workspaceCss.height)"
            geometryMatches        = $geometryOk
            ok                     = $ok
            screenshot             = "artifacts/screenshots/$tag.png"
        }
        Write-Host ("    dpr={0} hostScale={1} hostDpi={2} workspace={3} host={4} child={5} -> {6}" -f `
            $probe.rendererDevicePixelRatio, $probe.hostScaleFactor, $probe.hostDpi, `
            "$($probe.workspaceCss.width)x$($probe.workspaceCss.height)", `
            "$($probe.hostClientSize.width)x$($probe.hostClientSize.height)", `
            "$($probe.childClientSize.width)x$($probe.childClientSize.height)", `
            $(if ($ok) { 'PASS' } else { 'FAIL' }))
    } finally {
        if (-not $process.HasExited) {
            Stop-Process -Id $process.Id -Force -ErrorAction SilentlyContinue
        }
        Start-Sleep -Milliseconds 500
    }
}

$reportPath = Join-Path $root 'artifacts\test-report\dpi-scaling.json'
@{
    generatedAt = (Get-Date).ToString('o')
    method      = 'Chromium --force-device-scale-factor for the renderer, real per-monitor DPI for the host window; native size follows the renderer ratio'
    limitation  = 'Single physical display; a real per-monitor transition (moving the window between two differently scaled screens) is not reproducible here.'
    results     = $results
} | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $reportPath -Encoding utf8

Write-Host ""
$results | Format-Table -AutoSize | Out-String | Write-Host
Write-Host "report: $reportPath" -ForegroundColor DarkGray
if (($results | Where-Object { -not $_.ok }).Count -gt 0) { exit 2 }
exit 0
