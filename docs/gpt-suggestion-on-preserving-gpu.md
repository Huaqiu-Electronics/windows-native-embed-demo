# P0 experiment

I inspected the repository's README. It gives us a much more specific answer than the earlier test summary: **the current limitation is not simply that Electron and Qt cannot share a window. It's that Chromium's Windows presentation path is drawing above the embedded native child HWND.**

The demo currently avoids that conflict by disabling both DirectComposition and GPU compositing. Its own explanation identifies two separate effects:

- With DirectComposition, Chromium uses a layered child window whose DWM composition can appear above sibling HWNDs regardless of ordinary Win32 z-order.
- With GPU compositing, Chromium continues presenting through DXGI/DWM across the client area, covering the native child.

So just removing `disable-gpu` while keeping `disable-direct-composition` is not a meaningful production solution unless the experiment proves otherwise. We need to isolate which Chromium presentation paths can coexist with the native child.

## **The first experiment I'd run:&#x20;**`disable-gpu-compositing`

Chromium has a more targeted switch that your demo hasn't documented testing:

```
app.commandLine.appendSwitch('disable-direct-composition');
app.commandLine.appendSwitch('disable-gpu-compositing');

// Do NOT set disable-gpu.
```

Chromium describes `disable-gpu-compositing` as:

> Prevent the compositor from using its GPU implementation.

That is importantly different from `disable-gpu`, which disables GPU hardware acceleration more broadly.&#x20;

[image](https://www.google.com/s2/favicons?domain=https://chromium.googlesource.com\&sz=32)

Git at Google+1

My hypothesis is that this could give us a useful middle ground:

- Chromium's main page compositor uses software compositing.
- The GPU process remains available.
- Hardware-accelerated WebGL/WebGPU and video paths may remain available, depending on the Chromium build and driver.
- The native Qt child can potentially become visible under ordinary Win32 child-window z-order.

**This does not mean full GPU-accelerated Electron rendering.** The main compositor is still software. But it may preserve the GPU capabilities that matter to other parts of DSH.

This is the highest-value experiment because it requires almost no architectural changes.

## **Recommended experiment matrix**

I'd add a selectable compositor mode to the demo rather than repeatedly editing startup code.

| Mode                      | DirectComposition | GPU compositing     | GPU process                   | Purpose                       |
| ------------------------- | ----------------- | ------------------- | ----------------------------- | ----------------------------- |
| A. Current                | Disabled          | Disabled            | Available, software rendering | Known-good baseline           |
| B. Target                 | Disabled          | Disabled explicitly | Enabled                       | Test partial GPU preservation |
| C. DirectComposition only | Disabled          | Enabled             | Enabled                       | Already reported as failing   |
| D. Default                | Enabled           | Enabled             | Enabled                       | Full GPU baseline             |

For mode B, the important difference from A is that we remove `disable-gpu` and use `disable-gpu-compositing` instead.

Note that A and B may use the same software compositor; the experiment is whether B retains useful GPU functionality elsewhere.

### **What to measure**

Don't use `app.isHardwareAccelerationEnabled()` as the sole verdict. Check the actual capabilities and the embedded window independently.

**GPU preservation acceptance criteria**

1. **Native embedding**

   Qt remains visible, receives real mouse and keyboard input, and survives resize, hide/show and tab switching.
2. **Chromium GPU process**

   Confirm the GPU process is running and inspect `chrome://gpu` feature status.
3. **WebGL / WebGPU**

   Verify hardware-backed rendering with a real rendering test, not just API availability.
4. **Video decoding**

   Test hardware video decode independently.
5. **Performance**

   Compare scrolling, animation, CPU usage and frame time against the current software-only baseline.

I'd also record the actual Chromium and Electron versions, GPU adapter, driver and Windows build. These behaviors can change across Chromium upgrades.

## **If that doesn't work: three architectural alternatives**

[Basic concepts (DirectComposition) - Win32 apps | Microsoft Learn](https://images.openai.com/static-rsc-4/2HzWoOpeVWO3JyGcRTjdKwowAUFPH0n0oWOEwrfz2Zp5JsR-M4X6tBd9SlMxEQ6UUmDF7Va2xoKhZF97uq9USxvAWvlGx_1_hehWhLNNSv-wc9_yCgJWsvjGnwHgHzvX2cqA1VfJd0aShRt3u8kqGJ521DoZmCNpksMnDncsSOk?purpose=inline)

**1. Parent the host under Chromium's content HWND**

Instead of making the native host a sibling of `Chrome_RenderWidgetHostHWND`, investigate making it a child of that HWND.

This is an experiment, not a recommended architecture yet. Chromium owns and recreates that HWND, and its DirectComposition visual tree may still render above child windows.

[Как скачать и установить - новый калькулятор с функцией «Всегда сверху» в Windows 11 G-ek.com](https://images.openai.com/static-rsc-4/9mkcPpYVoBRSw6Mn4KmVdEpmPrCuSqguoesUPinRNDdpnVsiMw0SFkUDGnikvUPI933m8guJM3uBbp473U2Yc__L7GssOSU8otXWuFYjFdYhvJnrGewrn7m8ZAsIuhq3a9AHfH7gbvRWBC1fQJpN4kdluv1vg68wstowjYdYfbg?purpose=inline)

**2. Owned top-level native window**

Keep the Qt application as a separate top-level window owned by Electron, synchronize its position and size with the workspace, and clip it to the workspace rectangle.

This avoids the sibling-child compositing conflict and can preserve full Electron GPU acceleration. However, it is a coordinated native window, not a true child embedded in the workspace. DOM overlays, clipping, focus and activation need special treatment.

[GitHub - daktronics/d3d-9211: Direct3D 9 to 11 sharing demo · GitHub](https://images.openai.com/static-rsc-4/V77F7d7QVLLeX4WoEgxgITpbWv7AHbnj12HkUsjYundsJ0M7cJALMbKbgjmdoDhR_feFkat6CmPdnUCWKo1UgCIio27dPaU91JLYcysflZ732-oTik8jamK0dDBPKaDvT6HY42iJkPn8ANbi-qGhfAkyMMxW4sMt0zGj5_XjfVs?purpose=inline)

**3. Shared GPU texture**

Render the native application's output into a shared D3D texture and composite that texture inside Chromium.

This is the most interesting route for true GPU-composited integration, but it requires a native rendering bridge and a way to import the shared texture into Chromium. Electron does not provide a simple public API for importing an arbitrary external D3D texture into its compositor.

One nuance worth investigating: Microsoft's DirectComposition documentation describes both topmost and non-topmost visual trees relative to child windows. So the README's explanation of DirectComposition as universally above every sibling is a useful description of the observed Chromium configuration, not a universal rule for all DirectComposition applications.&#x20;

[image](https://www.google.com/s2/favicons?domain=https://learn.microsoft.com\&sz=32)

Microsoft Learn+1

## **My recommendation for the demo**

I'd make the next task deliberately small:

P0 experiment

**Test whether&#x20;**`disable-gpu-compositing`**&#x20;can replace&#x20;**`disable-gpu`**&#x20;without breaking native embedding.**

Specifically:

1. Add a `COMPOSITOR_MODE` configuration with the four modes above.
2. Preserve the current mode as the control group.
3. Implement mode B without changing the HWND architecture.
4. Extend the test report with GPU feature status, WebGL, WebGPU, video decode and embedding results.
5. Compare performance against the baseline.

Don't implement the shared-texture route or rewrite the native host yet.

**The decision we want to make is whether DSH can retain useful GPU acceleration with a software page compositor, or whether a genuinely GPU-composited workspace requires abandoning the child-HWND embedding model.**

That is a much more useful architectural decision than simply trying random Electron switches.
