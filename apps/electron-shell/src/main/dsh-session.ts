// dsh-session.ts -- the DSH half of the launch handshake.
//
// docs/HQDFM-LITE.md §3.1: DSH owns the account, the token and its refresh; HQDFM
// LITE only consumes the identity it is handed. In this demo the shell plays DSH,
// so when the user does not type a token into the session bar the shell reads the
// one its own login already produced and passes it on the command line (§3.2).
//
// The file is the same one `hqdfm-login.ts` writes into HQDFM's credential cache,
// but the two readers stay separate on purpose: one is the demo's session input, the
// other is a binary credential-cache migration with its own format rules.

import * as fs from 'node:fs';
import * as path from 'node:path';

export interface DshCredentials {
  token: string;
  userId: string;
  /** Where the credentials came from, for the log line (never the token itself). */
  source: string;
}

interface AccessTokenFile {
  token?: unknown;
  userId?: unknown;
}

/** %LOCALAPPDATA%\Huaqiu-Electronics\common\access_token.json */
export function accessTokenPath(): string | null {
  const localAppData = process.env.LOCALAPPDATA;
  if (!localAppData) {
    return null;
  }
  return path.join(localAppData, 'Huaqiu-Electronics', 'common', 'access_token.json');
}

/**
 * Returns null when there is no logged-in DSH account behind this machine. A
 * malformed or half-written file is also null: the demo then runs with
 * "no token supplied", which is a supported state (§3.1), instead of sending a
 * broken credential.
 */
export function readDshCredentials(): DshCredentials | null {
  const file = accessTokenPath();
  if (file === null) {
    return null;
  }
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  let parsed: AccessTokenFile;
  try {
    parsed = JSON.parse(raw) as AccessTokenFile;
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object') {
    return null;
  }
  const { token, userId } = parsed;
  if (typeof token !== 'string' || token.trim().length === 0) {
    return null;
  }
  if (typeof userId !== 'number' && typeof userId !== 'string') {
    return null;
  }
  if (String(userId).trim().length === 0) {
    return null;
  }
  return { token: token.trim(), userId: String(userId), source: file };
}