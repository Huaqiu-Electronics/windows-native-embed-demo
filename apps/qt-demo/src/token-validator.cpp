// token-validator.cpp

#include "token-validator.h"

#include <QDateTime>
#include <QEventLoop>
#include <QJsonDocument>
#include <QJsonObject>
#include <QJsonParseError>
#include <QJsonValue>
#include <QNetworkAccessManager>
#include <QNetworkReply>
#include <QNetworkRequest>
#include <QObject>
#include <QTimer>
#include <QUrl>
#include <QUrlQuery>

namespace {

constexpr int kValidationTimeoutMs = 10 * 1000;

const char kValidateEndpoint[] = "https://www.eda.cn/api/token/validate";

AuthValidationResult validResult() {
  AuthValidationResult result;
  result.status = AuthValidationResult::Status::Valid;
  return result;
}

AuthValidationResult invalidResult(AuthValidationResult::Reason reason) {
  AuthValidationResult result;
  result.status = AuthValidationResult::Status::Invalid;
  result.reason = reason;
  return result;
}

AuthValidationResult unavailableResult(const QString& error) {
  AuthValidationResult result;
  result.status = AuthValidationResult::Status::Unavailable;
  result.error = error;
  return result;
}

AuthValidationResult classifyResponse(QNetworkReply* reply) {
  const int status =
      reply->attribute(QNetworkRequest::HttpStatusCodeAttribute).toInt();

  // No HTTP status means the request never reached a server: a network failure
  // is reported as unavailable, never as "token invalid".
  if (status == 0) {
    return unavailableResult(
        QStringLiteral("token validation: %1").arg(reply->errorString()));
  }

  if (status == 401) {
    return invalidResult(AuthValidationResult::Reason::Unauthorized);
  }
  if (status == 403) {
    return invalidResult(AuthValidationResult::Reason::Forbidden);
  }
  if (status < 200 || status >= 300) {
    return unavailableResult(QStringLiteral("token validation HTTP %1").arg(status));
  }

  QJsonParseError parseError{};
  const QJsonDocument document = QJsonDocument::fromJson(reply->readAll(), &parseError);
  if (parseError.error != QJsonParseError::NoError || !document.isObject()) {
    return unavailableResult(
        QStringLiteral("token validation: unparseable response (%1)")
            .arg(parseError.errorString()));
  }

  const QJsonValue result = document.object().value(QStringLiteral("result"));
  if (result.isBool() && result.toBool()) {
    return validResult();
  }
  // 2xx but the token is not accepted (`result` missing/false). The endpoint
  // does not distinguish expired from revoked, so this is `unauthorized`.
  return invalidResult(AuthValidationResult::Reason::Unauthorized);
}

// Local pre-checks shared by both entry points. Returns true when the result was
// already decided without touching the network.
bool decideLocally(const QString& token, std::optional<qint64> expireAtSeconds,
                   AuthValidationResult* result) {
  if (token.isEmpty()) {
    *result = invalidResult(AuthValidationResult::Reason::Invalid);
    return true;
  }
  if (expireAtSeconds.has_value() &&
      *expireAtSeconds * 1000 <= QDateTime::currentMSecsSinceEpoch()) {
    *result = invalidResult(AuthValidationResult::Reason::Expired);
    return true;
  }
  return false;
}

}  // namespace

QString AuthValidationResult::describe() const {
  switch (status) {
    case Status::Valid:
      return QStringLiteral("valid");
    case Status::Invalid:
      switch (reason) {
        case Reason::Expired:
          return QStringLiteral("invalid: expired");
        case Reason::Unauthorized:
          return QStringLiteral("invalid: unauthorized");
        case Reason::Forbidden:
          return QStringLiteral("invalid: forbidden");
        case Reason::Invalid:
          return QStringLiteral("invalid: invalid");
        case Reason::None:
          break;
      }
      return QStringLiteral("invalid");
    case Status::Unavailable:
      return QStringLiteral("unavailable: %1").arg(error);
  }
  return QStringLiteral("unknown");
}

AuthValidator::AuthValidator(QObject* parent)
    : QObject(parent),
      network_(new QNetworkAccessManager(this)),
      timeout_(new QTimer(this)) {
  timeout_->setSingleShot(true);
  connect(timeout_, &QTimer::timeout, this, [this]() {
    if (reply_ != nullptr) {
      timedOut_ = true;
      reply_->abort();
    }
  });
}

AuthValidator::~AuthValidator() {
  if (reply_ != nullptr) {
    reply_->disconnect(this);
    reply_->abort();
    reply_ = nullptr;
  }
}

void AuthValidator::validate(const QString& token,
                             std::optional<qint64> expireAtSeconds) {
  if (reply_ != nullptr) {
    // One check at a time. The caller already shows "validating…", and a second
    // request would race the first one's result.
    return;
  }

  AuthValidationResult local;
  if (decideLocally(token, expireAtSeconds, &local)) {
    emit finished(local);
    return;
  }

  QUrl url(QString::fromLatin1(kValidateEndpoint));
  QUrlQuery query;
  query.addQueryItem(QStringLiteral("token"), token);
  url.setQuery(query);

  QNetworkRequest request(url);
  request.setRawHeader("accept", "application/json");

  timedOut_ = false;
  reply_ = network_->get(request);
  connect(reply_, &QNetworkReply::finished, this, &AuthValidator::finishWithReply);
  timeout_->start(kValidationTimeoutMs);
}

void AuthValidator::finishWithReply() {
  QNetworkReply* reply = reply_;
  if (reply == nullptr) {
    return;
  }
  reply_ = nullptr;
  timeout_->stop();

  // A timeout aborts the reply, which also arrives here. "Timed out" is a more
  // useful answer than the abort's "operation canceled".
  const AuthValidationResult result =
      timedOut_ ? unavailableResult(QStringLiteral("token validation: request timed out"))
                : classifyResponse(reply);
  timedOut_ = false;
  reply->deleteLater();
  emit finished(result);
}

AuthValidationResult validateAuthToken(const QString& token,
                                       std::optional<qint64> expireAtSeconds) {
  AuthValidationResult local;
  if (decideLocally(token, expireAtSeconds, &local)) {
    return local;
  }

  AuthValidator validator;
  AuthValidationResult result = unavailableResult(
      QStringLiteral("token validation: no response was delivered"));
  bool decided = false;
  QObject::connect(&validator, &AuthValidator::finished, &validator,
                   [&result, &decided](const AuthValidationResult& outcome) {
                     result = outcome;
                     decided = true;
                   });

  validator.validate(token, expireAtSeconds);
  if (!decided) {
    QEventLoop loop;
    QObject::connect(&validator, &AuthValidator::finished, &loop, &QEventLoop::quit);
    loop.exec();
  }
  return result;
}