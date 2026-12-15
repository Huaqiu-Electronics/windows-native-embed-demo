# HQDFM 嵌入 Electron Shell 测试说明

用打了 DSH 嵌入补丁的 Qt 5.15.15 运行 HQDFM，并把它嵌入 `electron-shell` 工作区，替代自带的 `qt-demo`。本文只覆盖本地联调流程。

## 1. 路径约定

| 用途 | 路径 |
| --- | --- |
| HQDFM 测试副本 | `E:\hqdfm-test` |
| 被替换的 Qt 程序 | `E:\hqdfm-test\HQDFM.exe` |
| qtbase 构建产物 | `E:\github\qt5\qtbase-install` |
| 原始安装目录（只读参考） | `D:\Program Files\HQDFM` |

路径只通过环境变量传入，仓库代码中没有硬编码任何本地目录。

## 2. 准备 qtbase

### 2.1 应用补丁

```bat
cd /d E:\github\qt5\qtbase
git apply ..\dsh-embed-qtbase-5.15.15.patch
```

补丁改动 4 个文件：

- `qwindowsintegration.cpp`：读取 `DSH_EMBED_HOST`，给首个合格主窗口注入 `_q_embedded_native_parent_handle`
- `qwindowswindow.cpp` / `qwindowswindow.h`：创建后的几何锁定、`show_sys` 重锚、状态切换忽略
- `qwindowsmousehandler.cpp`：鼠标激活时合并跨进程输入队列并 `SetFocus`

### 2.2 构建

在 VS2022 x64 Native Tools 环境下：

```bat
cd /d E:\github\qt5\qtbase
call configure.bat -release -opensource -confirm-license ^
  -platform win32-msvc -opengl dynamic ^
  -nomake examples -nomake tests ^
  -prefix E:\github\qt5\qtbase-install
jom -j8
jom install
```

需要产出的文件：

```
E:\github\qt5\qtbase-install\bin\Qt5Core.dll
E:\github\qt5\qtbase-install\bin\Qt5Gui.dll
E:\github\qt5\qtbase-install\bin\Qt5Widgets.dll
E:\github\qt5\qtbase-install\plugins\platforms\qwindows.dll
```

> 仓库已经在 `apps/electron-shell/vendor/qt-5.15.15-dsh/` 内置了这 4 个文件，不重新编译 qtbase 也可以直接跳到第 3 节。

## 3. 生成测试副本并替换 DLL

先备份原始文件，再覆盖。测试副本必须放在非系统目录，避免权限与自动更新干扰。

### 3.1 仓库内置的 Qt 运行时

`apps/electron-shell/vendor/qt-5.15.15-dsh/` 保存了打补丁后编译的 Qt 5.15.15（MSVC 2022 x64，release）运行时：

```
apps/electron-shell/vendor/qt-5.15.15-dsh/
├─ bin/
│  ├─ Qt5Core.dll
│  ├─ Qt5Gui.dll
│  └─ Qt5Widgets.dll
└─ plugins/platforms/qwindows.dll
```

- 只放嵌入补丁真正改动的 4 个文件；`Qt5Svg`、`Qt5Network`、`Qt5WebSockets` 等仍用目标程序自带的版本，避免 ABI 不一致。
- 目录结构对齐 Qt 安装布局：`bin/*.dll` 复制到程序根目录，`plugins/platforms/qwindows.dll` 复制到程序的 `platforms/` 目录。
- 文件来自 `E:\github\qt5\qtbase` 在 `dsh-embed-qtbase-5.15.15.patch` 下的编译产物，重新编译后可直接覆盖同名文件。
- 这些 DLL 只用于本地测试副本，不参与 electron-shell 打包；shell 进程本身不加载它们。

### 3.2 复制到测试副本

```powershell
cd e:\github\windows-native-embed-demo
$vendor = 'apps\electron-shell\vendor\qt-5.15.15-dsh'

robocopy 'D:\Program Files\HQDFM' 'E:\hqdfm-test' /E /NFL /NDL /NJH /NJS /R:1 /W:1

Copy-Item "$vendor\bin\Qt5Core.dll"    'E:\hqdfm-test' -Force
Copy-Item "$vendor\bin\Qt5Gui.dll"     'E:\hqdfm-test' -Force
Copy-Item "$vendor\bin\Qt5Widgets.dll" 'E:\hqdfm-test' -Force
Copy-Item "$vendor\plugins\platforms\qwindows.dll" 'E:\hqdfm-test\platforms' -Force
```

替换后先裸启动一次 `E:\hqdfm-test\HQDFM.exe`，确认能正常打开主界面（验证 DLL 的 ABI 兼容性）。

## 4. 构建本项目（Electron Shell + 原生插件）

替换 Qt 程序只改变运行时的嵌入行为，Electron 侧代码和原生插件仍需要构建一次。

```powershell
cd e:\github\windows-native-embed-demo

pnpm install          # 首次或依赖变更后执行
pnpm typecheck        # 类型检查（可选）
pnpm build:fast       # 推荐：只构建原生插件 + Electron Shell，跳过 qt-demo
```

- `pnpm build:fast`：等价于 `build.ps1 -SkipQt`，构建 `packages/win32-host` 和 `apps/electron-shell`，配合 `DEMO_QT_EXE` 使用外部 Qt 程序时用这个。
- `pnpm build`：完整构建，额外编译 `apps/qt-demo`，需要本机安装 Qt 5.15（默认）或 6.5+；只在要用自带 demo 时需要。
- 构建产物：
  - `packages/win32-host/build/Release/win32_host.node`
  - `apps/electron-shell/dist/main/index.js`

`pnpm dev` 检测到外部 `DEMO_QT_EXE` 时会自动给 `build.ps1` 加 `-SkipQt`；如果手动先构建，直接用 `pnpm build:fast` 即可。

## 5. 启动 Electron Shell

在仓库根目录执行：

```powershell
cd e:\github\windows-native-embed-demo

$env:DEMO_QT_EXE = 'E:\hqdfm-test\HQDFM.exe'
$env:DEMO_QT_NO_CONTROL = '1'

pnpm dev -- -SkipBuild
```

环境变量说明：

| 变量 | 作用 |
| --- | --- |
| `DEMO_QT_EXE` | 指定要启动的 Qt 程序，替代默认的 `apps/qt-demo/build/bin/HQDFM.exe` |
| `DEMO_QT_NO_CONTROL` | 第三方程序没有 stdin 控制通道，跳过 `ready` 握手，启动后直接显示宿主 |
| `DSH_EMBED_HOST` | 由 shell 自动注入，宿主 HWND，Qt 补丁据此完成嵌入 |
| `DSH_EMBED_TITLE` | 可选，按窗口标题过滤要嵌入的窗口 |
| `DSH_EMBED_IME` | 可选，设为 `keep` 时保留嵌入窗口的 IME 上下文 |
| `QT_ENABLE_HIGHDPI_SCALING` | 由 shell 自动注入，Qt 5 需要它才会做高 DPI 缩放 |

点界面上的 **Launch** 后，shell 会自动切到 Qt 标签并创建宿主，然后拉起 HQDFM。

## 6. 期望结果

1. 状态栏进入 `READY`，事件日志出现 `spawn pid=... host=0x...`；
2. HQDFM 主窗口（窗口标题为 `DFM`）出现在工作区，而不是独立桌面窗口；
3. 窗口随 Electron 窗口缩放、跟随标签切换显示/隐藏；
4. 点击 HQDFM 内部控件可以正常操作，键盘输入落到 HQDFM。

## 7. 验证方法

窗口层级（PowerShell 枚举，或 Spy++）：

```
Electron BrowserWindow
└─ Win32HostDemo.NativeHostWindow（宿主，WS_CHILD）
   └─ Qt51515QWindowIcon "DFM"（HQDFM 主窗口，WS_CHILD）
```

判定条件：`GetParent(HQDFM 主窗口) == 宿主 HWND`，且子窗口客户区尺寸等于宿主客户区尺寸。

交互验证：

- 拖动/缩放 Electron 窗口，HQDFM 内容跟着重排且不出现黑块；
- 切到 Home 标签再切回 Qt 标签，窗口能正常恢复显示；
- 键盘输入、中文输入法按需验证（IME 默认关闭）。

## 8. 已知限制

- **启动弹窗悬浮**：HQDFM 的 `Dialog` 等 owned 顶层窗口仍会浮在宿主外面，当前未处理。
- **IME 默认关闭**：嵌入式子窗口的输入法上下文默认不关联，需要输入法时设置 `DSH_EMBED_IME=keep` 后复测。
- **自动更新覆盖**：`dfm-update.exe` 更新后会覆盖被替换的 4 个 DLL，需要重新替换。
- **无控制通道**：不要点 Attach / Detach 按钮，它们依赖 stdin 握手，会超时；窗口在 Launch 时已经嵌好。
- **宿主先于进程**：宿主必须在 spawn 之前创建，因此 `DEMO_QT_EXE` 方式启动时不能跳过工作区测量。

## 9. 故障排查

| 现象 | 可能原因 | 处理 |
| --- | --- | --- |
| 启动即报 `0xc0000139` / 找不到入口点 | 替换的 DLL 与原版编译配置不一致 | 对齐 configure 参数，或连带重建 `Qt5Svg` / `Qt5WebSockets` / `Qt5WinExtras` / `Qt5PrintSupport` |
| HQDFM 独立窗口出现在桌面上 | 未注入 `DSH_EMBED_HOST`，或补丁未生效 | 确认使用的是打了补丁的 `Qt5Gui.dll` + `qwindows.dll` |
| 报 `the workspace has not been measured yet` | 从 Home 页启动时工作区未挂载 | 使用包含本次修复的 `ipc.ts`，或先切到 Qt 标签再点 Launch |
| 工作区黑屏/闪烁 | 宿主祖先链缺少 `WS_CLIPCHILDREN` | 确认补丁中的祖先链处理生效 |
| 键盘输入无效 | 焦点与输入队列未合并 | 确认 `qwindowsmousehandler.cpp` 补丁生效 |
| 启动后无窗口 | 窗口被尺寸/类型过滤规则跳过 | 用 `DSH_EMBED_TITLE` 指定标题，或临时放宽过滤条件 |
