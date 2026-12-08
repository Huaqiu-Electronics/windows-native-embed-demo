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

#include <QApplication>
#include <QJsonObject>
#include <QJsonValue>
#include <QKeyEvent>
#include <QMouseEvent>
#include <QString>
#include <QTimer>

#include "control-channel.h"
#include "main-window.h"

#include <string>

namespace {

QString HexHandle(quintptr value) {
  return QStringLiteral("0x%1").arg(static_cast<qulonglong>(value), 8, 16,
                                    QLatin1Char('0'));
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

// Minimal, dependency-free argument scan: only --parent-hwnd is understood.
QString ParseParentHwnd(int argc, char* argv[]) {
  const QString flag = QStringLiteral("--parent-hwnd");
  for (int index = 1; index < argc; ++index) {
    const QString argument = QString::fromLocal8Bit(argv[index]);
    if (argument == flag && index + 1 < argc) {
      return QString::fromLocal8Bit(argv[index + 1]);
    }
    if (argument.startsWith(flag + QLatin1Char('='))) {
      return argument.mid(flag.size() + 1);
    }
  }
  return QString();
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
  QApplication::setApplicationDisplayName(QStringLiteral("Qt Demo Application"));
  QApplication::setOrganizationName(QStringLiteral("WindowsNativeEmbedDemo"));
  QApplication::setQuitOnLastWindowClosed(false);

  if (qEnvironmentVariableIsSet("QT_DEMO_TRACE_INPUT")) {
    auto* trace = new InputTrace(&application);
    application.installEventFilter(trace);
  }

  const QString requestedParent = ParseParentHwnd(argc, argv);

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
    ready.insert(QStringLiteral("requestedParent"), requestedParent);
    channel.send(ready);
  }
  ControlChannel::logDiagnostic(
      QStringLiteral("ready pid=%1 hwnd=%2 awareness=%3 channel=%4")
          .arg(QCoreApplication::applicationPid())
          .arg(HexHandle(window.nativeHandle()), DescribeProcessAwareness(),
               channelActive ? QStringLiteral("json-lines")
                             : QStringLiteral("disabled")));

  // `--parent-hwnd 0x...` means "start already embedded in this host".
  if (!requestedParent.isEmpty()) {
    QString error;
    if (window.attachToHost(requestedParent, &error)) {
      QJsonObject extra;
      extra.insert(QStringLiteral("hostHwnd"), requestedParent);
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
