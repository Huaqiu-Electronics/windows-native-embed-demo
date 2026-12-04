// control-channel.h -- newline-delimited JSON over the inherited stdin/stdout
// pipes. Reads on a dedicated worker thread so the Qt GUI thread never blocks.

#pragma once

#include <QByteArray>
#include <QJsonObject>
#include <QObject>
#include <QString>

#include <atomic>
#include <mutex>
#include <thread>

class ControlChannel : public QObject {
  Q_OBJECT

 public:
  explicit ControlChannel(QObject* parent = nullptr);
  ~ControlChannel() override;

  // Returns false when no usable pipes were inherited (standalone launch from
  // Explorer or a console): the app then simply runs without a control channel.
  bool start();
  void stop();
  bool isActive() const { return active_.load(); }

  // Writes exactly one JSON object followed by '\n'. Thread-safe.
  void send(const QJsonObject& message);
  void sendEvent(const QString& type);
  void sendEvent(const QString& type, const QJsonObject& extra);
  void sendError(const QString& code, const QString& message);

  // Diagnostics go to stderr only; stdout carries machine-readable events.
  static void logDiagnostic(const QString& message);

 signals:
  void commandReceived(const QJsonObject& command);
  void channelClosed();

 private:
  void readerLoop();
  void dispatchLine(const QByteArray& line);

  void* input_ = nullptr;   // HANDLE
  void* output_ = nullptr;  // HANDLE
  std::thread reader_;
  std::atomic<bool> active_{false};
  std::atomic<bool> stopRequested_{false};
  std::mutex writeMutex_;
};
