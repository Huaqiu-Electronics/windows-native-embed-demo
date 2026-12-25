// main-window.cpp

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif

#include <windows.h>

#include "main-window.h"

#include "control-channel.h"
#include "gl-preview.h"
#include "native-embedding.h"
#include "token-validator.h"

#include <QAbstractItemView>
#include <QCloseEvent>
#include <QCoreApplication>
#include <QDateTime>
#include <QDialog>
#include <QDialogButtonBox>
#include <QDir>
#include <QFrame>
#include <QGridLayout>
#include <QHBoxLayout>
#include <QJsonArray>
#include <QJsonObject>
#include <QJsonValue>
#include <QLabel>
#include <QLayout>
#include <QLineEdit>
#include <QListWidget>
#include <QMenu>
#include <QMoveEvent>
#include <QPlainTextEdit>
#include <QPushButton>
#include <QResizeEvent>
#include <QScrollArea>
#include <QScrollBar>
#include <QScrollBar>
#include <QTimer>
#include <QVBoxLayout>
#include <QWidget>

namespace {

QString HexHandle(quintptr value) {
  return QStringLiteral("0x%1").arg(static_cast<qulonglong>(value), 8, 16,
                                    QLatin1Char('0'));
}

const char* kTheme = R"QSS(
* {
  font-family: "Segoe UI", "Microsoft YaHei UI", sans-serif;
  font-size: 13px;
  color: #E6E8EC;
}
QWidget#root {
  background: #14161A;
}
QScrollArea#scrollArea, QScrollArea#scrollArea > QWidget > QWidget {
  background: #101216;
  border: none;
}
QScrollBar:vertical {
  background: #101216;
  width: 10px;
  margin: 0;
}
QScrollBar::handle:vertical {
  background: #30353F;
  min-height: 28px;
  border-radius: 5px;
}
QScrollBar::handle:vertical:hover {
  background: #3D434F;
}
QScrollBar:horizontal {
  background: #101216;
  height: 10px;
  margin: 0;
}
QScrollBar::handle:horizontal {
  background: #30353F;
  min-width: 28px;
  border-radius: 5px;
}
QScrollBar::add-line, QScrollBar::sub-line {
  width: 0;
  height: 0;
}
QScrollBar::add-page, QScrollBar::sub-page {
  background: transparent;
}
QLabel#titleLabel {
  font-size: 22px;
  font-weight: 600;
  color: #FFFFFF;
}
QLabel#subtitleLabel {
  color: #8A90A0;
  font-size: 12px;
}
QFrame#card {
  background: #1B1E24;
  border: 1px solid #2A2F38;
  border-radius: 10px;
}
QLabel#cardTitle {
  color: #7C8496;
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 1px;
}
QLabel#clockLabel {
  font-size: 26px;
  font-weight: 600;
  color: #7FB2FF;
  font-family: "Cascadia Mono", "Consolas", monospace;
}
QLabel#uptimeLabel, QLabel#hintLabel {
  color: #8A90A0;
  font-size: 11px;
}
QLabel#counterLabel {
  font-size: 34px;
  font-weight: 700;
  color: #FFFFFF;
}
QLabel#embeddingLabel {
  font-size: 13px;
  color: #F0B429;
  font-weight: 600;
}
QFrame#sessionStrip {
  background: #12141A;
  border: 1px solid #2A2F38;
  border-left: 3px solid #2F6BFF;
  border-radius: 6px;
}
QLabel#sessionStatus, QLabel#sessionTheme, QLabel#sessionPath, QLabel#sessionMeta {
  font-family: "Cascadia Mono", "Consolas", monospace;
  font-size: 12px;
}
QLabel#sessionStatus {
  color: #8A90A0;
  font-weight: 600;
}
QLabel#sessionTheme {
  color: #C9CEDA;
  font-weight: 600;
}
QLabel#sessionPath {
  color: #C9CEDA;
}
QLabel#sessionMeta {
  color: #8A90A0;
}
QPushButton {
  background: #262B34;
  border: 1px solid #343B47;
  border-radius: 6px;
  padding: 6px 14px;
  min-height: 20px;
}
QPushButton:hover {
  background: #2F3540;
  border-color: #4A5361;
}
QPushButton:pressed {
  background: #20242B;
}
QPushButton:disabled {
  color: #5C6270;
  background: #1E2229;
  border-color: #2A2F38;
}
QPushButton#primaryButton {
  background: #2F6BFF;
  border-color: #3D77FF;
  color: #FFFFFF;
  font-weight: 600;
}
QPushButton#primaryButton:hover {
  background: #3D77FF;
}
QPushButton#dangerButton {
  background: #2A1E20;
  border-color: #5A2A32;
  color: #FF8A8A;
}
QPushButton#dangerButton:hover {
  background: #3A2428;
}
QLineEdit, QPlainTextEdit, QListWidget {
  background: #12141A;
  border: 1px solid #2A2F38;
  border-radius: 6px;
  padding: 6px;
  selection-background-color: #2F6BFF;
}
QLineEdit:focus, QPlainTextEdit:focus, QListWidget:focus {
  border-color: #2F6BFF;
}
QListWidget::item {
  padding: 3px 2px;
  color: #C9CEDA;
}
QListWidget::item:selected {
  background: #22304B;
}
)QSS";

QFrame* MakeCard(const QString& title, QWidget* content, QWidget* parent = nullptr) {
  auto* card = new QFrame(parent);
  card->setObjectName(QStringLiteral("card"));
  auto* layout = new QVBoxLayout(card);
  layout->setContentsMargins(16, 12, 16, 14);
  layout->setSpacing(6);

  auto* label = new QLabel(title, card);
  label->setObjectName(QStringLiteral("cardTitle"));
  layout->addWidget(label);
  layout->addWidget(content);
  return card;
}

}  // namespace

MainWindow::MainWindow(QWidget* parent) : QMainWindow(parent) {
  setWindowTitle(QStringLiteral("HQDFM"));
  resize(1080, 760);

  embedding_ = new NativeEmbedding(this);
  startedAt_ = QDateTime::currentMSecsSinceEpoch();

  // The token check is asynchronous on purpose: the shell may hand over a token
  // while the pane is on screen, and a ten-second DNS timeout must not freeze the
  // embedded window (or the host, which would see a hung child).
  validator_ = new AuthValidator(this);
  connect(validator_, &AuthValidator::finished, this,
          [this](const AuthValidationResult& result) {
            const QString status =
                result.status == AuthValidationResult::Status::Valid
                    ? QStringLiteral("valid")
                    : result.status == AuthValidationResult::Status::Invalid
                          ? QStringLiteral("invalid")
                          : QStringLiteral("unavailable");
            setTokenStatus(status, result.describe());
            appendEvent(QStringLiteral("Token validation: %1").arg(result.describe()));
            ControlChannel::logDiagnostic(
                QStringLiteral("token validate result=%1").arg(result.describe()));
            updateSessionUi();
            reportSession(QStringLiteral("session-report"));
          });

  // Application-wide so a click on any child widget (not just the window itself)
  // is enough to pull keyboard focus into the embedded Qt UI.
  qApp->installEventFilter(this);

  buildUi();
  applyTheme();

  // A QMainWindow normally lets its layout dictate the window's minimum size,
  // which makes Qt resize the window whenever the content needs more room. While
  // embedded, the workspace host owns the size and Qt must not fight it. The
  // content lives in a scroll area, so the window itself can be as small as the
  // workspace wants without squeezing any widget out of existence.
  if (QLayout* mainLayout = layout()) {
    mainLayout->setSizeConstraint(QLayout::SetNoConstraint);
  }
  setMinimumSize(QSize(320, 240));

  // Opt-in paint marker. A screenshot can only prove that Qt's pixels reached the
  // composited screen if it has something unambiguous to look for: both themes are
  // dark, so "is the workspace light?" would answer the wrong question. Magenta
  // appears nowhere else in this UI.
  if (qEnvironmentVariableIsSet("QT_DEMO_PAINT_MARKER")) {
    paintMarker_ = new QWidget(centralWidget());
    paintMarker_->setObjectName(QStringLiteral("paintMarker"));
    paintMarker_->setStyleSheet(QStringLiteral("background:#FF00FF;"));
    paintMarker_->setGeometry(8, 8, 48, 48);
    paintMarker_->setAttribute(Qt::WA_TransparentForMouseEvents, true);
    paintMarker_->show();
    paintMarker_->raise();
  }

  timer_ = new QTimer(this);
  timer_->setInterval(1000);
  connect(timer_, &QTimer::timeout, this, &MainWindow::tick);
  timer_->start();
  tick();

  // The widget trace needs a completed layout pass, so it runs once the first
  // frame has been shown rather than at the end of buildUi().
  QTimer::singleShot(400, this, [this]() { traceWidgets(); });

  appendEvent(QStringLiteral("Qt application started (standalone mode)"));
  appendEvent(QStringLiteral("PID %1 · HWND %2")
                  .arg(QCoreApplication::applicationPid())
                  .arg(HexHandle(nativeHandle())));
}

MainWindow::~MainWindow() { delete embedding_; }

quintptr MainWindow::nativeHandle() const {
  return embedding_ != nullptr ? embedding_->windowHandle() : 0;
}

bool MainWindow::isEmbedded() const {
  return embedding_ != nullptr && embedding_->isAttached();
}

QString MainWindow::styleSummary() const {
  return embedding_ != nullptr ? embedding_->styleSummary() : QString();
}

QString MainWindow::glSummary() const {
  if (glPreview_ == nullptr) {
    return QStringLiteral("glPreview missing");
  }
  // One line, pipe separated: cheap to log and to parse in the Electron side.
  return QStringLiteral("%1|%2|%3|%4|%5")
      .arg(glPreview_->vendor(), glPreview_->renderer(), glPreview_->version())
      .arg(glPreview_->frames())
      .arg(glPreview_->error());
}

void MainWindow::buildUi() {
  // Everything sits inside a scroll area: the workspace can be smaller than the
  // natural height of this page (or a user can shrink the standalone window), and
  // scrolling is the only sane answer -- squeezing widgets to a few pixels is not.
  auto* root = new QWidget();
  root->setObjectName(QStringLiteral("root"));
  root->setAutoFillBackground(false);

  auto* outer = new QVBoxLayout(root);
  outer->setContentsMargins(24, 20, 24, 20);
  outer->setSpacing(14);

  // ---- header -------------------------------------------------------------
  auto* title = new QLabel(QStringLiteral("Qt Widgets Demo Application"), root);
  title->setObjectName(QStringLiteral("titleLabel"));
  outer->addWidget(title);

  auto* subtitle = new QLabel(
      QStringLiteral("An independent Qt process with its own event loop. It can run "
                     "standalone or be reparented into the Electron workspace via Win32 "
                     "SetParent."),
      root);
  subtitle->setObjectName(QStringLiteral("subtitleLabel"));
  subtitle->setWordWrap(true);
  outer->addWidget(subtitle);

  // ---- DSH session strip ---------------------------------------------------
  // Placed above everything else and kept to one line on purpose: "did the host's
  // token survive validation" and "which Gerber directory am I showing" are the
  // two answers a user must be able to see without scrolling the workspace.
  auto* sessionStrip = new QFrame(root);
  sessionStrip->setObjectName(QStringLiteral("sessionStrip"));
  auto* stripLayout = new QHBoxLayout(sessionStrip);
  stripLayout->setContentsMargins(12, 6, 12, 6);
  stripLayout->setSpacing(12);

  sessionStatusLabel_ = new QLabel(QStringLiteral("token: not-supplied"), sessionStrip);
  sessionStatusLabel_->setObjectName(QStringLiteral("sessionStatus"));
  themeLabel_ = new QLabel(QStringLiteral("theme: not-supplied"), sessionStrip);
  themeLabel_->setObjectName(QStringLiteral("sessionTheme"));
  sessionPathLabel_ = new QLabel(QStringLiteral("gerber: (none)"), sessionStrip);
  sessionPathLabel_->setObjectName(QStringLiteral("sessionPath"));
  sessionPathLabel_->setTextInteractionFlags(Qt::TextSelectableByMouse);
  sessionMetaLabel_ = new QLabel(QStringLiteral("waiting for the host"), sessionStrip);
  sessionMetaLabel_->setObjectName(QStringLiteral("sessionMeta"));

  stripLayout->addWidget(sessionStatusLabel_);
  stripLayout->addWidget(themeLabel_);
  stripLayout->addWidget(sessionPathLabel_, 1);
  stripLayout->addWidget(sessionMetaLabel_);
  outer->addWidget(sessionStrip);

  // ---- top row: clock / counter / embedding -------------------------------
  auto* topRow = new QHBoxLayout();
  topRow->setSpacing(14);

  clockLabel_ = new QLabel(QStringLiteral("--:--:--"), nullptr);
  clockLabel_->setObjectName(QStringLiteral("clockLabel"));
  uptimeLabel_ = new QLabel(QStringLiteral("uptime 0s"), nullptr);
  uptimeLabel_->setObjectName(QStringLiteral("uptimeLabel"));

  auto* clockContent = new QWidget();
  auto* clockLayout = new QVBoxLayout(clockContent);
  clockLayout->setContentsMargins(0, 0, 0, 0);
  clockLayout->setSpacing(2);
  clockLayout->addWidget(clockLabel_);
  clockLayout->addWidget(uptimeLabel_);
  topRow->addWidget(MakeCard(QStringLiteral("LIVE CLOCK"), clockContent), 2);

  counterLabel_ = new QLabel(QStringLiteral("0"), nullptr);
  counterLabel_->setObjectName(QStringLiteral("counterLabel"));
  counterLabel_->setAlignment(Qt::AlignCenter);

  auto* counterButtons = new QWidget();
  auto* counterLayout = new QHBoxLayout(counterButtons);
  counterLayout->setContentsMargins(0, 0, 0, 0);
  auto* minus = new QPushButton(QStringLiteral("−"), counterButtons);
  auto* plus = new QPushButton(QStringLiteral("+"), counterButtons);
  minus->setFixedWidth(44);
  plus->setFixedWidth(44);
  counterLayout->addWidget(minus);
  counterLayout->addWidget(plus);
  connect(minus, &QPushButton::clicked, this, [this]() { bumpCounter(-1); });
  connect(plus, &QPushButton::clicked, this, [this]() { bumpCounter(1); });
  plusButton_ = plus;

  auto* counterContent = new QWidget();
  auto* counterBox = new QVBoxLayout(counterContent);
  counterBox->setContentsMargins(0, 0, 0, 0);
  counterBox->addWidget(counterLabel_);
  counterBox->addWidget(counterButtons);
  topRow->addWidget(MakeCard(QStringLiteral("COUNTER"), counterContent), 2);

  embeddingLabel_ = new QLabel(QStringLiteral("Standalone"), nullptr);
  embeddingLabel_->setObjectName(QStringLiteral("embeddingLabel"));
  embeddingLabel_->setWordWrap(true);
  auto* embeddingHint = new QLabel(
      QStringLiteral("Styles and parent window are managed by NativeEmbedding."), nullptr);
  embeddingHint->setObjectName(QStringLiteral("hintLabel"));
  embeddingHint->setWordWrap(true);

  // ---- native OpenGL, inside the first screen -----------------------------
  // The GL surface has to be *visible at the same time* as the DOM's WebGL canvas,
  // which is what makes this a coexistence demo rather than two screenshots. A card
  // in the top row keeps it on the first screen; a 170 px strip anywhere below the
  // input pushed the input out of view, and pushing the strip lower hid the triangle
  // instead. The label is refreshed once a second with the frame counter.
  //
  // QT_DEMO_NO_GL drops the widget entirely: the two diagnostics below exist to
  // separate "this window flickers because it has a GL surface" from "because it is
  // a foreign-process child", and a switch is cheaper than a rebuild.
  const bool withGl = !qEnvironmentVariableIsSet("QT_DEMO_NO_GL");
  if (withGl) {
    glPreview_ = new GlPreview();
    glLabel_ = new QLabel(QStringLiteral("initialising…"), nullptr);
    glLabel_->setObjectName(QStringLiteral("hintLabel"));
    glLabel_->setWordWrap(true);

    auto* glContent = new QWidget();
    auto* glLayout = new QVBoxLayout(glContent);
    glLayout->setContentsMargins(0, 0, 0, 0);
    glLayout->setSpacing(4);
    glLayout->addWidget(glPreview_);
    glLayout->addWidget(glLabel_);
    topRow->addWidget(MakeCard(QStringLiteral("OPENGL (QT)"), glContent), 4);
  }

  auto* embeddingContent = new QWidget();
  auto* embeddingBox = new QVBoxLayout(embeddingContent);
  embeddingBox->setContentsMargins(0, 0, 0, 0);
  embeddingBox->addWidget(embeddingLabel_);
  embeddingBox->addWidget(embeddingHint);
  topRow->addWidget(MakeCard(QStringLiteral("EMBEDDING STATE"), embeddingContent), 3);

  outer->addLayout(topRow);

  // ---- text input ---------------------------------------------------------
  nameInput_ = new QLineEdit();
  nameInput_->setPlaceholderText(
      QStringLiteral("Type here to prove keyboard input reaches the Qt process…"));
  selectionLabel_ = new QLabel(QStringLiteral("Text length: 0"), nullptr);
  selectionLabel_->setObjectName(QStringLiteral("hintLabel"));
  connect(nameInput_, &QLineEdit::textChanged, this, [this](const QString& text) {
    selectionLabel_->setText(QStringLiteral("Text length: %1").arg(text.size()));
    // Same reason as the counter: proof that keystrokes reach Qt, without a
    // screenshot in the loop.
    ControlChannel::logDiagnostic(
        QStringLiteral("text input length=%1").arg(text.size()));
  });

  auto* inputContent = new QWidget();
  auto* inputLayout = new QVBoxLayout(inputContent);
  inputLayout->setContentsMargins(0, 0, 0, 0);
  inputLayout->addWidget(nameInput_);
  inputLayout->addWidget(selectionLabel_);
  outer->addWidget(MakeCard(QStringLiteral("TEXT INPUT"), inputContent));

  // ---- DSH session detail --------------------------------------------------
  // Everything above the fold is one line; the detail belongs next to the layer
  // list because "which files did you actually accept" is a list, not a sentence.
  outer->addWidget(buildSessionCard());

  // ---- notes + events -----------------------------------------------------
  auto* splitRow = new QHBoxLayout();
  splitRow->setSpacing(14);

  notes_ = new QPlainTextEdit();
  notes_->setPlaceholderText(
      QStringLiteral("A real Qt text editor. Try Ctrl+C / Ctrl+V, Tab navigation and "
                     "the mouse wheel."));
  // A real QMenu, so right-clicking proves that native popup menus still belong to
  // the embedded application (see docs/test-report.md, AC-19).
  notes_->setContextMenuPolicy(Qt::CustomContextMenu);
  connect(notes_, &QWidget::customContextMenuRequested, this, [this](const QPoint& pos) {
    auto* menu = new QMenu(notes_);
    menu->addAction(QStringLiteral("Copy"), notes_, &QPlainTextEdit::copy);
    menu->addAction(QStringLiteral("Paste"), notes_, &QPlainTextEdit::paste);
    menu->addAction(QStringLiteral("Select all"), notes_, &QPlainTextEdit::selectAll);
    menu->setAttribute(Qt::WA_DeleteOnClose);
    appendEvent(QStringLiteral("Context menu opened in the Qt process"));
    menu->popup(notes_->mapToGlobal(pos));
  });
  splitRow->addWidget(MakeCard(QStringLiteral("MULTILINE EDITOR"), notes_), 1);

  eventList_ = new QListWidget();
  splitRow->addWidget(MakeCard(QStringLiteral("DEMO EVENTS"), eventList_), 1);

  outer->addLayout(splitRow, 1);

  // ---- buttons ------------------------------------------------------------
  auto* buttons = new QHBoxLayout();
  buttons->setSpacing(10);

  auto* dialogButton = new QPushButton(QStringLiteral("Open Qt Dialog"));
  connect(dialogButton, &QPushButton::clicked, this, &MainWindow::openDemoDialog);

  detachButton_ = new QPushButton(QStringLiteral("Detach from Electron"));
  detachButton_->setEnabled(false);
  connect(detachButton_, &QPushButton::clicked, this, [this]() {
    appendEvent(QStringLiteral("Detach requested from the Qt UI"));
    emit detachRequested();
  });

  auto* closeButton = new QPushButton(QStringLiteral("Close Application"));
  closeButton->setObjectName(QStringLiteral("dangerButton"));
  connect(closeButton, &QPushButton::clicked, this, [this]() {
    emit shutdownRequested();
    close();
  });

  buttons->addWidget(dialogButton);
  buttons->addWidget(detachButton_);
  buttons->addStretch(1);
  buttons->addWidget(closeButton);
  outer->addLayout(buttons);

  auto* scroll = new QScrollArea(this);
  scroll->setObjectName(QStringLiteral("scrollArea"));
  scroll->setFrameShape(QFrame::NoFrame);
  scroll->setWidgetResizable(true);
  scroll->setHorizontalScrollBarPolicy(Qt::ScrollBarAsNeeded);
  scroll->setWidget(root);
  setCentralWidget(scroll);
  scrollArea_ = scroll;

  // The acceptance script clicks the widgets at the coordinates this trace prints.
  // Those coordinates include the scroll offset, so any scroll moves them: re-trace
  // when the offset changes, or the printed position is a snapshot of a page that
  // has since been scrolled.
  connect(scroll->verticalScrollBar(), &QScrollBar::valueChanged, this,
          [this](int) { traceWidgets(); });

  // The strip starts out saying "no session yet"; nothing else touches it until the
  // host hands one over.
  updateSessionUi();
}

void MainWindow::applyTheme() {
  setStyleSheet(QString::fromUtf8(kTheme));
}

void MainWindow::tick() {
  const QDateTime now = QDateTime::currentDateTime();
  clockLabel_->setText(now.toString(QStringLiteral("HH:mm:ss")));

  const qint64 elapsed = QDateTime::currentMSecsSinceEpoch() - startedAt_;
  const qint64 seconds = elapsed / 1000;
  uptimeLabel_->setText(QStringLiteral("%1 · uptime %2s")
                            .arg(now.toString(QStringLiteral("yyyy-MM-dd")))
                            .arg(seconds));

  if (glLabel_ != nullptr && glPreview_ != nullptr) {
    glLabel_->setText(QStringLiteral("frames %1 · %2")
                          .arg(glPreview_->frames())
                          .arg(glPreview_->description()));
  }
}

void MainWindow::bumpCounter(int delta) {
  counter_ += delta;
  counterLabel_->setText(QString::number(counter_));
  appendEvent(QStringLiteral("Counter → %1").arg(counter_));
  // Logged as well as drawn: a headless check can then prove that a *real* mouse
  // click arrived instead of inferring it from a screenshot.
  ControlChannel::logDiagnostic(
      QStringLiteral("counter %1 (button clicked)").arg(counter_));
}

// ---------------------------------------------------------------------------
// DSH session: token + Gerber directory handed over by the host
// ---------------------------------------------------------------------------

QString MainWindow::statusColour(const QString& status) {
  if (status == QLatin1String("valid")) {
    return QStringLiteral("#3DDC97");
  }
  if (status == QLatin1String("invalid")) {
    return QStringLiteral("#FF8A8A");
  }
  if (status == QLatin1String("unavailable")) {
    return QStringLiteral("#F0B429");
  }
  if (status == QLatin1String("checking")) {
    return QStringLiteral("#7FB2FF");
  }
  return QStringLiteral("#8A90A0");
}

QString MainWindow::elideMiddle(const QString& text, int limit) {
  if (limit <= 1 || text.size() <= limit) {
    return text;
  }
  const int head = (limit - 1) * 2 / 3;
  const int tail = limit - 1 - head;
  return text.left(head) + QStringLiteral("…") + text.right(tail);
}

QWidget* MainWindow::buildSessionCard() {
  auto* content = new QWidget();
  auto* layout = new QVBoxLayout(content);
  layout->setContentsMargins(0, 0, 0, 0);
  layout->setSpacing(6);

  // Row 1: token verdict + who the token belongs to + a re-check button. The token
  // itself is deliberately absent -- the spec forbids exposing it to ordinary UI.
  auto* tokenRow = new QHBoxLayout();
  tokenRow->setSpacing(8);
  sessionTokenLabel_ = new QLabel(QStringLiteral("not-supplied"), nullptr);
  sessionTokenLabel_->setObjectName(QStringLiteral("embeddingLabel"));
  sessionTokenDetailLabel_ = new QLabel(QStringLiteral("no token supplied by the host"), nullptr);
  sessionTokenDetailLabel_->setObjectName(QStringLiteral("hintLabel"));
  sessionTokenDetailLabel_->setWordWrap(true);
  sessionTokenDetailLabel_->setTextInteractionFlags(Qt::TextSelectableByMouse);
  sessionUserLabel_ = new QLabel(QStringLiteral("user —"), nullptr);
  sessionUserLabel_->setObjectName(QStringLiteral("hintLabel"));
  sessionThemeLabel_ = new QLabel(QStringLiteral("theme —"), nullptr);
  sessionThemeLabel_->setObjectName(QStringLiteral("hintLabel"));
  revalidateButton_ = new QPushButton(QStringLiteral("Re-check"), nullptr);
  revalidateButton_->setEnabled(false);
  connect(revalidateButton_, &QPushButton::clicked, this,
          [this]() { startTokenValidation(QStringLiteral("ui")); });

  tokenRow->addWidget(sessionTokenLabel_);
  tokenRow->addWidget(sessionUserLabel_);
  tokenRow->addWidget(sessionThemeLabel_);
  tokenRow->addWidget(sessionTokenDetailLabel_, 1);
  tokenRow->addWidget(revalidateButton_);
  layout->addLayout(tokenRow);

  // Row 2: the directory as received, verbatim, plus what it resolves to.
  sessionGerberLabel_ = new QLabel(QStringLiteral("(none)"), nullptr);
  sessionGerberLabel_->setObjectName(QStringLiteral("sessionPath"));
  sessionGerberLabel_->setWordWrap(true);
  sessionGerberLabel_->setTextInteractionFlags(Qt::TextSelectableByMouse);
  sessionGerberMeta_ = new QLabel(QStringLiteral("waiting for the host"), nullptr);
  sessionGerberMeta_->setObjectName(QStringLiteral("hintLabel"));
  sessionGerberMeta_->setWordWrap(true);
  layout->addWidget(sessionGerberLabel_);
  layout->addWidget(sessionGerberMeta_);

  // Row 3: the layers that were accepted. A list, because "did it load *this*
  // directory and not the previous one" is answered by the file names.
  layerList_ = new QListWidget();
  layerList_->setMaximumHeight(96);
  layerList_->setSelectionMode(QAbstractItemView::NoSelection);
  layerList_->setFocusPolicy(Qt::NoFocus);
  layout->addWidget(layerList_);

  return MakeCard(QStringLiteral("DSH SESSION"), content);
}

void MainWindow::setHostTheme(const QString& theme) {
  const QString normalised = theme.trimmed().toLower();
  if (normalised.isEmpty()) {
    hostTheme_ = QStringLiteral("not-supplied");
  } else if (normalised == QLatin1String("light") || normalised == QLatin1String("dark")) {
    hostTheme_ = normalised;
  } else {
    hostTheme_ = QStringLiteral("unknown");
  }
  ControlChannel::logDiagnostic(
      QStringLiteral("host theme: received '%1' -> %2").arg(theme, hostTheme_));
  appendEvent(QStringLiteral("Host theme preference: %1").arg(hostTheme_));
  updateSessionUi();
}

void MainWindow::applyLaunchSession(const QString& token, const QString& userId,
                                    const QString& gerberPath) {
  sessionUserId_ = userId.trimmed();
  tokenProvided_ = !token.trimmed().isEmpty();
  sessionToken_ = token.trimmed();
  tokenSource_ = tokenProvided_ ? QStringLiteral("launch") : QStringLiteral("none");
  if (tokenProvided_) {
    setTokenStatus(QStringLiteral("checking"), QStringLiteral("validating against eda.cn…"));
  } else {
    setTokenStatus(QStringLiteral("not-supplied"),
                   QStringLiteral("no token supplied by the host"));
  }

  if (!gerberPath.trimmed().isEmpty()) {
    gerber_ = catalogGerberPath(gerberPath);
    gerberSource_ = QStringLiteral("launch");
    appendEvent(gerber_.ok()
                    ? QStringLiteral("Gerber: %1 (%2)").arg(gerber_.summary(),
                                                            QDir::toNativeSeparators(gerber_.absolutePath))
                    : QStringLiteral("Gerber rejected (%1): %2")
                          .arg(gerber_.errorCode, gerberPath));
    ControlChannel::logDiagnostic(QStringLiteral("session launch %1").arg(gerber_.describe()));
  } else {
    gerber_ = GerberCatalog();
    gerberSource_ = QStringLiteral("none");
  }

  updateSessionUi();
  reportSession(QStringLiteral("session-report"));
  if (tokenProvided_) {
    startTokenValidation(QStringLiteral("launch"));
  }
}

bool MainWindow::openGerberPath(const QString& path, QString* error) {
  const GerberCatalog candidate = catalogGerberPath(path);
  ControlChannel::logDiagnostic(
      QStringLiteral("open-gerber %1").arg(candidate.describe()));

  QJsonObject payload = sessionJson(QStringLiteral("gerber-opened"));
  payload.insert(QStringLiteral("ok"), candidate.ok());
  payload.insert(QStringLiteral("requestedPath"), path);

  if (!candidate.ok()) {
    // The previous set stays on screen: a mistyped path must not empty the
    // workspace, and the host must still be told what it asked for and why the
    // request was refused.
    if (error != nullptr) {
      *error = candidate.errorMessage;
    }
    payload.insert(QStringLiteral("error"), candidate.errorCode);
    payload.insert(QStringLiteral("errorMessage"), candidate.errorMessage);
    payload.insert(QStringLiteral("keptPath"), gerber_.requestedPath);
    appendEvent(QStringLiteral("Gerber switch rejected (%1): %2")
                    .arg(candidate.errorCode, path));
    emit sessionReported(payload);
    return false;
  }

  gerber_ = candidate;
  gerberSource_ = QStringLiteral("runtime");
  payload = sessionJson(QStringLiteral("gerber-opened"));
  payload.insert(QStringLiteral("ok"), true);
  payload.insert(QStringLiteral("requestedPath"), path);
  appendEvent(QStringLiteral("Gerber switched: %1 (%2)")
                  .arg(gerber_.summary(),
                       QDir::toNativeSeparators(gerber_.absolutePath)));
  updateSessionUi();
  emit sessionReported(payload);
  return true;
}

void MainWindow::setTokenStatus(const QString& status, const QString& detail) {
  tokenStatus_ = status;
  tokenDetail_ = detail;
}

void MainWindow::startTokenValidation(const QString& origin) {
  if (sessionToken_.isEmpty()) {
    setTokenStatus(QStringLiteral("not-supplied"),
                   QStringLiteral("no token supplied by the host"));
    updateSessionUi();
    return;
  }
  if (validator_->busy()) {
    return;
  }
  // The token's length is the only thing that may be logged; the value itself is
  // never written anywhere.
  ControlChannel::logDiagnostic(
      QStringLiteral("token validate start origin=%1 length=%2")
          .arg(origin)
          .arg(sessionToken_.size()));
  tokenSource_ = origin;
  setTokenStatus(QStringLiteral("checking"), QStringLiteral("validating…"));
  updateSessionUi();
  revalidateButton_->setEnabled(false);
  validator_->validate(sessionToken_);
}

void MainWindow::updateSessionUi() {
  if (sessionStatusLabel_ == nullptr) {
    return;
  }
  const QString colour = statusColour(tokenStatus_);

  sessionStatusLabel_->setText(QStringLiteral("token: %1").arg(tokenStatus_));
  sessionStatusLabel_->setStyleSheet(QStringLiteral("color:%1;").arg(colour));
  if (themeLabel_ != nullptr) {
    themeLabel_->setText(QStringLiteral("theme: %1").arg(hostTheme_));
  }

  const QString path = gerber_.requestedPath;
  sessionPathLabel_->setText(
      path.isEmpty() ? QStringLiteral("gerber: (none)")
                     : QStringLiteral("gerber: %1").arg(elideMiddle(path, 72)));
  sessionPathLabel_->setToolTip(path);

  if (path.isEmpty()) {
    sessionMetaLabel_->setText(QStringLiteral("no Gerber directory supplied"));
  } else if (gerber_.ok()) {
    sessionMetaLabel_->setText(
        QStringLiteral("%1 · %2").arg(gerber_.summary(), gerberSource_));
  } else {
    sessionMetaLabel_->setText(QStringLiteral("rejected: %1").arg(gerber_.errorCode));
  }

  if (sessionTokenLabel_ != nullptr) {
    sessionTokenLabel_->setText(tokenStatus_);
    sessionTokenLabel_->setStyleSheet(QStringLiteral("color:%1;").arg(colour));
    sessionUserLabel_->setText(
        sessionUserId_.isEmpty() ? QStringLiteral("user —")
                                 : QStringLiteral("user %1").arg(sessionUserId_));
    sessionThemeLabel_->setText(QStringLiteral("theme %1").arg(hostTheme_));
    sessionTokenDetailLabel_->setText(
        QStringLiteral("%1 · source %2").arg(tokenDetail_, tokenSource_));
    revalidateButton_->setEnabled(!sessionToken_.isEmpty() && !validator_->busy());

    sessionGerberLabel_->setText(path.isEmpty() ? QStringLiteral("(none)")
                                                : QDir::toNativeSeparators(gerber_.absolutePath));
    if (path.isEmpty()) {
      sessionGerberMeta_->setText(QStringLiteral("waiting for the host to send one"));
    } else if (gerber_.ok()) {
      sessionGerberMeta_->setText(QStringLiteral("%1 · %2 files · %3 · source %4")
                                      .arg(gerber_.summary())
                                      .arg(gerber_.fileCount)
                                      .arg(formatByteCount(gerber_.totalBytes), gerberSource_));
    } else {
      sessionGerberMeta_->setText(QStringLiteral("rejected (%1): %2")
                                      .arg(gerber_.errorCode, gerber_.errorMessage));
    }

    layerList_->clear();
    for (const GerberLayer& layer : gerber_.layers) {
      layerList_->addItem(QStringLiteral("%1  ·  %2  ·  %3")
                              .arg(layer.layer, layer.fileName,
                                   formatByteCount(layer.bytes)));
    }
  }

  // Proof for a headless check that the *widgets* were updated, not only the event:
  // this line is written by the same function that sets the labels.
  ControlChannel::logDiagnostic(
      QStringLiteral("ui session strip token=%1 gerber=%2 layers=%3 source=%4 theme=%5")
          .arg(tokenStatus_, path.isEmpty() ? QStringLiteral("<none>") : path)
          .arg(gerber_.ok() ? gerber_.layers.size() : 0)
          .arg(gerberSource_, hostTheme_));
}

QJsonObject MainWindow::sessionJson(const QString& type) const {
  QJsonObject payload;
  payload.insert(QStringLiteral("type"), type);
  payload.insert(QStringLiteral("tokenProvided"), tokenProvided_);
  payload.insert(QStringLiteral("tokenStatus"), tokenStatus_);
  payload.insert(QStringLiteral("tokenDetail"), tokenDetail_);
  payload.insert(QStringLiteral("tokenSource"), tokenSource_);
  payload.insert(QStringLiteral("userId"), sessionUserId_);
  payload.insert(QStringLiteral("theme"), hostTheme_);
  payload.insert(QStringLiteral("gerberPath"), gerber_.requestedPath);
  payload.insert(QStringLiteral("gerberSource"), gerberSource_);
  payload.insert(QStringLiteral("gerberOk"), gerber_.ok());
  payload.insert(QStringLiteral("layerCount"), gerber_.layers.size());
  payload.insert(QStringLiteral("fileCount"), gerber_.fileCount);
  payload.insert(QStringLiteral("otherFileCount"), gerber_.otherFileCount);
  payload.insert(QStringLiteral("totalBytes"), static_cast<double>(gerber_.totalBytes));
  payload.insert(QStringLiteral("error"), gerber_.errorCode);
  payload.insert(QStringLiteral("errorMessage"), gerber_.errorMessage);

  QJsonArray layers;
  for (const GerberLayer& layer : gerber_.layers) {
    QJsonObject entry;
    entry.insert(QStringLiteral("file"), layer.fileName);
    entry.insert(QStringLiteral("layer"), layer.layer);
    entry.insert(QStringLiteral("kind"), layer.kind);
    entry.insert(QStringLiteral("bytes"), static_cast<double>(layer.bytes));
    layers.append(entry);
  }
  payload.insert(QStringLiteral("layers"), layers);
  return payload;
}

void MainWindow::reportSession(const QString& type) {
  const QJsonObject payload = sessionJson(type);
  ControlChannel::logDiagnostic(
      QStringLiteral("session report %1 token=%2 gerber=%3 layers=%4")
          .arg(type, tokenStatus_,
               gerber_.requestedPath.isEmpty() ? QStringLiteral("<none>")
                                               : gerber_.requestedPath)
          .arg(gerber_.ok() ? gerber_.layers.size() : 0));
  emit sessionReported(payload);
}

namespace {

// One description of the dialog, so the interactive button and the harness probe
// can never drift apart.
QDialog* BuildDemoDialog(QWidget* parent) {
  auto* dialog = new QDialog(parent);
  dialog->setWindowTitle(QStringLiteral("Qt Modal Dialog"));
  dialog->setModal(true);
  dialog->resize(420, 200);

  auto* layout = new QVBoxLayout(dialog);
  auto* label = new QLabel(
      QStringLiteral("This is a Qt-owned modal dialog.\n\n"
                     "It is a separate top-level window even while the main window is "
                     "embedded, because Windows modal dialogs must stay top-level to own "
                     "their parent correctly."),
      dialog);
  label->setWordWrap(true);
  layout->addWidget(label);

  auto* box = new QDialogButtonBox(QDialogButtonBox::Ok, dialog);
  QObject::connect(box, &QDialogButtonBox::accepted, dialog, &QDialog::accept);
  layout->addWidget(box);
  return dialog;
}

}  // namespace

void MainWindow::openDemoDialog() {
  QDialog* dialog = BuildDemoDialog(this);

  const QRect geometry = dialog->geometry();
  appendEvent(QStringLiteral("Modal dialog opened (%1×%2)")
                  .arg(geometry.width())
                  .arg(geometry.height()));
  ControlChannel::logDiagnostic(
      QStringLiteral("dialog opened embedded=%1 owner=%2")
          .arg(isEmbedded() ? QStringLiteral("yes") : QStringLiteral("no"),
               HexHandle(nativeHandle())));

  dialog->exec();
  appendEvent(QStringLiteral("Modal dialog closed"));
  delete dialog;
}

// AC-19 probe. The interactive path above blocks in exec(), which would freeze the
// control channel; the harness needs to inspect the native dialog window and then
// close it, so this variant shows the same dialog without blocking.
quintptr MainWindow::openDemoDialogProbe() {
  if (probeDialog_ == nullptr) {
    probeDialog_ = BuildDemoDialog(this);
    probeDialog_->setWindowModality(Qt::WindowModal);
    connect(probeDialog_, &QDialog::finished, this, [this]() {
      appendEvent(QStringLiteral("Probe dialog finished"));
    });
  }
  probeDialog_->show();
  probeDialog_->raise();
  appendEvent(QStringLiteral("Probe dialog opened (non-blocking)"));
  return static_cast<quintptr>(probeDialog_->winId());
}

bool MainWindow::closeDemoDialogProbe() {
  // Take ownership of the pointer first: close() emits finished() synchronously,
  // so anything that reads probeDialog_ afterwards must not assume it is still set.
  QDialog* dialog = probeDialog_;
  if (dialog == nullptr) {
    return false;
  }
  probeDialog_ = nullptr;
  dialog->close();
  dialog->deleteLater();
  return true;
}

// Opt-in geometry trace (QT_DEMO_TRACE_GEOMETRY=1). Every move/resize is logged
// with both Qt's idea of the geometry and the real native rectangle, which is the
// only way to tell "Qt moved the window" apart from "the host moved the window".
void MainWindow::traceGeometry(const char* what) {
  if (!qEnvironmentVariableIsSet("QT_DEMO_TRACE_GEOMETRY")) {
    return;
  }
  const HWND hwnd = reinterpret_cast<HWND>(nativeHandle());
  RECT rect = {};
  if (hwnd != nullptr) {
    ::GetWindowRect(hwnd, &rect);
  }
  const QRect geometry = this->geometry();
  ControlChannel::logDiagnostic(
      QStringLiteral("geometry %1 geom=%2,%3 %4x%5 rect=%6,%7 %8x%9 parent=%10")
          .arg(QLatin1String(what))
          .arg(geometry.x())
          .arg(geometry.y())
          .arg(geometry.width())
          .arg(geometry.height())
          .arg(rect.left)
          .arg(rect.top)
          .arg(rect.right - rect.left)
          .arg(rect.bottom - rect.top)
          .arg(HexHandle(static_cast<quintptr>(
              reinterpret_cast<qintptr>(::GetParent(hwnd))))));
}

// Opt-in widget trace (QT_DEMO_TRACE_WIDGETS=1). Prints the screen rectangle of
// the widgets a human is expected to click, so an automated input test can aim at
// the real control instead of guessing coordinates from a screenshot.
//
// The origin comes from Win32 ClientToScreen, not from Qt, because Qt reports
// global coordinates in device-independent pixels while the mouse lives in physical
// pixels. Mixing the two produces a click that lands tens of pixels off at 125%
// scaling - which is exactly the bug this trace was added to find.
void MainWindow::traceWidgets() {
  if (!qEnvironmentVariableIsSet("QT_DEMO_TRACE_WIDGETS")) {
    return;
  }
  const HWND hwnd =
      reinterpret_cast<HWND>(static_cast<qintptr>(nativeHandle()));
  if (hwnd == nullptr) {
    return;
  }
  POINT clientOrigin{0, 0};
  if (::ClientToScreen(hwnd, &clientOrigin) == FALSE) {
    return;
  }
  const qreal dpr = devicePixelRatioF();
  const auto report = [this, hwnd, clientOrigin, dpr](const char* name,
                                                      QWidget* widget) {
    if (widget == nullptr) {
      return;
    }
    // Widget-local (0,0) expressed in the window's client area, then scaled to
    // physical pixels and offset by the client area's real screen position.
    const QPoint local = widget->mapTo(this, QPoint(0, 0));
    RECT client{0, 0, 0, 0};
    ::GetClientRect(hwnd, &client);
    ControlChannel::logDiagnostic(
        QStringLiteral(
            "widget %1 local=%2,%3 size=%4x%5 physical=%6,%7 sizePhysical=%8x%9 "
            "client=%10x%11 dpr=%12")
            .arg(QLatin1String(name))
            .arg(local.x())
            .arg(local.y())
            .arg(widget->width())
            .arg(widget->height())
            .arg(clientOrigin.x + qRound(local.x() * dpr))
            .arg(clientOrigin.y + qRound(local.y() * dpr))
            .arg(qRound(widget->width() * dpr))
            .arg(qRound(widget->height() * dpr))
            .arg(client.right - client.left)
            .arg(client.bottom - client.top)
            .arg(dpr));
  };
  report("window", this);
  report("nameInput", nameInput_);
  report("plusButton", plusButton_);
  report("notes", notes_);
  report("eventList", eventList_);
  // The offset is part of the record: two traces that differ only here describe two
  // different screen positions for the same widget.
  if (scrollArea_ != nullptr) {
    ControlChannel::logDiagnostic(
        QStringLiteral("widget scroll offset=%1 content=%2 viewport=%3")
            .arg(scrollArea_->verticalScrollBar()->value())
            .arg(scrollArea_->widget() != nullptr ? scrollArea_->widget()->height() : 0)
            .arg(scrollArea_->viewport()->height()));
  }
}

// Clicking into the embedded UI must hand it the keyboard too. Windows delivers the
// mouse press to the Qt child regardless of focus, but never moves focus across a
// process boundary on its own -- so without this, clicks work and typing does not.
//
// The focus also has to be re-taken shortly after the click: activating the shell
// window makes Chromium set focus on its own web-content window, which sits in the
// host's input queue and wins the race against the SetFocus below.
bool MainWindow::eventFilter(QObject* watched, QEvent* event) {
  const bool pressed = event->type() == QEvent::MouseButtonPress ||
                       event->type() == QEvent::MouseButtonDblClick;
  if (pressed && isEmbedded()) {
    takeKeyboardFocus(QStringLiteral("press:%1").arg(watched->metaObject()->className()));
    // Chromium reclaims focus when the shell is activated, and that was the reason
    // for retrying: the SetFocus below can lose the race against it. It is only a
    // race, though. Once the pane holds focus, re-acquiring it is a pair of
    // AttachThreadInput/SetFocus calls that change nothing -- measured: the window
    // logs no WM_SETFOCUS/WM_KILLFOCUS at all across a burst of clicks, so focus is
    // never actually lost. Retry only while focus is somewhere else.
    for (const int delayMs : {60, 200}) {
      QTimer::singleShot(delayMs, this, [this, delayMs]() {
        if (isEmbedded() && !embedding_->hasKeyboardFocus()) {
          takeKeyboardFocus(QStringLiteral("retry+%1").arg(delayMs));
        }
      });
    }
  }
  // Focus moves between widgets inside the pane (the text input takes it on a
  // click, the counter button on another) and each move repaints that widget. On
  // an own-DC window a widget repaint is not free: it swaps the surface. Tracing
  // both halves is what separates "focus churn caused this" from "the compositor
  // did".
  if (qEnvironmentVariableIsSet("QT_DEMO_TRACE_INPUT") &&
      (event->type() == QEvent::FocusIn || event->type() == QEvent::FocusOut ||
       event->type() == QEvent::Paint)) {
    const QString name = watched->objectName();
    if (!name.isEmpty()) {
      ControlChannel::logDiagnostic(
          QStringLiteral("%1 %2 at=%3")
              .arg(event->type() == QEvent::FocusIn     ? QStringLiteral("widget-focus-in")
                   : event->type() == QEvent::FocusOut  ? QStringLiteral("widget-focus-out")
                                                        : QStringLiteral("widget-paint"))
              .arg(name)
              .arg(QDateTime::currentMSecsSinceEpoch()));
    }
  }
  return QMainWindow::eventFilter(watched, event);
}

void MainWindow::takeKeyboardFocus(const QString& reason) {
  QString detail;
  const bool ok = embedding_->ensureKeyboardFocus(&detail);
  if (qEnvironmentVariableIsSet("QT_DEMO_TRACE_INPUT")) {
    ControlChannel::logDiagnostic(
        QStringLiteral("focus acquire %1 ok=%2 %3 at=%4")
            .arg(reason)
            .arg(ok ? 1 : 0)
            .arg(detail)
            .arg(QDateTime::currentMSecsSinceEpoch()));
  }
}

void MainWindow::moveEvent(QMoveEvent* event) {  QMainWindow::moveEvent(event);
  traceGeometry("move");
}
void MainWindow::resizeEvent(QResizeEvent* event) {
  QMainWindow::resizeEvent(event);
  traceGeometry("resize");
  // The window is reparented into a foreign process, where every geometry change
  // also recreates the surface behind it. Qt then keeps its backing store but the
  // new surface starts blank, so anything that does not receive a fresh paint
  // request stays invisible. Marking the whole tree dirty keeps the embedded view
  // complete across resizes; the first pass can still run before Windows has
  // committed the resized surface, so it is repeated once the dust settles.
  if (!isEmbedded()) {
    return;
  }
  repaintAll();
  // 500 ms and 1 s are not padding: the first passes can run before Windows has
  // committed the resized surface, and only the widget that updates on its own (the
  // clock) comes back. The later passes catch the surface once it exists, which is
  // what turns a half-drawn workspace into a complete one a moment after attach.
  for (const int delayMs : {0, 60, 200, 500, 1000}) {
    QTimer::singleShot(delayMs, this, [this]() {
      if (isEmbedded()) {
        repaintAll();
      }
    });
  }
  // The host resizes us after the initial trace (the toolbar strip grows), so the
  // printed coordinates would otherwise describe a geometry that no longer exists.
  QTimer::singleShot(250, this, [this]() { traceWidgets(); });
}

void MainWindow::repaintAll() {
  const QList<QWidget*> widgets = findChildren<QWidget*>();
  for (QWidget* widget : widgets) {
    widget->update();
  }
  update();
}

void MainWindow::handleExposed(const QString& reason) {
  if (!isEmbedded()) {
    return;
  }
  appendEvent(QStringLiteral("expose (%1)").arg(reason));
  // One full repaint is normally enough; the second sweep covers the case where
  // the first lands before DWM has finished restoring the window's surface.
  embedding_->forceFullRepaint();
  QTimer::singleShot(120, this, [this]() {
    if (isEmbedded()) {
      repaintAll();
      if (embedding_ != nullptr) {
        embedding_->forceFullRepaint();
      }
    }
  });
}

void MainWindow::paintEvent(QPaintEvent* event) {
  QMainWindow::paintEvent(event);
  if (qEnvironmentVariableIsSet("QT_DEMO_TRACE_GEOMETRY")) {
    const QRect rect = event->rect();
    const QRect region = event->region().boundingRect();
    // Wall-clock stamp: correlating a paint with something observed outside the
    // process (a captured frame, a flash) needs milliseconds, not seconds.
    ControlChannel::logDiagnostic(
        QStringLiteral("paint rect=%1,%2 %3x%4 region=%5,%6 %7x%8 at=%9")
            .arg(rect.x())
            .arg(rect.y())
            .arg(rect.width())
            .arg(rect.height())
            .arg(region.x())
            .arg(region.y())
            .arg(region.width())
            .arg(region.height())
            .arg(QDateTime::currentMSecsSinceEpoch()));
  }
}

void MainWindow::appendEvent(const QString& message) {
  if (eventList_ == nullptr) {
    return;
  }
  ++eventCount_;
  const QString stamp = QDateTime::currentDateTime().toString(QStringLiteral("HH:mm:ss"));
  eventList_->insertItem(0, QStringLiteral("%1  %2  %3").arg(stamp).arg(eventCount_, 3, 10, QLatin1Char('0')).arg(message));
  while (eventList_->count() > 200) {
    delete eventList_->takeItem(eventList_->count() - 1);
  }
}

bool MainWindow::attachToHost(const QString& hostHwnd, QString* error) {
  bool ok = false;
  const quintptr host = hostHwnd.toULongLong(&ok, 16);
  if (!ok || host == 0) {
    if (error != nullptr) {
      *error = QStringLiteral("invalid host HWND '%1'").arg(hostHwnd);
    }
    return false;
  }

  if (!embedding_->attach(host, error)) {
    return false;
  }

  updateEmbeddingStatus();
  appendEvent(QStringLiteral("Attached to host %1").arg(HexHandle(host)));
  // Coordinates only mean something once the window is a child of the host, so
  // the trace is emitted again here with the post-reparenting origin.
  traceWidgets();
  return true;
}

bool MainWindow::detachFromHost(QString* error) {
  if (!embedding_->isAttached()) {
    return true;
  }
  if (!embedding_->detach(error)) {
    return false;
  }
  updateEmbeddingStatus();
  appendEvent(QStringLiteral("Detached; running as a standalone window again"));
  return true;
}

void MainWindow::updateEmbeddingStatus() {
  if (embedding_ == nullptr) {
    return;
  }
  const bool attached = embedding_->isAttached();
  if (attached) {
    embeddingLabel_->setText(QStringLiteral("Embedded · host %1")
                                 .arg(HexHandle(embedding_->hostHandle())));
    setWindowTitle(QStringLiteral("HQDFM — Embedded"));
  } else {
    embeddingLabel_->setText(QStringLiteral("Standalone top-level window"));
    setWindowTitle(QStringLiteral("HQDFM"));
  }
  if (detachButton_ != nullptr) {
    detachButton_->setEnabled(attached);
  }
}

void MainWindow::closeEvent(QCloseEvent* event) {
  ControlChannel::logDiagnostic(QStringLiteral("close event received"));
  emit shutdownRequested();
  event->accept();
}

#if QT_VERSION >= QT_VERSION_CHECK(6, 0, 0)
bool MainWindow::nativeEvent(const QByteArray& eventType, void* message,
                             qintptr* result) {
#else
bool MainWindow::nativeEvent(const QByteArray& eventType, void* message,
                             long* result) {
#endif
  // Qt must not quietly turn the embedded window back into a top-level window:
  // while we are attached, force WS_CHILD and forbid WS_POPUP on any style change
  // Qt proposes.
  if (eventType == "windows_generic_MSG" && embedding_ != nullptr &&
      embedding_->isAttached()) {
    auto* msg = static_cast<MSG*>(message);
    if (msg != nullptr && msg->message == WM_STYLECHANGING) {
      auto* style = reinterpret_cast<STYLESTRUCT*>(msg->lParam);
      if (style != nullptr && style->styleNew != 0) {
        style->styleNew |= WS_CHILD;
        style->styleNew &= ~static_cast<LONG>(WS_POPUP);
      }
    }
    // Messages that decide whether typing can ever work. Without this trace there
    // is no way to tell "the keystroke never arrived" from "Qt dropped it because
    // it does not consider itself the active window".
    if (msg != nullptr && qEnvironmentVariableIsSet("QT_DEMO_TRACE_INPUT")) {
      switch (msg->message) {
        // WM_ERASEBKGND is the one message that can put a blank frame on screen
        // before the widgets are drawn: Qt answers it by filling the exposed
        // rectangle with the window brush. In a backing-store window that fill
        // lands in the store and is never seen; this window is own-DC, so it goes
        // straight to the surface. Logging the rectangle says whether a repaint
        // erases the whole client area or only the part that is about to be drawn.
        case WM_ERASEBKGND: {
          RECT box{};
          const HDC dc = reinterpret_cast<HDC>(msg->wParam);
          QString rect = QStringLiteral("?");
          if (dc != nullptr && GetClipBox(dc, &box) != ERROR) {
            rect = QStringLiteral("%1,%2 %3x%4")
                       .arg(box.left)
                       .arg(box.top)
                       .arg(box.right - box.left)
                       .arg(box.bottom - box.top);
          }
          ControlChannel::logDiagnostic(
              QStringLiteral("win32 msg=WM_ERASEBKGND rect=%1 at=%2")
                  .arg(rect)
                  .arg(QDateTime::currentMSecsSinceEpoch()));
          break;
        }
        case WM_SETFOCUS:
        case WM_KILLFOCUS:
        case WM_ACTIVATE:
        case WM_KEYDOWN:
        case WM_CHAR:
          ControlChannel::logDiagnostic(
              QStringLiteral("win32 msg=%1 wParam=%2 at=%3")
                  .arg(msg->message == WM_SETFOCUS ? "WM_SETFOCUS"
                       : msg->message == WM_KILLFOCUS ? "WM_KILLFOCUS"
                       : msg->message == WM_ACTIVATE ? "WM_ACTIVATE"
                       : msg->message == WM_KEYDOWN ? "WM_KEYDOWN"
                                                     : "WM_CHAR")
                  .arg(static_cast<qulonglong>(msg->wParam))
                  .arg(QDateTime::currentMSecsSinceEpoch()));
          break;
        default:
          break;
      }
    }
  }
  return QMainWindow::nativeEvent(eventType, message, result);
}
