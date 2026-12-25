// main.cpp -- entry point of the Qt demo application.
//
// The process is a completely normal Qt application. It knows nothing about
// Electron: the only coupling is the optional JSON-lines control channel over
// stdin/stdout and the ability to reparent its own top-level window.

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif

#include <windows.h>
#include <shellapi.h>

#include <QApplication>
#include <QJsonObject>
#include <QJsonValue>
#include <QKeyEvent>
#include <QMouseEvent>
#include <QString>
#include <QStringList>
#include <QTimer>

#include "control-channel.h"
#include "main-window.h"

#include <string>

namespace {

QString HexHandle(quintptr value) {
  return QStringLiteral("0x%1").arg(static_cast<qulonglong>(value), 8, 16,
                                    QLatin1Char('0'));
}

// Everything the host may hand over at launch (docs/HQDFM-LITE.md §3.2):
//
//   --dsh-token <token>       DSH 当前华秋账号 token（不进日志）
//   --dsh-user-id <id>        identity cross-check
//   --gerber-path <path>      Gerber 文件或目录，可缺省
//   --theme <light|dark>      宿主主题偏好，可缺省；本 demo 只在 GUI 上显示收到的值
//   --parent-hwnd <hwnd>      start already embedded
//
// The real Windows command line is parsed as UTF-16 through CommandLineToArgvW.
// argv from main() is ANSI: a Chinese path would be decoded through the process
// code page, which is exactly the "paths with spaces and Chinese characters" case
// the spec calls out.
struct LaunchOptions {
  QString parentHwnd;
  QString token;
  QString userId;
  QString gerberPath;
  QString theme;
};

QStringList CommandLineArguments() {
  int count = 0;
  LPWSTR* argv = ::CommandLineToArgvW(::GetCommandLineW(), &count);
  QStringList arguments;
  if (argv == nullptr) {
    return arguments;
  }
  arguments.reserve(count);
  for (int index = 0; index < count; ++index) {
    arguments.append(QString::fromWCharArray(argv[index]));
  }
  ::LocalFree(argv);
  return arguments;
}

// Accepts both `--flag value` and `--flag=value`, so a host that builds one long
// argument string and one that passes an array both work.
QString ValueOf(const QStringList& arguments, const QString& flag) {
  const QString prefix = flag + QLatin1Char('=');
  for (int index = 1; index < arguments.size(); ++index) {
    if (arguments.at(index) == flag && index + 1 < arguments.size()) {
      return arguments.at(index + 1);
    }
    if (arguments.at(index).startsWith(prefix)) {
      return arguments.at(index).mid(prefix.size());
    }
  }
  return QString();
}

LaunchOptions ParseLaunchOptions() {
  const QStringList arguments = CommandLineArguments();
  LaunchOptions options;
  options.parentHwnd = ValueOf(arguments, QStringLiteral("--parent-hwnd"));
  options.token = ValueOf(arguments, QStringLiteral("--dsh-token"));
  options.userId = ValueOf(arguments, QStringLiteral("--dsh-user-id"));
  options.gerberPath = ValueOf(arguments, QStringLiteral("--gerber-path"));
  options.theme = ValueOf(arguments, QStringLiteral("--theme"));
  return options;
}

QString DescribeProcessAwareness() {
  const DPI_AWARENESS_CONTEXT context = ::GetThreadDpiAwarenessContext();
  if (context == nullptr) {
    return QStringLiteral("unknown");
  }
  const DPI_AWARENESS awareness = ::GetAwarenessFromDpiAwarenessContext(context);
  switch (awareness) {
    case DPI_AWARENESS_UNAWARE:
      return QStringLiteral("unaware");
    case DPI_AWARENESS_SYSTEM_AWARE:
      return QStringLiteral("system-aware");
    case DPI_AWARENESS_PER_MONITOR_AWARE:
      if (::AreDpiAwarenessContextsEqual(context, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2)) {
        return QStringLiteral("per-monitor-v2");
      }
      return QStringLiteral("per-monitor-aware");
    default:
      return QStringLiteral("unknown");
  }
}

// DPI awareness is fixed before the first HWND exists. PerMonitorV2 is what
// Chromium/Electron uses, so the parent and the embedded child share the same
// coordinate space; a mismatch is reported instead of being silently accepted.
void ConfigureDpiAwareness() {
  ::SetLastError(ERROR_SUCCESS);
  if (::SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2)) {
    return;
  }
  const DWORD code = ::GetLastError();
  ControlChannel::logDiagnostic(
      QStringLiteral("SetProcessDpiAwarenessContext(PerMonitorV2) rejected: %1")
          .arg(code == ERROR_ACCESS_DENIED
                   ? QStringLiteral("ERROR_ACCESS_DENIED (awareness already set)")
                   : QString::number(code)));
}

// Opt-in input trace (QT_DEMO_TRACE_INPUT=1). Logs every mouse press and key press
// Qt actually received, with the global position. Without this, "the click did not
// work" is indistinguishable from "the click never arrived" and "the click arrived
// 40 pixels away from the button".
class InputTrace : public QObject {
 public:
  explicit InputTrace(QObject* parent = nullptr) : QObject(parent) {}

 protected:
  bool eventFilter(QObject* watched, QEvent* event) override {
    if (event->type() == QEvent::MouseButtonPress) {
      auto* mouse = static_cast<QMouseEvent*>(event);
#if QT_VERSION >= QT_VERSION_CHECK(6, 0, 0)
      const QPoint local = mouse->position().toPoint();
      const QPoint global = mouse->globalPosition().toPoint();
#else
      const QPoint local = mouse->pos();
      const QPoint global = mouse->globalPos();
#endif
      ControlChannel::logDiagnostic(
          QStringLiteral("input mouse press local=%1,%2 global=%3,%4 target=%5")
              .arg(local.x())
              .arg(local.y())
              .arg(global.x())
              .arg(global.y())
              .arg(watched != nullptr ? watched->metaObject()->className()
                                      : "?"));
    } else if (event->type() == QEvent::KeyPress) {
      auto* key = static_cast<QKeyEvent*>(event);
      ControlChannel::logDiagnostic(
          QStringLiteral("input key press key=%1 text='%2'")
              .arg(key->key())
              .arg(key->text()));
    }
    return QObject::eventFilter(watched, event);
  }
};

}  // namespace

int main(int argc, char* argv[]) {
  ConfigureDpiAwareness();

#if QT_VERSION < QT_VERSION_CHECK(6, 0, 0)
  // Qt 6 always scales for high DPI; Qt 5 has to be told. Without this the process
  // is PerMonitorV2-aware for Win32 but Qt keeps treating the screen as 96 DPI, so
  // the UI is laid out at half size on a scaled display.
  QCoreApplication::setAttribute(Qt::AA_EnableHighDpiScaling);
  QCoreApplication::setAttribute(Qt::AA_UseHighDpiPixmaps);
#endif

  QApplication application(argc, argv);
  QApplication::setApplicationName(QStringLiteral("qt-demo"));
  QApplication::setApplicationDisplayName(QStringLiteral("HQDFM"));
  QApplication::setOrganizationName(QStringLiteral("WindowsNativeEmbedDemo"));
  QApplication::setQuitOnLastWindowClosed(false);

  if (qEnvironmentVariableIsSet("QT_DEMO_TRACE_INPUT")) {
    auto* trace = new InputTrace(&application);
    application.installEventFilter(trace);
  }

  const LaunchOptions options = ParseLaunchOptions();
  ControlChannel::logDiagnostic(
      QStringLiteral("launch options parent=%1 tokenLength=%2 userId=%3 gerber=%4 theme=%5")
          .arg(options.parentHwnd.isEmpty() ? QStringLiteral("<none>") : options.parentHwnd)
          .arg(options.token.size())
          .arg(options.userId.isEmpty() ? QStringLiteral("<none>") : options.userId)
          .arg(options.gerberPath.isEmpty() ? QStringLiteral("<none>") : options.gerberPath)
          .arg(options.theme.isEmpty() ? QStringLiteral("<none>") : options.theme));

  MainWindow window;
  ControlChannel channel;

  const auto sendState = [&window, &channel](const QString& type,
                                             const QJsonObject& extra) {
    QJsonObject payload = extra;
    payload.insert(QStringLiteral("hwnd"), HexHandle(window.nativeHandle()));
    payload.insert(QStringLiteral("embedded"), window.isEmbedded());
    channel.sendEvent(type, payload);
  };

  QObject::connect(
      &channel, &ControlChannel::commandReceived, &window,
      [&](const QJsonObject& command) {
        const QString type = command.value(QStringLiteral("type")).toString();

        if (type == QLatin1String("attach")) {
          const QString parent =
              command.value(QStringLiteral("parentHwnd")).toString();
          ControlChannel::logDiagnostic(
              QStringLiteral("attach command for parent %1").arg(parent));
          if (parent.isEmpty()) {
            channel.sendError(QStringLiteral("ATTACH_FAILED"),
                              QStringLiteral("attach requires parentHwnd"));
            return;
          }

          QString error;
          if (!window.attachToHost(parent, &error)) {
            channel.sendError(QStringLiteral("ATTACH_FAILED"), error);
            return;
          }

          QJsonObject extra;
          extra.insert(QStringLiteral("hostHwnd"), parent);
          extra.insert(QStringLiteral("style"), window.styleSummary());
          sendState(QStringLiteral("attached"), extra);
          return;
        }

        if (type == QLatin1String("detach")) {
          ControlChannel::logDiagnostic(QStringLiteral("detach command"));
          QString error;
          if (!window.detachFromHost(&error)) {
            channel.sendError(QStringLiteral("DETACH_FAILED"), error);
            return;
          }
          QJsonObject extra;
          extra.insert(QStringLiteral("origin"), QStringLiteral("electron"));
          sendState(QStringLiteral("detached"), extra);
          return;
        }

        if (type == QLatin1String("expose")) {
          // Fire-and-forget: the shell tells us the surface is visible again and Qt
          // repaints everything. No reply, no state change.
          const QString reason = command.value(QStringLiteral("reason")).toString();
          window.handleExposed(reason.isEmpty() ? QStringLiteral("host") : reason);
          return;
        }

        if (type == QLatin1String("open-gerber")) {
          // Runtime Gerber switch (HQDFM-LITE §4.3): the same process, a different
          // set of files. The reply is emitted by the window as `gerber-opened`,
          // including the rejected path when the request cannot be honoured.
          const QString path = command.value(QStringLiteral("path")).toString();
          QString error;
          if (!window.openGerberPath(path, &error)) {
            ControlChannel::logDiagnostic(
                QStringLiteral("open-gerber rejected: %1").arg(error));
          }
          return;
        }

        if (type == QLatin1String("ping")) {
          QJsonObject extra;
          extra.insert(QStringLiteral("pid"),
                       static_cast<double>(QCoreApplication::applicationPid()));
          // Liveness and the live GL state travel together: one round trip proves
          // the process answers *and* tells the shell what its GL surface is doing.
          extra.insert(QStringLiteral("gl"), window.glSummary());
          sendState(QStringLiteral("pong"), extra);
          return;
        }

        if (type == QLatin1String("dialog")) {
          // AC-19: report the real native window of a Qt-owned modal dialog --
          // its handle, its Win32 parent and its owner -- so the shell can record
          // what a modal window actually becomes while the main window is embedded.
          const quintptr handle = window.openDemoDialogProbe();
          const HWND dialog = reinterpret_cast<HWND>(handle);
          QJsonObject extra;
          extra.insert(QStringLiteral("dialogHwnd"), HexHandle(handle));
          extra.insert(
              QStringLiteral("parentHwnd"),
              HexHandle(static_cast<quintptr>(
                  reinterpret_cast<qintptr>(dialog != nullptr ? ::GetParent(dialog) : nullptr))));
          extra.insert(
              QStringLiteral("ownerHwnd"),
              HexHandle(static_cast<quintptr>(reinterpret_cast<qintptr>(
                  dialog != nullptr ? ::GetWindow(dialog, GW_OWNER) : nullptr))));
          extra.insert(QStringLiteral("mainHwnd"), HexHandle(window.nativeHandle()));
          extra.insert(QStringLiteral("embedded"), window.isEmbedded());
          channel.sendEvent(QStringLiteral("dialog-opened"), extra);
          return;
        }

        if (type == QLatin1String("close-dialog")) {
          const bool closed = window.closeDemoDialogProbe();
          QJsonObject extra;
          extra.insert(QStringLiteral("closed"), closed);
          channel.sendEvent(QStringLiteral("dialog-closed"), extra);
          return;
        }

        if (type == QLatin1String("quit")) {
          ControlChannel::logDiagnostic(QStringLiteral("quit command"));
          QTimer::singleShot(0, &application, &QCoreApplication::quit);
          return;
        }

        channel.sendError(QStringLiteral("UNKNOWN_COMMAND"),
                          QStringLiteral("unsupported command type '%1'").arg(type));
      },
      Qt::QueuedConnection);

  // The Qt UI can also trigger a detach; report it the same way as a
  // command-driven detach so Electron keeps a single source of truth.
  QObject::connect(
      &window, &MainWindow::detachRequested, &window, [&]() {
        QString error;
        if (!window.detachFromHost(&error)) {
          channel.sendError(QStringLiteral("DETACH_FAILED"), error);
          return;
        }
        QJsonObject extra;
        extra.insert(QStringLiteral("origin"), QStringLiteral("qt-ui"));
        sendState(QStringLiteral("detached"), extra);
      });

  QObject::connect(&window, &MainWindow::shutdownRequested, &application, []() {
    QCoreApplication::quit();
  });

  // The Qt UI owns the session state; main.cpp only forwards reports verbatim, so
  // the shell sees exactly what the user sees.
  QObject::connect(&window, &MainWindow::sessionReported, &window,
                   [&channel](const QJsonObject& message) { channel.send(message); });

  const bool channelActive = channel.start();

  window.show();

  {
    QJsonObject ready;
    ready.insert(QStringLiteral("type"), QStringLiteral("ready"));
    ready.insert(QStringLiteral("pid"),
                 static_cast<double>(QCoreApplication::applicationPid()));
    ready.insert(QStringLiteral("hwnd"), HexHandle(window.nativeHandle()));
    ready.insert(QStringLiteral("channel"), channelActive);
    ready.insert(QStringLiteral("dpiAwareness"), DescribeProcessAwareness());
    ready.insert(QStringLiteral("requestedParent"), options.parentHwnd);
    channel.send(ready);
  }
  ControlChannel::logDiagnostic(
      QStringLiteral("ready pid=%1 hwnd=%2 awareness=%3 channel=%4")
          .arg(QCoreApplication::applicationPid())
          .arg(HexHandle(window.nativeHandle()), DescribeProcessAwareness(),
               channelActive ? QStringLiteral("json-lines")
                             : QStringLiteral("disabled")));

  // The hand-off happens before attach so the first frame the user sees in the
  // workspace already says whether the token was accepted and which directory is
  // being shown. The host theme preference is recorded first so the very first
  // `session-report` already carries it.
  window.setHostTheme(options.theme);
  window.applyLaunchSession(options.token, options.userId, options.gerberPath);

  // `--parent-hwnd 0x...` means "start already embedded in this host".
  if (!options.parentHwnd.isEmpty()) {
    QString error;
    if (window.attachToHost(options.parentHwnd, &error)) {
      QJsonObject extra;
      extra.insert(QStringLiteral("hostHwnd"), options.parentHwnd);
      extra.insert(QStringLiteral("style"), window.styleSummary());
      extra.insert(QStringLiteral("origin"), QStringLiteral("command-line"));
      sendState(QStringLiteral("attached"), extra);
    } else {
      channel.sendError(QStringLiteral("ATTACH_FAILED"), error);
    }
  }

  const int exitCode = application.exec();

  {
    QJsonObject closed;
    closed.insert(QStringLiteral("type"), QStringLiteral("closed"));
    channel.send(closed);
  }
  ControlChannel::logDiagnostic(QStringLiteral("exiting with code %1").arg(exitCode));
  channel.stop();
  return exitCode;
}
