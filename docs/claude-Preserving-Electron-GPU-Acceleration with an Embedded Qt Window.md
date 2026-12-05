# Preserving Electron GPU Acceleration with an Embedded Qt Window

*Notes on the windows-native-embed-demo findings and options for embedding Qt (e.g. FreeCAD) in Electron on Windows*

## Summary

The demo's docs show that a `SetParent` child window forces the Electron shell into software compositing. Earlier advice that reparenting does not affect GPU acceleration, and that `disable-gpu` should be avoided, was too optimistic. Per §6.1 of the demo's test report, with DirectComposition or the GPU compositor enabled, Chromium presents over the whole client area and paints over every child HWND. The demo therefore needs both `disable-direct-composition` and `disable-gpu`.

Section 5.4 of the report states the cost: the entire shell, every tab and not just the Qt one, is composited in software.

The root problem is that the Qt window is a child of the same top-level HWND Chromium presents into. Chromium owns that surface, so a child loses.

## Option 1: Owned top-level window instead of SetParent (best bet)

Keep Qt as a borderless top-level window that is owned by the Electron window and positioned over the placeholder rectangle. The OS compositor stacks separate top-level windows itself, so Chromium's GPU and DirectComposition output cannot paint over it. Both Chromium switches can then be removed.

### How

- Set the style to `WS_POPUP` with no caption or thick frame.
- Add `WS_EX_TOOLWINDOW` to keep it out of the taskbar and Alt+Tab.
- Set the owner with `SetWindowLongPtr(child, GWLP_HWNDPARENT, electronHwnd)`. This sets an owner, not a child parent.
- Convert the placeholder's DOM rect to screen coordinates using the renderer's `devicePixelRatio`. The demo's `ToPhysical()` already does this correctly.
- Move the window with `SetWindowPos`, or `DeferWindowPos` when several windows are involved.
- Hide and show the window on tab switches. Owned windows already minimize and restore with their owner.

### What it removes compared with the demo

- The 500 ms z-order guard and `raiseHost()` are no longer needed, because the "visible but dead" `WS_EX_TRANSPARENT` problem (§6.5) cannot occur.
- Keyboard focus and IME should work natively, so most of the `AttachThreadInput` and `ImmCreateContext` bridging (§6.6, §6.7) should go away. This has not been tested.
- Modal dialogs and Alt+Tab behave more normally.

### Costs

- **Position sync.** The window must be kept glued to the layout. Listen to Electron's `move` and `resize` events, and for tight sync install a `SetWinEventHook(EVENT_OBJECT_LOCATIONCHANGE)` on the main window. Expect some lag or jitter while the user drags the window.
- **Clipping.** If the placeholder is partly scrolled out of view, clipping is manual, for example with `SetWindowRgn`.
- **Overlays.** The Qt window is always above the main window's HTML, so the "nothing may overlap the surface" rule still applies. For overlays, use a second transparent, frameless owned `BrowserWindow` above the Qt window, and test it on the target GPUs.

## Option 2: Keep the child, narrow the switches (cheap experiment)

Try `--disable-direct-composition` plus `--disable-gpu-compositing` in place of `--disable-gpu`. That may keep a GPU process alive for WebGL and canvas even though UI compositing is software.

This has not been verified on Electron 38 / Chromium 140. The report says GPU-compositor presentation still covered the child, so it may fail. It takes a few minutes to try, and `chrome://gpu` will show what actually stayed enabled.

## Option 3: GPU-resident capture (heavy, but overlays work)

Capture Qt's output as a GPU texture (Windows.Graphics.Capture, or a D3D11 shared handle from the Qt side) and draw it in Electron's renderer. HTML can then overlay it freely and GPU acceleration stays on.

Input forwarding has to be built by hand, and latency, DPI and IME problems come with it. The report's §5.4 mentions this route. Consider it only if overlays over the 3D view are a hard requirement.

## Comparison

|  | Option 1: Owned window | Option 2: Narrow switches | Option 3: Texture capture |
| --- | --- | --- | --- |
| Shell stays GPU accelerated | Yes | Maybe | Yes |
| HTML overlays over Qt view | Via separate overlay window | No | Yes |
| Native focus and IME | Yes | Needs bridging | Must be forwarded |
| Effort | Medium | Very low | High |
| Main risk | Position sync and clipping | May not work | Latency and input mapping |

## Recommendation

Prototype Option 1 first. It reuses the demo's addon measurement code, drops the most fragile parts (the z-order guard and focus bridging), and keeps the whole shell on the GPU. Run Option 2 in parallel as a quick test, since it costs almost nothing.

## Testing caveats

The demo's `pnpm dpi` matrix exercises renderer-only scaling (`--force-device-scale-factor`), so it will not show whether per-monitor DPI changes behave correctly with an owned window. Test on a real mixed-DPI setup.

The demo's own report also lists untested areas that apply to any approach: CJK IME composition, drag-and-drop from Explorer, clipboard round-trips, wheel scrolling in the embedded editor, and accessibility across the process boundary.

## Next step

Write the owned-window version of the attach and position code for the demo's native addon.
