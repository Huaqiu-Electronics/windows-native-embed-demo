# 会话交接协议：Web → Qt

本文件描述 Electron 壳（下文 "web 层"）如何把 DSH 会话交给内嵌的 Qt 进程，以及 Qt 如何回报它实际接受了什么。它是 `docs/HQDFM-LITE.md` §3.1–§3.3、§4.3 在这个 demo 里的落地说明；需求原文优先于本文。

一句话结论：**token 和 Gerber 目录都从命令行进、从事件出，Qt 从不反向索取凭据，也从不把 token 写进任何日志或普通 UI。**

## 1. 为什么走命令行而不是别的通道

§3.2 要求用参数数组启动、不经 shell 拼接。壳侧因此把参数作为 `string[]` 直接交给 `CreateProcessW`（`apps/electron-shell/src/main/ipc.ts` → `#launchArguments()`），路径里的空格和中文不需要转义，也不会被某个 shell 二次解析。Qt 侧用 `GetCommandLineW()` + `CommandLineToArgvW()` 取宽字符参数（`apps/qt-demo/src/main.cpp`），而不是 ANSI `argv`——后者会按进程代码页解码，正是 §3.2 点名的中文路径问题。

代价是 token 出现在命令行里，同机器同用户的其他进程理论上可以读到它。这是有意识的权衡：本 demo 的宿主与子进程同用户、同会话、同一台机器，没有跨信任边界；若将来要跨边界，正确做法是改为一次性句柄或 stdin 首帧交接，而不是把 token 藏进环境变量（环境变量同样可读）。

## 2. 启动参数（§3.2）

| 参数 | 必需 | 说明 |
| --- | --- | --- |
| `--dsh-token <token>` | 是（本 demo 允许缺省，见下） | DSH 签发的访问令牌。**不进日志、不上屏**，只以长度形式出现在诊断里 |
| `--dsh-user-id <id>` | 是 | 令牌归属用户，原样回显在 Qt UI 与回报事件里 |
| `--gerber-path <path>` | 否 | Gerber 单文件或目录，支持空格与中文；缺省时进入空白工作区 |
| `--theme <light\|dark>` | 否 | 宿主主题偏好。壳侧取 Electron `nativeTheme.shouldUseDarkColors`（跟随系统；`DEMO_THEME=light\|dark` 可钉死用于自动检查）。本 demo 的 Qt 侧只把收到的值显示在会话条（`theme: dark`）并在事件里回显，不改 Qt 配色 |
| `--wnd_id <id>` | 是（宿主侧） | 宿主窗口标识。本 demo 用等价的 `--parent-hwnd <hwnd>` 直接给出宿主窗口句柄；两者都是"挂到哪个工作区"的答案 |

`--flag value` 与 `--flag=value` 两种写法都接受。缺 token 时 Qt 不做任何登录动作，直接在会话条上写 `token: not-supplied`——§3.1 明确禁止弹登录框，也禁止让普通 UI 页去要账号密码。

壳侧行为：session bar 里为空时，`readDshCredentials()` 会去读 DSH 自己写下的 `%LOCALAPPDATA%\Huaqiu-Electronics\common\access_token.json`，读到就复用（日志只写 `token=provided` 和来源文件名）。

## 3. 启动时序（§3.3）

```
web: setSession(token, userId, gerberPath)   ← 只改"下一次启动要带的东西"
web: launch()
Qt : 解析宽字符命令行 → 目录分类 → 更新会话条 → 发 session-report(checking)
Qt : 异步校验 token（10 s 超时）→ 更新会话条 → 发 session-report(<verdict>)
web: 把两次 session-report 都合并进 snapshot.session
```

`applyLaunchSession()` 在 `ready` 事件之前完成，因此工作区第一帧就带着会话信息，不会先闪一下"没有会话"。

token 校验是**异步**的（`AuthValidator`，`QNetworkAccessManager` + 10 s `QTimer`）。同步版本会冻结内嵌窗口最多 10 s，宿主会把它当成挂起的子进程；同步入口 `validateAuthToken()` 仍然保留，只给"可以等"的调用方。

## 4. 运行期切换（§4.3）

控制通道是既有的 JSON-Lines（stdin/stdout）。新增一条命令：

```json
{"type":"open-gerber","path":"C:\\boards\\rev-b"}
```

Qt 的回应有两种，都走事件方向：

```json
{"type":"gerber-opened","ok":true,"gerberPath":"C:\\boards\\rev-b","gerberSource":"runtime",
 "layerCount":4,"fileCount":4,"otherFileCount":0,"totalBytes":717,
 "layers":[{"file":"panel-F_Cu.gtl","layer":"F_Cu","kind":"copper","bytes":201}, ...]}

{"type":"gerber-opened","ok":false,"requestedPath":"C:\\boards\\typo",
 "error":"missing","errorMessage":"C:\\boards\\typo does not exist",
 "keptPath":"C:\\boards\\rev-b", ...上一套 gerber 的完整字段...}
```

**同一进程、不重启**是这条命令的存在理由：`pid` 前后不变，`hwnd` 不变，只有 Gerber 相关字段变。失败时 `ok:false`，而 `gerberPath`/`layerCount`/`layers` 仍是上一套——UI 于是可以同时说出"你请求的路径不存在"和"我还在显示哪一套"，不会把工作区清空。

失败后壳侧的 `#sessionInput.gerberPath` 回滚到仍在显示的那一套，这样"重启 Qt"之后的参数与屏幕上看到的一致。

## 5. 事件字段（两个事件同构）

`session-report`（启动握手，可能两次）与 `gerber-opened`（运行期切换）使用同一套字段：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `type` | string | `session-report` \| `gerber-opened` |
| `tokenProvided` | bool | 宿主是否给了 token |
| `tokenStatus` | string | `not-supplied` \| `checking` \| `valid` \| `invalid` \| `unavailable` |
| `tokenDetail` | string | 人可读的原因，例如 `invalid: unauthorized`、`invalid: expired`、`token validation: request timed out` |
| `tokenSource` | string | `launch` \| `runtime` \| `none` \| `ui`（Re-check 触发） |
| `userId` | string | 归属用户 |
| `theme` | string | 宿主主题偏好回显：`light` \| `dark` \| `unknown`（收到的值不是这两个）\| `not-supplied`（没收到 `--theme`） |
| `gerberPath` | string | **原样回显**宿主给的路径，即使不可用 |
| `gerberSource` | string | `launch` \| `runtime` \| `none` |
| `gerberOk` | bool | 目录/文件是否被接受 |
| `layerCount` / `fileCount` / `otherFileCount` / `totalBytes` | number | 层数、文件数、非层文件数、总字节 |
| `error` / `errorMessage` | string | `""`（成功）或 `missing` / `unsupported` / `no-gerbers` / `not-a-file` |
| `layers[]` | array | `{file, layer, kind, bytes}`，按 kind → layer → 文件名稳定排序 |
| `ok` | bool | 仅 `gerber-opened` 带 |
| `requestedPath` | string | 仅 `gerber-opened` 带 |
| `keptPath` | string | 仅失败时带：仍在显示的那一套 |

**没有 `token` 字段，永远不会有。** 回报里只有状态和原因。

## 6. 错误码

| `error` | 何时出现 | 用户看到 |
| --- | --- | --- |
| `missing` | 空路径或路径不存在 | `token: …  gerber: …  rejected: missing`，详情卡写出完整路径 |
| `unsupported` | 单文件，扩展名不像 Gerber | 同上，`unsupported` |
| `no-gerbers` | 目录里 0 个可识别层 | 同上，`no-gerbers` |
| `not-a-file` | 既不是文件也不是目录（例如设备名） | 同上，`not-a-file` |

身份层面的失败不走 `error`，走 `tokenStatus`：`invalid`（401/403、`result:false`、本地已过期）与 `unavailable`（网络不可达、5xx）是两件事，前者要求 DSH 重新登录，后者只要求重试——把两者混成一个"token 无效"会让用户白白重新登录。

## 7. 与需求条款的对应

| 需求 | 实现位置 |
| --- | --- |
| §3.1 不弹登录框、不让普通 UI 碰凭据 | Qt 侧没有账号输入控件；token 只存在于 `MainWindow::sessionToken_`，只在请求头里使用 |
| §3.1 token 失效要反馈给 DSH | `session-report.tokenStatus=invalid` + `tokenDetail`，壳侧落到 `snapshot.session` 与 session bar |
| §3.2 参数数组、宽字符路径 | `#launchArguments()` 返回 `string[]`；Qt 用 `CommandLineToArgvW()` |
| §3.2 敏感信息不进普通日志 | Qt 只打 `tokenLength=%1`；壳侧只打 `token=provided\|absent` |
| §3.3 失败要有明确错误 | `error`/`errorMessage`（路径类）+ `tokenStatus`/`tokenDetail`（身份类） |
| §4.3 运行期切换、不重启进程 | `open-gerber` + `gerber-opened`；AC-22 断言 `pid` 不变 |
| §5.3 错误消息不含完整 token | 所有 token 相关文案都来自状态/原因字符串，不含 token 值 |

## 8. 怎么验

`pnpm test` 两条独立路径都会跑：

* **AC-21 / AC-22**（应用内）：`autotest.ts` 直接调运行时 API，等价于 preload 桥接层。
* **`pnpm session-check`**（外部）：通过 DevTools 在 renderer 里调 `window.embedApi`，走完整的 renderer → preload → IPC 链路，并截图 `artifacts/screenshots/16-session-runtime-gerber.png`。

两条路径都会断言"用伪造的 token 不能被报成 valid"，因为这才是真正会出错的失败模式（把错误吞成成功）。