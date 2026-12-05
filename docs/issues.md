# Dirty areas && WebGL and Qt OpenGL in the same tab

Yes. These are two important gaps in the current embedding test, and I'd treat them as a separate **native-child repaint and graphics-interoperability validation**.

The first issue is likely not a GPU capability problem. It suggests that the Qt child window is not reliably repainting or being recomposed after the parent Electron window becomes obscured and visible again.

And yes: **test DOM WebGL and Qt OpenGL simultaneously in the same tab, with the Qt child attached.** Testing them separately would miss possible interactions between Chromium's GPU process, Qt's graphics context, the Windows compositor, and the native-child presentation path.

## **1. Diagnose the two dirty-area scenarios**

Both scenarios share an important characteristic: Windows has to make the Electron window visible again after it has been hidden or obscured.

| Scenario                             | Relevant transition                              | What to investigate                                             |
| ------------------------------------ | ------------------------------------------------ | --------------------------------------------------------------- |
| Minimize → restore from taskbar      | Parent window visibility and activation restored | Qt child exposure, repaint scheduling, parent/child visibility  |
| Another app covers demo → click demo | Parent window becomes foreground and visible     | DWM occlusion recovery, child invalidation, z-order and repaint |

The fact that **hiding and showing the Qt area fixes it** is a useful clue. It suggests that a visibility transition triggers some work that the ordinary restore/activation path is missing.

I would investigate these possibilities in order:

1. Qt does not receive, or does not correctly handle, an exposure/restore event.
2. The Qt window receives the event but does not repaint all its contents.
3. The native host's bounds or z-order are correct, but its child surface is stale.
4. The Qt rendering surface is not being presented again after the parent becomes visible.

Don't immediately add more periodic z-order polling. The current 500 ms guard may keep the HWND in the correct position without repairing its pixels.

### **Suggested fix direction**

Introduce an explicit **native-child visibility recovery** path, rather than relying on the user to hide/show the tab.

On the Electron/native-host side, observe relevant transitions:

- `WM_SIZE`, especially restore from `SIZE_MINIMIZED`.
- `WM_SHOWWINDOW`.
- `WM_WINDOWPOSCHANGED`.
- `WM_ACTIVATE` / `WM_ACTIVATEAPP`.
- Host visibility changes and workspace-tab activation.

On the Qt side, handle a corresponding `parentExposed` or `requestFullRepaint` message.

When the child becomes visible again:

1. Verify the host HWND still has the expected size and parent.
2. Reapply the expected z-order.
3. Notify the Qt process that its surface is exposed.
4. Request a full Qt repaint.
5. If the first repaint is insufficient, schedule one delayed repaint as a diagnostic/recovery measure.

For a QWidget-based renderer, `update()` is the normal asynchronous repaint request; for a QWindow-based renderer, use the appropriate expose/update path. If the Qt application uses OpenGL, make sure the render loop actually renders and swaps buffers after exposure.

I would initially keep the existing hide/show workaround as a diagnostic control, not as the implementation of the fix.

## **2. Yes: test DOM WebGL and Qt OpenGL in the same tab**

I would make this the next graphics POC. The two renderers should be active simultaneously, not just initialized.

**Proposed test tab**

**Electron DOM**

Chromium GPU process

**WebGL canvas**

Continuously animated triangle / rotating geometry

Record renderer, vendor, context status and frame progress

Same Electron workspace tab

**Native Qt child**

Separate Qt process

**QOpenGLWindow / QOpenGLWidget**

Continuously animated triangle / rotating geometry

Record GL vendor, renderer, version and swap progress

Both surfaces should remain visible and render continuously while the same native-child embedding path is used.

### **What this test should establish**

| Question                    | DOM WebGL           | Qt OpenGL                   |
| --------------------------- | ------------------- | --------------------------- |
| Hardware renderer selected? | `gl.getParameter()` | `glGetString()`             |
| Rendering continues?        | Frame counter       | Frame counter               |
| Context lost?               | `webglcontextlost`  | GL context / surface errors |
| Restore after occlusion?    | Canvas redraw       | Qt redraw and buffer swap   |
| Restore after minimize?     | Canvas redraw       | Qt redraw and buffer swap   |

Use a real OpenGL workload in Qt, not just Qt's ordinary QWidget painting. Otherwise, we haven't tested the graphics path that a real engineering application might use.

One important distinction: DOM WebGL and Qt OpenGL use separate rendering contexts. Passing this test demonstrates coexistence, not shared GPU resources or zero-copy interoperability.

## **3. Combined regression matrix**

I'd extend the existing GPU matrix with a second dimension: window lifecycle.

**Proposed test configuration**

Compositor profile

B — default

A — fallback

**Lifecycle scenarios**

Initial attach and 30-second soak

Minimize → restore from taskbar

Cover with another application → bring demo to front

Switch workspace tab away → return

Resize while both renderers are active

Move between monitors with different DPI

&#x20; Copy test plan

For every scenario, capture:

- Real Win32 screen screenshot and pixel checks for both rendering regions.
- HWND parent, visibility, bounds and z-order.
- Chromium GPU feature status and WebGL renderer.
- Qt GL vendor, renderer and version.
- Both renderers' frame counters before and after the transition.
- Recovery time and whether any manual hide/show was needed.

**Acceptance criteria:** after each transition, both regions remain correct, both animations continue, no stale or dirty pixels remain, and no manual hide/show is necessary. A successful hit test alone is not sufficient.

## **4. My recommended order**

1. Reproduce and instrument the two dirty-area cases with Profile B.
2. Add explicit Qt exposure/repaint recovery and verify that it fixes both.
3. Add simultaneous DOM WebGL + Qt OpenGL.
4. Repeat the lifecycle tests with both renderers active.
5. Run the same tests under Profile A as a comparison.

I would keep these as two separate issues in the report:

- **Native child presentation recovery:** correctness after minimize, restore and occlusion.
- **GPU coexistence:** simultaneous Chromium WebGL and Qt OpenGL operation.

That distinction matters: even if both OpenGL implementations work perfectly, it does not prove the native child will recover correctly after DWM occlusion. Conversely, fixing repaint recovery does not prove that the two GPU rendering paths coexist reliably.

**The key next deliverable should be a single reproducible test app with both WebGL and Qt OpenGL in one tab, plus automated minimize/restore and cover/uncover scenarios.** That will tell us much more than another isolated GPU benchmark.