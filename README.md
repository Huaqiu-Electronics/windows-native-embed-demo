# Windows Native Application Embedding — Standalone Demo

An independent **Qt 6 Widgets** application, running in its own process with its own event
loop, embedded as a first-class workspace tab inside an **Electron + React** shell using
nothing but Win32 `SetParent()`.

The point of the demo is the *lifecycle*, not the one-liner: attach, resize, tab switching,
focus, **real** mouse and keyboard input, detach, reattach, crash, restart, DPI handling,
packaging — each verified with recorded evidence, not assumed.

Current state: 17/17 automated steps pass, plus a real-input check (5/5) that clicks the
embedded `+` button and types into the embedded text field, a 4/4 DPI matrix, and a 4-mode
compositor experiment that keeps the GPU process alive (hardware WebGL, GPU raster) while the
native window stays correct. Details in `docs/test-report.md` and `docs/gpu-experiment.md`.

```
┌──────────────────────────────────────────────────────────┐
│ Native Embed Demo                          ─  □  ✕       │
├──────────────────────────────────────────────────────────┤
│ [Home] [Qt Workspace] [Another Tab]                      │
├──────────────────────────────────────────────────────────┤
│  ┌────────────────────────────────────────────────────┐  │
│  │  Qt Widgets Demo Application   (separate process)  │  │
│  │  live clock · counter · text input · event list    │  │
│  └────────────────────────────────────────────────────┘  │
├──────────────────────────────────────────────────────────┤
│ state: ATTACHED  pid 12968  qt hwnd 0x002002ee  …        │
└──────────────────────────────────────────────────────────┘
```

## Prerequisites

| Requirement | Version used here | Notes |
| --- | --- | --- |
| Windows | 10/11 x64 (10.0.26200 tested) | x64 only |
| Node.js | 22.23.2 | ≥ 20 |
| pnpm | 11.x | `npm i -g pnpm` |
| Visual Studio | 2022/2026 with *Desktop development with C++* | provides MSVC + `vcvars64.bat` |
| CMake | 3.31 | on `PATH` |
| Ninja | 1.12 | on `PATH` |
| Qt | 6.8.3 `msvc2022_64` | `C:\Qt\6.8.3\msvc2022_64` by default |

Qt is found automatically under `C:\Qt\6.*\msvc2022_64`. For a custom location set
`Qt6_DIR` (or pass `-QtDir`):

```powershell
$env:Qt6_DIR = 'D:\SDK\Qt\6.8.3\msvc2022_64'
pnpm build
```

`pnpm doctor` prints every prerequisite it can detect, including whether Qt Widgets and the
native addon are usable.

## Commands

| Command | What it does |
| --- | --- |
| `pnpm install` | install workspace dependencies (approve build scripts when pnpm asks) |
| `pnpm build` | Qt app (CMake+Ninja) → `windeployqt` → Node-API addon (node-gyp) → tsc → esbuild |
| `pnpm dev` | environment check, build, then launch the shell with the Qt binary wired up |
| `pnpm test` | build (unless `-NoBuild`), run `--demo-autotest`, check for orphaned Qt processes, run the real-input check, print the report |
| `pnpm input-check` | drive a real mouse click and real keystrokes into the embedded Qt widgets and verify the counter and text field changed |
| `pnpm dpi` | run the shell at 100/125/150/200 % device scale and verify native/CSS geometry matches |
| `pnpm gpu-matrix` | run the four compositor profiles and measure visibility, GPU features, WebGL and raster timings |
| `pnpm package` | lay out a redistributable Qt runtime, then build `artifacts/packaged/win-unpacked` |
| `pnpm package -- -SmokeTest` | additionally start the *packaged* exe, attach Qt, screenshot it (AC-20) |
| `pnpm clean` | remove build output, dist bundles, artifacts |
| `pnpm doctor` | print the build environment report |
| `pnpm typecheck` | `tsc --noEmit` for both TypeScript projects |

Build flags: `pnpm build -- -SkipQt`, `-SkipAddon`, `-SkipDeploy`, `-QtDir <path>`.

## Running

```powershell
pnpm install
pnpm build
pnpm dev
```

`pnpm dev` launches the shell with `DEMO_QT_EXE` already pointing at the freshly deployed
`apps\qt-demo\build\bin\qt-demo.exe`. Then in the UI:

1. **Qt Workspace** tab → **Launch Qt** — Qt starts as a separate process; its window is
   still a standalone top-level window, `pid` and `hwnd` appear in the status bar.
2. **Attach Qt** — the Qt HWND is reparented under the workspace host and the whole UI
   appears inside the tab.
3. **Detach Qt** — back to a normal top-level window, same process, same state.
4. **Hide / Show**, **Focus Qt**, **Resize the window**, switch tabs, **Restart Qt**,
   **Terminate Qt (crash test)** — Electron survives all of them.

Qt can also be started with no Electron at all:

```powershell
.\apps\qt-demo\build\bin\qt-demo.exe
```

## Three architectural requirements you must not "optimise away"

**1. DirectComposition must stay off, and so must GPU page compositing — but the GPU itself
does not have to be off.** The profile is chosen in
`apps/electron-shell/src/main/compositor.ts` and applied before `app.whenReady()`:

```ts
app.commandLine.appendSwitch('disable-direct-composition');
app.commandLine.appendSwitch('disable-gpu-compositing');   // NOT disable-gpu
```

* **DirectComposition** is the unconditional killer: Chromium composites its content through a
  `WS_EX_LAYERED` child window, and the DWM draws that layer above every sibling HWND
  regardless of z-order, so the workspace goes black.
* **GPU page compositing** is a subtler killer: it does not cover the child, it *loses the
  child's pixels* over time. Right after attach everything looks correct; after a few seconds of
  real use only the self-updating clock is left. Widgets that repaint themselves survive, the
  rest is wiped — which is exactly the "only the timer remains" symptom.
* **The GPU process is fine.** `--disable-gpu-compositing` keeps hardware rasterisation,
  WebGL/WebGPU and hardware video decode; the DOM is composited on the CPU. Measured:
  `docs/gpu-experiment.md`.

`DEMO_COMPOSITOR_MODE` selects the profile: `B` (default, as above), `A`
(`disable-gpu` as well — fully software, the fallback if a driver misbehaves), `C`
(DirectComposition off only — broken, kept for the experiment), `D` (Chromium defaults —
black workspace). `pnpm gpu-matrix` re-measures all four after an Electron upgrade instead of
trusting this paragraph.

Consequences worth knowing: `webContents.capturePage()` cannot see the native window (all
screenshots here are real Win32 screen captures of the window rectangle), and a screenshot
taken a few seconds after attach is the only kind that proves anything about mode C.

**2. The host must be kept above Chromium's web-content window.** The host HWND and
`Chrome_RenderWidgetHostHWND` are siblings, and Chromium re-creates its content window on
activation, tab switch and navigation — the new one lands on top of the host. Because that
window is `WS_EX_TRANSPARENT`, the Qt pixels stay visible while every click is swallowed: the
UI looks fine and is completely dead. `window-manager.ts` therefore re-raises the host after
every create/resize/show/focus and runs a 500 ms guard while the workspace is visible
(`raiseHost()`), and `ipc.ts` logs a hit-test of the workspace centre after attach:

```
workspace hit-test -> Qt683QWindowIcon      # clicks will land on Qt
workspace hit-test -> Chrome_RenderWidgetHostHWND   # warn: covered, guard lost a race
```

A consequence for the UI: nothing may be positioned *inside* the surface rectangle — DOM
cannot paint above a native child — which is why the workspace badge is a strip above the
surface, not an overlay.

**3. Keyboard focus is not inherited across processes.** Mouse events are hit-tested and
delivered to the child regardless of focus, but keystrokes go to the focused window of the
foreground thread's input queue. The Qt app joins its queue with the host's
(`AttachThreadInput`), takes focus on every mouse press, and creates an IME context for the
child — without that, a Chinese IME turns every key into `VK_PROCESSKEY` and no `WM_CHAR` is
ever produced. Both live in `NativeEmbedding::ensureKeyboardFocus()` /
`ensureImeContext()`; deleting them makes the embedded app click-only.

## Environment variables

| Variable | Purpose |
| --- | --- |
| `DEMO_QT_EXE` | Qt executable to launch (set by `pnpm dev`) |
| `WIN32_HOST_ADDON` | override path of `win32_host.node` |
| `DEMO_SHUTDOWN_POLICY` | `terminate` (default) or `detach` on Electron shutdown |
| `DEMO_COMPOSITOR_MODE` | `A`\|`B`\|`C`\|`D` compositor profile (default `B`, see `docs/gpu-experiment.md`) |
| `DEMO_CONSOLE_LOG` | `0` mutes the terminal mirror of the event log |
| `DEMO_DEBUG_PROTOCOL` | `1` logs every JSON-Lines frame in both directions |
| `QT_DEMO_TRACE_GEOMETRY` | `1` makes the Qt app log move/resize/paint geometry to stderr |
| `QT_DEMO_TRACE_WIDGETS` | `1` logs widget rects in window-local **and** physical screen coordinates on attach/resize |
| `QT_DEMO_TRACE_INPUT` | `1` logs every mouse/key event the Qt app receives (the only way to tell "key never arrived" from "widget ignored it") |
| `QT_DEMO_KEEP_FRAME` | `1` keeps the decorated frame while embedded (debugging only) |
| `QT_DEMO_PAINT_MARKER` | `1` draws a magenta square in the Qt window so a screenshot can prove the pixels reached the screen |
| `CDP_PORT` | debug port used by `scripts/input-check.ps1` and the CDP helper (default 9333) |
| `ELECTRON_MIRROR` | `https://npmmirror.com/mirrors/electron/` for slow networks |

## Repository layout

```
apps/electron-shell/    Electron main + preload + React renderer (esbuild bundles)
apps/qt-demo/           Qt 6 Widgets demo application (CMake)
packages/win32-host/    Node-API addon: host HWND, child registration, DPI/DIP conversion
scripts/                build / dev / clean / doctor / test / input-check / package / capture / dpi
docs/                   this spec, architecture notes, acceptance report
artifacts/              screenshots + machine-readable test reports (kept in git)
```

## Troubleshooting

| Symptom | Cause / fix |
| --- | --- |
| `Qt 6 (msvc2022_64) was not found` | set `Qt6_DIR` or pass `-QtDir`; the kit must contain `lib\cmake\Qt6\Qt6Config.cmake` |
| `cl.exe is still not on PATH` | install the *Desktop development with C++* workload; `vswhere` must find it |
| `ERR_PNPM_IGNORED_BUILDS` after `pnpm install` | `pnpm approve-builds --all` (electron, esbuild, electron-winstaller) |
| Qt window embeds but the workspace stays black | DirectComposition is on (mode D); only `disable-direct-composition` matters here, see `docs/gpu-experiment.md` |
| Qt is visible but clicks and typing do nothing | the host is behind Chromium's content window; check the `workspace hit-test` line in the event log and the 500 ms guard in `window-manager.ts` |
| Qt redraws only the clock, the rest of the workspace is black | GPU page compositing is on (mode C) — it passes a screenshot three seconds after attach and fails after real use; use mode B |
| Clicks work, typing does nothing | keyboard focus / IME context was lost: `AttachThreadInput` + `SetFocus` + `ImmCreateContext` live in `NativeEmbedding`; check `QT_DEMO_TRACE_INPUT=1` output |
| The native size is wrong at 125 %/150 % scaling | the rectangle must come from the renderer's `devicePixelRatio`, not the host DPI (`dprMatchesHost` is diagnostics only) |
| `attach` fails with "the workspace has not been measured yet" | a cold-start race; `ipc.ts` awaits the first measurement for up to 5 s — if it still fails, the DOM has not laid out the workspace |
| Qt window embeds, then content looks squashed or partly blank | the widget tree is smaller than the workspace; the Qt page scrolls, and after a resize the app repaints its whole tree (see architecture §5) |
| `node-gyp` rebuild fails | open a *Developer PowerShell for VS*; the addon needs the same MSVC as Qt |
| Screenshots come out black or show another app | another window was maximised over it; `capture-window.ps1` promotes the target to topmost before capturing, so re-run the capture |
| `electron-builder` tries to download winCodeSign | `win.signAndEditExecutable: false` is already set; keep `--win dir` (no installer) |

## Related documents

* `docs/architecture.md` — HWND ownership, lifecycle state machine, why the compositor matters.
* `docs/gpu-experiment.md` — the four compositor profiles, what each one breaks, and why B is the default.
* `docs/test-report.md` — AC-01…AC-20 with evidence, screenshots and known limitations.
* `docs/windows-native-application-embedding-demo-spec.md` — the specification this implements.
