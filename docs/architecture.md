# Architecture

Three processes, three owners, one parent-child relationship created by a single Win32 call.
This document explains who owns what, what happens at each lifecycle step, and which
Chromium/Windows behaviours the design had to work *with* rather than fight.

## 1. Processes and HWND ownership

```
┌──────────────────────────── Electron main process ────────────────────────────┐
│                                                                               │
│  BrowserWindow  ──►  HWND  Chrome_WidgetWin_1                                 │
│      │                     ├── Chrome_RenderWidgetHostHWND   (web content)    │
│      │                     └── Win32HostDemo.NativeHostWindow (our host)      │
│      │                                  │                                    │
│      │                                  └── Qt683QWindowOwnDCIcon ◄─ SetParent │
│      │                                                                        │
│  Node-API addon (win32_host.node)  ── creates/owns the host HWND              │
│  DemoRuntime                      ── state machine, IPC, bounds, visibility   │
└───────────────────────────────────────────────────────────────────────────────┘
                                     ▲
                                     │ stdin/stdout, JSON Lines (UTF-8, one object per line)
                                     ▼
┌─────────────────────────── Qt process (HQDFM.exe) ────────────────────────────┐
│  QApplication → MainWindow (top-level, then reparented)                       │
│  NativeEmbedding → SetParent/detach, style bookkeeping, repaint recovery      │
│  ControlChannel → reader thread → GUI thread dispatch                         │
└───────────────────────────────────────────────────────────────────────────────┘
```

| Actor | Owns | Never does |
| --- | --- | --- |
| Electron main | BrowserWindow, host lifecycle, Qt process, bounds/visibility, shutdown policy | touch Qt widgets or styles |
| Native addon | the host HWND, child registration, CSS→physical conversion, z-order, hit-testing, focus, HWND validation | run a message loop of its own, retain JS callbacks in the wndproc |
| Qt app | its own window, UI, event loop, reparent/detach sequence | know that Electron exists; it only sees a parent HWND string |

Coordinates are the only thing all three share. The renderer sends CSS pixels plus
`devicePixelRatio`; the addon converts once, **using that renderer ratio**, because it is the
ratio the page was laid out with. The host's own DPI is reported next to it as
`dprMatchesHost` — useful diagnostics, never the input to the conversion (§8).

The addon also arbitrates two things that are neither geometry nor protocol: which window is
on top of the host (`raise`) and which window a point actually lands on (`hitTest`), both
covered in §6.

HWNDs cross every boundary as hexadecimal strings (`"0x0022081E"`), never as JS numbers.

## 2. Why the host window exists at all

`SetParent(qtHwnd, browserWindowHwnd)` would work, but then the Qt window's geometry would be
tied to the whole BrowserWindow client area and every tab switch would mean moving the native
window to negative coordinates. The host gives us:

* a rectangle that belongs to the workspace DOM element (its `ResizeObserver` bounds),
* `WS_CHILD | WS_CLIPCHILDREN | WS_CLIPSIBLINGS` so it clips its child and never paints over
  siblings,
* one place to implement visible/hidden, focus, resize and validation,
* a stable parent whose lifetime the addon controls, so `GetParent(qt) == host` is a real
  assertion rather than a coincidence.

## 3. Attach sequence (Qt side)

Reparenting a live Qt top-level window is not one call; Qt re-creates the native window when
its flags change, and it keeps a frame model that would immediately move the window again.

1. Record `originalFlags_`, `originalStyle_`, `originalExStyle_`, `originalGeometry_`.
2. `setWindowFlags(originalFlags_ | Qt::FramelessWindowHint)` — Qt throws away the frame model;
   this re-creates the HWND, so every later handle comes from `winId()` again.
3. Add `WS_CHILD`, drop `WS_POPUP`, keep `WS_CLIPCHILDREN | WS_CLIPSIBLINGS`
   (`SetWindowLongPtrW`, with the documented "0 can be success" check via `GetLastError`).
4. `SetParent(child, host)`.
5. `setGeometry(0, 0, w, h)` so Qt's own model is anchored at the host client origin, then
   `SetWindowPos(..., SWP_FRAMECHANGED)` to make Windows recompute the frame.
6. Add `WS_CLIPCHILDREN` to the host *and to every ancestor above it* that lacks it
   (`ensureHostClipsChildren()`), remembering their styles. A child HWND has no surface of its own;
   it draws into the surface of the window that is being composed, so any frame the host commits
   paints over the child's rectangle until the child repaints — one blank frame per commit, which
   is what "the pane blinks on every click" looked like from outside (report §6.16). The host
   already carries the flag; Chromium's frame window does not. Both are restored on detach.
7. `show()`, `InvalidateRect`, `UpdateWindow`, force a full repaint.
8. Create an IME context for the child if it has none (§7); otherwise a Chinese IME feeds
   `VK_PROCESSKEY` into a context that belongs to no window and keystrokes vanish.
9. Verify `GetParent(child) == host`; on any failure run `rejectStandalone()` so the app never
   stays half-modified.

Before step 1 can even happen the shell has to know where the workspace *is*. On a cold start
the renderer has not measured its workspace element yet, and `attach` used to fail with
`the workspace has not been measured yet` — a real race, not a bad argument. `ipc.ts` now
awaits the first measurement (`#awaitWorkspaceMeasured`, polling for up to 5 s) before it
creates or reuses the host, so clicking Attach during startup behaves like clicking it later.

Once the child exists, the host raises itself (`RaiseToTop`) so it sits above Chromium's
web-content window (§6).

Startup order matters for the session hand-off: `main()` parses the wide-character command
line, then `applyLaunchSession()` runs *before* `ready` is written, so the first frame the
workspace shows already carries `token: …` and `gerber: …` instead of flashing an empty
strip that fills in a moment later (`docs/session-protocol.md`). Token validation is
deliberately *not* part of that order: it is asynchronous and reports twice (`checking`,
then the verdict), because a synchronous 10 s request would freeze the embedded window and
the shell would see a hung child process.

`detach()` is the mirror image: hide through Qt, `SetParent(child, nullptr)`, restore the
original flags/geometry through Qt (not by hand — Qt's cache must stay correct), show, raise,
activate, `SWP_FRAMECHANGED`.

## 4. The compositor problem (and the profile that solves it)

A child HWND inside an Electron window is not automatically visible. Three Chromium
presentation facts matter, and they fail in different ways:

| Path | What it does to the child | What removes it |
| --- | --- | --- |
| DirectComposition | the content becomes a `WS_EX_LAYERED` child (`Intermediate D3D Window`); the DWM composites it above every sibling regardless of z-order, so the workspace is **black** | `--disable-direct-composition` |
| GPU page compositing | does not cover the child, but **loses its pixels** wherever the child has not repainted since the last present: after a few seconds only self-updating widgets (a clock) survive | `--disable-gpu-compositing` |
| GPU process / hardware raster | nothing — the child stays visible, and WebGL, WebGPU, video decode and rasterisation keep working | *(keep it)* |

Mode C (`disable-direct-composition` only) is the trap: three seconds after attach it is
indistinguishable from a working session, and after real interaction the workspace is a clock
on black. That is why "does the child appear?" is answered here with a screenshot taken later
plus a paint marker, not with a hit test — `docs/gpu-experiment.md` records the measurements,
the pixels and the mode matrix.

The default profile is therefore B:

```ts
app.commandLine.appendSwitch('disable-direct-composition');
app.commandLine.appendSwitch('disable-gpu-compositing');   // not disable-gpu
```

Profile A adds `disable-gpu` (everything software) and exists as the fallback for machines
where the GPU path misbehaves; D is Chromium's default and reproduces the black workspace.
The choice lives in `src/main/compositor.ts` behind `DEMO_COMPOSITOR_MODE`, is logged at
startup, and is reported in every snapshot together with Chromium's own
`getGPUFeatureStatus()` — sampled per snapshot, because sampling it once during `whenReady`
reports `disabled_software` even in a GPU session.

This also means screenshots must be real Win32 screen captures: `capturePage()` sees only
Chromium's layers, and the embedded window is not one of them.

### 4.1 Two GPU consumers in one tab

Nothing in profile B forbids the *content* on either side from using the GPU — it only removes
Chromium's page compositor and DirectComposition. That distinction is worth a live pair, because
"Qt embedded with GPU" is usually reported as "GL does not work":

* the Qt window owns a `QOpenGLWidget` (a triangle, 60 Hz, `GlPreview`). It reports
  `GL_VENDOR` / `GL_RENDERER` / `GL_VERSION` and a frame counter over the control channel, inside
  every `pong` (`gl = "vendor|renderer|version|frames|error"`), which the shell stores on the
  snapshot as `qtGl`.
* the Electron tab owns a WebGL canvas in the tag strip (`WebGlBadge`), animating the same kind
  of triangle and keeping its counters in `window.__domGl` so a tab switch does not reset them.

Both are on screen at the same time: the strip lives *above* the workspace rectangle, which is the
only DOM region the native child cannot cover (§6). `scripts/gl-coexist.ps1` samples both counters
before and after each transition; a frozen side shows up as `+0 frames`.

`QOpenGLWidget`, not `QOpenGLWindow`: it renders into an FBO and lets Qt's raster path composite
the result, so the pixels travel through the same backing store that survives `SetParent`. One
observable side effect is that Qt switches its top-level window to an *own-DC* window
(`Qt683QWindowOwnDCIcon` instead of `Qt683QWindowIcon`), so the hit-test log legitimately shows a
different class name once a GL widget exists. Hit tests and focus code must therefore compare
window *handles*, not class names.

The placement of the GL strip inside the Qt page is not cosmetic either: it goes below the text
input card, because putting 170 px above it pushed that field out of the visible area of the
embedded window and broke the real-input check (§7).

## 5. Repaint recovery (why an embedded Qt app repaints itself)

Reparenting and resizing recreate the native surface underneath the app. Qt keeps its backing
store, decides nothing is dirty, and flushes nothing — so the window shows a stale or empty
region while auto-updating widgets (a clock) look fine. Three deliberate counter-measures:

* after attach: mark every widget dirty, `repaint()`, then repeat at 0/50/250/600/1200 ms
  (`NativeEmbedding::forceFullRepaint`),
* after a resize: the same sweep, deferred at 0/60/200/500/1000 ms (`MainWindow::resizeEvent`),
* while embedded: a 250 ms watchdog polls `IsWindowVisible(host)` and forces a full repaint
  when the host reappears (tab switch), because Qt never sees that visibility change.

The two late passes exist for a concrete reason: the early ones can run before Windows has
committed the resized surface, so a screenshot taken a few hundred milliseconds after attach
showed only the self-updating clock. Repainting later is the fix; delaying the observation
would only have hidden it.

The Qt page also lives inside a `QScrollArea`: an embedded workspace is often shorter than the
page's natural height, and squashing widgets into a few pixels (what a `SetNoConstraint` layout
does) is not an acceptable answer.

### 5.1 Recovery after minimize, occlusion and deactivation

A repaint sweep triggered by *our own* code cannot help with a transition that happens entirely
inside Windows: minimizing the shell, letting another application cover it, or simply
deactivating it. The child's backing store is intact and Qt considers itself fully painted, so
nothing repaints — and by the time the window is exposed again, the pixels are gone. This is the
same "only the clock survives" symptom as profile C, with a different trigger.

Windows does tell us the surface is back, but only the *top-level* owner receives those
messages. So the shell converts them into an explicit protocol event:

```
window 'restore' | 'show'
        │  (debounced 120 ms, reasons coalesced)
        ▼
raiseHost() + hitTestHost()          ← z-order first: a repaint into a covered child is wasted
        ▼
qt.send({ type: 'expose', reason })  ← fire-and-forget, no reply
        ▼
MainWindow::handleExposed(reason)
        ├── NativeEmbedding::forceFullRepaint()          (synchronous pass + 0/120 ms retry)
        └── +120 ms: repaintAll() + forceFullRepaint()   (after DWM restored the surface)
```

Two details matter. The z-order raise has to happen *before* the repaint, because Chromium may
have rebuilt its content window while the shell was in the background (§6). And the debounce has
to exist: activation arrives as a burst of `restore`+`show`, and three full repaints in 50 ms are
pure flicker.

`'focus'` used to be in that list and is not any more. Focus does not destroy the child's
surface, and inside the workspace it moves between the embedded Qt window and Chromium's
web-content window on every click — so each click queued an expose and paid for a full repaint of
the whole pane, six of them over 1.2 s. That is the "the pane blinks when I click" report; the
sweep is one pass plus one retry now, for the same reason (a repaint storm is a visible redraw,
not just a cost). See `docs/test-report.md` §6.14.

`'resize'` is deliberately not bound to this path — the renderer's bounds update already goes
through `resizeEvent`, and doing both would double the work.

The regression matrix (`scripts/presentation-check.ps1`, mode A and B × minimize / occlusion /
tab / resize) judges this from pixels, not from a hit test: after each transition it captures the
real window and compares content *coverage* against the baseline (see §5.2).

### 5.2 Judging the result from pixels

A hit test answers "who would receive this click", a paint log answers "Qt ran its paint code".
Neither answers "is the workspace correct on screen", and the failure this section is about is
purely visual. The check therefore captures the real window (`capture-window.ps1`, a Win32
screen grab — `capturePage()` cannot see a native child) and measures three things inside the
workspace rectangle:

| Signal | What it means |
| --- | --- |
| `markerFraction` | share of the magenta `QT_DEMO_PAINT_MARKER` square. `0` means the Qt surface is not drawn at all. |
| `contentFraction` | share of pixels above luminance 140: text, card borders, the clock, the GL highlight. This is the surface's *coverage*. |
| `changedFraction` | share of pixels that differ from the baseline at all. Informational only. |

The verdict is `wiped` when the marker is gone, `dirty` when coverage drops below 75 % of the
baseline, otherwise `clean`. Coverage — not equality — is the criterion, because the workspace
now contains a live OpenGL triangle: a correct-but-animating surface differs from its baseline
by 0.6–2.0 % of pixels while its coverage stays at 3.0 % and its ratio at ~100 %. An earlier
"changed ≤ 2 %" rule declared every animated frame dirty, and a "black area" rule missed surfaces
that show the page background instead of pure black.

Two guards keep the measurement honest:

* the baseline itself is measured first, and a baseline without Qt pixels is reported as a
  result (`scenario: baseline, verdict: wiped`) instead of being compared against — that is both
  the mode C catastrophe and the "a leftover window was covering the shell" accident;
* the mask is the workspace rectangle from the snapshot, scaled by the renderer's
  `devicePixelRatio`, so the taskbar, status strip and event log are never part of the samples.



The host HWND is a sibling of `Chrome_RenderWidgetHostHWND`, not a child of it. Windows
composites them by child z-order, and Chromium does not consider a foreign sibling to be part
of its layout — so the browser is free to put its web content back on top whenever it
re-creates it (activation, tab switch, navigation, resize).

That produces a very specific failure: the Qt window is *visible* but *dead*. Chromium's web
content window carries `WS_EX_TRANSPARENT` (exStyle `0x20`), which is why it does not hide the
Qt pixels, but hit-testing still delivers every mouse event to it — a hit-test grid over the
workspace returned `Chrome_RenderWidgetHostHWND` at every point while Qt was painting
underneath. Clicks then go to the web page, focus never reaches Qt, and any interaction
"does nothing". When the new content window is no longer transparent, the workspace turns into
a black rectangle with only the self-updating clock visible — the same root cause, a worse
symptom.

The design answers with three pieces:

* `RaiseToTop()` in the native host: short-circuit if `GetWindow(host, GW_HWNDPREV)` is null,
  otherwise `SetWindowPos(host, HWND_TOP, 0,0,0,0, SWP_NOMOVE|SWP_NOSIZE|SWP_NOACTIVATE|SWP_NOOWNERZORDER)`.
  It is called on create, resize, child registration, `setVisible(true)` and focus — every
  moment Chromium might have rebuilt its window.
* A guard in the shell: while the host is visible, a 500 ms timer (`unref()`ed, so it never
  keeps Node alive) re-raises. This is the only reliable defence, because the rebuild is a
  browser-internal event with no notification.
* `hitTest(hostHwnd)` after attach, which reports the class name of the window at the
  workspace centre. `workspace hit-test -> Qt683QWindowOwnDCIcon` in the log is the proof that
  clicks will land where the user aims; a `Chrome_RenderWidgetHostHWND` there is logged as a
  warning, because it means the guard lost a race.

One consequence reaches the UI: nothing may be laid out *inside* the surface rectangle. The
DOM cannot paint above a native child window, so the workspace badge sits in a strip above the
surface (`.workspace__tag`), not floating over it.

## 7. Keyboard focus and IME across the process boundary

Clicks and keystrokes take different routes through Windows, which is why the demo could
accept clicks while ignoring typing.

* Mouse input is hit-tested at the point of the click and delivered to the window under the
  cursor, no matter which window holds focus. Once z-order is right (§6), clicks reach the
  Qt child without any focus work.
* Keyboard input goes to the focused window of the *foreground thread's input queue*. Qt runs
  in another process, so `SetFocus(child)` from the shell's thread is not enough — the two
  queues have to be joined with `AttachThreadInput(qtThread, hostThread, TRUE)` first, and the
  join has to stay in place while embedded (detaching hands focus back to the shell's queue).

`NativeEmbedding::ensureKeyboardFocus()` does exactly that, and the Qt side re-asserts it on
every mouse press plus 60/200/500 ms later, because activating the shell makes Chromium take
focus back on its own schedule. `GetGUIThreadInfo(...).hwndFocus == Qt683QWindowOwnDCIcon` is the
observable result.

The IME is the second half of the same problem. With a Chinese IME active, injected keys
arrive as `WM_KEYDOWN wParam=229 (VK_PROCESSKEY)` and are consumed by a composition context —
and a child window created by `SetParent` inherits none. `ensureImeContext()` creates and
associates a context at attach and at first focus, after which ordinary `WM_CHAR` reaches the
widget with the IME still enabled; no test needs to disable the user's IME.

An environment variable, `QT_DEMO_TRACE_INPUT=1`, prints the press/key/char trail from the Qt
side. It is the only way to tell "the key never arrived" from "the key arrived and the widget
ignored it" without reading pixels.

## 8. DPI: the renderer owns the scale factor

Three scales coexist in this system and they are not interchangeable: the monitor's real DPI,
Chromium's `devicePixelRatio` for the page, and each window's own awareness context. The
renderer is authoritative for layout — it computed `workspaceCss` — so the native rectangle is
`css × devicePixelRatio`, and the host's `dpi/96` is used only as a fallback when the renderer
reports nothing. `dprMatchesHost` still reports the disagreement next to `hostDpi`,
`hostScaleFactor` and both windows' awareness.

Sizing from the host DPI instead looked correct at 100 % and clipped the Qt UI to the top of
the workspace at 150 %, which is exactly the kind of bug that survives a single-configuration
test run.

Electron's window is `per-monitor-aware` (v1); Qt 6's is `per-monitor-v2`. Qt handles
`WM_DPICHANGED` itself, so the demo does not forward DPI messages — the next bounds update
after a move carries the new renderer ratio and the rectangle is recomputed from it.

## 9. Lifecycle state machine

```
STOPPED ──launch──► STARTING ──ready──► READY ──attach──► ATTACHING ──attached+GetParent──► ATTACHED
                                          ▲   │                                              │
                                          │   └────────────── detach ────────────────► DETACHING
                                          └──────────────────── detached ◄───────────────────┘
any running state ──process exit──► EXITED      any failure ──► ERROR      shutdown ──► STOPPED
```

Rules that matter:

* `READY` is not `ATTACHED`. Attachment requires the Qt `attached` event **and** a native
  `GetParent` check in the addon; a launch that succeeds proves nothing about embedding.
* On process exit the runtime unregisters the child, drops `qtHwnd`, clears buffered events and
  hides the host *before* the UI can reuse a dead handle; a new launch is always allowed.
* Shutdown follows `DEMO_SHUTDOWN_POLICY`: `terminate` (default) quits Qt and force-kills after
  2 s; `detach` first returns the window to standalone. `killRemainingProcesses()` is the last
  safety net, and `scripts/test.ps1` verifies independently that no `HQDFM` process from the build tree survived.

## 10. Protocol

One JSON object per line, UTF-8, `\n`-terminated, written with a single `WriteFile` per frame
(no buffering surprises). Diagnostics go to stderr; stdout carries protocol only.

Qt → Electron: `ready`, `attached`, `detached`, `pong`, `dialog-opened`, `dialog-closed`,
`error`, `closed`.

Electron → Qt: `attach {parentHwnd}`, `detach`, `ping`, `dialog`, `close-dialog`, `quit`,
`expose {reason}`.

`expose` is the one notification the shell invents rather than forwards: it carries no reply,
because the caller has nothing to wait for (§5.1). `pong` carries liveness plus the GL state, so
one round trip serves both the "is it alive" and the "is it still animating" question (§4.1).

Two more messages carry the DSH session (`docs/session-protocol.md`): `open-gerber {path}`
inbound, and `session-report` / `gerber-opened` outbound. They differ from the messages above
in one way worth noting here: the *token* never travels on this channel after launch. It
arrives as a command-line argument, lives inside `MainWindow::sessionToken_`, and only the
verdict (`tokenStatus`, `tokenDetail`) is ever written back — so a renderer that watches the
event log cannot read a credential out of it. The startup reply is sent twice on purpose,
first as `checking` and then with the verdict, because an honest "I am still validating" is
better than a UI that shows nothing for the length of a network round trip.

The reader is a dedicated thread; dispatch happens on the GUI thread via
`QMetaObject::invokeMethod(Qt::QueuedConnection)`, so a slow frame can never block the Qt event
loop. The Electron side parses incrementally (a read may hold half a frame or six of them) and
survives malformed lines by logging them as `malformed` instead of dying.

## 11. Security surface

`contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, and the renderer only ever
sees the named operations in `preload/index.ts` — never the addon. Main-process validation:
bounds must be finite and within limits, tabs are an enum, HWNDs must match
`^0x[0-9A-Fa-f]{1,16}$`, and the renderer cannot choose the Qt executable (it comes from
`paths.ts`, which prefers the packaged `<resources>/qt-demo`). The renderer is served from a
privileged `app://` scheme with a directory-traversal check, not from `file://`.

## 12. Packaging layout

```
artifacts/packaged/win-unpacked/
├── Native Embed Demo.exe
└── resources/
    ├── app/                    dist bundles (asar disabled: app:// streams files from disk)
    ├── native/win32_host.node  Node-API addon
    └── qt-demo/                HQDFM.exe + windeployqt runtime (Qt5*.dll, platforms/, styles/, …)
```

`main/paths.ts` resolves exactly these two packaged locations when `app.isPackaged` is true, and
falls back to the dev tree otherwise, so the same bundle runs in both worlds.
