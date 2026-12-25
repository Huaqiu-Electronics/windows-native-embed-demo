#Requires -Version 7.0
<#
.SYNOPSIS
    Drives the DSH session hand-off through the renderer and checks what Qt reported.

.DESCRIPTION
    The in-app acceptance pass calls the runtime API directly. This script goes
    through the same door the buttons use -- window.embedApi in the renderer, over
    DevTools -- so it proves the *web* path of docs/HQDFM-LITE.md:

      1. the web layer hands over a token + Gerber directory and launches Qt,
      2. Qt validates the token against eda.cn and scans the directory, and reports
         both back (the strip in its own UI is asserted from its trace),
      3. the web layer asks the running process to load a different directory,
      4. a bad directory is rejected and the previous set stays loaded.

    The token used here is deliberately not a real one: the useful assertion is
    "a token that was never issued is not reported as valid", with "invalid" and
    "unavailable" both accepted (the second one means the service was unreachable,
    which is a legitimate outcome the UI must not misreport as a bad token).

    Exit codes: 0 all checks passed, 2 a check failed, 1 the run could not execute.

.PARAMETER NoBuild
    Use the artefacts that are already built.

.PARAMETER Port
    DevTools port for the run (default 9444).

.EXAMPLE
    pnpm session-check
#>
param(
    [switch]$NoBuild,
    [int]$Port = 9444,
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

$qtExe = Join-Path $root 'apps\qt-demo\build\bin\HQDFM.exe'
if (-not (Test-Path -LiteralPath $qtExe)) { throw "missing $qtExe - run a full build first" }

$fixtureA = Join-Path $root 'tests\fixtures\gerber-a'
$fixtureB = Join-Path $root 'tests\fixtures\gerber-b'
$missing  = Join-Path $root 'tests\fixtures\no-such-board'
foreach ($dir in @($fixtureA, $fixtureB)) {
    if (-not (Test-Path -LiteralPath $dir)) { throw "missing fixture $dir" }
}

# The expected layer counts come from the fixture directories themselves, not from a
# number written into this script: if someone adds a layer, the check follows.
function Get-LayerCount([string]$directory) {
    return @(Get-ChildItem -LiteralPath $directory -File |
        Where-Object { $_.Extension -match '^\.(g[tb][lsopm]|gko|gm1|drl|xln|gbr|ger)$' }).Count
}
$expectedA = Get-LayerCount $fixtureA
$expectedB = Get-LayerCount $fixtureB

$report = [ordered]@{
    generatedAt = (Get-Date).ToString('o')
    fixtures    = @{ a = $fixtureA; b = $fixtureB; missing = $missing }
    expected    = @{ layersA = $expectedA; layersB = $expectedB }
    checks      = @()
}
function Add-Check([string]$name, [bool]$ok, $detail) {
    $report.checks += [pscustomobject]@{ name = $name; ok = $ok; detail = $detail }
    $mark = if ($ok) { 'PASS' } else { 'FAIL' }
    $colour = if ($ok) { 'Green' } else { 'Red' }
    Write-Host ("  {0} {1}" -f $mark, $name) -ForegroundColor $colour
    if ($null -ne $detail) { Write-Host ("        {0}" -f ($detail | ConvertTo-Json -Compress)) -ForegroundColor DarkGray }
}

$logPath = Join-Path $root '.tmp\session-check.log'
New-Item -ItemType Directory -Path (Split-Path -Parent $logPath) -Force | Out-Null
Remove-Item -LiteralPath $logPath -ErrorAction SilentlyContinue

Write-Step 'Starting the shell'
$env:DEMO_QT_EXE = $qtExe
$env:DEMO_CONSOLE_LOG = '1'
# A session from the environment would mask the one this script sends.
$env:DEMO_DSH_TOKEN = $null
$env:DEMO_DSH_USER_ID = $null
$env:DEMO_GERBER_PATH = $null
# Pin the host theme preference so the assertion does not depend on the desktop's
# current Windows app-theme setting; the shell hands `--theme dark` to Qt.
$env:DEMO_THEME = 'dark'

$shell = Start-Process -FilePath $electron `
    -ArgumentList 'apps/electron-shell', "--remote-debugging-port=$Port" `
    -PassThru -RedirectStandardOutput $logPath -RedirectStandardError "$logPath.err"

$cdp = Join-Path $PSScriptRoot 'lib\cdp-eval.mjs'
$launched = $null
try {
    Start-Sleep -Seconds 4
    Write-Step 'Handing a session over from the web layer and launching Qt'
    # The JSON is produced inside the renderer, so paths with backslashes are escaped
    # by JSON.stringify rather than by hand.
    $payload = @{ token = 'dsh-e2e-not-a-real-token'; userId = '1001'; gerberPath = $fixtureA } |
        ConvertTo-Json -Compress
    $json = & node $cdp $Port @"
const tab = [...document.querySelectorAll('.tab')].find((b) => b.textContent.includes('Qt Workspace'));
tab?.click();
await new Promise((r) => setTimeout(r, 800));
const input = $payload;
await window.embedApi.setSession(input);
await window.embedApi.launch();
await new Promise((r) => setTimeout(r, 1200));
await window.embedApi.attach();
await new Promise((r) => setTimeout(r, 3000));
const snapshot = await window.embedApi.getSnapshot();
return JSON.stringify({ state: snapshot.state, pid: snapshot.pid, session: snapshot.session });
"@
    if (-not $json) { throw 'the shell did not answer over DevTools' }
    $launched = $json | ConvertFrom-Json
} catch {
    if (-not $shell.HasExited) { & taskkill /PID $shell.Id /T /F 2>&1 | Out-Null }
    throw
}

try {
    $session = $launched.session
    Write-Step 'Checking the launch hand-off'
    Add-Check 'Qt is attached after the launch' ($launched.state -eq 'ATTACHED') @{ state = $launched.state; pid = $launched.pid }
    Add-Check 'the token was validated (not left as "checking")' `
        ($session.tokenStatus -in @('valid', 'invalid', 'unavailable')) `
        @{ tokenStatus = $session.tokenStatus; tokenDetail = $session.tokenDetail; tokenSource = $session.tokenSource }
    Add-Check 'a token that was never issued is not reported valid' `
        ($session.tokenStatus -ne 'valid') @{ tokenStatus = $session.tokenStatus }
    Add-Check 'the Gerber directory reported back is the one that was sent' `
        ($session.gerberPath -eq $fixtureA -and $session.gerberSource -eq 'launch' -and $session.gerberOk) `
        @{ gerberPath = $session.gerberPath; source = $session.gerberSource; ok = $session.gerberOk }
    Add-Check "all $expectedA fixture layers were loaded" `
        ($session.layerCount -eq $expectedA) @{ layerCount = $session.layerCount; expected = $expectedA; layers = $session.layers }
    Add-Check 'the host theme preference was handed over and echoed back by Qt' `
        ($session.theme -eq 'dark') @{ theme = $session.theme; expected = 'dark' }

    Write-Step 'Checking that Qt said the same thing in its own UI'
    $stripLines = @(Select-String -LiteralPath $logPath -Pattern 'ui session strip token=' -ErrorAction SilentlyContinue)
    $lastStrip = if ($stripLines.Count -gt 0) { $stripLines[-1].Line.Trim() } else { '' }
    Add-Check 'the Qt session strip was updated with the verdict and the directory' `
        ($lastStrip -match [regex]::Escape("ui session strip token=$($session.tokenStatus)") -and
         $lastStrip.Contains($fixtureA)) @{ line = $lastStrip }
    Add-Check 'the Qt session strip shows the theme it received' `
        ($lastStrip.Contains('theme=dark')) @{ line = $lastStrip }

    Write-Step "Switching to the second fixture without restarting"
    $json = & node $cdp $Port @"
await window.embedApi.openGerber($($fixtureB | ConvertTo-Json -Compress));
await new Promise((r) => setTimeout(r, 1200));
const snapshot = await window.embedApi.getSnapshot();
return JSON.stringify({ state: snapshot.state, pid: snapshot.pid, session: snapshot.session });
"@
    $switched = $json | ConvertFrom-Json
    Add-Check 'the runtime switch kept the same process' `
        ($switched.pid -eq $launched.pid -and $switched.state -eq 'ATTACHED') `
        @{ pidBefore = $launched.pid; pidAfter = $switched.pid; state = $switched.state }
    Add-Check "the second set ($expectedB layers) replaced the first ($expectedA layers)" `
        ($switched.session.layerCount -eq $expectedB -and $switched.session.gerberPath -eq $fixtureB -and
         $switched.session.gerberSource -eq 'runtime') `
        @{ layerCount = $switched.session.layerCount; expected = $expectedB; gerberPath = $switched.session.gerberPath; source = $switched.session.gerberSource }

    Write-Step 'Rejecting a directory that does not exist'
    $json = & node $cdp $Port @"
await window.embedApi.openGerber($($missing | ConvertTo-Json -Compress));
await new Promise((r) => setTimeout(r, 800));
const snapshot = await window.embedApi.getSnapshot();
return JSON.stringify({ session: snapshot.session, pid: snapshot.pid });
"@
    $rejected = $json | ConvertFrom-Json
    Add-Check 'the bad directory is reported as an error' `
        ($null -ne $rejected.session.error -and $rejected.session.error -match 'missing') `
        @{ error = $rejected.session.error }
    Add-Check 'the previously loaded set is still on screen' `
        ($rejected.session.gerberPath -eq $fixtureB -and $rejected.session.layerCount -eq $expectedB -and
         $rejected.session.gerberOk) `
        @{ gerberPath = $rejected.session.gerberPath; layerCount = $rejected.session.layerCount; gerberOk = $rejected.session.gerberOk }

    Write-Step 'Capturing the workspace'
    $capture = Join-Path $PSScriptRoot 'capture-window.ps1'
    $shot = Join-Path $root 'artifacts\screenshots\16-session-runtime-gerber.png'
    New-Item -ItemType Directory -Path (Split-Path -Parent $shot) -Force | Out-Null
    $json = & node $cdp $Port "const s = await window.embedApi.getSnapshot(); return s.windowHwnd;"
    if ($json) {
        & pwsh -NoProfile -ExecutionPolicy Bypass -File $capture -Hwnd $json.Trim('"') -Out $shot -Foreground
        Add-Check 'the workspace screenshot was captured' (Test-Path -LiteralPath $shot) @{ screenshot = 'artifacts/screenshots/16-session-runtime-gerber.png' }
    }
} finally {
    if (-not $shell.HasExited) { & taskkill /PID $shell.Id /T /F 2>&1 | Out-Null }
}

$failed = @($report.checks | Where-Object { -not $_.ok })
$report.summary = [ordered]@{ total = $report.checks.Count; passed = $report.checks.Count - $failed.Count; failed = $failed.Count }
$reportPath = Join-Path $root 'artifacts\test-report\session-check.json'
New-Item -ItemType Directory -Path (Split-Path -Parent $reportPath) -Force | Out-Null
$report | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $reportPath -Encoding utf8

Write-Host ""
$colour = if ($failed.Count -eq 0) { 'Green' } else { 'Red' }
Write-Host ("{0}/{1} passed  |  report: {2}" -f $report.summary.passed, $report.summary.total, $reportPath) -ForegroundColor $colour
exit $(if ($failed.Count -eq 0) { 0 } else { 2 })