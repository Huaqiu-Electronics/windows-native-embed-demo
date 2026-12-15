// token-validator.cpp

#include "token-validator.h"

#include <QDateTime>
#include <QJsonDocument>
#include <QJsonObject>
#include <QJsonParseError>
#include <QJsonValue>
#include <QNetworkAccessManager>
#include <QNetworkReply>
#include <QNetworkRequest>
#include <QUrl>
#include <QUrlQuery>

#include <utility>

AuthValidationResult AuthValidationResult::valid() {
  AuthValidationResult result;
  result.status = Status::Valid;
  return result;
}

AuthValidationResult AuthValidationResult::invalid(Reason reason) {
  AuthValidationResult result;
  result.status = Status::Invalid;
  result.reason = reason;
  return result;
}

AuthValidationResult AuthValidationResult::unavailable(const QString& error) {
  AuthValidationResult result;
  result.status = Status::Unavailable;
  result.error = error;
  return result;
}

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

TokenValidator::TokenValidator(QObject* parent) : TokenValidator(Options{}, parent) {}

TokenValidator::TokenValidator(const Options& options, QObject* parent)
    : QObject(parent),
      ttlMs_(options.ttlMs),
      validateUrl_(options.validateUrl),
      now_(options.now) {
  network_ = options.network != nullptr ? options.network
                                        : new QNetworkAccessManager(this);
}

TokenValidator::~TokenValidator() = default;

qint64 TokenValidator::now() const {
  return now_ ? now_() : QDateTime::currentMSecsSinceEpoch();
}

bool TokenValidator::isLocallyExpired(std::optional<qint64> expiresAtSeconds) const {
  if (!expiresAtSeconds.has_value()) {
    return false;
  }
  return *expiresAtSeconds * 1000 <= now();
}

void TokenValidator::validate(const QString& token,
                              std::optional<qint64> expiresAtSeconds,
                              Callback callback) {
  if (token.isEmpty()) {
    if (callback) {
      callback(AuthValidationResult::invalid(AuthValidationResult::Reason::Invalid));
    }
    return;
  }

  // Local expiry first -- no remote call.
  if (isLocallyExpired(expiresAtSeconds)) {
    cache_.remove(token);
    if (callback) {
      callback(AuthValidationResult::invalid(AuthValidationResult::Reason::Expired));
    }
    return;
  }

  // Fresh cache hit within the TTL.
  const auto cached = cache_.constFind(token);
  if (cached != cache_.constEnd() && now() - cached->at < ttlMs_) {
    if (callback) {
      callback(cached->result);
    }
    return;
  }

  // Reuse an in-flight request instead of stacking duplicates.
  auto pending = inFlight_.find(token);
  if (pending != inFlight_.end()) {
    if (callback) {
      pending->callbacks.append(std::move(callback));
    }
    return;
  }

  QNetworkReply* reply = startRequest(token);
  if (reply == nullptr) {
    if (callback) {
      callback(AuthValidationResult::unavailable(
          QStringLiteral("token validation: invalid endpoint '%1'").arg(validateUrl_)));
    }
    return;
  }

  InFlight entry;
  entry.reply = reply;
  if (callback) {
    entry.callbacks.append(std::move(callback));
  }
  inFlight_.insert(token, entry);

  connect(reply, &QNetworkReply::finished, this, [this, token, reply]() {
    finish(token, reply);
  });
}

void TokenValidator::invalidate(const QString& token) { cache_.remove(token); }

void TokenValidator::invalidateAll() { cache_.clear(); }

std::optional<AuthValidationResult> TokenValidator::peek(const QString& token) {
  const auto cached = cache_.constFind(token);
  if (cached == cache_.constEnd()) {
    return std::nullopt;
  }
  if (now() - cached->at >= ttlMs_) {
    cache_.remove(token);
    return std::nullopt;
  }
  return cached->result;
}

QNetworkReply* TokenValidator::startRequest(const QString& token) {
  QUrl url(validateUrl_);
  if (!url.isValid()) {
    return nullptr;
  }
  // QUrlQuery percent-encodes the token, the equivalent of encodeURIComponent().
  QUrlQuery query;
  query.addQueryItem(QStringLiteral("token"), token);
  url.setQuery(query);

  QNetworkRequest request(url);
  request.setRawHeader("accept", "application/json");
  return network_->get(request);
}

void TokenValidator::finish(const QString& token, QNetworkReply* reply) {
  const AuthValidationResult result = classifyResponse(reply);
  reply->deleteLater();

  auto pending = inFlight_.find(token);
  if (pending == inFlight_.end()) {
    return;
  }
  // Copy first: a callback may validate again or invalidate this token.
  const QList<Callback> callbacks = pending->callbacks;
  inFlight_.erase(pending);
  cache_.insert(token, CacheEntry{result, now()});

  for (const Callback& callback : callbacks) {
    if (callback) {
      callback(result);
    }
  }
}

AuthValidationResult TokenValidator::classifyResponse(QNetworkReply* reply) {
  const int status =
      reply->attribute(QNetworkRequest::HttpStatusCodeAttribute).toInt();

  // No HTTP status means the request never reached a server: a network failure
  // is reported as unavailable, never as "token invalid".
  if (status == 0) {
    return AuthValidationResult::unavailable(
        QStringLiteral("token validation: %1").arg(reply->errorString()));
  }

  if (status == 401) {
    return AuthValidationResult::invalid(AuthValidationResult::Reason::Unauthorized);
  }
  if (status == 403) {
    return AuthValidationResult::invalid(AuthValidationResult::Reason::Forbidden);
  }
  if (status < 200 || status >= 300) {
    return AuthValidationResult::unavailable(
        QStringLiteral("token validation HTTP %1").arg(status));
  }

  QJsonParseError parseError{};
  const QJsonDocument document = QJsonDocument::fromJson(reply->readAll(), &parseError);
  if (parseError.error != QJsonParseError::NoError || !document.isObject()) {
    return AuthValidationResult::unavailable(
        QStringLiteral("token validation: unparseable response (%1)")
            .arg(parseError.errorString()));
  }

  const QJsonValue result = document.object().value(QStringLiteral("result"));
  if (result.isBool() && result.toBool()) {
    return AuthValidationResult::valid();
  }
  // 2xx but the token is not accepted (`result` missing/false). The endpoint
  // does not distinguish expired from revoked, so this is `unauthorized`.
  return AuthValidationResult::invalid(AuthValidationResult::Reason::Unauthorized);
}
