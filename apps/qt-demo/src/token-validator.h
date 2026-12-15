// token-validator.h -- 同步的权威 token 验证。
//
// GET https://www.eda.cn/api/token/validate?token=<token>
//   -> { code, message, result: boolean }
//
// 本地过期检查只是预检查；远程验证才是权威结果。网络错误和 5xx 返回
// Unavailable，不会被误判为 token 无效。

#pragma once

#include <QString>

#include <optional>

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

// 同步等待验证完成。expireAtSeconds 是 Unix 秒级时间戳，std::nullopt 表示未知。
AuthValidationResult validateAuthToken(
    const QString& token,
    std::optional<qint64> expireAtSeconds = std::nullopt);
