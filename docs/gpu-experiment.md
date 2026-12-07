# Keeping Chromium's GPU alive while a native child window is embedded

The demo used to run with `--disable-direct-composition` **and** `--disable-gpu`, which
makes the whole shell software rasterised. That was recorded as a hard requirement, based on
an experiment where enabling the GPU painted over the embedded Qt window. The user asked
whether that requirement can be narrowed, so this document records the experiment that
answers it: four compositor profiles, one automated run each, the same attach path, the same
pixel test.

**Result: `disable-gpu` is not required. `--disable-gpu-compositing` keeps the GPU process,
hardware WebGL/WebGPU/video decode and GPU rasterisation, and the embedded window stays
correct.** Only DirectComposition is genuinely incompatible. Profile **B** is therefore the
default; profile A remains the fully-software fallback.

## 1. The four profiles

| Mode | Switches | What it disables | Expectation before the run |
| --- | --- | --- | --- |
| A | `disable-direct-composition`, `disable-gpu` | DirectComposition, the whole GPU stack | known-good, everything software |
| B | `disable-direct-composition`, `disable-gpu-compositing` | DirectComposition, GPU page compositing | hypothesis: GPU process survives, child stays visible |
| C | `disable-direct-composition` | DirectComposition only | reported to fail (GPU presentation covers the child) |
| D | *(none)* | nothing | reported to fail (DirectComposition covers the child) |

A mode is selected with `DEMO_COMPOSITOR_MODE` (`A|B|C|D`, or `baseline|default|dc-only|dcomp`),
applied in `apps/electron-shell/src/main/compositor.ts` before `app.whenReady()`. The active
profile and Chromium's own feature status are exposed in every snapshot, so a test never has
to guess what was enabled.

```powershell
$env:DEMO_COMPOSITOR_MODE = 'A'   # fully software fallback
$env:DEMO_COMPOSITOR_MODE = 'B'   # default
pnpm gpu-matrix                   # measure all four
```

## 2. Method

`scripts/gpu-matrix.ps1` runs one shell per mode and drives it through the existing preload
bridge (`scripts/lib/gpu-probe.mjs`): open the Qt tab → launch → attach → wait → measure.

Three things are measured independently, because each of them can lie on its own:

1. **Is the child actually on screen?** A hit test alone is not enough — it answered
   the same class name in every mode, including the ones where the workspace was black. The Qt
   app therefore paints a magenta square when `QT_DEMO_PAINT_MARKER=1`, and the script counts
   magenta pixels inside the workspace rectangle of a real Win32 screen capture. Both UI themes
   are dark, so brightness is not a usable signal; magenta appears nowhere else.
2. **What did Chromium actually enable?** `app.getGPUFeatureStatus()`, sampled per snapshot
   (sampling it once during `whenReady` reports `disabled_software` even for a GPU session,
   because the GPU process has not finished initialising).
3. **Is the GPU doing work?** WebGL renderer string plus 200 forced-sync clears
   (`gl.finish()`, without which hardware and software both look instantaneous), and a Canvas2D
   raster benchmark.

Environment: Windows 10.0.26200 x64, Electron 38.8.6 / Chromium 140.0.7339.249, one 1920×1080
panel at 125 % scaling (120 DPI) and 165 Hz, Intel Iris Xe (ANGLE D3D11) selected, NVIDIA RTX
3060 Laptop also present.

## 3. Results

| Mode | Child on screen | `gpu_compositing` | `rasterization` | `2d_canvas` | `video_decode` | WebGL renderer | Canvas2D, 120 frames |
| --- | --- | --- | --- | --- | --- | --- | --- |
| A | yes | `disabled_software` | `disabled_software` | `unavailable_software` | `disabled_software` | SwiftShader (software) | 12 ms |
| B | yes | `disabled_software` | `enabled` | `enabled` | `enabled` | Intel Iris Xe, ANGLE D3D11 | 13 ms |
| C | yes, but only since the host-clipping fix (§3.1) — **inconsistent** before it: empty in 5 of 6 runs | `enabled` | `enabled` | `enabled` | `enabled` | Intel Iris Xe, ANGLE D3D11 | 15 ms |
| D | **no** (workspace black) | `enabled` | `enabled` | `enabled` | `enabled` | Intel Iris Xe, ANGLE D3D11 | 13 ms |

WebGL/WebGPU/OpenGL feature status: A `unavailable_software`, B `enabled_readback`,
C and D `enabled`. The readback qualifier in B is expected — with a software page compositor,
WebGL results are read back to the CPU buffer that gets composited.

The Canvas2D numbers are within noise and are **not** the argument: single-shot JavaScript
timings cannot separate a fast CPU raster from a GPU raster at this size. The argument is
capability: in mode A, hardware WebGL, WebGPU and hardware video decode are not available at
all; in mode B they are.

### 3.1 Mode C is the trap

The first time this was measured, C looked perfect right after attach — marker present, hit test
right, acceptance suite green — and ten seconds of real use later only the self-updating clock was
left. The capture from that run is kept in `docs/images/` because `scripts/test.ps1` clears
`artifacts/screenshots` before every pass, and the current build no longer produces that sequence:

![Mode C after real input, original symptom](images/mode-c-after-input.png)

With the OpenGL widget in the UI, the very first screenshot after attach is *usually* already
empty — not even the clock survives, because the whole workspace is a single own-DC surface that
the page layer discards as a unit:

![Mode C after attach: no surface at all](../artifacts/screenshots/gpu-mode-C.png)

`scripts/presentation-check.ps1 -Mode C` then refuses to measure further and reports
`scenario: baseline, verdict: wiped`, with a surface coverage of 0.00 % against 3.0 % in mode B.
That is the common case; the report file keeps the run that went further (§ below), the
baseline-wiped variant is the one the earlier rounds recorded.

GPU *compositing* without DirectComposition therefore does not cover the child with a solid
surface; it loses the child's pixels wherever the child has not painted since the last
presentation. Widgets that repaint themselves (the clock) survive a palette that is otherwise
wiped — exactly the symptom originally reported by the user, "only the timer widget remains
visible" — which is why C is documented as unsupported rather than as a faster default.

One correction belongs here, because a control that fails for the wrong reason is worse than no
control. C's outcome is a **race**, not a law: six recorded runs in one session gave `covered`
five times and `visible` once, and the successful run held a full surface through the 30 s soak
(`artifacts/test-report/gpu-mode-c-repeat.json`; `covered` 3/3 when C ran alone, mixed when it ran
third in an A,B,C,D sequence). Mode D was `covered` in every run, soak included. So D is the
deterministic negative control, and C is an illustration: "keep GPU compositing" *can* cost the
child its pixels, not "always does".

The healthy case also shows what C looks like when it starts with a surface, because the lifecycle
check could run against it (`artifacts/test-report/presentation-C.json`: baseline coverage
3.04 %, marker present):

| Transition | Verdict | Coverage after |
| --- | --- | --- |
| restore from minimized | `wiped` | 0.00 %, marker 0 |
| uncovered after another app was maximized | `clean` | 3.05 %, marker 0.42 % |
| another tab, then back | `wiped` | 0.00 %, marker 0 |
| shrink to 900×700 and back | `wiped` | 0.00 %, marker 0 |

So C is not "never presents" either. It presents until something rebuilds the surface, and the one
transition that was driven by a real click cut through the whole shell — occluded by a maximized
console, clicked back, then explicitly raised — was the only one where the surface reappeared.
No mechanism is claimed for that difference; what it does show is that forcing a full repaint
after a transition is exactly what a GPU-composited child needs, which is a second, independent
argument for the expose path in the shell (`docs/architecture.md` §5.1) and a cheap place to
observe it.

It also explains why the earlier conclusion "the GPU presenter covers the child, therefore
`disable-gpu`" looked right: the test was a screenshot taken shortly after attach, which is
precisely when this failure has not happened yet. The lesson is recorded in
`docs/test-report.md` §6.11.

**Update, 2026-12-07 — the race framing was a measurement artefact, not a property of mode C.**
The same matrix, run against the build that installs `WS_CLIPCHILDREN` on the host chain
(`docs/test-report.md` §6.16), now reports C `visible` in two consecutive `A,B,C,D` runs, the
second one after a 30 s soak, with the same `meanLuma` as A and B (29.4); D is still `covered`
(13.1). The mechanism is consistent with §6.16 and with the observation this section already
made: without DirectComposition, C presents through the window DC, and the child keeps its last
presented content as long as the page layer cannot paint the child rectangle — which is exactly
what `WS_CLIPCHILDREN` on `Chrome_WidgetWin_1` enforces. "Sometimes loses the child, sometimes
not" was the page layer winning a race against the child's paint; with the clip in place the race
is off.

C is still not a supported default, for a narrower and more honest reason than before: its pixels
now depend on a window style that the shell has to install on a foreign Chromium window at attach
and restore at detach. B gets the same pixels without that dependency.

### 3.2 Mode D

DirectComposition covers the child completely: workspace black, marker count zero, hit test
still reporting the Qt window (z-order is right; the composition layer is above ordinary
z-order). This part of the old conclusion was correct, and it reproduced in every run of this
session.

### 3.3 Mode B is stable

`scripts/gpu-matrix.ps1` now takes a second capture after a soak (`-SoakSeconds`, 30 s by
default; `0` disables it), because a first frame only proves a first frame. After 30 s of uptime
the full Qt UI is still on screen, not just the clock — and the soak statistics are identical to
the 3 s ones, marker included:

![Mode B after a 30 s soak](../artifacts/screenshots/gpu-mode-B-soak.png)

B also passes the whole acceptance pass (17/17, including real clicks and keystrokes), the
DPI matrix (4/4) and the packaged smoke test. That is what makes it a candidate for a default
rather than a curiosity.

## 4. Conclusion

* **DirectComposition must stay off.** It is the one path that unconditionally wins against a
  child HWND, because the DWM composites its layer above ordinary z-order.
* **GPU compositing stays off, but the argument changed after the host-clipping fix.** It used to
  be "it drops the child's pixels, sometimes always". On the current build it presents — twice in
  a row, soak included (§3.1) — but only because the shell now clips the child rectangle out of
  every ancestor's paint. That is a window style installed on a foreign Chromium window and
  restored on detach, so C remains a research profile rather than a default. Mode D, the path with
  no switch at all, is still `covered` and is still the negative control.
* **The GPU process does not have to be off.** `--disable-gpu-compositing` gives software page
  compositing while keeping hardware rasterisation, WebGL/WebGPU and hardware video decode.
  That is the useful middle ground: the shell's DOM is still composited on the CPU, but the
  expensive graphics work is not.
* Full GPU-accelerated *page compositing* with a `SetParent` child is not achievable with
  switches. It would need the owned-window architecture (a borderless top-level Qt window
  owned by the Electron window, positioned over the placeholder) or a shared-texture bridge.

## 5. What was not measured

* **Video decode** is reported as `enabled`, but no stream was actually decoded. The claim is
  about the capability flag, not about playback.
* **WebGPU** is `enabled_readback` in B, but no compute or render pass was executed.
* **The discrete GPU** (RTX 3060) was never selected; all numbers are from the Intel iGPU that
  Chromium picked. A forced high-performance adapter could behave differently, especially
  around overlays and DirectComposition.
* **Mode B under long interactive use** was checked for 30 s and through the acceptance pass,
  not for hours. The failure mode of C was time- and interaction-dependent, so absence of
  evidence here is weaker than for A.
* **Other Chromium versions.** These switches and the presentation paths behind them are
  internal; `pnpm gpu-matrix` exists so the answer can be re-measured after an Electron bump
  instead of being trusted.
