// gl-preview.cpp

#include "gl-preview.h"

#include "control-channel.h"

#include <QDateTime>
#include <QOpenGLShaderProgram>
#include <QTimer>

namespace {

const char* kVertexShader = R"GLSL(
#version 120
attribute vec3 aPosition;
attribute vec3 aColor;
uniform float uTime;
varying vec3 vColor;
void main() {
  float c = cos(uTime);
  float s = sin(uTime);
  mat2 rotate = mat2(c, -s, s, c);
  vec2 position = rotate * aPosition.xy;
  gl_Position = vec4(position, 0.0, 1.0);
  vColor = aColor;
}
)GLSL";

const char* kFragmentShader = R"GLSL(
#version 120
varying vec3 vColor;
void main() {
  gl_FragColor = vec4(vColor, 1.0);
}
)GLSL";

// Three vertices, three colours: enough to be unmistakably a live GL surface in a
// screenshot without needing any texture or model loading.
const GLfloat kVertices[] = {
    //   x      y     z      r     g     b
    0.0f, 0.72f, 0.0f, 0.30f, 0.65f, 1.00f,
    -0.62f, -0.50f, 0.0f, 0.22f, 0.85f, 0.45f,
    0.62f, -0.50f, 0.0f, 1.00f, 0.72f, 0.20f,
};

}  // namespace

GlPreview::GlPreview(QWidget* parent) : QOpenGLWidget(parent) {
  // A compact live surface, sized to share the top row with the clock and counter:
  // it is evidence that a GL context exists and animates, not the main content.
  setFixedHeight(96);
  setObjectName(QStringLiteral("glPreview"));
  startedAt_ = QDateTime::currentMSecsSinceEpoch();

  timer_ = new QTimer(this);
  timer_->setInterval(16);
  connect(timer_, &QTimer::timeout, this, [this]() { update(); });
  timer_->start();
}

GlPreview::~GlPreview() {
  // The shader program owns GL objects, which may only be released while the
  // context is current. QOpenGLWidget gives a hook for exactly that.
  if (program_ != nullptr) {
    makeCurrent();
    delete program_;
    program_ = nullptr;
    doneCurrent();
  }
}

QString GlPreview::description() const {
  if (!error_.isEmpty()) {
    return QStringLiteral("GL error: %1").arg(error_);
  }
  if (renderer_.isEmpty()) {
    return QStringLiteral("GL not initialised yet");
  }
  return QStringLiteral("%1 · %2 · %3").arg(vendor_, renderer_, version_);
}

void GlPreview::reportError(const QString& message) {
  error_ = message;
  qWarning("gl-preview: %s", qUtf8Printable(message));
}

void GlPreview::initializeGL() {
  // A context is created once and then reused; a second "gl init" line means the
  // widget's surface was destroyed and rebuilt, which is a different defect from a
  // repaint and has to be readable from the log alone.
  if (qEnvironmentVariableIsSet("QT_DEMO_TRACE_INPUT")) {
    ControlChannel::logDiagnostic(
        QStringLiteral("gl init #%1 at=%2")
            .arg(++initCount_)
            .arg(QDateTime::currentMSecsSinceEpoch()));
  }
  // QOpenGLFunctions::initializeOpenGLFunctions() returns void; a context that is
  // not usable shows up as null GL strings below, not as a return value.
  initializeOpenGLFunctions();

  const auto text = [this](GLenum name) {
    const GLubyte* value = glGetString(name);
    return value != nullptr ? QString::fromLatin1(reinterpret_cast<const char*>(value))
                            : QStringLiteral("?");
  };
  vendor_ = text(GL_VENDOR);
  renderer_ = text(GL_RENDERER);
  version_ = text(GL_VERSION);
  if (renderer_ == QLatin1String("?") || version_ == QLatin1String("?")) {
    reportError(QStringLiteral("no usable GL context (glGetString returned null)"));
    return;
  }

  program_ = new QOpenGLShaderProgram(this);
  if (!program_->addShaderFromSourceCode(QOpenGLShader::Vertex, kVertexShader)) {
    reportError(QStringLiteral("vertex shader: %1").arg(program_->log()));
    return;
  }
  if (!program_->addShaderFromSourceCode(QOpenGLShader::Fragment, kFragmentShader)) {
    reportError(QStringLiteral("fragment shader: %1").arg(program_->log()));
    return;
  }
  program_->bindAttributeLocation("aPosition", 0);
  program_->bindAttributeLocation("aColor", 1);
  if (!program_->link()) {
    reportError(QStringLiteral("link: %1").arg(program_->log()));
    return;
  }

  glDisable(GL_DEPTH_TEST);
  glClearColor(0.055f, 0.063f, 0.078f, 1.0f);
}

void GlPreview::paintGL() {
  glClear(GL_COLOR_BUFFER_BIT);
  if (program_ == nullptr || !program_->isLinked()) {
    return;
  }

  const float seconds =
      static_cast<float>((QDateTime::currentMSecsSinceEpoch() - startedAt_) % 100000) / 1000.0f;

  program_->bind();
  program_->setUniformValue("uTime", seconds);
  program_->enableAttributeArray(0);
  program_->enableAttributeArray(1);
  program_->setAttributeArray(0, GL_FLOAT, kVertices, 3, 6 * sizeof(GLfloat));
  program_->setAttributeArray(1, GL_FLOAT, kVertices + 3, 3, 6 * sizeof(GLfloat));
  glDrawArrays(GL_TRIANGLES, 0, 3);
  program_->disableAttributeArray(0);
  program_->disableAttributeArray(1);
  program_->release();

  ++frames_;
}
