// main-window.h -- the visible Qt Widgets application.

#pragma once

#include <QJsonObject>
#include <QMainWindow>
#include <QString>

#include "gerber-catalog.h"
#include "token-validator.h"

class QLabel;
class QLineEdit;
class QListWidget;
class QPlainTextEdit;
class QPushButton;
class QTimer;
class QDialog;
class QScrollArea;
class QWidget;
class GlPreview;
class NativeEmbedding;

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

  // The DSH session handed over at launch: a token to establish the business
  // context and a Gerber directory to open. Neither is trusted: the token is
  // validated against the service and the path is scanned before it is shown.
  void applyLaunchSession(const QString& token, const QString& userId,
                          const QString& gerberPath);

  // Host theme preference handed over at launch (`--theme light|dark`). This demo
  // only records and displays what the host said -- the Qt stylesheet stays as is.
  void setHostTheme(const QString& theme);

  // Runtime Gerber switch (HQDFM-LITE §4.3). Returns false and leaves the previously
  // loaded set in place when the new path is unusable; the caller still gets a
  // report describing what was rejected.
  bool openGerberPath(const QString& path, QString* error);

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

  // One complete session report, ready to be written to the control channel. The
  // object carries its own `type` (`session-report` / `gerber-opened`); the token
  // itself is never part of it.
  void sessionReported(const QJsonObject& message);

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
  QWidget* buildSessionCard();
  void applyTheme();
  void tick();
  void openDemoDialog();
  void bumpCounter(int delta);

  // Session bookkeeping.
  void setTokenStatus(const QString& status, const QString& detail);
  void startTokenValidation(const QString& origin);
  void updateSessionUi();
  void reportSession(const QString& type);
  QJsonObject sessionJson(const QString& type) const;
  static QString elideMiddle(const QString& text, int limit);
  static QString statusColour(const QString& status);

  NativeEmbedding* embedding_ = nullptr;

  QLabel* clockLabel_ = nullptr;
  QLabel* uptimeLabel_ = nullptr;
  QLabel* counterLabel_ = nullptr;
  QLabel* embeddingLabel_ = nullptr;
  QLabel* selectionLabel_ = nullptr;
  QLabel* glLabel_ = nullptr;
  GlPreview* glPreview_ = nullptr;
  QLineEdit* nameInput_ = nullptr;
  QPlainTextEdit* notes_ = nullptr;
  QListWidget* eventList_ = nullptr;
  QPushButton* detachButton_ = nullptr;
  QPushButton* plusButton_ = nullptr;
  QTimer* timer_ = nullptr;
  // The workspace is shorter than the content once the host resizes the window, so
  // the page scrolls. The widget trace has to follow that offset, otherwise the
  // "physical" coordinates it prints describe a scroll position that no longer
  // exists by the time an input test clicks them.
  QScrollArea* scrollArea_ = nullptr;
  // Opt-in screenshot marker (QT_DEMO_PAINT_MARKER): a magenta square that proves
  // Qt's pixels actually reached the screen, not just Qt's backing store.
  QWidget* paintMarker_ = nullptr;

  // One-line session strip, always visible above the fold: the two facts the host
  // needs to see without scrolling are "is my token accepted" and "which Gerber
  // directory are you actually looking at". `themeLabel_` shows the theme
  // preference the host handed over at launch.
  QLabel* sessionStatusLabel_ = nullptr;
  QLabel* themeLabel_ = nullptr;
  QLabel* sessionPathLabel_ = nullptr;
  QLabel* sessionMetaLabel_ = nullptr;

  // Detail card (below the fold, next to the layer list).
  QLabel* sessionTokenLabel_ = nullptr;
  QLabel* sessionTokenDetailLabel_ = nullptr;
  QLabel* sessionUserLabel_ = nullptr;
  QLabel* sessionThemeLabel_ = nullptr;
  QLabel* sessionGerberLabel_ = nullptr;
  QLabel* sessionGerberMeta_ = nullptr;
  QListWidget* layerList_ = nullptr;
  QPushButton* revalidateButton_ = nullptr;

  AuthValidator* validator_ = nullptr;

  QString sessionToken_;                    // never displayed, never logged
  QString sessionUserId_;
  bool tokenProvided_ = false;
  QString tokenSource_ = QStringLiteral("none");     // launch | runtime | none
  QString tokenStatus_ = QStringLiteral("not-supplied");
  QString tokenDetail_ = QStringLiteral("no token supplied by the host");
  // Host theme preference: `light` | `dark` | `unknown` | `not-supplied`.
  QString hostTheme_ = QStringLiteral("not-supplied");
  GerberCatalog gerber_;
  QString gerberSource_ = QStringLiteral("none");    // launch | runtime | none

  qint64 startedAt_ = 0;
  int counter_ = 0;
  int eventCount_ = 0;
  QDialog* probeDialog_ = nullptr;
};