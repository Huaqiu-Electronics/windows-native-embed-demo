// hqdfm-login.ts -- 启动 HQDFM 前把 Electron 的登录 token 同步到它的本地凭证缓存。
//
// HQDFM 的凭证缓存不是 JSON：%LOCALAPPDATA%\HQDFM\mm 是 QDataStream 序列化的
// QStringList（大端；每项 = 4 字节字节长度 + UTF-16BE 数据），第 7 项是 base64
// 后的 token，其余字段是机器码、siteid 等。这里只替换 token 那一项，其他原样保留。

import * as fs from 'node:fs';
import * as path from 'node:path';

/** token 在 mm 里的下标；其余字段由 HQDFM 自己维护，不能动。 */
const TOKEN_INDEX = 6;
const MAX_FIELDS = 64;
/** HQDFM 正常退出时会删掉 mm，所以把不含 token 的固定字段留一份模板。 */
const TEMPLATE_FILE = 'hqdfm-mm-template.bin';

export interface HqdfmLoginSync {
  status: 'updated' | 'unchanged' | 'skipped';
  detail: string;
}

interface AccessTokenFile {
  token?: unknown;
  userId?: unknown;
}

/** QString 在大端 QDataStream 里是 UTF-16BE：先按 LE 编码再互换字节序。 */
function beUtf16(text: string): Buffer {
  return Buffer.from(text, 'utf16le').swap16();
}

/**
 * 只处理 HQDFM.exe。本 demo 自己的 Qt 程序现在也叫 HQDFM.exe（DFM 团队要的产物名），
 * 但它不该去改写真实 HQDFM 的 %LOCALAPPDATA%\HQDFM\mm：两边共用同一个凭证缓存，
 * 拿 demo 的占位 token 覆盖过去，DFM 同事机器上的真实登录就废了。所以按路径区分：
 * 落在我们自己的 qt-demo 目录下的可执行文件一律不碰，其余 HQDFM.exe 照旧同步。
 */
function isHqdfmExecutable(executable: string): boolean {
  return path.basename(executable).toLowerCase() === 'hqdfm.exe';
}

/** 我们自己的产物：<repo>\apps\qt-demo\build\bin 或打包后的 <resources>\qt-demo。 */
function isOwnBundle(executable: string): boolean {
  return /[\\/]qt-demo[\\/]/i.test(executable);
}

function readAccessToken(file: string): { token: string; userId: string } | null {
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  if (raw.trim().length === 0) {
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
  // userId 只用来确认登录信息完整；已实测 mm 里并不存 userId。
  if (typeof userId !== 'number' && typeof userId !== 'string') {
    return null;
  }
  if (String(userId).trim().length === 0) {
    return null;
  }
  return { token: token.trim(), userId: String(userId) };
}

/** 解析失败返回 null：格式变了就宁可不动，也不要把凭证文件写坏。 */
function parseCredentialFields(data: Buffer): string[] | null {
  if (data.length < 4) {
    return null;
  }
  const count = data.readUInt32BE(0);
  if (count === 0 || count > MAX_FIELDS) {
    return null;
  }
  const fields: string[] = [];
  let offset = 4;
  for (let i = 0; i < count; i += 1) {
    if (offset + 4 > data.length) {
      return null;
    }
    const bytes = data.readUInt32BE(offset);
    offset += 4;
    if (bytes % 2 !== 0 || offset + bytes > data.length) {
      return null;
    }
    const chunk = data.subarray(offset, offset + bytes);
    fields.push(chunk.length === 0 ? '' : Buffer.from(chunk).swap16().toString('utf16le'));
    offset += bytes;
  }
  return offset === data.length ? fields : null;
}

function buildCredentialFields(fields: string[]): Buffer {
  const chunks: Buffer[] = [];
  const header = Buffer.alloc(4);
  header.writeUInt32BE(fields.length, 0);
  chunks.push(header);
  for (const field of fields) {
    const body = field.length === 0 ? Buffer.alloc(0) : beUtf16(field);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(body.length, 0);
    chunks.push(length, body);
  }
  return Buffer.concat(chunks);
}

/** 模板只保留机器码等固定字段，token 位置留空。 */
function writeTemplate(cacheDir: string | null, fields: string[]): void {
  if (cacheDir === null) {
    return;
  }
  try {
    const copy = fields.slice();
    copy[TOKEN_INDEX] = '';
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(path.join(cacheDir, TEMPLATE_FILE), buildCredentialFields(copy));
  } catch {
    // 缓存失败只影响"mm 被删后能否重建"，不该挡住本次启动。
  }
}

function readTemplate(cacheDir: string | null): string[] | null {
  if (cacheDir === null) {
    return null;
  }
  try {
    const fields = parseCredentialFields(fs.readFileSync(path.join(cacheDir, TEMPLATE_FILE)));
    return fields !== null && fields.length > TOKEN_INDEX ? fields : null;
  } catch {
    return null;
  }
}

function readFileIfExists(file: string): Buffer | null {
  try {
    return fs.readFileSync(file);
  } catch {
    return null;
  }
}

/**
 * 返回 null 表示"不是 HQDFM，压根没参与"；其余情况都带结果和原因，供调用方写日志。
 */
export function syncHqdfmLoginToken(
  executable: string,
  cacheDir: string | null = null
): HqdfmLoginSync | null {
  if (!isHqdfmExecutable(executable)) {
    return null;
  }
  // 自己的产物：静默跳过，既不写 mm 也不往事件日志里塞 warn 行。
  if (isOwnBundle(executable) && process.env.DEMO_HQDFM_TOKEN_SYNC !== '1') {
    return null;
  }
  const localAppData = process.env.LOCALAPPDATA;
  if (!localAppData) {
    return { status: 'skipped', detail: 'LOCALAPPDATA 未设置' };
  }

  const accessFile = path.join(localAppData, 'Huaqiu-Electronics', 'common', 'access_token.json');
  const mmPath = path.join(localAppData, 'HQDFM', 'mm');

  const access = readAccessToken(accessFile);
  if (access === null) {
    return { status: 'skipped', detail: `${accessFile} 为空或缺少 token/userId` };
  }

  const existing = readFileIfExists(mmPath);
  let fields: string[];
  let origin = 'mm';
  if (existing !== null) {
    const parsed = parseCredentialFields(existing);
    if (parsed === null || parsed.length <= TOKEN_INDEX) {
      return { status: 'skipped', detail: `${mmPath} 格式不符合预期，未改动` };
    }
    fields = parsed;
    // 趁 mm 还在，把机器码等固定字段留一份，供它被删后重建。
    writeTemplate(cacheDir, fields);
  } else {
    const template = readTemplate(cacheDir);
    if (template === null) {
      return { status: 'skipped', detail: `未找到 ${mmPath}，也没有可用的模板缓存` };
    }
    fields = template;
    origin = '模板';
  }

  const encoded = Buffer.from(access.token, 'utf8').toString('base64');
  if (fields[TOKEN_INDEX] === encoded) {
    return { status: 'unchanged', detail: `token 已是 userId=${access.userId} 的当前值` };
  }

  fields[TOKEN_INDEX] = encoded;
  const tempPath = `${mmPath}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(mmPath), { recursive: true });
    fs.writeFileSync(tempPath, buildCredentialFields(fields));
    // 先写临时文件再改名，避免 HQDFM 读到写了一半的凭证。
    fs.renameSync(tempPath, mmPath);
  } catch (error) {
    try {
      fs.rmSync(tempPath, { force: true });
    } catch {
      // 临时文件清理失败不影响启动流程。
    }
    return { status: 'skipped', detail: `写入 ${mmPath} 失败: ${(error as Error).message}` };
  }

  return {
    status: 'updated',
    detail: `已写入 userId=${access.userId} 的 token（来源: ${origin}）`,
  };
}
