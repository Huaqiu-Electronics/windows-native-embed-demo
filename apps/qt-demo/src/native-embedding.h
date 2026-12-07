// native-embedding.h -- Win32 reparenting of the Qt top-level window, done from
// inside the Qt process (the Qt app owns its own HWND and its own styles).

#pragma once

#include <QRect>
#include <QString>
#include <Qt>

class QWidget;

class QTimer;

class NativeEmbedding {
 public:
  explicit NativeEmbedding(QWidget* window);

  // Reparents the Qt main window into `hostHandle`. On failure the window is
  // left in its original standalone state (no partially modified styles).
  bool attach(quintptr hostHandle, QString* error);

  // Reverse operation: restores standalone styles, geometry and visibility.
  bool detach(QString* error);

  bool isAttached() const { return attached_; }
  quintptr hostHandle() const { return host_; }
  quintptr windowHandle() const;
  QString styleSummary() const;
  QString parentSummary() const;

  // Gives the embedded child the keyboard. Focus is a property of a thread's input
  // queue, so a child living in another process cannot take it by itself; the two
  // queues have to be joined for the duration of the SetFocus call.
  bool ensureKeyboardFocus(QString* detail = nullptr);
  // True while the embedded HWND is the focused window of the joined input queue.
  bool hasKeyboardFocus() const;

  // The desktop IME has no input context for a foreign child window, so it eats the
  // keystrokes as composing text that is never committed. Give it one of its own.
  void ensureImeContext();

  // Marks the whole tree dirty and flushes it, twice with a short delay. Used after
  // attach, after a resize, and when the host reports that its surface was exposed
  // again (restore from minimized, uncover) -- Windows discards the child's pixels
  // in those transitions and Qt would not repaint on its own.
  void forceFullRepaint();

 private:
  bool applyChildStyle(QString* error);
  bool ensureHostClipsChildren(QString* error);
  void rejectStandalone();
  void watchHostVisibility();

  QWidget* window_ = nullptr;
  quintptr host_ = 0;
  qintptr originalStyle_ = 0;
  qintptr originalExStyle_ = 0;
  // Ancestors whose WS_CLIPCHILDREN bit this embedder added, with the style they
  // had before, so detach() can put every one of them back.
  quintptr clippedHandles_[8] = {};
  qintptr clippedStyles_[8] = {};
  int clippedCount_ = 0;
  Qt::WindowFlags originalFlags_;
  QRect originalGeometry_;
  bool attached_ = false;
  bool hostVisible_ = true;
  QTimer* visibilityTimer_ = nullptr;
};
