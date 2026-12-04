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

 private:
  bool applyChildStyle(QString* error);
  void forceFullRepaint();
  void rejectStandalone();
  void watchHostVisibility();

  QWidget* window_ = nullptr;
  quintptr host_ = 0;
  qintptr originalStyle_ = 0;
  qintptr originalExStyle_ = 0;
  Qt::WindowFlags originalFlags_;
  QRect originalGeometry_;
  bool attached_ = false;
  bool hostVisible_ = true;
  QTimer* visibilityTimer_ = nullptr;
};
