// token-validator.h -- 同步与异步两种形式的权威 token 验证。
//
// GET https://www.eda.cn/api/token/validate?token=<token>
//   -> { code, message, result: boolean }
//
// 本地过期检查只是预检查；远程验证才是权威结果。网络错误和 5xx 返回
// Unavailable，不会被误判为 token 无效。
//
// 判定逻辑只有一份（classifyResponse），两种入口共用：
//   * AuthValidator     -- 异步。GUI 用这个：验证期间窗口照常重绘，不会因为
//                         一次 DNS 超时被冻住十秒。
//   * validateAuthToken -- 同步阻塞包装，给"可以等"的调用方（脚本、将来的 CLI）。
//
// token 本身不进入任何日志：调用方只记录长度和结果。

#pragma once

#include <QObject>
#include <QString>

#include <optional>

class QNetworkAccessManager;
class QNetworkReply;
class QTimer;

// Outcome of an authoritative token validation.
struct AuthValidationResult {
  enum class Status {
    Valid,        // the remote endpoint accepted the token
    Invalid,      // definitively rejected / locally expired
    Unavailable,  // could not be decided (network failure, 5xx); not "invalid"
  };

  enum class Reason {
    None,
    Expired,       // local expiry pre-check
    Unauthorized,  // 401, or a 2xx body whose `result` is not true
    Forbidden,     // 403
    Invalid,       // empty token
  };

  Status status = Status::Unavailable;
  Reason reason = Reason::None;
  QString error;  // populated for Status::Unavailable only

  bool isValid() const { return status == Status::Valid; }
  // One human-readable line, e.g. "invalid: expired" or "unavailable: ...".
  QString describe() const;
};

// One authoritative check at a time. Lives on the GUI thread; the reply is
// delivered through the event loop, never inside validate().
class AuthValidator : public QObject {
  Q_OBJECT

 public:
  explicit AuthValidator(QObject* parent = nullptr);
  ~AuthValidator() override;

  // Starts a check. Emits finished() immediately (still from this call) when the
  // token is empty or already expired, so callers must connect before calling.
  void validate(const QString& token,
                std::optional<qint64> expireAtSeconds = std::nullopt);

  bool busy() const { return reply_ != nullptr; }

 signals:
  void finished(const AuthValidationResult& result);

 private:
  void finishWithReply();

  QNetworkAccessManager* network_ = nullptr;
  QNetworkReply* reply_ = nullptr;
  QTimer* timeout_ = nullptr;
  bool timedOut_ = false;
};

// 同步等待验证完成。expireAtSeconds 是 Unix 秒级时间戳，std::nullopt 表示未知。
AuthValidationResult validateAuthToken(
    const QString& token,
    std::optional<qint64> expireAtSeconds = std::nullopt);