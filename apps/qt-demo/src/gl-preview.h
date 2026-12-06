// gl-preview.h -- a live OpenGL surface inside the embedded Qt window.
//
// The point of this widget is the "two GPUs in one tab" question: while the DOM
// runs its own WebGL canvas in the same Electron tab, the native child runs a real
// GL context of its own. Both keep animating across every window transition, and
// both report what they are actually drawing on.
//
// QOpenGLWidget (not QOpenGLWindow) on purpose: it renders into an FBO and lets
// Qt's own backing store composite the result, which is the variant that keeps
// working after SetParent into a foreign process.

#pragma once

#include <QOpenGLFunctions>
#include <QOpenGLWidget>
#include <QString>

class QOpenGLShaderProgram;
class QTimer;

class GlPreview : public QOpenGLWidget, protected QOpenGLFunctions {
  Q_OBJECT

 public:
  explicit GlPreview(QWidget* parent = nullptr);
  ~GlPreview() override;

  QString vendor() const { return vendor_; }
  QString renderer() const { return renderer_; }
  QString version() const { return version_; }
  QString error() const { return error_; }
  quint64 frames() const { return frames_; }

  // "vendor | renderer | version" -- one line for the card label and the log.
  QString description() const;

 protected:
  void initializeGL() override;
  void paintGL() override;

 private:
  void reportError(const QString& message);

  QTimer* timer_ = nullptr;
  QOpenGLShaderProgram* program_ = nullptr;
  quint64 frames_ = 0;
  int initCount_ = 0;
  qint64 startedAt_ = 0;
  QString vendor_;
  QString renderer_;
  QString version_;
  QString error_;
};
