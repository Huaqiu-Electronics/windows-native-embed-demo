// control-channel.cpp

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif

#include <windows.h>

#include "control-channel.h"

#include <QJsonDocument>
#include <QJsonParseError>

#include <cstring>

namespace {

constexpr const char* kLogPrefix = "[qt-demo] ";
constexpr size_t kMaxLineBytes = 1024 * 1024;  // guard against an unterminated flood

void WriteToHandle(void* handle, const QByteArray& bytes) {
  if (handle == nullptr || handle == INVALID_HANDLE_VALUE) {
    return;
  }
  DWORD written = 0;
  size_t offset = 0;
  while (offset < static_cast<size_t>(bytes.size())) {
    const DWORD chunk = static_cast<DWORD>(bytes.size() - offset);
    if (!::WriteFile(static_cast<HANDLE>(handle), bytes.constData() + offset, chunk,
                     &written, nullptr)) {
      return;  // Broken pipe: the parent is gone; nothing useful to do.
    }
    if (written == 0) {
      return;
    }
    offset += written;
  }
}

}  // namespace

ControlChannel::ControlChannel(QObject* parent) : QObject(parent) {}

ControlChannel::~ControlChannel() { stop(); }

bool ControlChannel::start() {
  if (active_.load()) {
    return true;
  }

  HANDLE input = ::GetStdHandle(STD_INPUT_HANDLE);
  HANDLE output = ::GetStdHandle(STD_OUTPUT_HANDLE);

  if (input == nullptr || input == INVALID_HANDLE_VALUE || output == nullptr ||
      output == INVALID_HANDLE_VALUE) {
    logDiagnostic(QStringLiteral("no inherited stdio; running without control channel"));
    return false;
  }

  // A console is attached: this is an interactive standalone launch. Writing
  // protocol frames into the user's terminal would be noise, so stay silent.
  const DWORD outputType = ::GetFileType(output);
  const DWORD inputType = ::GetFileType(input);
  if (outputType == FILE_TYPE_CHAR || inputType == FILE_TYPE_CHAR) {
    logDiagnostic(QStringLiteral("console stdio detected; control channel disabled"));
    return false;
  }

  input_ = input;
  output_ = output;
  stopRequested_.store(false);
  active_.store(true);
  reader_ = std::thread(&ControlChannel::readerLoop, this);
  return true;
}

void ControlChannel::stop() {
  if (!active_.load() && !reader_.joinable()) {
    return;
  }
  stopRequested_.store(true);
  active_.store(false);
  if (reader_.joinable()) {
    // Unblock ReadFile by cancelling pending I/O on the pipe.
    if (input_ != nullptr && input_ != INVALID_HANDLE_VALUE) {
      ::CancelIoEx(static_cast<HANDLE>(input_), nullptr);
      // Closing our duplicate of the handle makes ReadFile return immediately.
      ::CloseHandle(static_cast<HANDLE>(input_));
      input_ = nullptr;
    }
    reader_.join();
  }
  output_ = nullptr;
}

void ControlChannel::readerLoop() {
  std::string pending;
  char buffer[8192];

  while (!stopRequested_.load()) {
    DWORD read = 0;
    const BOOL ok = ::ReadFile(static_cast<HANDLE>(input_), buffer,
                               static_cast<DWORD>(sizeof(buffer)), &read, nullptr);
    if (!ok || read == 0) {
      break;
    }
    pending.append(buffer, read);

    size_t newline = 0;
    while ((newline = pending.find('\n')) != std::string::npos) {
      std::string line = pending.substr(0, newline);
      pending.erase(0, newline + 1);
      if (!line.empty() && line.back() == '\r') {
        line.pop_back();
      }
      if (line.empty()) {
        continue;
      }
      dispatchLine(QByteArray::fromStdString(line));
    }

    if (pending.size() > kMaxLineBytes) {
      logDiagnostic(QStringLiteral("discarding oversized stdin frame"));
      pending.clear();
    }
  }

  active_.store(false);
  QMetaObject::invokeMethod(
      this, [this]() { emit channelClosed(); }, Qt::QueuedConnection);
}

void ControlChannel::dispatchLine(const QByteArray& line) {
  QJsonParseError parseError{};
  const QJsonDocument document = QJsonDocument::fromJson(line, &parseError);
  if (parseError.error != QJsonParseError::NoError || !document.isObject()) {
    logDiagnostic(QStringLiteral("malformed command frame: %1 (%2)")
                      .arg(QString::fromUtf8(line.left(200)),
                           parseError.errorString()));
    // Never crash on bad input; tell the parent so the failure is visible.
    QMetaObject::invokeMethod(
        this,
        [this, detail = parseError.errorString()]() {
          sendError(QStringLiteral("MALFORMED_COMMAND"), detail);
        },
        Qt::QueuedConnection);
    return;
  }

  const QJsonObject object = document.object();
  // Command handling must happen on the GUI thread: attach/detach touch Qt
  // widgets and Win32 window styles.
  QMetaObject::invokeMethod(
      this, [this, object]() { emit commandReceived(object); }, Qt::QueuedConnection);
}

void ControlChannel::send(const QJsonObject& message) {
  if (output_ == nullptr) {
    return;
  }
  QByteArray payload = QJsonDocument(message).toJson(QJsonDocument::Compact);
  payload.append('\n');
  std::lock_guard<std::mutex> lock(writeMutex_);
  WriteToHandle(output_, payload);  // one WriteFile per frame == explicit flush
}

void ControlChannel::sendEvent(const QString& type) {
  QJsonObject message;
  message.insert(QStringLiteral("type"), type);
  send(message);
}

void ControlChannel::sendEvent(const QString& type, const QJsonObject& extra) {
  QJsonObject message = extra;
  message.insert(QStringLiteral("type"), type);
  send(message);
}

void ControlChannel::sendError(const QString& code, const QString& message) {
  QJsonObject object;
  object.insert(QStringLiteral("code"), code);
  object.insert(QStringLiteral("message"), message);
  sendEvent(QStringLiteral("error"), object);
}

void ControlChannel::logDiagnostic(const QString& message) {
  const QByteArray utf8 = message.toUtf8();
  HANDLE err = ::GetStdHandle(STD_ERROR_HANDLE);
  if (err != nullptr && err != INVALID_HANDLE_VALUE) {
    DWORD written = 0;
    ::WriteFile(err, kLogPrefix, static_cast<DWORD>(strlen(kLogPrefix)), &written, nullptr);
    ::WriteFile(err, utf8.constData(), static_cast<DWORD>(utf8.size()), &written, nullptr);
    const char newline = '\n';
    ::WriteFile(err, &newline, 1, &written, nullptr);
  }
  OutputDebugStringA(kLogPrefix);
  OutputDebugStringA(utf8.constData());
  OutputDebugStringA("\n");
}
