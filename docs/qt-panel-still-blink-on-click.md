I inspected the current `main` branch. I see one suspicious area that the previous repaint fix may not have fully addressed: **Qt still performs repeated cross-process focus acquisition after every mouse press, including three delayed retries.**

This is different from the old Electron `focus → notifyExposed → forceFullRepaint` bug. The current `index.ts` no longer subscribes to Electron's `focus` event, but the Qt-side input path still does extra work on every click.

I would investigate that before changing the compositor or the HWND architecture.

## **1. The suspicious code**

In [`main-window.cpp`](https://github.com/liangtie/windows-native-embed-demo/blob/main/apps/qt-demo/src/main-window.cpp?utm_source=chatgpt.com), the application-wide event filter does this for every mouse press:

```
if (pressed && isEmbedded()) {
    takeKeyboardFocus();

    for (const int delayMs : {60, 200, 500}) {
        QTimer::singleShot(delayMs, this, [this]() {
            if (isEmbedded()) {
                takeKeyboardFocus();
            }
        });
    }
}
```

That means one click causes:

- One immediate `AttachThreadInput` / `SetFocus`.
- Three more focus acquisitions over the following 500 ms.
- Potential repeated `WM_SETFOCUS` / `WM_KILLFOCUS` transitions.

The code is trying to solve a real race: Chromium may reclaim focus after shell activation. But repeatedly forcing focus after every click is an aggressive workaround.

There is another important detail: [`gl-preview.cpp`](https://github.com/liangtie/windows-native-embed-demo/blob/main/apps/qt-demo/src/gl-preview.cpp?utm_source=chatgpt.com) runs a `QOpenGLWidget` update every 16 ms. Its rendering uses an FBO, while the containing Qt window is an own-DC window. That makes it particularly important to distinguish focus transitions from actual GL surface reconstruction or presentation failures.

## **2. My first experiment: remove the delayed focus retries**

I would change the event filter temporarily to:

```
bool MainWindow::eventFilter(QObject* watched, QEvent* event) {
    const bool pressed =
        event->type() == QEvent::MouseButtonPress ||
        event->type() == QEvent::MouseButtonDblClick;

    if (pressed && isEmbedded()) {
        takeKeyboardFocus();
    }

    return QMainWindow::eventFilter(watched, event);
}
```

Don't remove the initial focus acquisition yet. We still need keyboard input to work.

Test:

1. Click the Qt pane repeatedly.
2. Type into the text field.
3. Click the DOM area, then click Qt again.
4. Repeat minimize/restore and occlusion recovery.

If blinking disappears, we've isolated the focus retry mechanism. If typing fails, try a single conditional retry at 60 ms, but only when the child has not actually acquired focus.

I would not keep the three unconditional retries.

## **3. Instrument before making further changes**

The current source already has useful instrumentation. I'd extend it slightly.

| Instrumentation                 | What it tells us                                           |
| ------------------------------- | ---------------------------------------------------------- |
| `MouseButtonPress` timestamp    | When the click happened                                    |
| `takeKeyboardFocus()` timestamp | When focus was requested                                   |
| `WM_SETFOCUS` / `WM_KILLFOCUS`  | Actual Windows focus transitions                           |
| `MainWindow::paintEvent()`      | Whether Qt repaints the parent                             |
| `GlPreview::initializeGL()`     | Whether the GL context is recreated                        |
| `GlPreview::paintGL()`          | Whether GL continues rendering                             |
| `forceFullRepaint()`            | Whether a full repaint was triggered                       |
| `notifyExposed()`               | Whether Electron incorrectly considers a click an exposure |

Use `QT_DEMO_TRACE_GEOMETRY=1` and `QT_DEMO_TRACE_INPUT=1`, and add timestamps to the GL callbacks.

The key is correlating the visible blink with the actual event sequence.

## **4. Check one more possible source of unnecessary repainting**

[`main-window.cpp`](https://github.com/liangtie/windows-native-embed-demo/blob/main/apps/qt-demo/src/main-window.cpp?utm_source=chatgpt.com) still has a relatively aggressive resize recovery:

```
for (const int delayMs : {0, 60, 200, 500, 1000}) {
    QTimer::singleShot(delayMs, this, [this]() {
        if (isEmbedded()) {
            repaintAll();
        }
    });
}
```

This is reasonable for actual resize recovery, but make sure clicks aren't indirectly triggering workspace-bound updates and `resizeEvent()`.

Also, `handleExposed()` currently invokes `forceFullRepaint()` and schedules another repaint/recovery pass 120 ms later. That is fine for real exposure events, but should not run on ordinary focus changes.

## **5. What I would consider the proper fix**

Separate three concepts in the implementation:

- **Input focus:** acquire focus when the user interacts with the embedded pane; don't repaint.
- **Surface exposure:** repaint after restore, uncover, or visibility transitions.
- **Geometry change:** resize and repaint only when the actual native bounds change.

These should never share a generic `focus/expose/repaint` recovery path.

My priority would be:

1. Remove the three delayed focus retries and test.
2. Correlate the remaining blink with Qt paint and GL timestamps.
3. Check whether renderer bounds updates are causing spurious resize operations.
4. Only then investigate Win32 invalidation, `QOpenGLWidget` surface lifetime, and DWM presentation.

**My strongest suspicion is the repeated focus acquisition, not Profile B's compositor.** The source still contains that per-click retry sequence, even though the old Electron focus-triggered full repaint has been removed.

I would make the one-line behavioral experiment first, preserving the rest of the architecture. It is the cheapest way to determine whether we're still dealing with an input/focus-induced redraw problem rather than a fundamental limitation of native child-window presentation.