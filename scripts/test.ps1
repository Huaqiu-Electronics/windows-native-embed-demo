#Requires -Version 7.0
<#
.SYNOPSIS
    Runs the acceptance pass end to end and summarises the machine-readable report.

.DESCRIPTION
    Builds (unless -NoBuild), runs the shell with --demo-autotest, then reads the
    JSON report the app wrote and prints a per-criterion table. The app owns the
    evidence: this script never re-derives a pass/fail, it only reports what the
    run recorded, so the console and docs/test-report.md can never disagree.

    Exit codes: 0 every criterion passed, 2 at least one failed, 1 the run itself
    could not be executed.

.PARAMETER NoBuild
    Use the artefacts that are already built.

.PARAMETER KeepScreenshots
    Keep existing screenshots (they are deleted first by default so a stale image
    can never be mistaken for fresh evidence).

.EXAMPLE
    pnpm test

.EXAMPLE
    pnpm test -- -NoBuild
#>
param(
    [switch]$NoBuild,
    [switch]$KeepScreenshots,
    [switch]$SkipInputCheck,
    [switch]$SkipSessionCheck,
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
if (-not (Test-Path -LiteralPath $electron)) {
    throw 'electron is not installed. Run "pnpm install".'
}

if (-not $NoBuild) {
    Write-Step 'Building'
    $buildArgs = @('-NoProfile', '-File', (Join-Path $PSScriptRoot 'build.ps1'))
    if (-not [string]::IsNullOrWhiteSpace($QtDir)) { $buildArgs += @('-QtDir', $QtDir) }
    & pwsh @buildArgs
    if ($LASTEXITCODE -ne 0) { throw "build.ps1 failed with exit code $LASTEXITCODE" }
}

$screenshots = Join-Path $root 'artifacts\screenshots'
$reports = Join-Path $root 'artifacts\test-report'
New-Item -ItemType Directory -Path $reports -Force | Out-Null
if (-not $KeepScreenshots -and (Test-Path -LiteralPath $screenshots)) {
    Get-ChildItem -LiteralPath $screenshots -Filter '*.png' | Remove-Item -Force
}

$qtExe = Join-Path $root 'apps\qt-demo\build\bin\HQDFM.exe'
if (-not (Test-Path -LiteralPath $qtExe)) { throw "missing $qtExe - run a full build first" }

Write-Step 'Running the acceptance pass (--demo-autotest)'
$env:DEMO_QT_EXE = $qtExe
# One authoritative report: previous runs are removed so the file left behind is
# unambiguously the evidence of this run.
Get-ChildItem -LiteralPath $reports -Filter 'autotest-*.json' | Remove-Item -Force
$started = Get-Date
# electron.exe is a GUI-subsystem binary: invoking it with & can hand control back
# before the app has finished, so wait on the process handle explicitly.
$proc = Start-Process -FilePath $electron `
    -ArgumentList 'apps/electron-shell', '--demo-autotest' `
    -NoNewWindow -PassThru
$proc.WaitForExit()
$exitCode = $proc.ExitCode
$elapsed = [int]((Get-Date) - $started).TotalSeconds

$report = Get-ChildItem -LiteralPath $reports -Filter 'autotest-*.json' |
    Sort-Object Name -Descending |
    Select-Object -First 1
if (-not $report) {
    throw 'no autotest report was written by this run'
}

$data = Get-Content -LiteralPath $report.FullName -Raw | ConvertFrom-Json

# AC-15 can only be judged from outside: the shell has already exited, so any Qt
# process still alive at this point was orphaned by the shutdown path.
Write-Step 'Checking for orphaned Qt processes (AC-15)'
# The binary is HQDFM.exe now, so match on the full path: a real HQDFM install
# running on the same machine must not be counted (or killed) as our orphan.
$orphans = @(Get-Process -Name 'HQDFM' -ErrorAction SilentlyContinue |
    Where-Object { try { $_.Path -eq $qtExe } catch { $false } })
$orphanOk = $orphans.Count -eq 0
$orphanDetail = @{
    orphanCount = $orphans.Count
    pids        = @($orphans | ForEach-Object { $_.Id })
    policy      = 'terminate (default); DEMO_SHUTDOWN_POLICY=detach is also supported'
}
if ($orphans.Count -gt 0) {
    $orphans | Stop-Process -Force -ErrorAction SilentlyContinue
}
$data.steps += [pscustomobject]@{
    id        = 'AC-15'
    criterion = 'AC-15'
    title     = 'Electron shutdown leaves no orphaned Qt process'
    ok        = $orphanOk
    detail    = $orphanDetail
    error     = if ($orphanOk) { $null } else { "$($orphans.Count) qt-demo process(es) survived shutdown" }
    source    = 'scripts/test.ps1'
}

# AC-09 is the one criterion the app cannot judge from the inside: pressing a real
# mouse button inside the native child window needs a second process. It gets its own
# run and its own step so the in-app evidence and the real-input evidence stay
# separate instead of one hiding a failure in the other.
if (-not $SkipInputCheck) {
    Write-Step 'Verifying real pointer and keyboard input (AC-09, external)'
    $inputReport = Join-Path $reports 'input-check.json'
    Remove-Item -LiteralPath $inputReport -ErrorAction SilentlyContinue
    $inputArgs = @('-NoProfile', '-File', (Join-Path $PSScriptRoot 'input-check.ps1'), '-NoBuild')
    & pwsh @inputArgs
    $inputExit = $LASTEXITCODE
    $inputOk = $inputExit -eq 0
    $inputDetail = $null
    if (Test-Path -LiteralPath $inputReport) {
        $inputDetail = Get-Content -LiteralPath $inputReport -Raw | ConvertFrom-Json
    }
    $data.steps += [pscustomobject]@{
        id        = 'AC-09'
        criterion = 'AC-09'
        title     = 'Real mouse click and real keystrokes reach the embedded Qt widgets'
        ok        = $inputOk
        detail    = $inputDetail
        error     = if ($inputOk) { $null } else { "scripts/input-check.ps1 exited with $inputExit" }
        source    = 'scripts/input-check.ps1'
    }
}

# AC-21/AC-22 are judged twice on purpose, from two different doors. The in-app pass
# calls the runtime directly, the way the preload bridge does; this one goes through
# window.embedApi in the renderer, so a break in the renderer -> preload -> IPC chain
# cannot hide behind a green in-app step.
if (-not $SkipSessionCheck) {
    Write-Step 'Checking the session hand-off through the web layer (AC-21/AC-22, external)'
    $sessionReport = Join-Path $reports 'session-check.json'
    Remove-Item -LiteralPath $sessionReport -ErrorAction SilentlyContinue
    $sessionArgs = @('-NoProfile', '-File', (Join-Path $PSScriptRoot 'session-check.ps1'), '-NoBuild')
    & pwsh @sessionArgs
    $sessionExit = $LASTEXITCODE
    $sessionOk = $sessionExit -eq 0
    $sessionDetail = $null
    if (Test-Path -LiteralPath $sessionReport) {
        $sessionDetail = Get-Content -LiteralPath $sessionReport -Raw | ConvertFrom-Json
    }
    $data.steps += [pscustomobject]@{
        id        = 'AC-21/22'
        criterion = 'AC-21/AC-22'
        title     = 'Token and Gerber directory cross the web -> Qt boundary and can be switched at runtime'
        ok        = $sessionOk
        detail    = $sessionDetail
        error     = if ($sessionOk) { $null } else { "scripts/session-check.ps1 exited with $sessionExit" }
        source    = 'scripts/session-check.ps1'
    }
}
$data.summary.total = $data.steps.Count
$data.summary.passed = ($data.steps | Where-Object { $_.ok }).Count
$data.summary.failed = ($data.steps | Where-Object { -not $_.ok }).Count
$data | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $report.FullName -Encoding utf8

Write-Host ""
Write-Host ("Acceptance pass ({0}, {1}s)" -f $report.Name, $elapsed) -ForegroundColor Cyan
foreach ($step in $data.steps) {
    $mark = if ($step.ok) { 'PASS' } else { 'FAIL' }
    $colour = if ($step.ok) { 'Green' } else { 'Red' }
    Write-Output ("  {0,-7} {1,-5} {2}" -f $step.id, $mark, $step.title)
    if (-not $step.ok -and $step.error) {
        Write-Output ("          {0}" -f $step.error)
    }
}

$passed = ($data.steps | Where-Object { $_.ok }).Count
$total = $data.steps.Count
Write-Host ""
Write-Host ("{0}/{1} passed  |  report: {2}" -f $passed, $total, $report.FullName) `
    -ForegroundColor $(if ($passed -eq $total) { 'Green' } else { 'Red' })
Write-Host ("screenshots: {0}" -f $screenshots)

if ($exitCode -eq 0 -and $passed -ne $total) { $exitCode = 2 }
exit $exitCode
