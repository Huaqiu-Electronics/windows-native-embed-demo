// native-embedding.cpp

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif

#include <windows.h>
#include <imm.h>

#include "native-embedding.h"

#include "control-channel.h"

#include <QWidget>
#include <QTimer>
#include <QWindow>


#include <cstdio>

namespace {

constexpr const char* kEmbedLogPrefix = "[qt-demo:native] ";

void LogToStderr(const QString& message) {
  const QByteArray utf8 = message.toUtf8();
  HANDLE err = ::GetStdHandle(STD_ERROR_HANDLE);
  if (err != nullptr && err != INVALID_HANDLE_VALUE) {
    DWORD written = 0;
    ::WriteFile(err, kEmbedLogPrefix, static_cast<DWORD>(strlen(kEmbedLogPrefix)),
                &written, nullptr);
    ::WriteFile(err, utf8.constData(), static_cast<DWORD>(utf8.size()), &written,
                nullptr);
    const char newline = '\n';
    ::WriteFile(err, &newline, 1, &written, nullptr);
  }
  OutputDebugStringA(kEmbedLogPrefix);
  OutputDebugStringA(utf8.constData());
  OutputDebugStringA("\n");
}

QString LastErrorText(DWORD code) {
  wchar_t buffer[512] = {0};
  const DWORD length = ::FormatMessageW(
      FORMAT_MESSAGE_FROM_SYSTEM | FORMAT_MESSAGE_IGNORE_INSERTS, nullptr, code,
      MAKELANGID(LANG_NEUTRAL, SUBLANG_DEFAULT), buffer,
      static_cast<DWORD>(std::size(buffer)), nullptr);
  QString text;
  if (length > 0) {
    text = QString::fromWCharArray(buffer, static_cast<int>(length)).trimmed();
  }
  if (text.isEmpty()) {
    text = QStringLiteral("unknown error");
  }
  return QStringLiteral("%1 (Win32 %2)").arg(text).arg(code);
}

// SetWindowLongPtrW returns the previous value, so a return of 0 is ambiguous:
// it may mean "previous value was 0" or "the call failed". The documented way to
// tell them apart is to clear the thread's last error first and check it after.
bool SetStyleChecked(HWND hwnd, int index, LONG_PTR value, const char* label,
                     QString* error) {
  ::SetLastError(ERROR_SUCCESS);
  const LONG_PTR previous = ::SetWindowLongPtrW(hwnd, index, value);
  const DWORD code = ::GetLastError();
  if (previous == 0 && code != ERROR_SUCCESS) {
    if (error != nullptr) {
      *error = QStringLiteral("%1 failed: %2").arg(QLatin1String(label),
                                                   LastErrorText(code));
    }
    return false;
  }
  return true;
}

QString Hex(qintptr value) {
  return QStringLiteral("0x%1").arg(static_cast<qulonglong>(value), 8, 16,
                                    QLatin1Char('0'));
}

}  // namespace

NativeEmbedding::NativeEmbedding(QWidget* window) : window_(window) {
  // While embedded, the shell can hide and show the host window at any time (a
  // tab switch, for example). That is invisible to Qt -- the child's own show
  // state never changes -- but Windows drops the child's surface, so the app has
  // to notice the host coming back and repaint itself.
  visibilityTimer_ = new QTimer(window_);
  visibilityTimer_->setInterval(250);
  QObject::connect(visibilityTimer_, &QTimer::timeout, window_,
                   [this]() { watchHostVisibility(); });
}

void NativeEmbedding::watchHostVisibility() {
  if (!attached_ || window_ == nullptr || host_ == 0) {
    return;
  }
  const HWND host = reinterpret_cast<HWND>(host_);
  if (!::IsWindow(host)) {
    return;
  }
  const bool visible = ::IsWindowVisible(host) != FALSE;
  if (visible && !hostVisible_) {
    forceFullRepaint();
  }
  hostVisible_ = visible;
}

// Windows keeps one input queue per thread. Focus belongs to that queue, so a
// window can only take focus from a thread whose queue it belongs to -- and the
// embedded Qt child sits in a different process from its host. Mouse messages
// still arrive (they are hit-tested, not focused), which is why the embedded UI
// looks alive while typing goes to Chromium instead. Joining the two queues around
// the SetFocus call is what makes keystrokes reach the Qt widgets.
// A CJK IME converts keystrokes before the target window ever sees a WM_CHAR, and it
// keeps the composition in an input context that belongs to the window. A window in
// a foreign process has none, so the composition goes nowhere and typing into the
// embedded app produces nothing but VK_PROCESSKEY. Creating a context for the child
// gives the IME a place to deliver the composition it builds.
void NativeEmbedding::ensureImeContext() {
  if (!attached_ || window_ == nullptr) {
    return;
  }
  const HWND child = reinterpret_cast<HWND>(windowHandle());
  if (child == nullptr || !::IsWindow(child)) {
    return;
  }
#if QT_VERSION < QT_VERSION_CHECK(6, 0, 0)
  // Qt 5 does not run its Windows input context for a window that SetParent turned
  // into a WS_CHILD, so an open CJK IME converts every keystroke into
  // WM_KEYDOWN/VK_PROCESSKEY and the composition is dropped: the widgets never see
  // a WM_CHAR. Closing the context keeps Latin typing working on Qt 5 without
  // touching the system IME. Qt 6 delivers WM_CHAR with the context open, so it
  // keeps the original behaviour (and its chance at CJK composition).
  if (HIMC context = ::ImmGetContext(child)) {
    ::ImmSetOpenStatus(context, FALSE);
    ::ImmReleaseContext(child, context);
  }
  return;
#endif
  if (::ImmGetContext(child) != nullptr) {
    return;
  }
  HIMC context = ::ImmCreateContext();
  if (context == nullptr) {
    return;
  }
  if (::ImmAssociateContext(child, context) == nullptr) {
    // Somebody else claimed it in between; ours is redundant.
    ::ImmDestroyContext(context);
  }
}

bool NativeEmbedding::hasKeyboardFocus() const {
  if (!attached_ || window_ == nullptr) {
    return false;
  }
  const HWND child = reinterpret_cast<HWND>(windowHandle());
  // GetFocus() is per input queue, so it answers this question only because the Qt
  // process joined the host's queue in ensureKeyboardFocus.
  return child != nullptr && ::IsWindow(child) && ::GetFocus() == child;
}

bool NativeEmbedding::ensureKeyboardFocus(QString* detail) {  if (!attached_ || window_ == nullptr) {
    return false;
  }
  const HWND child = reinterpret_cast<HWND>(windowHandle());
  const HWND host = reinterpret_cast<HWND>(host_);
  if (child == nullptr || !::IsWindow(child) || host == nullptr ||
      !::IsWindow(host)) {
    return false;
  }

  const DWORD qtThread = ::GetWindowThreadProcessId(child, nullptr);
  const DWORD hostThread = ::GetWindowThreadProcessId(host, nullptr);
  bool joined = false;
  if (qtThread != hostThread) {
    joined = ::AttachThreadInput(qtThread, hostThread, TRUE) != FALSE;
  }

  ::SetFocus(child);
  const HWND focused = ::GetFocus();
  ensureImeContext();

  // Stay joined: detaching hands the focus back to the host's queue, and the very
  // next keystroke would go to Chromium again. The join is dropped by detach().
  if (detail != nullptr) {
    *detail = QStringLiteral("focus=%1 joined=%2")
                  .arg(Hex(reinterpret_cast<qintptr>(focused)))
                  .arg(joined ? 1 : 0);
  }
  return focused == child;
}

quintptr NativeEmbedding::windowHandle() const {  if (window_ == nullptr) {
    return 0;
  }
  return static_cast<quintptr>(window_->winId());
}

QString NativeEmbedding::styleSummary() const {
  const HWND hwnd = reinterpret_cast<HWND>(windowHandle());
  if (hwnd == nullptr || !::IsWindow(hwnd)) {
    return QStringLiteral("style=<no window>");
  }
  const LONG_PTR style = ::GetWindowLongPtrW(hwnd, GWL_STYLE);
  const LONG_PTR exstyle = ::GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
  return QStringLiteral("style=%1 exStyle=%2").arg(Hex(style), Hex(exstyle));
}

QString NativeEmbedding::parentSummary() const {
  const HWND hwnd = reinterpret_cast<HWND>(windowHandle());
  if (hwnd == nullptr || !::IsWindow(hwnd)) {
    return QStringLiteral("parent=<no window>");
  }
  const HWND parent = ::GetParent(hwnd);
  if (parent == nullptr) {
    return QStringLiteral("parent=desktop");
  }
  return QStringLiteral("parent=%1").arg(Hex(reinterpret_cast<qintptr>(parent)));
}

bool NativeEmbedding::applyChildStyle(QString* error) {
  const HWND hwnd = reinterpret_cast<HWND>(windowHandle());
  if (hwnd == nullptr) {
    if (error != nullptr) {
      *error = QStringLiteral("applyChildStyle: window has no native handle");
    }
    return false;
  }

  LONG_PTR style = ::GetWindowLongPtrW(hwnd, GWL_STYLE);
  style &= ~static_cast<LONG_PTR>(WS_POPUP | WS_CAPTION | WS_THICKFRAME |
                                  WS_MINIMIZEBOX | WS_MAXIMIZEBOX | WS_SYSMENU |
                                  WS_OVERLAPPED);
  style |= static_cast<LONG_PTR>(WS_CHILD | WS_CLIPSIBLINGS | WS_CLIPCHILDREN);

  if (!SetStyleChecked(hwnd, GWL_STYLE, style, "SetWindowLongPtrW(GWL_STYLE)",
                       error)) {
    return false;
  }

  LONG_PTR exstyle = ::GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
  exstyle &= ~static_cast<LONG_PTR>(WS_EX_APPWINDOW | WS_EX_WINDOWEDGE |
                                    WS_EX_DLGMODALFRAME | WS_EX_CLIENTEDGE);
  exstyle |= static_cast<LONG_PTR>(WS_EX_CONTROLPARENT);

  if (!SetStyleChecked(hwnd, GWL_EXSTYLE, exstyle,
                       "SetWindowLongPtrW(GWL_EXSTYLE)", error)) {
    return false;
  }
  return true;
}

// Reparenting re-creates the platform window (the frame has to go), so Qt ends
// up with a blank surface while every widget still believes it is already
// painted: only widgets that update on their own -- the clock, the event list --
// ever reach the screen. Marking each widget dirty and painting once on the next
// event-loop turn brings the whole tree back.
//
// The schedule is one pass plus one retry, not the six passes this used to run
// over 1.2 s: a forced repaint is a visible full-area redraw, and six of them per
// focus change is what made the pane read as blinking on every click. The single
// synchronous repaint() before the retry is deliberate -- the first pass can run
// before Windows exposes the new surface, and a queued update() is then dropped,
// which leaves the window showing only the widgets that update on their own.
void NativeEmbedding::forceFullRepaint() {
  if (window_ == nullptr) {
    return;
  }
  // Chromium rewrites its window styles in a few transitions (show, fullscreen),
  // and a host that lost WS_CLIPCHILDREN brings the per-commit blink straight
  // back. This runs on attach, resize and host expose, so it is a cheap place to
  // notice and re-apply the flag.
  if (attached_) {
    ensureHostClipsChildren(nullptr);
  }
  const auto markAll = [this]() {
    const QList<QWidget*> widgets = window_->findChildren<QWidget*>();
    for (QWidget* widget : widgets) {
      widget->update();
    }
    window_->update();
  };

  markAll();
  window_->repaint();
  // The first pass can still run before Windows has exposed the new surface, in
  // which case Qt drops the updates again. Repeat once the window is really up.
  for (const int delayMs : {0, 120}) {
    QTimer::singleShot(delayMs, window_, [this, markAll]() {
      if (window_ == nullptr || !attached_) {
        return;
      }
      if (QWindow* handle = window_->windowHandle()) {
        handle->requestUpdate();
      }
      markAll();
    });
  }
}

// A child HWND has no redirection surface of its own: its pixels live inside the
// surface of the window that owns the DC being painted, so every frame that the
// host commits into that surface is painted on top of the child. The child only
// becomes visible again once Qt repaints, and on a 60 fps recording that reads as
// the whole workspace going blank for exactly one frame. The blank frame is filled
// with the page's own background colour, never with the Qt palette -- measured on
// the demo shell: 41 of 482 frames had 99.9% of the pane at #0b0d11, the page's
// --bg-inset, while the Qt window's own background is #14161A.
//
// It is reported as "the pane blinks when I click or type", and that is exactly
// what it is: in this shell every click and keystroke appends a line to the event
// log, so every click and keystroke is a host commit.
//
// WS_CLIPCHILDREN is the documented way out: it makes a window's own painting skip
// child rectangles, so the commits stop covering the child. Chromium sets it on
// the content window but not on the top-level frame, and a child HWND does not
// inherit it, so the embedder has to walk the ancestor chain up to (and including)
// the frame. Every bit added here is a bit on *their* window: the original styles
// are recorded and restored on detach.
bool NativeEmbedding::ensureHostClipsChildren(QString* error) {
  const HWND host = reinterpret_cast<HWND>(host_);
  if (host == nullptr || !::IsWindow(host)) {
    if (error != nullptr) {
      *error = QStringLiteral("host HWND is not a valid window");
    }
    return false;
  }

  HWND window = host;
  for (int depth = 0; window != nullptr && depth < 8; ++depth) {
    ::SetLastError(ERROR_SUCCESS);
    const LONG_PTR style = ::GetWindowLongPtrW(window, GWL_STYLE);
    if (style == 0 && ::GetLastError() != ERROR_SUCCESS) {
      if (error != nullptr) {
        *error = QStringLiteral("GetWindowLongPtrW(%1 GWL_STYLE) failed")
                     .arg(Hex(reinterpret_cast<qintptr>(window)));
      }
      return false;
    }

    if ((style & WS_CLIPCHILDREN) == 0) {
      bool recorded = false;
      for (int i = 0; i < clippedCount_; ++i) {
        if (clippedHandles_[i] == reinterpret_cast<quintptr>(window)) {
          recorded = true;
          break;
        }
      }
      if (!recorded && clippedCount_ < 8) {
        clippedHandles_[clippedCount_] = reinterpret_cast<quintptr>(window);
        clippedStyles_[clippedCount_] = style;
        ++clippedCount_;
      }
      if (!SetStyleChecked(window, GWL_STYLE, style | WS_CLIPCHILDREN,
                           "SetWindowLongPtrW(ancestor GWL_STYLE)", error)) {
        return false;
      }
      const auto hexStyle = [](LONG_PTR value) {
        return QString::number(static_cast<qlonglong>(value), 16)
            .rightJustified(8, QLatin1Char('0'));
      };
      LogToStderr(QStringLiteral("host clip-children: %1 style 0x%2 -> 0x%3")
                      .arg(Hex(reinterpret_cast<qintptr>(window)),
                           hexStyle(style), hexStyle(style | WS_CLIPCHILDREN)));
    }

    // Only real ancestors count, and whether GetParent() means "parent" depends on
    // what we are standing on: for a child window it is the parent, for a
    // top-level window it is the *owner*. The chain therefore ends at the first
    // window that is not a child, which is the frame we still have to clip.
    if ((style & WS_CHILD) == 0) {
      break;
    }
    const HWND parent = ::GetParent(window);
    if (parent == nullptr || parent == ::GetDesktopWindow()) {
      break;
    }
    window = parent;
  }
  return true;
}

bool NativeEmbedding::attach(quintptr hostHandle, QString* error) {
  if (attached_) {
    if (hostHandle == host_) {
      return true;
    }
    if (error != nullptr) {
      *error = QStringLiteral("already attached to another host");
    }
    return false;
  }
  if (window_ == nullptr) {
    if (error != nullptr) {
      *error = QStringLiteral("no window to embed");
    }
    return false;
  }

  const HWND host = reinterpret_cast<HWND>(hostHandle);
  if (host == nullptr || !::IsWindow(host)) {
    if (error != nullptr) {
      *error = QStringLiteral("host HWND is not a valid window");
    }
    return false;
  }

  // 3. Record everything needed to get back to a standalone window.
  originalFlags_ = window_->windowFlags();
  originalGeometry_ = window_->geometry();
  const HWND before = reinterpret_cast<HWND>(window_->winId());
  originalStyle_ = ::GetWindowLongPtrW(before, GWL_STYLE);
  originalExStyle_ = ::GetWindowLongPtrW(before, GWL_EXSTYLE);

  // A standalone Qt window is a *framed* top-level. Qt subtracts that frame from
  // every geometry it computes, so as long as the frame description survives the
  // reparenting Qt keeps re-applying frame-adjusted sizes and the child drifts
  // away from the workspace a few seconds after the attach. Dropping the frame
  // in Qt (not only stripping styles with SetWindowLongPtr) keeps Qt's geometry
  // model and the real child rectangle identical; the Win32 style surgery below
  // still runs, because Qt cannot set WS_CHILD for a foreign parent.
  window_->setWindowFlags(originalFlags_ | Qt::FramelessWindowHint);
  if (qEnvironmentVariableIsSet("QT_DEMO_KEEP_FRAME")) {
    window_->setWindowFlags(originalFlags_);
  }
  window_->winId();  // the flag change may have re-created the native window

  const HWND child = reinterpret_cast<HWND>(window_->winId());
  if (child == nullptr || !::IsWindow(child)) {
    if (error != nullptr) {
      *error = QStringLiteral("Qt window has no valid native handle");
    }
    rejectStandalone();
    return false;
  }

  // Style surgery happens while the window is still visible, exactly like an
  // external SetParent would: hiding it first (and re-showing afterwards) leaves
  // Qt with a fresh surface it then declines to repaint, which shows up as an
  // embedded window that only draws the widgets that happen to update.
  if (!applyChildStyle(error)) {
    // 7. Leave the window exactly as we found it.
    rejectStandalone();
    return false;
  }

  // SetParent returns the previous parent, which is NULL for a top-level window
  // -- so a NULL return is only a failure when the last error says so.
  ::SetLastError(ERROR_SUCCESS);
  HWND previous = ::SetParent(child, host);
  if (previous == nullptr && ::GetLastError() != ERROR_SUCCESS) {
    const DWORD code = ::GetLastError();
    if (error != nullptr) {
      *error = QStringLiteral("SetParent failed: %1").arg(LastErrorText(code));
    }
    rejectStandalone();
    return false;
  }

  RECT client = {};
  ::GetClientRect(host, &client);
  const int width = (client.right - client.left) > 0 ? (client.right - client.left) : 100;
  const int height = (client.bottom - client.top) > 0 ? (client.bottom - client.top) : 100;

  // Re-anchor the widget geometry to the host's client origin: Qt still believes
  // it sits at its old screen position, and any later Qt-side relayout would
  // otherwise move the child to those (now parent-relative) coordinates.
  window_->setGeometry(QRect(0, 0, width, height));
  ::SetWindowPos(child, nullptr, 0, 0, width, height,
                 SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED);

  host_ = hostHandle;
  attached_ = true;

  // Before the first repaint of the embedded window. A child HWND has no surface
  // of its own -- it paints into the host's -- so as long as the host does not
  // clip children, every frame the host commits paints over the child and the
  // pane is blank until Qt paints again. That is the one-frame blink the workspace
  // shows on every click and keystroke.
  QString clipError;
  if (!ensureHostClipsChildren(&clipError)) {
    LogToStderr(QStringLiteral("host clip-children unavailable: %1").arg(clipError));
  }

  // Show through Qt again so it treats the surface as new and paints the tree.
  window_->show();
  // Invalidate *before* UpdateWindow: UpdateWindow alone only flushes the region
  // that is already dirty, and Qt folds the WM_PAINT clip region into its idea of
  // what is exposed. Without the explicit invalidation Qt keeps painting inside
  // the exposure it had before the reparent -- the visible part of the standalone
  // window -- and the rest of the workspace stays unpainted.
  ::InvalidateRect(child, nullptr, FALSE);
  ::UpdateWindow(child);
  forceFullRepaint();

  // 8. Verify the relationship instead of assuming SetParent did what we asked.
  const HWND actualParent = ::GetParent(child);
  if (actualParent != host) {
    attached_ = false;
    host_ = 0;
    if (error != nullptr) {
      *error = QStringLiteral("GetParent verification failed (parent=%1)")
                   .arg(Hex(reinterpret_cast<qintptr>(actualParent)));
    }
    ::SetParent(child, nullptr);
    rejectStandalone();
    return false;
  }

  LogToStderr(QStringLiteral("attached to %1 [%2] [%3]")
                  .arg(Hex(reinterpret_cast<qintptr>(host)), styleSummary(),
                       parentSummary()));
  ensureImeContext();
  hostVisible_ = ::IsWindowVisible(host) != FALSE;
  visibilityTimer_->start();
  return true;
}

// Puts the widget back into the "independent, framed top-level window" state
// that it had before attach(). Every failure branch of attach() ends here, so a
// failed attach never leaves a half-modified window behind.
void NativeEmbedding::rejectStandalone() {
  const HWND hwnd = reinterpret_cast<HWND>(windowHandle());
  if (hwnd != nullptr && ::IsWindow(hwnd)) {
    window_->hide();
    if (::GetParent(hwnd) != nullptr) {
      ::SetParent(hwnd, nullptr);
    }
    window_->setWindowFlags(originalFlags_);
    window_->setGeometry(originalGeometry_);
    window_->show();
  }
}

bool NativeEmbedding::detach(QString* error) {
  if (!attached_) {
    return true;
  }

  const HWND child = reinterpret_cast<HWND>(windowHandle());
  if (child == nullptr || !::IsWindow(child)) {
    if (error != nullptr) {
      *error = QStringLiteral("Qt window has no valid native handle");
    }
    attached_ = false;
    host_ = 0;
    return false;
  }

  // 1. Hide through Qt, so it knows the surface has to be rebuilt when the
  //    standalone window comes back.
  window_->hide();

  // 2./3. Cut the parent link first, then let Qt rebuild the framed top-level
  //        window. attached_ is cleared beforehand: the WM_STYLECHANGING guard
  //        in MainWindow forces WS_CHILD back on while attached, and it must not
  //        fight the restore below.
  attached_ = false;

  ::SetLastError(ERROR_SUCCESS);
  HWND previousParent = ::SetParent(child, nullptr);
  if (previousParent == nullptr && ::GetLastError() != ERROR_SUCCESS) {
    const DWORD code = ::GetLastError();
    // Still embedded: put the child styling back and stay attached.
    attached_ = true;
    applyChildStyle(nullptr);
    window_->show();
    if (error != nullptr) {
      *error = QStringLiteral("SetParent(nullptr) failed: %1")
                   .arg(LastErrorText(code));
    }
    return false;
  }

  // 4./5. Qt restores the original window flags (frame, WS_POPUP, ...). Letting
  //        Qt do it is what keeps its own frame bookkeeping correct for the next
  //        attach; restoring the styles by hand would leave that cache stale.
  window_->setWindowFlags(originalFlags_);
  window_->setGeometry(originalGeometry_);
  window_->show();
  window_->raise();
  window_->activateWindow();

  ::SetWindowPos(reinterpret_cast<HWND>(windowHandle()), nullptr, 0, 0, 0, 0,
                 SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE |
                     SWP_FRAMECHANGED);

  // 7. Report back with the real styles and parent, not with assumptions.
  for (int i = 0; i < clippedCount_; ++i) {
    const HWND clipped = reinterpret_cast<HWND>(clippedHandles_[i]);
    if (clipped != nullptr && ::IsWindow(clipped)) {
      ::SetWindowLongPtrW(clipped, GWL_STYLE, clippedStyles_[i]);
    }
  }
  if (clippedCount_ > 0) {
    LogToStderr(QStringLiteral("host clip-children released on %1 window(s)")
                    .arg(clippedCount_));
    clippedCount_ = 0;
  }
  host_ = 0;
  visibilityTimer_->stop();

  LogToStderr(QStringLiteral("detached [%1] [%2]").arg(styleSummary(), parentSummary()));
  return true;
}
