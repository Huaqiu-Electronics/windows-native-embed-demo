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
│      │                                  └── Qt683QWindowIcon   ◄── SetParent │
│      │                                                                        │
│  Node-API addon (win32_host.node)  ── creates/owns the host HWND              │
│  DemoRuntime                      ── state machine, IPC, bounds, visibility   │
└───────────────────────────────────────────────────────────────────────────────┘
                                     ▲
                                     │ stdin/stdout, JSON Lines (UTF-8, one object per line)
                                     ▼
┌──────────────────────────── Qt process (qt-demo.exe) ────────────────────────┐
│  QApplication → MainWindow (top-level, then reparented)                       │
│  NativeEmbedding → SetParent/detach, style bookkeeping, repaint recovery      │
│  ControlChannel → reader thread → GUI thread dispatch                         │
└───────────────────────────────────────────────────────────────────────────────┘
```

| Actor | Owns | Never does |
| --- | --- | --- |
| Electron main | BrowserWindow, host lifecycle, Qt process, bounds/visibility, shutdown policy | touch Qt widgets or styles |
| Native addon | the host HWND, child registration, DIP→pixel conversion, focus/visibility, HWND validation | run a message loop of its own, retain JS callbacks in the wndproc |
| Qt app | its own window, UI, event loop, reparent/detach sequence | know that Electron exists; it only sees a parent HWND string |

Coordinates are the only thing all three share. The renderer sends CSS pixels plus
`devicePixelRatio`; the addon converts once, using the host HWND's real DPI, and validates the
result against the renderer's scale factor (`dprMatchesHost` in the snapshot).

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
6. `show()`, `InvalidateRect`, `UpdateWindow`, force a full repaint.
7. Verify `GetParent(child) == host`; on any failure run `rejectStandalone()` so the app never
   stays half-modified.

`detach()` is the mirror image: hide through Qt, `SetParent(child, nullptr)`, restore the
original flags/geometry through Qt (not by hand — Qt's cache must stay correct), show, raise,
activate, `SWP_FRAMECHANGED`.

## 4. The compositor problem (the reason for two Chromium switches)

A child HWND inside an Electron window is not automatically visible. Two independent Chromium
paths paint over it:

| Path | What it does | What removes it |
| --- | --- | --- |
| DirectComposition | content is a `WS_EX_LAYERED` child (`Intermediate D3D Window`); the DWM composites layers above all siblings regardless of z-order | `--disable-direct-composition` |
| GPU compositor present | presents through DXGI/DWM across the whole client area, covering child HWNDs | `--disable-gpu` (software compositing → GDI blits inside `Chrome_RenderWidgetHostHWND`) |

Evidence for the second one: with only the first switch, a magenta `FillRect` into the host
window's DC never reached the screen — Chromium's pixels were on top of the child no matter
what z-order said. With software compositing the same fill shows, and so does Qt.

This is a hard requirement of the design, documented in the README so nobody "optimises" it
away. It also means screenshots must be real Win32 screen captures: `capturePage()` sees only
Chromium's layers.

## 5. Repaint recovery (why an embedded Qt app repaints itself)

Reparenting and resizing recreate the native surface underneath the app. Qt keeps its backing
store, decides nothing is dirty, and flushes nothing — so the window shows a stale or empty
region while auto-updating widgets (a clock) look fine. Three deliberate counter-measures:

* after attach: mark every widget dirty, `repaint()`, then repeat at 0/50/250 ms
  (`NativeEmbedding::forceFullRepaint`),
* after a resize: the same sweep, deferred at 0/60/200 ms (`MainWindow::resizeEvent`),
* while embedded: a 250 ms watchdog polls `IsWindowVisible(host)` and forces a full repaint
  when the host reappears (tab switch), because Qt never sees that visibility change.

The Qt page also lives inside a `QScrollArea`: an embedded workspace is often shorter than the
page's natural height, and squashing widgets into a few pixels (what a `SetNoConstraint` layout
does) is not an acceptable answer.

## 6. Lifecycle state machine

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
  safety net, and `scripts/test.ps1` verifies independently that no `qt-demo` process survived.

## 7. Protocol

One JSON object per line, UTF-8, `\n`-terminated, written with a single `WriteFile` per frame
(no buffering surprises). Diagnostics go to stderr; stdout carries protocol only.

Qt → Electron: `ready`, `attached`, `detached`, `pong`, `dialog-opened`, `dialog-closed`,
`error`, `closed`.

Electron → Qt: `attach {parentHwnd}`, `detach`, `ping`, `dialog`, `close-dialog`, `quit`.

The reader is a dedicated thread; dispatch happens on the GUI thread via
`QMetaObject::invokeMethod(Qt::QueuedConnection)`, so a slow frame can never block the Qt event
loop. The Electron side parses incrementally (a read may hold half a frame or six of them) and
survives malformed lines by logging them as `malformed` instead of dying.

## 8. Security surface

`contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, and the renderer only ever
sees the named operations in `preload/index.ts` — never the addon. Main-process validation:
bounds must be finite and within limits, tabs are an enum, HWNDs must match
`^0x[0-9A-Fa-f]{1,16}$`, and the renderer cannot choose the Qt executable (it comes from
`paths.ts`, which prefers the packaged `<resources>/qt-demo`). The renderer is served from a
privileged `app://` scheme with a directory-traversal check, not from `file://`.

## 9. Packaging layout

```
artifacts/packaged/win-unpacked/
├── Native Embed Demo.exe
└── resources/
    ├── app/                    dist bundles (asar disabled: app:// streams files from disk)
    ├── native/win32_host.node  Node-API addon
    └── qt-demo/                qt-demo.exe + windeployqt runtime (Qt6*.dll, platforms/, styles/, …)
```

`main/paths.ts` resolves exactly these two packaged locations when `app.isPackaged` is true, and
falls back to the dev tree otherwise, so the same bundle runs in both worlds.
