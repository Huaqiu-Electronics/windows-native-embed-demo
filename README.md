# Windows Native Application Embedding — Standalone Demo

An independent **Qt 6 Widgets** application, running in its own process with its own event
loop, embedded as a first-class workspace tab inside an **Electron + React** shell using
nothing but Win32 `SetParent()`.

The point of the demo is the *lifecycle*, not the one-liner: attach, resize, tab switching,
focus, detach, reattach, crash, restart, DPI handling, packaging — each verified with recorded
evidence, not assumed.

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
| `pnpm test` | build (unless `-NoBuild`), run `--demo-autotest`, check for orphaned Qt processes, print the report |
| `pnpm dpi` | run the shell at 100/125/150/200 % device scale and verify native/CSS geometry matches |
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

## Two architectural requirements you must not "optimise away"

These two switches are set in `apps/electron-shell/src/main/index.ts` and they are the
difference between a visible embedded window and a black rectangle:

```ts
app.commandLine.appendSwitch('disable-direct-composition');
app.commandLine.appendSwitch('disable-gpu');   // software compositing
```

* With DirectComposition enabled, Chromium composites its content through a `WS_EX_LAYERED`
  child window; the DWM draws that layer above every sibling HWND regardless of z-order, so
  a GDI-painted child of the Electron window can never appear above it.
* With the GPU compositor enabled, Chromium still presents through DXGI/DWM across the whole
  client area and silently paints over any child HWND inside it.

Only software compositing keeps Chromium on GDI blits inside `Chrome_RenderWidgetHostHWND`,
where ordinary Win32 z-order applies and the native child stays visible. The trade-off is
rasterisation performance for the web UI; for a workspace hosting a native tool that is the
right trade, and it is documented in `docs/architecture.md`.

Consequences worth knowing: `webContents.capturePage()` cannot see the native window (all
screenshots here are real Win32 screen captures of the window rectangle), and the renderer
runs with software rasterisation.

## Environment variables

| Variable | Purpose |
| --- | --- |
| `DEMO_QT_EXE` | Qt executable to launch (set by `pnpm dev`) |
| `WIN32_HOST_ADDON` | override path of `win32_host.node` |
| `DEMO_SHUTDOWN_POLICY` | `terminate` (default) or `detach` on Electron shutdown |
| `DEMO_CONSOLE_LOG` | `0` mutes the terminal mirror of the event log |
| `DEMO_DEBUG_PROTOCOL` | `1` logs every JSON-Lines frame in both directions |
| `QT_DEMO_TRACE_GEOMETRY` | `1` makes the Qt app log move/resize/paint geometry to stderr |
| `ELECTRON_MIRROR` | `https://npmmirror.com/mirrors/electron/` for slow networks |

## Repository layout

```
apps/electron-shell/    Electron main + preload + React renderer (esbuild bundles)
apps/qt-demo/           Qt 6 Widgets demo application (CMake)
packages/win32-host/    Node-API addon: host HWND, child registration, DPI/DIP conversion
scripts/                build / dev / clean / doctor / test / package / capture / dpi
docs/                   this spec, architecture notes, acceptance report
artifacts/              screenshots + machine-readable test reports (kept in git)
```

## Troubleshooting

| Symptom | Cause / fix |
| --- | --- |
| `Qt 6 (msvc2022_64) was not found` | set `Qt6_DIR` or pass `-QtDir`; the kit must contain `lib\cmake\Qt6\Qt6Config.cmake` |
| `cl.exe is still not on PATH` | install the *Desktop development with C++* workload; `vswhere` must find it |
| `ERR_PNPM_IGNORED_BUILDS` after `pnpm install` | `pnpm approve-builds --all` (electron, esbuild, electron-winstaller) |
| Qt window embeds but the workspace stays black | someone removed `disable-gpu` / `disable-direct-composition` (see above) |
| Qt window embeds, then content looks squashed or partly blank | the widget tree is smaller than the workspace; the Qt page scrolls, and after a resize the app repaints its whole tree (see architecture §5) |
| `node-gyp` rebuild fails | open a *Developer PowerShell for VS*; the addon needs the same MSVC as Qt |
| Screenshots come out black or show another app | another window was maximised over it; `capture-window.ps1` promotes the target to topmost before capturing, so re-run the capture |
| `electron-builder` tries to download winCodeSign | `win.signAndEditExecutable: false` is already set; keep `--win dir` (no installer) |

## Related documents

* `docs/architecture.md` — HWND ownership, lifecycle state machine, why the compositor matters.
* `docs/test-report.md` — AC-01…AC-20 with evidence, screenshots and known limitations.
* `docs/windows-native-application-embedding-demo-spec.md` — the specification this implements.
