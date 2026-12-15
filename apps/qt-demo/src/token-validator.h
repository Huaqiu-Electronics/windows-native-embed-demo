// token-validator.h -- authoritative token validation, ported from
// `@huaqiu/dsh-auth` (packages/dsh-auth/src/validation.ts).
//
// The semantics are the ones of the TypeScript original:
//
//   GET https://www.eda.cn/api/token/validate?token=<token>
//   -> { code, message, result: boolean }
//
// * Local expiry is a cheap pre-check only, never authoritative. An unknown
//   expiry is not assumed invalid.
// * Remote validation is authoritative, cached in memory for a short TTL and
//   never persisted.
// * Network / 5xx failures are reported as `Unavailable` and are NOT turned into
//   "token invalid", so a transient outage never forces a re-login.
// * Concurrent validations of the same token share a single HTTP request.

#pragma once

#include <QHash>
#include <QList>
#include <QObject>
#include <QPointer>
#include <QString>

#include <functional>
#include <optional>

class QNetworkAccessManager;
class QNetworkReply;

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

  static AuthValidationResult valid();
  static AuthValidationResult invalid(Reason reason);
  static AuthValidationResult unavailable(const QString& error);
};

class TokenValidator : public QObject {
  Q_OBJECT

 public:
  using Callback = std::function<void(const AuthValidationResult&)>;

  struct Options {
    // Remote-validation cache TTL in ms. 30-60 s is the range the auth spec
    // asks for; 60 s matches the TypeScript default.
    qint64 ttlMs = 60 * 1000;
    QString validateUrl = QStringLiteral("https://www.eda.cn/api/token/validate");
    // Injectable clock (tests). Defaults to QDateTime::currentMSecsSinceEpoch.
    std::function<qint64()> now;
    // Borrowed network manager; one owned by this object is used when null.
    QNetworkAccessManager* network = nullptr;
  };

  explicit TokenValidator(QObject* parent = nullptr);
  explicit TokenValidator(const Options& options, QObject* parent = nullptr);
  ~TokenValidator() override;

  // Cheap local expiry check -- an optimization, not authoritative validation.
  // `expiresAtSeconds` is unix seconds, as in the TypeScript `session.expiresAt`.
  bool isLocallyExpired(std::optional<qint64> expiresAtSeconds) const;

  // Validate a token. The callback is always invoked exactly once, and may fire
  // before validate() returns (empty token / local expiry / cache hit).
  // Pass `std::nullopt` when the expiry is unknown.
  void validate(const QString& token, std::optional<qint64> expiresAtSeconds,
                Callback callback);

  // Drop the cached validation of one token / of every token. A request that is
  // already in flight still completes and is still cached, exactly like the
  // TypeScript implementation.
  void invalidate(const QString& token);
  void invalidateAll();

  // Resolve a currently-cached result without any remote call.
  std::optional<AuthValidationResult> peek(const QString& token);

  qint64 ttlMs() const { return ttlMs_; }
  QString validateUrl() const { return validateUrl_; }

 private:
  struct CacheEntry {
    AuthValidationResult result;
    qint64 at = 0;
  };

  struct InFlight {
    QPointer<QNetworkReply> reply;
    QList<Callback> callbacks;
  };

  qint64 now() const;
  QNetworkReply* startRequest(const QString& token);
  void finish(const QString& token, QNetworkReply* reply);
  static AuthValidationResult classifyResponse(QNetworkReply* reply);

  qint64 ttlMs_ = 60 * 1000;
  QString validateUrl_;
  std::function<qint64()> now_;
  QNetworkAccessManager* network_ = nullptr;
  // token -> { result, at }; in-memory only, never persisted.
  QHash<QString, CacheEntry> cache_;
  // token -> pending request; coalesces concurrent validate() calls.
  QHash<QString, InFlight> inFlight_;
};
