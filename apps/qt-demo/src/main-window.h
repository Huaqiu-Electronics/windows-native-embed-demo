// main-window.h -- the visible Qt Widgets application.

#pragma once

#include <QMainWindow>
#include <QString>

class QLabel;
class QLineEdit;
class QListWidget;
class QPlainTextEdit;
class QPushButton;
class QTimer;
class QDialog;
class QWidget;
class GlPreview;
class NativeEmbedding;
class TokenValidator;

class MainWindow : public QMainWindow {
  Q_OBJECT

 public:
  explicit MainWindow(QWidget* parent = nullptr);
  ~MainWindow() override;

  quintptr nativeHandle() const;
  bool isEmbedded() const;

  // Used by the control channel (via main.cpp). Both are GUI-thread operations.
  bool attachToHost(const QString& hostHwnd, QString* error);
  bool detachFromHost(QString* error);

  void appendEvent(const QString& message);
  void updateEmbeddingStatus();
  QString styleSummary() const;

  // Live GL state of the embedded window, reported over the control channel so a
  // headless check can prove the native GL surface is still animating.
  QString glSummary() const;

  // The host tells us its surface was exposed again (restore from minimized,
  // another window was covering us, the shell regained focus). Qt's backing store
  // is intact but Windows discarded the pixels, so nothing repaints by itself.
  void handleExposed(const QString& reason);

  // AC-19 probe: show the demo dialog without entering a nested event loop so the
  // harness can inspect its native window, then close it again.
  quintptr openDemoDialogProbe();
  bool closeDemoDialogProbe();

 signals:
  void detachRequested();      // user pressed "Detach" inside the Qt UI
  void shutdownRequested();    // user pressed "Close" inside the Qt UI

 protected:
  void closeEvent(QCloseEvent* event) override;
  void moveEvent(QMoveEvent* event) override;
  void resizeEvent(QResizeEvent* event) override;
  void paintEvent(QPaintEvent* event) override;
  bool eventFilter(QObject* watched, QEvent* event) override;
#if QT_VERSION >= QT_VERSION_CHECK(6, 0, 0)
  bool nativeEvent(const QByteArray& eventType, void* message, qintptr* result) override;
#else
  bool nativeEvent(const QByteArray& eventType, void* message, long* result) override;
#endif

 private:
  void traceGeometry(const char* what);
  void traceWidgets();
  void takeKeyboardFocus(const QString& reason);
  void repaintAll();
  void buildUi();
  void applyTheme();
  void tick();
  void openDemoDialog();
  void bumpCounter(int delta);
  void validateToken();

  NativeEmbedding* embedding_ = nullptr;
  TokenValidator* tokenValidator_ = nullptr;

  QLabel* clockLabel_ = nullptr;
  QLabel* uptimeLabel_ = nullptr;
  QLabel* counterLabel_ = nullptr;
  QLabel* embeddingLabel_ = nullptr;
  QLabel* selectionLabel_ = nullptr;
  QLabel* glLabel_ = nullptr;
  GlPreview* glPreview_ = nullptr;
  QLineEdit* nameInput_ = nullptr;
  QPlainTextEdit* notes_ = nullptr;
  QLineEdit* tokenInput_ = nullptr;
  QLabel* tokenStatusLabel_ = nullptr;
  QListWidget* eventList_ = nullptr;
  QPushButton* detachButton_ = nullptr;
  QPushButton* plusButton_ = nullptr;
  QTimer* timer_ = nullptr;
  // Opt-in screenshot marker (QT_DEMO_PAINT_MARKER): a magenta square that proves
  // Qt's pixels actually reached the screen, not just Qt's backing store.
  QWidget* paintMarker_ = nullptr;

  qint64 startedAt_ = 0;
  int counter_ = 0;
  int eventCount_ = 0;
  QDialog* probeDialog_ = nullptr;
};
