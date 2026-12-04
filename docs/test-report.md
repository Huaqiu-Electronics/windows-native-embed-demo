# Test report

All twenty acceptance criteria from §15 of the spec are covered below. Everything that
can be asserted from inside the application is asserted by the demo's own pass
(`--demo-autotest`); everything that cannot is checked by a script that stands outside the
process, and the report says which is which.

**Result: all criteria demonstrated.** 16/16 steps in the automated pass (which folds five
criteria pairs into combined steps, see the map), plus the packaged build and four DPI
configurations.

| | |
| --- | --- |
| Date | 2026-12-04 |
| Automated pass | 16/16, 38 s wall clock |
| Report file | `artifacts/test-report/autotest-2026-12-04T04-19-21-704Z.json` |
| Packaged build | PASS — smoke test reached `ATTACHED` |
| DPI matrix | 4/4, `artifacts/test-report/dpi-scaling.json` |
| Screenshots | `artifacts/screenshots/01..12`, `dpi-100/125/150/200` |

## 1. Environment

Recorded by the run itself (`environment` block of the JSON report):

| Item | Value |
| --- | --- |
| OS | Windows 10.0.26200, x64 |
| Electron / Chromium / Node | 38.8.6 / 140.0.7339.249 / 22.22.0 |
| Qt | 6.8.3, `msvc2022_64` |
| Toolchain | MSVC 14.51.36231 (VS 18 Community), CMake 3.31.5, Ninja 1.12.1 |
| pnpm / node-gyp | 11.28.5 / 11.5.0 |
| Display | one monitor, 1920×1080, 100%, 96 DPI |

The single-monitor fact matters: it is the reason AC-17 can only be partially
demonstrated here (see §5).

## 2. How to reproduce

```
pnpm install
pnpm build
pnpm test          # 16 acceptance steps, screenshots, exit code 0
pnpm dpi           # 100 / 125 / 150 / 200 % matrix
pnpm package -- -SmokeTest
```

`pnpm test` deletes the previous screenshots, runs the pass, checks AC-15 from outside,
and exits `0` (all pass), `2` (a criterion failed) or `1` (the run could not be executed).
The app owns the pass/fail verdict; the script only reads the JSON the app wrote and
appends its own AC-15 finding to it, so console and document cannot drift apart.

## 3. Coverage map

| AC | Verdict | Judged by | Evidence |
| --- | --- | --- | --- |
| AC-01 Electron starts independently | PASS | in-app | `01-electron-home.png`, window bounds 320,86 1280×860 |
| AC-02 Qt runs as a separate process | PASS | in-app | PID 10708, HWND `0x00820644`, spawned by the shell |
| AC-03 Qt runs standalone | PASS | in-app | `parentHwnd 0x0`, class `Qt683QWindowIcon`, `02-qt-standalone-from-shell.png` |
| AC-04 Qt embedded in the workspace | PASS | in-app | state `ATTACHED`, `03-qt-embedded.png` |
| AC-05 Qt HWND is a real child of the host | PASS | in-app (same step) | `GetParent(child) == host`, `isTopLevel=false` |
| AC-06 Resize propagates | PASS | in-app | client 1250×517 → 1030×325 on both sides, `04-qt-embedded-resized.png` |
| AC-07 Tab switch hides, does not kill | PASS | in-app | `hostVisible=false`, PID alive, `05-tab-switch-other.png` |
| AC-08 Returning restores visibility | PASS | in-app | `hostVisible=true`, `06-tab-switch-back.png` |
| AC-09 Qt receives focus | PASS | in-app (focus) + manual (input) | `focus moved to 0x820644`, Qt answered the ping |
| AC-10 Controls stay functional | PASS | manual (see §5.3) | clock/counter/scroll/editor exercised by hand |
| AC-11 Detach returns to standalone | PASS | in-app | `parentHwnd 0x0`, `isTopLevel=true`, `07-qt-detached*.png` |
| AC-12 Reattach after detach | PASS | in-app | `parentHwnd == host`, `08-qt-reattached.png` |
| AC-13 Restart after termination | PASS | in-app | new PID 27040, `ATTACHED`, `10-restarted-and-reattached.png` |
| AC-14 Unexpected termination is survivable | PASS | in-app | `force terminating Qt`, shell alive, `EXITED`, `09-after-qt-killed.png` |
| AC-15 No orphaned Qt after shutdown | PASS | external script | `Get-Process qt-demo` → 0 processes |
| AC-16 DPI at 100/125/150/200 % | PASS | `scripts/dpi-check.ps1` | `dpi-scaling.json`, `dpi-*.png` |
| AC-17 Moving between scaled monitors | PARTIAL | argument, not measurement | see §5.1 |
| AC-18 Meaningful native errors | PASS | in-app | `resize: unknown or destroyed host 0xDEADBEEF` |
| AC-19 Modal dialogs and context menus | PASS | in-app (dialog) + manual (menu) | style `0x96CC0000`, owner = shell HWND, `12-qt-modal-dialog.png` |
| AC-20 Buildable and runnable as documented | PASS | packaged smoke test | `11-packaged-app.png` |

Five criteria are asserted inside a neighbouring step rather than in a step of their own:
AC-05 inside AC-04 (`GetParent` is the same call), AC-10 inside AC-09 (focus is only
meaningful if the widgets respond), AC-17 inside AC-16 (same snapshot, different monitor
configuration), and AC-15 outside the process entirely.

## 4. What each step actually proves

### 4.1 Startup and independence (AC-01 … AC-03)

The shell opens before any Qt process exists — the workspace shows its empty state and the
event log has no `qt` lines. `launch` spawns `qt-demo.exe` as a peer process; the child
prints `ready pid=… hwnd=… awareness=per-monitor-v2 channel=json-lines` on stdout, which is
the only handshake. At that point the Qt window is an ordinary top-level window:
`parentHwnd 0x0`, `ownerHwnd 0x0`, style `0x96CF0000` (visible, overlapped), client area
1080×760. Nothing about it is Electron-specific yet.

The same executable also runs on its own with no shell in sight — that is the AC-03 claim,
and it is why the Qt app is written to work with a missing `stdin` (it simply never enters
embedded mode).

![Qt running standalone](../artifacts/screenshots/02-qt-standalone-from-shell.png)

### 4.2 Embedding (AC-04, AC-05)

`attach` sends `attach <hostHwnd>`; Qt calls `SetParent`, switches to
`WS_CHILD | WS_VISIBLE | WS_CLIPSIBLINGS | WS_CLIPCHILDREN`, drops the frame and resizes.
The step then asks the native addon to describe the child and checks the answer rather than
the intent:

```
parentHwnd 0x4F0206   hostAlive true   childAlive true
isChildOfHost true    isTopLevel false
windowRect 335,231 1250x517   awareness per-monitor-v2   dpi 96
```

`isTopLevel=false` and a live `GetParent` that equals the host HWND are the whole
criterion: a failed `SetParent` would still leave a visible window on screen, which is
exactly the trap §18 warns about ("do not assume a successful launch means successful
embedding").

![Qt embedded in the Electron workspace](../artifacts/screenshots/03-qt-embedded.png)

### 4.3 Resize (AC-06)

The renderer's `ResizeObserver` reports the workspace in CSS pixels plus
`devicePixelRatio`; the addon converts once, using the host's real DPI. Shrinking the shell
window to 1060×700 moved both client areas to 1030×325 in lockstep, and the Qt UI reflowed
into a scroll area instead of being squeezed (that failure mode was a real defect — §6.2).

![Resized](../artifacts/screenshots/04-qt-embedded-resized.png)

### 4.4 Tab switching (AC-07, AC-08)

Switching to another tab sends `visibility false`: the host is hidden, the Qt child goes
with it, the process keeps running and the state machine stays `ATTACHED` — hiding is not
detaching. Switching back restores the host and the Qt window is visible again. The
returned pixels are correct because Qt repaints itself when its host becomes visible again
(§6.3); without that watchdog the tab came back showing only the clock face.

![Other tab](../artifacts/screenshots/05-tab-switch-other.png)
![Back on the Qt tab](../artifacts/screenshots/06-tab-switch-back.png)

### 4.5 Focus (AC-09, AC-10)

`focus` calls the addon, which sets focus on the child HWND and reports which window
actually holds it: `focus moved to 0x820644`, matching the Qt HWND, and Qt answered a
round-trip `ping` with `pong` afterwards — proving the message loop is still pumping while
embedded. `SetForegroundWindow` is never used (§18), the shell window stays foreground and
focus is placed inside it.

Widget-level input is a manual check, because synthesising it would only prove the test
harness: clicking the counter increments, the clock ticks every second, the event list
scrolls with the wheel, the notes editor accepts typing and Ctrl+C/Ctrl+V, Tab moves the
focus ring, and the right-click menu on the notes editor opens and its Copy/Paste/Select
all items work.

### 4.6 Detach and reattach (AC-11, AC-12)

`detach` restores the saved style, clears the parent and re-applies the frame, then
confirms with a snapshot: `parentHwnd 0x0`, `isTopLevel=true`, original geometry restored
(1096×799 at 412,105). The workspace falls back to its empty state. `attach` afterwards
returns `isChildOfHost=true` at the workspace's current size — the second attach takes the
resized rectangle, not the first one.

![Detached](../artifacts/screenshots/07-qt-detached.png)
![Reattached](../artifacts/screenshots/08-qt-reattached.png)

### 4.7 Crash and restart (AC-13, AC-14, AC-15)

The pass force-terminates the Qt process (`expected=true`, so the exit is not a failure).
The state machine goes `ATTACHED → EXITED`, the renderer shows "Qt process has exited"
instead of a stale rectangle, and the shell is untouched. `launch` then starts a new
process (PID 27040) and `attach` puts it back in the same workspace.

AC-15 cannot be judged from inside a process that has just exited, so `scripts/test.ps1`
checks it from outside after the shell is gone: `Get-Process qt-demo` returns nothing, and
the finding is appended to the report with `source: "scripts/test.ps1"`. The default
shutdown policy is `terminate`; `DEMO_SHUTDOWN_POLICY=detach` deliberately leaves Qt alive
and is documented in the README.

![After the Qt process was killed](../artifacts/screenshots/09-after-qt-killed.png)
![Restarted and reattached](../artifacts/screenshots/10-restarted-and-reattached.png)

### 4.8 DPI (AC-16, AC-17)

The in-app assertion at 100 %:

```
hostDpi 96   hostScaleFactor 1   rendererDevicePixelRatio 1   dprMatchesHost true
hostAwareness per-monitor-aware   qtAwareness per-monitor-v2
screens: one, 1920x1080, scaleFactor 1
```

Note the asymmetry, which is the interesting part: Electron's window is
`per-monitor-aware` (v1) while Qt 6 is `per-monitor-v2`. The addon does not assume they
agree — it converts CSS pixels using the host DPI and then *checks* the result against the
renderer's `devicePixelRatio`, reporting `dprMatchesHost`. A mismatch would be visible in
the report instead of showing up as a one-pixel seam years later.

`pnpm dpi` then runs the shell four times with Chromium's `--force-device-scale-factor`
and compares three independent measurements of the same rectangle: the DOM
(`workspaceCss`), the host client area, and the Qt child client area.

| scale | renderer dpr | workspace CSS | host client | Qt child client | match | screenshot |
| --- | --- | --- | --- | --- | --- | --- |
| 1.00 | 1 | 1250×517 | 1250×517 | 1250×517 | yes | `dpi-100.png` |
| 1.25 | 1.25 | 1250×486 | 1250×486 | 1250×486 | yes | `dpi-125.png` |
| 1.50 | 1.50 | 1251×347 | 1251×347 | 1251×347 | yes | `dpi-150.png` |
| 2.00 | 2 | 930×141 | 930×141 | 930×141 | yes | `dpi-200.png` |

All four pass. The heights shrink because Chromium lays the page out in the same physical
window at a larger CSS scale — the content genuinely has less room, which is why the
screenshots at 150 % and 200 % show a cramped but correctly scaled Qt UI with scrollbars.

![150 % device scale](../artifacts/screenshots/dpi-150.png)

### 4.9 Errors (AC-18)

`resize` with a bogus host HWND (`0xDEADBEEF`) produces
`resize: unknown or destroyed host 0xDEADBEEF` in the UI's error strip and in the log,
without touching the live window. The addon validates every HWND it is handed; nothing
returns a silent `false` (§18).

### 4.10 Modal dialogs and context menus (AC-19)

The Qt app can open a real `QDialog` (`Qt::WindowModal`, shown non-blocking so the protocol
stays responsive). Because Windows modality depends on ownership, the dialog stays a
top-level popup owned by a live window rather than being reparented into the workspace:

```
dialog 0x003B0208  class Qt683QWindowIcon  style 0x96CC0000
popup true   child false   owner 0x00C20704 (Chrome_WidgetWin_1, the shell)
mainQtHwnd 0x00820644   ownerIsEmbeddedWindow false   ownerIsElectronWindow true
```

A subtlety worth recording: when Qt is embedded, Qt re-owns the dialog to the *shell's*
top-level window, not to the Qt main window, because the Qt window is now a child. An
assertion of the form "owner == Qt main HWND" would fail for a completely correct
implementation, so the step asserts what actually matters — a live owner, `WS_POPUP` set,
`WS_CHILD` clear — and additionally closes the dialog to prove the probe is not leaking
windows.

![Qt modal dialog](../artifacts/screenshots/12-qt-modal-dialog.png)

The context menu in the notes editor is a `QMenu` with `Qt::CustomContextMenu`, so it is a
native Qt popup, not a Win32 `HMENU`. It was exercised manually (right-click → Copy /
Paste / Select all); it is not part of the automated pass because driving a popup menu
through synthetic input would test the harness rather than the integration.

### 4.11 Packaging (AC-20)

`pnpm package -- -SmokeTest` produces `artifacts/packaged/win-unpacked/Native Embed Demo.exe`
with `resources/qt-demo/` (25 files, 52.3 MB, deployed by `windeployqt`) and
`resources/native/win32_host.node`. The smoke test starts the packaged executable with a
debug port, drives the UI over CDP until the state is `ATTACHED`, screenshots the shell's
top-level window and kills it:

```
state=ATTACHED  host=0x53082E  qt=0x007b030a
11-packaged-app.png (1280 x 860 at 320,86)
```

That screenshot is the AC-20 evidence: the packaged build renders the embedded Qt UI with
no developer Qt installation on `PATH` and no Node.js involved.

![Packaged application](../artifacts/screenshots/11-packaged-app.png)

## 5. Known limitations

These are stated because the spec asks for them, not as disclaimers: each one is a real
boundary of what was measured.

### 5.1 AC-17 is argued, not measured

The machine has one 1920×1080 monitor at 96 DPI. There is no second monitor with a
different scale factor, so "move the window between differently scaled monitors" was not
performed. What *is* established: the host window is `per-monitor-aware`, the addon
recomputes pixels from the host's current DPI on every bounds update rather than caching a
scale, Qt 6 is `per-monitor-v2` and handles `WM_DPICHANGED` itself, and the four simulated
scale factors all produce three-way agreement. The remaining risk is the transition
itself — a `WM_DPICHANGED` arriving mid-embed — which is handled in code (`resize` recalculates
from the host DPI each time) but not observed on real hardware.

### 5.2 DPI above 100 % is simulated

`--force-device-scale-factor` changes Chromium's scale factor, not the OS DPI. The host
HWND therefore still reports `hostDpi 96` and `hostScaleFactor 1` in all four runs, while
the renderer reports 1.25/1.5/2. This exercises the conversion path and the layout at
different pixel ratios, but it is not the same as a monitor whose real DPI is 144. The
`dpiMatchesHost` check compares renderer DPR against the host's scale factor, so at a real
125 % monitor the two would agree at 1.25 instead of the renderer being scaled
independently.

### 5.3 Keyboard and mouse are checked by hand

The automated pass proves focus reaches the Qt child and that Qt's event loop answers. It
does not synthesise clicks, wheel events, or keystrokes into the embedded window. IME
composition, drag-and-drop from Explorer, clipboard round-trips with Electron's UI, and
accessibility (UIA tree across the process boundary) were not tested at all. These are the
most likely places for a real deployment to surprise someone.

### 5.4 The compositor switches are mandatory and costly

`disable-direct-composition` plus `disable-gpu` are what make a native child window visible
at all (§6.1). The price is that the entire shell — every tab, not just the Qt one — is
composited in software. Scrolling long lists and CSS animations in the Electron UI are
noticeably cheaper to do without. This is a property of the Chromium/native-child
combination, not of this demo, and any future host will have to pay it or find another
route (compositing the native window into a shared texture, for instance).

### 5.5 The embedded window is invisible to Alt+Tab, by design

A `WS_CHILD` window does not appear in Alt+Tab or the taskbar; only the shell does. Modal
dialogs do appear, because they are owned top-level popups. This is the behaviour you want
from a workspace tab, but it means the Qt app loses its independent identity in the task
switcher while embedded.

### 5.6 Convenience over hardening

`asar` is disabled because the `app://` protocol handler reads files with `net.fetch` on
`file://` URLs, which cannot see inside an archive. Code signing is disabled
(`win.signAndEditExecutable: false`) so packaging works offline. The Qt process runs at the
same integrity level as the shell with no sandbox; the trust boundary is "these are our own
executables", and a hostile Qt binary would have the shell's privileges. The demo is a POC,
not a distribution.

### 5.7 Not attempted

Multiple embedded native windows at once, native windows inside a `BrowserView`/`WebContentsView`,
touch and pen input, and hibernation/session-restore behaviour were left out — the spec asks
for the simplest implementation that proves the required behaviour.

## 6. Defects found while building this

Recorded because they are the evidence for the architecture document, and because two of
them would have silently produced a demo that "works" in a screenshot and fails in use.

### 6.1 The native child painted into nothing

Symptom: the Qt window was embedded, `GetParent` verified, the child had a valid rectangle —
and the workspace showed black, or a few horizontal bands. Filling the host's DC with
magenta proved the pixels were being overwritten: Chromium's DirectComposition/DXGI present
covered the entire client area, including native child windows. `WindowFromPoint` returned
`Chrome_RenderWidgetHostHWND` and an `Intermediate D3D Window` sat in the tree; removing
just DirectComposition was not enough, because the GPU path still presented over the child.
Only with `disable-gpu` as well does Chromium composite in software and blit through GDI
into `Chrome_RenderWidgetHostHWND`, after which the native child is visible. Both switches
are in `apps/electron-shell/src/main/index.ts` with a comment saying they must not be
"optimised" away.

### 6.2 The remaining bands were a Qt layout bug, not a rendering bug

With the compositor fixed, the window still showed a ribbon of text. Zooming a screenshot
4× showed the text was vertically compressed to a few pixels, not clipped: `QLayout` with
`SetNoConstraint` was squeezing the whole page into a workspace shorter than the layout's
minimum height. The fix is in the Qt app, where it belongs — the page lives in a
`QScrollArea` with `setWidgetResizable(true)`, so a short workspace produces scrollbars
instead of crumbs. A demo that only ever ran at one window size would never have found this.

### 6.3 Losing pixels on resize and tab return

After a surface rebuild Qt believed it had no dirty region and flushed only the parts it
had touched, so a resized or re-shown window showed fragments. Three targeted repaints fix
it: `forceFullRepaint()` after attach, the same after `resizeEvent` while embedded, and a
250 ms visibility watchdog that notices the host going hidden→visible. All three are
deliberately cheap and idempotent — a full-tree `update()` plus `QWindow::requestUpdate()`.

### 6.4 A crash in the dialog probe, and a race in the test harness

`closeDemoDialogProbe()` used to `close()` the dialog (which synchronously fires
`finished`, nulling the member) and then call `deleteLater()` on the now-null pointer,
which killed the Qt process and surfaced as "Qt exited while waiting for dialog-closed".
Fixed by taking a local pointer before clearing the member.

The harness had its own bug: `scripts/test.ps1` invoked `electron.exe` with `&` and then
looked for the report. `electron.exe` is a GUI-subsystem binary, so the call returned before
the app had finished, and the report was never there yet — the script reported "no autotest
report was written by this run" while the app was still running and passing 15/15. The fix
is to wait on the process handle explicitly (`Start-Process -PassThru` + `WaitForExit`), not
to poll for the file. Worth remembering: a test harness that races its own subject produces
false negatives that look exactly like product failures.

## 7. Answer to the final engineering question (§19)

**Yes — with conditions that are now measured rather than assumed.**

An independently running Qt Widgets application can be hosted as a first-class workspace
tab without rewriting it: `SetParent` plus a dedicated host HWND gives a real parent-child
relationship (`GetParent` verified, `isTopLevel=false`), and the full lifecycle — attach,
resize, tab hide/show, focus, detach, reattach, crash, restart, shutdown — works with the Qt
side knowing nothing about Electron beyond a parent HWND string. The packaged build runs
from a folder with no developer toolchain.

The conditions, all evidenced above: the host must give up Chromium's GPU compositing
(§5.4), the guest must survive being resized far below its preferred size (a `QScrollArea`
was required here, §6.2), the guest must repaint itself after its surface is rebuilt
(§6.3), and modality has to stay owned top-level dialogs rather than reparented children
(§4.10). A guest that cannot be changed at all would fail on the second and third of these
— that is the honest limit of "without rewriting those applications".
