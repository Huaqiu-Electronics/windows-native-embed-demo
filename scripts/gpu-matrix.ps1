#Requires -Version 7.0
<#
.SYNOPSIS
    Measures the four Chromium compositor profiles against the embedded Qt window.

.DESCRIPTION
    For every mode (A|B|C|D, see src/main/compositor.ts) this starts one shell
    instance, attaches the Qt window, screenshots it, samples the workspace pixels,
    and records what Chromium says it enabled plus a WebGL benchmark that forces a
    GPU sync (gl.finish), because otherwise hardware and software paths look equally
    fast.

    The point is to decide, with evidence rather than with switches, whether the
    page compositor can keep the GPU while a native child HWND is on screen.

    Writes artifacts/test-report/gpu-matrix.json and artifacts/screenshots/gpu-mode-*.png.

.PARAMETER Modes
    Comma separated list, default "A,B,C,D".

.PARAMETER BasePort
    First DevTools port; each mode uses BasePort + index.

.PARAMETER SoakSeconds
    How long to wait before the second capture of each mode (default 30, 0 disables).
    The first capture answers "did the first frame arrive", the soak answers "does it
    stay".

.EXAMPLE
    pnpm gpu-matrix
#>
param(
    [string]$Modes = 'A,B,C,D',
    [int]$BasePort = 9411,
    [int]$SoakSeconds = 30,
    [switch]$NoBuild,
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
$qtExe = Join-Path $root 'apps\qt-demo\build\bin\HQDFM.exe'
if (-not (Test-Path -LiteralPath $qtExe)) { throw "missing $qtExe - run a full build first" }

if (-not $NoBuild) {
    Write-Step 'Building'
    $buildArgs = @('-NoProfile', '-File', (Join-Path $PSScriptRoot 'build.ps1'))
    if (-not [string]::IsNullOrWhiteSpace($QtDir)) { $buildArgs += @('-QtDir', $QtDir) }
    & pwsh @buildArgs
    if ($LASTEXITCODE -ne 0) { throw "build.ps1 failed with exit code $LASTEXITCODE" }
}

$reports = Join-Path $root 'artifacts\test-report'
$screenshots = Join-Path $root 'artifacts\screenshots'
New-Item -ItemType Directory -Path $reports -Force | Out-Null
New-Item -ItemType Directory -Path $screenshots -Force | Out-Null
$logDir = Join-Path $env:TEMP 'native-embed-gpu-matrix'
New-Item -ItemType Directory -Path $logDir -Force | Out-Null

Add-Type -AssemblyName System.Drawing

function Get-WorkspaceStats {
    param([string]$ImagePath, $Rect, [double]$Dpr)
    $bmp = [System.Drawing.Bitmap]::FromFile($ImagePath)
    try {
        $x = [int]($Rect.x * $Dpr)
        $y = [int]($Rect.y * $Dpr)
        $w = [int]($Rect.width * $Dpr)
        $h = [int]($Rect.height * $Dpr)
        if ($x -lt 0) { $x = 0 }
        if ($y -lt 0) { $y = 0 }
        if ($x + $w -gt $bmp.Width) { $w = $bmp.Width - $x }
        if ($y + $h -gt $bmp.Height) { $h = $bmp.Height - $y }
        if ($w -le 0 -or $h -le 0) { return $null }

        $total = 0
        $light = 0
        $dark = 0
        $marker = 0
        $sum = 0.0
        $sumSq = 0.0
        for ($py = $y; $py -lt ($y + $h); $py += 4) {
            for ($px = $x; $px -lt ($x + $w); $px += 4) {
                $c = $bmp.GetPixel($px, $py)
                $total += 1
                if ($c.R -gt 190 -and $c.G -gt 190 -and $c.B -gt 190) { $light += 1 }
                if ($c.R -lt 45 -and $c.G -lt 45 -and $c.B -lt 45) { $dark += 1 }
                if ($c.R -gt 200 -and $c.G -lt 80 -and $c.B -gt 200) { $marker += 1 }
                $luma = 0.299 * $c.R + 0.587 * $c.G + 0.114 * $c.B
                $sum += $luma
                $sumSq += $luma * $luma
            }
        }
        if ($total -eq 0) { return $null }
        $mean = $sum / $total
        $variance = [Math]::Max(0.0, ($sumSq / $total) - ($mean * $mean))
        $lightFraction = [Math]::Round($light / $total, 3)
        $darkFraction = [Math]::Round($dark / $total, 3)
        $markerFraction = [Math]::Round($marker / $total, 4)
        # QT_DEMO_PAINT_MARKER paints a 48x48 magenta square inside the Qt window.
        # Both themes here are dark, so brightness proves nothing; magenta is the only
        # signal that distinguishes "Qt's pixels are on screen" from "a compositor
        # painted over them". Expect roughly 0.2-0.5 % of the workspace.
        $verdict = if ($markerFraction -ge 0.0015) { 'visible' } elseif ($darkFraction -ge 0.55) { 'covered' } else { 'ambiguous' }
        return [ordered]@{
            samples             = $total
            markerFraction      = $markerFraction
            lightFraction       = $lightFraction
            darkFraction        = $darkFraction
            meanLuma            = [Math]::Round($mean, 1)
            lumaStdDev          = [Math]::Round([Math]::Sqrt($variance), 1)
            verdict             = $verdict
        }
    } finally {
        $bmp.Dispose()
    }
}

function Wait-ForPort([int]$Port, [int]$Attempts = 80) {
    for ($i = 0; $i -lt $Attempts; $i += 1) {
        try {
            $null = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/json/version" -TimeoutSec 2
            return $true
        } catch {
            Start-Sleep -Milliseconds 500
        }
    }
    return $false
}

$results = @()
$modes_list = $Modes.Split(',') | ForEach-Object { $_.Trim().ToUpper() } | Where-Object { $_ -ne '' }

$index = 0
foreach ($mode in $modes_list) {
    $index += 1
    $port = $BasePort + $index
    Write-Step "Mode $mode (DevTools port $port)"

    $env:DEMO_COMPOSITOR_MODE = $mode
    $env:DEMO_QT_EXE = $qtExe
    $env:QT_DEMO_PAINT_MARKER = '1'
    $stdout = Join-Path $logDir "mode-$mode.out.log"
    $stderr = Join-Path $logDir "mode-$mode.err.log"
    Remove-Item -LiteralPath $stdout, $stderr -Force -ErrorAction SilentlyContinue

    $record = [ordered]@{
        mode = $mode
        startedAt = (Get-Date).ToString('o')
        probe = $null
        pixels = $null
        screenshot = $null
        error = $null
    }

    $proc = Start-Process -FilePath $electron `
        -ArgumentList 'apps/electron-shell', "--remote-debugging-port=$port" `
        -NoNewWindow -PassThru `
        -RedirectStandardOutput $stdout -RedirectStandardError $stderr

    try {
        if (-not (Wait-ForPort $port)) { throw "DevTools port $port never opened" }

        $probeJson = & node (Join-Path $root 'scripts\lib\gpu-probe.mjs') "$port"
        if ($LASTEXITCODE -ne 0) { throw "gpu-probe.mjs failed: $probeJson" }
        $probe = $probeJson | ConvertFrom-Json
        $record.probe = $probe

        $shot = Join-Path $screenshots "gpu-mode-$mode.png"
        if (-not [string]::IsNullOrWhiteSpace($probe.snapshot.windowHwnd)) {
            & pwsh -NoProfile -File (Join-Path $root 'scripts\capture-window.ps1') `
                -Hwnd $probe.snapshot.windowHwnd -Out $shot -Foreground | Out-Null
            $record.screenshot = "artifacts/screenshots/gpu-mode-$mode.png"
            if ($probe.snapshot.workspace) {
                $dpr = [double]$probe.snapshot.devicePixelRatio
                if ($dpr -le 0) { $dpr = 1.0 }
                $record.pixels = Get-WorkspaceStats -ImagePath $shot -Rect $probe.snapshot.workspace -Dpr $dpr
            }
        } else {
            throw 'snapshot carried no window HWND'
        }

        # A screenshot right after attach only proves the first frame. Mode C used to
        # look perfect here and lose the child minutes later, so every profile is
        # re-measured after a soak: a surface that survives 30 s of uptime is a
        # different claim from one that survives 3 s.
        if ($SoakSeconds -gt 0) {
            Write-Host "    soaking ${SoakSeconds}s before the second capture"
            Start-Sleep -Seconds $SoakSeconds
            $soakShot = Join-Path $screenshots "gpu-mode-$mode-soak.png"
            & pwsh -NoProfile -File (Join-Path $root 'scripts\capture-window.ps1') `
                -Hwnd $probe.snapshot.windowHwnd -Out $soakShot -Foreground | Out-Null
            $record.soak = [ordered]@{
                seconds = $SoakSeconds
                screenshot = "artifacts/screenshots/gpu-mode-$mode-soak.png"
                pixels = $null
            }
            if ($probe.snapshot.workspace) {
                $soakDpr = [double]$probe.snapshot.devicePixelRatio
                if ($soakDpr -le 0) { $soakDpr = 1.0 }
                $record.soak.pixels = Get-WorkspaceStats -ImagePath $soakShot -Rect $probe.snapshot.workspace -Dpr $soakDpr
            }
        }

        # Graceful shutdown: closing the shell via its own API terminates Qt the same
        # way a user would, which keeps the next mode from inheriting a stray process.
        try {
            & node (Join-Path $root 'scripts\lib\cdp-eval.mjs') "$port" "await window.embedApi.close(); return 'closing';" | Out-Null
        } catch {
            # Fall through to the hard kill below.
        }
    } catch {
        $record.error = $_.Exception.Message
        Write-Host "    FAILED: $($record.error)" -ForegroundColor Red
    } finally {
        if (-not $proc.HasExited) {
            $null = $proc.WaitForExit(8000)
        }
        if (-not $proc.HasExited) {
            Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
        }
        if ($record.probe -and $record.probe.snapshot.pid) {
            Stop-Process -Id ([int]$record.probe.snapshot.pid) -Force -ErrorAction SilentlyContinue
        }
        # The binary is HQDFM.exe now, so match on the full path: a real HQDFM install
        # that happens to be running must never be swept up by this cleanup.
        Get-Process -Name 'HQDFM' -ErrorAction SilentlyContinue |
            Where-Object { try { $_.Path -eq $qtExe } catch { $false } } |
            Stop-Process -Force -ErrorAction SilentlyContinue
        $env:DEMO_COMPOSITOR_MODE = $null
        $env:QT_DEMO_PAINT_MARKER = $null
    }

    $record.finishedAt = (Get-Date).ToString('o')
    $hit = if ($record.probe) { $record.probe.hitTest } else { $null }
    $verdict = if ($record.pixels) { $record.pixels.verdict } else { 'no-data' }
    $webgl = if ($record.probe) { $record.probe.probe.renderer } else { 'n/a' }
    Write-Host ("    hit-test {0} | pixels {1} | webgl {2}" -f $hit, $verdict, $webgl)
    $results += $record
}

$summary = [ordered]@{
    generatedAt = (Get-Date).ToString('o')
    environment = [ordered]@{
        electron = (Get-Content (Join-Path $root 'node_modules\electron\package.json') -Raw | ConvertFrom-Json).version
        os = [System.Environment]::OSVersion.VersionString
        qtExecutable = $qtExe
        note = 'page-side WebGL probe runs in the shell renderer; screenshots are real Win32 captures of the shell window'
    }
    modes = $results
}

$outFile = Join-Path $reports 'gpu-matrix.json'
$summary | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $outFile -Encoding utf8

Write-Step 'Result'
$results | ForEach-Object {
    $line = "{0}  hit={1,-26} pixels={2,-9} webgl_sw={3,-5} gpu_compositing={4}" -f `
        $_.mode,
        ($_.probe.hitTest ?? '-'),
        ($_.pixels.verdict ?? 'no-data'),
        ($_.probe.probe.softwareLikely ?? '-'),
        ($_.probe.snapshot.gpu.featureStatus.gpu_compositing ?? '-')
    Write-Host $line
}
Write-Host ""
Write-Host "report: $outFile"
