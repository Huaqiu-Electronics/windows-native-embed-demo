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

AuthValidationResult validateAuthToken(
    const QString& token, std::optional<qint64> expireAtSeconds) {
  if (token.isEmpty()) {
    return invalidResult(AuthValidationResult::Reason::Invalid);
  }

  // 本地过期直接返回，不发送远程请求；过期时间未知时继续远程验证。
  if (expireAtSeconds.has_value() &&
      *expireAtSeconds * 1000 <= QDateTime::currentMSecsSinceEpoch()) {
    return invalidResult(AuthValidationResult::Reason::Expired);
  }

  QUrl url(QStringLiteral("https://www.eda.cn/api/token/validate"));
  QUrlQuery query;
  query.addQueryItem(QStringLiteral("token"), token);
  url.setQuery(query);

  QNetworkRequest request(url);
  request.setRawHeader("accept", "application/json");

  QNetworkAccessManager network;
  QNetworkReply* reply = network.get(request);
  QEventLoop loop;
  QTimer timeout;
  timeout.setSingleShot(true);
  bool timedOut = false;

  QObject::connect(reply, &QNetworkReply::finished, &loop, &QEventLoop::quit);
  QObject::connect(&timeout, &QTimer::timeout, &loop, [&]() {
    timedOut = true;
    reply->abort();
    loop.quit();
  });

  timeout.start(kValidationTimeoutMs);
  if (!reply->isFinished()) {
    loop.exec();
  }
  timeout.stop();

  if (timedOut) {
    reply->deleteLater();
    return unavailableResult(QStringLiteral("token validation: request timed out"));
  }

  const AuthValidationResult result = classifyResponse(reply);
  reply->deleteLater();
  return result;
}
