// ipc.ts -- the runtime that coordinates the three actors (Electron window,
// native host, Qt process) and exposes it to the renderer over a small,
// explicitly validated IPC surface.

import { app, BrowserWindow, dialog, ipcMain, nativeTheme } from 'electron';
import * as path from 'node:path';

import { readDshCredentials } from './dsh-session';
import { syncHqdfmLoginToken } from './hqdfm-login';
import { LifecycleMachine } from './lifecycle';
import { QtEvent, QtProcess } from './qt-process';
import { WindowManager } from './window-manager';

import {
  CompositorInfo,
  DemoSnapshot,
  GerberLayerInfo,
  GpuInfo,
  HostInitResult,
  HostTheme,
  IPC,
  LifecycleState,
  LogEntry,
  LogLevel,
  LogSource,
  QtGlInfo,
  RendererCommand,
  SessionInfo,
  SessionInput,
  SessionSource,
  SessionTokenStatus,
  TabId,
  WorkspaceBounds,
} from '../shared/types';

const MAX_LOG_ENTRIES = 400;
const HEX_HWND = /^0x[0-9A-Fa-f]{1,16}$/;
const AWAITABLE = new Set([
  'ready',
  'attached',
  'detached',
  'pong',
  'dialog-opened',
  'dialog-closed',
  'gerber-opened',
]);

const TOKEN_STATUSES: SessionTokenStatus[] = [
  'not-supplied',
  'checking',
  'valid',
  'invalid',
  'unavailable',
];
const SOURCES: SessionSource[] = ['launch', 'runtime', 'none'];
const HOST_THEMES: HostTheme[] = ['light', 'dark', 'unknown', 'not-supplied'];

function nonEmpty(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function countOf(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

function parseLayers(raw: unknown): GerberLayerInfo[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const layers: GerberLayerInfo[] = [];
  for (const entry of raw) {
    if (entry === null || typeof entry !== 'object') {
      continue;
    }
    const record = entry as Record<string, unknown>;
    const file = nonEmpty(record.file);
    if (file === null) {
      continue;
    }
    layers.push({
      file,
      layer: nonEmpty(record.layer) ?? '?',
      kind: nonEmpty(record.kind) ?? 'other',
      bytes: countOf(record.bytes),
    });
  }
  return layers;
}

/** The state before Qt has reported anything: "no session yet", not "empty board". */
function emptySession(): SessionInfo {
  return {
    tokenStatus: 'not-supplied',
    tokenDetail: 'no token supplied by the host',
    tokenProvided: false,
    tokenSource: 'none',
    userId: null,
    theme: 'not-supplied',
    gerberPath: null,
    gerberSource: 'none',
    gerberOk: false,
    layerCount: 0,
    fileCount: 0,
    otherFileCount: 0,
    totalBytes: 0,
    layers: [],
    error: null,
    updatedAt: new Date().toISOString(),
  };
}

export type ShutdownPolicy = 'terminate' | 'detach';

interface Waiter<T> {
  event: string;
  predicate: (payload: QtEvent) => boolean;
  resolve: (payload: T) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

export class DemoRuntime {
  readonly windows: WindowManager;
  readonly machine = new LifecycleMachine();
  readonly qt = new QtProcess();

  #qtExecutable: string;
  #log: LogEntry[] = [];
  #logId = 0;
  #error: string | null = null;
  #activeTab: TabId = 'home';
  #qtHwnd: string | null = null;
  #qtAwareness: string | null = null;
  #lastQtEvent: string | null = null;
  #waiter: Waiter<QtEvent> | null = null;
  // Qt can emit `ready` before the awaited call is installed; a small buffer
  // removes that race without weakening the timeout.
  #buffer: QtEvent[] = [];
  #busy = false;
  #shutdownPolicy: ShutdownPolicy;
  #compositor: CompositorInfo;
  #gpu: GpuInfo | null;
  // 第三方 Qt 程序（如 HQDFM）没有 stdin/stdout 控制通道，启动后不握手 `ready`。
  #controlChannel: boolean;
  // DSH 侧的会话输入：token 只在这里存活，不写日志、不进入快照。
  #sessionInput: { token: string | null; userId: string | null; gerberPath: string | null };
  // Qt 侧回传的会话结果（token 判定 + 已加载的 Gerber 目录）。
  #session: SessionInfo = emptySession();

  constructor(options: {
    windows: WindowManager;
    qtExecutable: string;
    shutdownPolicy?: ShutdownPolicy;
    compositor: CompositorInfo;
    gpu: GpuInfo | null;
  }) {
    this.windows = options.windows;
    this.#qtExecutable = options.qtExecutable;
    this.#shutdownPolicy = options.shutdownPolicy ?? 'terminate';
    this.#compositor = options.compositor;
    this.#gpu = options.gpu;
    this.#controlChannel = process.env.DEMO_QT_NO_CONTROL !== '1';
    // The environment is the "host already knows the session" case: useful for the
    // automated checks, and it mirrors the fact that DSH has the credentials before
    // it ever starts the tool.
    this.#sessionInput = {
      token: nonEmpty(process.env.DEMO_DSH_TOKEN),
      userId: nonEmpty(process.env.DEMO_DSH_USER_ID),
      gerberPath: nonEmpty(process.env.DEMO_GERBER_PATH),
    };

    this.machine.on('transition', (record) => {
      this.log(
        record.to === 'ERROR' ? 'error' : 'info',
        'electron',
        `state ${record.from} -> ${record.to} (${record.reason})`
      );
      this.#broadcast();
    });
    this.machine.on('invalid', ({ from, to, reason }) => {
      this.log('warn', 'electron', `rejected transition ${from} -> ${to} (${reason})`);
    });

    this.qt.on('event', (event: QtEvent) => this.#handleQtEvent(event));
    this.qt.on('stderr', (line: string) => {
      const level: LogLevel = /error|fail/i.test(line) ? 'warn' : 'info';
      this.log(level, 'qt', line);
    });
    this.qt.on('malformed', (line: string) => {
      this.log('warn', 'qt', `malformed frame ignored: ${line.slice(0, 160)}`);
    });
    this.qt.on('spawn-error', (error: Error) => {
      this.log('error', 'electron', `spawn failed: ${error.message}`);
      this.#error = error.message;
    });
    this.qt.on('exit', ({ code, signal, expected }) => {
      this.#handleQtExit(code, signal, expected);
    });
  }

  get qtExecutable(): string {
    return this.#qtExecutable;
  }

  get busy(): boolean {
    return this.#busy;
  }

  // -------------------------------------------------------------------------
  // Snapshot
  // -------------------------------------------------------------------------

  snapshot(): DemoSnapshot {
    const info = this.windows.info;
    const bounds = this.windows.bounds;
    return {
      state: this.machine.state,
      previousState: this.machine.previous,
      pid: this.qt.pid,
      qtHwnd: this.#qtHwnd,
      hostHwnd: this.windows.hostHwnd,
      windowHwnd: this.windows.nativeParentHandle(),
      attached: this.machine.isAttached(),
      hostVisible: this.windows.hostVisible,
      workspace: bounds,
      dpi: info?.dpi ?? null,
      scaleFactor: info?.scaleFactor ?? null,
      devicePixelRatio: bounds?.devicePixelRatio ?? null,
      dprMatchesHost: info?.dprMatchesHost ?? null,
      hostClientSize: this.windows.hostClientSize,
      childClientSize: this.windows.childClientSize,
      hostAwareness: info?.awareness ?? null,
      qtAwareness: this.#qtAwareness,
      lastNativeResult: this.windows.lastResult,
      lastQtEvent: this.#lastQtEvent,
      activeTab: this.#activeTab,
      addonPath: this.windows.host.addonPath,
      qtExecutable: this.#qtExecutable,
      compositor: this.#compositor,
      // Sampled on every snapshot rather than once at startup: the GPU process
      // finishes initialising after `whenReady`, and a stale "disabled_software"
      // would misreport a perfectly accelerated session.
      gpu:
        this.#gpu === null
          ? null
          : {
              ...this.#gpu,
              featureStatus: { ...(app.getGPUFeatureStatus() as unknown as Record<string, string>) },
            },
      qtGl: this.#qtGl,
      session: this.#session,
      log: this.#log.slice(-120),
      error: this.#error,
    };
  }

  log(level: LogLevel, source: LogSource, message: string): void {
    const entry: LogEntry = {
      id: ++this.#logId,
      at: new Date().toLocaleTimeString('en-GB', { hour12: false }),
      level,
      source,
      message,
    };
    this.#log.push(entry);
    if (this.#log.length > MAX_LOG_ENTRIES) {
      this.#log.shift();
    }
    // Mirror to the terminal: a broken renderer must never hide diagnostics.
    if (process.env.DEMO_CONSOLE_LOG !== '0') {
      const line = `[${entry.at}] [${entry.level}] [${entry.source}] ${entry.message}`;
      if (entry.level === 'error') {
        console.error(line);
      } else {
        console.log(line);
      }
    }
    this.#broadcast();
  }

  attachRenderer(window: BrowserWindow): void {
    this.#renderer = window;
  }

  #renderer: BrowserWindow | null = null;

  #broadcast(): void {
    if (this.#renderer === null || this.#renderer.isDestroyed()) {
      return;
    }
    this.#renderer.webContents.send(IPC.snapshot, this.snapshot());
  }

  sendCommand(command: RendererCommand): void {
    if (this.#renderer === null || this.#renderer.isDestroyed()) {
      return;
    }
    this.#renderer.webContents.send(IPC.command, command);
  }

  // -------------------------------------------------------------------------
  // Workspace / host
  // -------------------------------------------------------------------------

  initHost(bounds: WorkspaceBounds): HostInitResult {
    const result = this.windows.ensureHost(bounds);
    this.log(
      'info',
      'native',
      `host ready ${result.hostHwnd} dpi=${result.dpi} scale=${result.scaleFactor.toFixed(2)}`
    );
    this.#broadcast();
    return result;
  }

  setBounds(bounds: WorkspaceBounds): void {
    this.windows.updateBounds(bounds);
    this.#broadcast();
  }

  setActiveTab(tab: TabId): void {
    this.#activeTab = tab;
    const shouldShow = tab === 'qt' && this.machine.isAttached();
    if (this.machine.isAttached()) {
      this.windows.setVisible(shouldShow);
      this.log('info', 'electron', `tab '${tab}' -> host ${shouldShow ? 'shown' : 'hidden'}`);
    }
    this.#broadcast();
  }

  // -------------------------------------------------------------------------
  // Process lifecycle
  // -------------------------------------------------------------------------

  async launch(): Promise<DemoSnapshot> {
    if (this.#busy) {
      this.log('warn', 'electron', 'launch ignored: another operation is in flight');
      return this.snapshot();
    }
    if (this.qt.isRunning()) {
      this.log('warn', 'electron', 'launch ignored: Qt is already running');
      return this.snapshot();
    }

    this.#busy = true;
    this.#error = null;
    // A new process starts with no session; the old report describes a dead child.
    this.#session = emptySession();
    try {
      this.#setState('STARTING', 'launch requested');

      // 从 Home 页点 Launch 时工作区还没挂载，bounds 为 null；先切到 Qt 标签让它完成测量。
      if (this.windows.bounds === null) {
        this.setActiveTab('qt');
        this.sendCommand({ type: 'select-tab', tab: 'qt' });
      }

      // 嵌入的前提：宿主必须先存在，子进程启动时才能通过 DSH_EMBED_HOST 拿到 HWND。
      const hostHwnd = this.windows.hostHwnd ?? (await this.#awaitWorkspaceMeasured());
      // HQDFM 的自动登录凭证在它自己的 mm 里：启动前把 Electron 侧的 token 同步过去。
      // HQDFM 正常退出会删掉 mm，所以模板缓存放在 Electron 的 userData 下。
      const hqdfmLogin = syncHqdfmLoginToken(
        this.#qtExecutable,
        path.join(app.getPath('userData'), 'hqdfm')
      );
      if (hqdfmLogin !== null) {
        this.log(
          hqdfmLogin.status === 'skipped' ? 'warn' : 'info',
          'electron',
          `hqdfm login: ${hqdfmLogin.status} (${hqdfmLogin.detail})`
        );
      }
      const pid = this.qt.start(this.#qtExecutable, this.#launchArguments(), {
        DSH_EMBED_HOST: hostHwnd,
        QT_ENABLE_HIGHDPI_SCALING: '1',
      });
      this.log('info', 'qt', `spawn pid=${pid} host=${hostHwnd}`);

      if (!this.#controlChannel) {
        // 第三方 Qt 程序没有 stdin 控制通道，不能握手 `ready`；主窗口通常比进程
        // 启动晚几秒，等它真正出现在宿主下再显示，避免先看到一块空宿主。
        const deadline = Date.now() + 15000;
        while (this.windows.findEmbeddedChild() === null && Date.now() < deadline) {
          if (!this.qt.isRunning()) {
            throw new Error('Qt exited during startup');
          }
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
        this.windows.setVisible(true);
        this.log('info', 'qt', 'no control channel; embedded via DSH_EMBED_HOST');
        this.#setState('READY', 'Qt started without a control channel');
        return this.snapshot();
      }

      const ready = await this.#waitFor('ready', 15000);
      this.#qtHwnd = typeof ready.hwnd === 'string' ? ready.hwnd : null;
      this.#qtAwareness = typeof ready.dpiAwareness === 'string' ? ready.dpiAwareness : null;
      this.log('info', 'qt', `ready pid=${pid} hwnd=${this.#qtHwnd} awareness=${this.#qtAwareness}`);
      this.#setState('READY', 'Qt reported ready');

      // A freshly launched app is standalone; the workspace stays empty until
      // an explicit attach succeeds.
      this.windows.setVisible(false);
      return this.snapshot();
    } catch (error) {
      this.#fail('launch', error);
      return this.snapshot();
    } finally {
      this.#busy = false;
    }
  }

  async attach(): Promise<DemoSnapshot> {
    if (this.#busy) {
      return this.snapshot();
    }
    if (!this.qt.isRunning()) {
      this.log('warn', 'electron', 'attach ignored: Qt is not running');
      return this.snapshot();
    }
    if (this.machine.isAttached()) {
      this.log('warn', 'electron', 'attach ignored: already attached');
      return this.snapshot();
    }

    this.#busy = true;
    try {
      if (this.machine.state !== 'READY') {
        this.#setState('READY', 'attach requested from a non-ready state');
      }

      // 第三方 Qt 程序没有控制通道，永远不会回 `attached`；直接枚举宿主里的子窗口。
      if (!this.#controlChannel) {
        this.#setState('ATTACHING', 'attach requested');
        if (this.windows.hostHwnd === null) {
          await this.#awaitWorkspaceMeasured();
        }
        // launch 可能已经等到子窗口，但冷启动/重建场景下再兜底轮询一次。
        const deadline = Date.now() + 15000;
        let embeddedHwnd = this.windows.findEmbeddedChild();
        while (embeddedHwnd === null && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 200));
          embeddedHwnd = this.windows.findEmbeddedChild();
        }
        if (embeddedHwnd === null) {
          throw new Error('no embedded Qt window found under the host yet');
        }
        this.#qtHwnd = embeddedHwnd;
        const embeddedInfo = this.windows.registerChild(embeddedHwnd);
        this.windows.setVisible(this.#activeTab === 'qt');
        this.windows.raiseHost();
        this.log(
          'info',
          'native',
          `embedded child ${embeddedHwnd} registered client=${embeddedInfo.childClientSize?.width ?? 0}x${embeddedInfo.childClientSize?.height ?? 0}`
        );
        this.#setState('ATTACHED', 'embedded Qt window confirmed by GetParent');
        return this.snapshot();
      }

      const hostHwnd = this.windows.hostHwnd ?? (await this.#awaitWorkspaceMeasured());

      this.#setState('ATTACHING', 'attach requested');
      if (!this.qt.send({ type: 'attach', parentHwnd: hostHwnd })) {
        throw new Error('could not write the attach command to Qt stdin');
      }

      const attached = await this.#waitFor('attached', 8000);
      const childHwnd = typeof attached.hwnd === 'string' ? attached.hwnd : null;
      if (childHwnd === null || !HEX_HWND.test(childHwnd)) {
        throw new Error(`Qt reported an invalid HWND: ${String(attached.hwnd)}`);
      }
      this.#qtHwnd = childHwnd;
      if (typeof attached.style === 'string') {
        this.log('info', 'qt', `attached style ${attached.style}`);
      }

      // The relationship is verified natively, not taken on faith from the event.
      const verification = this.windows.verifyChild(childHwnd);
      if (!verification.isChildOfHost) {
        throw new Error(
          `GetParent(${childHwnd}) = ${verification.parentHwnd}, expected host ${hostHwnd}`
        );
      }

      const info = this.windows.registerChild(childHwnd);
      this.windows.setVisible(this.#activeTab === 'qt');
      this.log(
        'info',
        'native',
        `child registered ${childHwnd} client=${info.childClientSize?.width ?? 0}x${info.childClientSize?.height ?? 0} childDpi=${info.childDpi ?? 'n/a'}`
      );
      this.windows.raiseHost();
      // Proof that the workspace rectangle belongs to Qt and not to the web
      // content that shares it: this is the question Windows answers on click.
      //
      // The raise is asynchronous, and Chromium re-raises its content window when the
      // page relayouts after the workspace is resized, so a hit-test taken in the same
      // tick can legitimately report the web content even though the 500 ms guard puts
      // the host back on top a moment later. Ask again after a beat instead of recording
      // a transient state as the answer.
      let hit = this.windows.hitTestHost();
      for (let attempt = 0; attempt < 3 && !(hit.isChild || hit.isHost); attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 150));
        this.windows.raiseHost();
        hit = this.windows.hitTestHost();
      }
      this.log(
        hit.isChild || hit.isHost ? 'info' : 'warn',
        'native',
        hit.isChild || hit.isHost
          ? `workspace hit-test -> ${hit.className} (${hit.hwnd})`
          : `workspace hit-test -> ${hit.className} (${hit.hwnd}) -- web content is above the host`
      );
      this.#setState('ATTACHED', 'Qt confirmed attach and GetParent matched the host');
      return this.snapshot();
    } catch (error) {
      this.#fail('attach', error);
      return this.snapshot();
    } finally {
      this.#busy = false;
    }
  }

  async detach(): Promise<DemoSnapshot> {
    if (this.#busy) {
      return this.snapshot();
    }
    if (!this.machine.isAttached()) {
      this.log('warn', 'electron', 'detach ignored: Qt is not attached');
      return this.snapshot();
    }

    this.#busy = true;
    try {
      this.#setState('DETACHING', 'detach requested');
      if (!this.qt.send({ type: 'detach' })) {
        throw new Error('could not write the detach command to Qt stdin');
      }
      await this.#waitFor('detached', 8000);
      this.#finishDetach('Qt confirmed detach');
      return this.snapshot();
    } catch (error) {
      this.#fail('detach', error);
      return this.snapshot();
    } finally {
      this.#busy = false;
    }
  }

  async show(): Promise<DemoSnapshot> {
    if (!this.machine.isAttached()) {
      this.log('warn', 'electron', 'show ignored: Qt is not attached');
      return this.snapshot();
    }
    this.windows.setVisible(true);
    this.windows.raiseHost();
    this.log('info', 'native', 'host window shown');
    return this.snapshot();
  }

  async hide(): Promise<DemoSnapshot> {
    if (!this.machine.isAttached()) {
      this.log('warn', 'electron', 'hide ignored: Qt is not attached');
      return this.snapshot();
    }
    this.windows.setVisible(false);
    this.log('info', 'native', 'host window hidden (Qt process kept alive)');
    return this.snapshot();
  }

  /**
   * The shell's surface was exposed again: restored from minimized, uncovered by
   * another window, or brought back to the foreground. Windows discarded the
   * child's pixels while it was hidden, and nothing tells Qt to repaint -- this
   * is the "dirty areas" bug that used to be worked around by hiding and showing
   * the workspace by hand.
   *
   * Coalesced, because activation produces a burst of focus/show/restore events.
   */
  notifyExposed(reason: string): void {
    if (!this.machine.isAttached() || !this.windows.hostVisible) {
      return;
    }
    this.#exposeReasons.add(reason);
    if (this.#exposeTimer !== null) {
      return;
    }
    this.#exposeTimer = setTimeout(() => {
      this.#exposeTimer = null;
      const reasons = [...this.#exposeReasons].join('+');
      this.#exposeReasons.clear();
      if (!this.machine.isAttached() || !this.windows.hostVisible) {
        return;
      }
      try {
        // Z-order first: Chromium may have re-created its content window while we
        // were in the background, and a repaint into a covered child helps nobody.
        const raised = this.windows.raiseHost();
        const hit = this.windows.hitTestHost();
        const sent = this.qt.send({ type: 'expose', reason: reasons });
        this.log(
          sent ? 'info' : 'warn',
          'native',
          `expose ${reasons}: repaint requested, host ${raised.raised ? 'raised' : 'already on top'}, ` +
            `hit ${hit.className}`
        );
      } catch (error) {
        this.log('warn', 'native', `expose ${reasons} failed: ${String(error)}`);
      }
    }, 120);
    this.#exposeTimer.unref?.();
  }

  #exposeTimer: NodeJS.Timeout | null = null;
  #exposeReasons = new Set<string>();

  async focus(): Promise<DemoSnapshot> {
    if (!this.machine.isAttached()) {
      this.log('warn', 'electron', 'focus ignored: Qt is not attached');
      return this.snapshot();
    }
    try {
      const result = this.windows.focusHost();
      this.log(result.focused ? 'info' : 'warn', 'native', `focus: ${result.message}`);
    } catch (error) {
      this.#fail('focus', error);
    }
    return this.snapshot();
  }

  async ping(): Promise<DemoSnapshot> {
    if (!this.qt.isRunning()) {
      this.log('warn', 'electron', 'ping ignored: Qt is not running');
      return this.snapshot();
    }
    try {
      this.qt.send({ type: 'ping' });
      const pong = await this.#waitFor('pong', 4000);
      this.log('info', 'qt', `pong pid=${String(pong.pid ?? '?')}`);
      this.#recordQtGl(pong.gl);
    } catch (error) {
      this.#fail('ping', error);
    }
    return this.snapshot();
  }

  /**
   * The launch handshake (docs/HQDFM-LITE.md §3.2): token, user id, an optional
   * Gerber directory and the host's theme preference travel as an argument
   * *array*, never as a shell string, so a path may contain spaces and Chinese
   * characters. The token is never logged -- only whether one was supplied, and
   * by whom.
   */
  #launchArguments(): string[] {
    const args: string[] = [];
    let token = this.#sessionInput.token;
    let userId = this.#sessionInput.userId;
    if (token === null) {
      // §3.1: DSH owns the account. If the user did not type a token into the
      // session bar, reuse the one the shell's own login already produced.
      const credentials = readDshCredentials();
      if (credentials !== null) {
        token = credentials.token;
        userId = userId ?? credentials.userId;
        this.log(
          'info',
          'electron',
          `session token taken from ${credentials.source} (userId ${credentials.userId})`
        );
      }
    }
    if (token !== null) {
      args.push('--dsh-token', token);
    }
    if (userId !== null) {
      args.push('--dsh-user-id', userId);
    }
    if (this.#sessionInput.gerberPath !== null) {
      args.push('--gerber-path', this.#sessionInput.gerberPath);
    }
    // The host's own theme preference travels with the launch: Electron's
    // `nativeTheme.shouldUseDarkColors` is the host's answer to "light or dark".
    // Qt only displays what it received (`--theme light|dark`).
    const theme: HostTheme = nativeTheme.shouldUseDarkColors ? 'dark' : 'light';
    args.push('--theme', theme);
    this.log(
      'info',
      'electron',
      `session launch: token=${token === null ? 'absent' : 'provided'} ` +
        `user=${userId ?? '-'} gerber=${this.#sessionInput.gerberPath ?? '-'} theme=${theme}`
    );
    return args;
  }

  /** Stores what the web layer wants the next launch to carry (§3.2). */
  setSession(input: SessionInput): DemoSnapshot {
    const merge = (next: string | null | undefined, previous: string | null): string | null => {
      if (next === undefined) {
        return previous;
      }
      const trimmed = (next ?? '').trim();
      return trimmed.length > 0 ? trimmed : null;
    };
    this.#sessionInput = {
      token: merge(input.token, this.#sessionInput.token),
      userId: merge(input.userId, this.#sessionInput.userId),
      gerberPath: merge(input.gerberPath, this.#sessionInput.gerberPath),
    };
    this.log(
      'info',
      'electron',
      `session input: token=${this.#sessionInput.token === null ? 'absent' : 'provided'} ` +
        `user=${this.#sessionInput.userId ?? '-'} gerber=${this.#sessionInput.gerberPath ?? '-'}`
    );
    this.#broadcast();
    return this.snapshot();
  }

  /**
   * Runtime Gerber switch (§4.3): the same process, a different set of files. The
   * reply is Qt's `gerber-opened` event, which carries either the new layer list or
   * the rejected path plus the one that is still loaded.
   */
  async openGerber(gerberPath: string): Promise<DemoSnapshot> {
    const target = gerberPath.trim();
    if (target.length === 0) {
      this.log('warn', 'electron', 'open-gerber ignored: empty path');
      return this.snapshot();
    }
    if (!this.qt.isRunning()) {
      this.log('warn', 'electron', 'open-gerber ignored: Qt is not running');
      return this.snapshot();
    }
    if (!this.#controlChannel) {
      this.log('warn', 'electron', 'open-gerber ignored: this Qt program has no control channel');
      return this.snapshot();
    }

    const previous = this.#sessionInput.gerberPath;
    try {
      this.#sessionInput.gerberPath = target;
      if (!this.qt.send({ type: 'open-gerber', path: target })) {
        throw new Error('could not write open-gerber to Qt stdin');
      }
      const event = await this.#waitFor('gerber-opened', 10000);
      if (event.ok === true) {
        this.log(
          'info',
          'qt',
          `gerber switched: ${countOf(event.layerCount)} layers from ${String(event.gerberPath ?? target)}`
        );
      } else {
        // §4.3: a rejected switch leaves the previous set loaded, so that is what
        // the next launch must carry too -- otherwise the pane and the arguments
        // would disagree after a restart.
        this.#sessionInput.gerberPath = previous;
        this.log(
          'warn',
          'qt',
          `gerber rejected: ${String(event.error ?? 'unknown')} ` +
            `${String(event.errorMessage ?? '')} (still showing ${String(event.keptPath ?? '-')})`
        );
      }
    } catch (error) {
      this.#fail('open-gerber', error);
    }
    return this.snapshot();
  }

  /** Native directory picker; the renderer never sees a filesystem API. */
  async pickGerberDir(): Promise<string | null> {
    const window = this.#renderer;
    if (window === null || window.isDestroyed()) {
      return null;
    }
    const result = await dialog.showOpenDialog(window, {
      title: 'Choose a Gerber directory',
      properties: ['openDirectory'],
    });
    if (result.canceled || result.filePaths.length === 0) {
      return null;
    }
    return result.filePaths[0];
  }

  /**
   * `session-report` (launch handshake, possibly twice: "checking" then the verdict)
   * and `gerber-opened` (runtime switch) share one shape. Only fields Qt actually
   * sent are applied; a rejected switch keeps the layers that are still loaded so
   * the UI never claims an empty workspace.
   */
  #applySessionEvent(event: QtEvent): void {
    const ok = event.ok !== false;
    const tokenStatusRaw = event.tokenStatus;
    const tokenStatus =
      typeof tokenStatusRaw === 'string' && TOKEN_STATUSES.includes(tokenStatusRaw as SessionTokenStatus)
        ? (tokenStatusRaw as SessionTokenStatus)
        : this.#session.tokenStatus;
    const tokenSourceRaw = event.tokenSource;
    const tokenSource =
      typeof tokenSourceRaw === 'string' && SOURCES.includes(tokenSourceRaw as SessionSource)
        ? (tokenSourceRaw as SessionSource)
        : this.#session.tokenSource;
    const gerberSourceRaw = event.gerberSource;
    const gerberSource =
      ok && typeof gerberSourceRaw === 'string' && SOURCES.includes(gerberSourceRaw as SessionSource)
        ? (gerberSourceRaw as SessionSource)
        : this.#session.gerberSource;
    const themeRaw = event.theme;
    const theme =
      typeof themeRaw === 'string' && HOST_THEMES.includes(themeRaw as HostTheme)
        ? (themeRaw as HostTheme)
        : this.#session.theme;

    const error = ok
      ? null
      : `${nonEmpty(event.error) ?? 'error'}: ${nonEmpty(event.errorMessage) ?? ''}`.trim();

    this.#session = {
      tokenStatus,
      tokenDetail: nonEmpty(event.tokenDetail) ?? this.#session.tokenDetail,
      tokenProvided: event.tokenProvided === true,
      tokenSource,
      userId: nonEmpty(event.userId),
      theme,
      gerberPath: ok ? nonEmpty(event.gerberPath) : this.#session.gerberPath,
      gerberSource,
      gerberOk: ok ? event.gerberOk === true : this.#session.gerberOk,
      layerCount: ok ? countOf(event.layerCount) : this.#session.layerCount,
      fileCount: ok ? countOf(event.fileCount) : this.#session.fileCount,
      otherFileCount: ok ? countOf(event.otherFileCount) : this.#session.otherFileCount,
      totalBytes: ok ? countOf(event.totalBytes) : this.#session.totalBytes,
      layers: ok ? parseLayers(event.layers) : this.#session.layers,
      error,
      updatedAt: new Date().toISOString(),
    };

    if (ok) {
      this.log(
        'info',
        'qt',
        `session: token ${this.#session.tokenStatus} · ${this.#session.layerCount} layers · ` +
          `${this.#session.gerberPath ?? '-'} (${this.#session.gerberSource})`
      );
    } else {
      this.log('warn', 'qt', `gerber rejected: ${error}`);
    }
  }

  /**
   * `pong` carries the Qt window's GL state as "vendor|renderer|version|frames|error".
   * Kept on the snapshot so a check can sample it without another round trip, and
   * logged once so the terminal shows which GL implementation the Qt side got.
   */
  #recordQtGl(raw: unknown): void {
    if (typeof raw !== 'string') {
      return;
    }
    const [vendor = '', renderer = '', version = '', frames = '0', error = ''] = raw.split('|');
    const parsed = Number(frames);
    const previous = this.#qtGl;
    this.#qtGl = {
      vendor,
      renderer,
      version,
      frames: Number.isFinite(parsed) ? parsed : 0,
      error,
      sampledAt: new Date().toLocaleTimeString('en-GB', { hour12: false }),
    };
    if (previous === null || previous.renderer !== renderer) {
      this.log(
        error ? 'warn' : 'info',
        'qt',
        error
          ? `gl surface error: ${error}`
          : `gl surface: ${vendor} / ${renderer} / ${version}`
      );
    }
  }

  #qtGl: QtGlInfo | null = null;

  async terminate(): Promise<DemoSnapshot> {
    if (!this.qt.isRunning()) {
      this.log('warn', 'electron', 'terminate ignored: Qt is not running');
      return this.snapshot();
    }
    this.#busy = true;
    try {
      this.log('warn', 'electron', 'force terminating Qt (crash test path)');
      const exit = new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 5000);
        this.qt.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
      this.qt.forceKill();
      await exit;
      return this.snapshot();
    } finally {
      this.#busy = false;
    }
  }

  /**
   * AC-19 probe. Opens the Qt-owned modal dialog through the control channel and
   * reports the native window Qt actually created for it: a Qt modal dialog stays
   * a top-level window (owned by the Qt main window) even when that main window is
   * a child of our host, so the caller can document/assert that instead of
   * guessing.
   */
  async probeQtDialog(): Promise<Record<string, unknown>> {
    if (!this.qt.isRunning()) {
      throw new Error('Qt is not running');
    }
    this.qt.send({ type: 'dialog' });
    const event = await this.#waitFor('dialog-opened', 8000);
    this.log('info', 'qt', `dialog opened ${String(event.dialogHwnd)} (owner ${String(event.ownerHwnd)})`);
    return event as Record<string, unknown>;
  }

  async closeProbeQtDialog(): Promise<boolean> {
    if (!this.qt.isRunning()) {
      return false;
    }
    this.qt.send({ type: 'close-dialog' });
    const event = await this.#waitFor('dialog-closed', 5000);
    return event.closed === true;
  }

  async restart(): Promise<DemoSnapshot> {
    if (this.qt.isRunning()) {
      await this.terminate();
      // Give Windows a moment to release the process slot before relaunching.
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return this.launch();
  }

  // -------------------------------------------------------------------------
  // Teardown
  // -------------------------------------------------------------------------

  async shutdown(): Promise<void> {
    this.log('info', 'electron', `shutdown (policy=${this.#shutdownPolicy})`);
    if (this.machine.isAttached()) {
      if (this.#shutdownPolicy === 'detach') {
        try {
          this.qt.send({ type: 'detach' });
          await this.#waitFor('detached', 3000).catch(() => undefined);
          this.windows.unregisterChild();
        } catch {
          // fall through to termination
        }
      }
    }
    if (this.qt.isRunning()) {
      this.qt.requestQuit();
      const exited = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), 2000);
        this.qt.once('exit', () => {
          clearTimeout(timer);
          resolve(true);
        });
      });
      if (!exited) {
        this.log('warn', 'electron', 'Qt did not exit in time; forcing termination');
        this.qt.forceKill();
        await new Promise((resolve) => setTimeout(resolve, 400));
      }
    }
    this.qt.dispose();
    this.windows.shutdown();
    this.machine.reset('application shutdown');
  }

  /** Safety net: never leave an orphaned Qt process behind. */
  killRemainingProcesses(): void {
    if (this.qt.isRunning()) {
      this.qt.forceKill();
    }
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  async #awaitWorkspaceMeasured(): Promise<string> {
    // The renderer reports the workspace rectangle once, from a ResizeObserver. If
    // attach arrives before that report -- which is what a cold packaged start looks
    // like -- failing straight away would make the very first attach of a fresh
    // install fail for no good reason. Give the measurement a moment to land.
    const deadline = Date.now() + 5000;
    while (this.windows.bounds === null && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return this.#ensureHostBeforeAttach();
  }

  #ensureHostBeforeAttach(): string {
    const bounds = this.windows.bounds;
    if (bounds === null) {
      throw new Error('the workspace has not been measured yet');
    }
    const info = this.windows.ensureHost(bounds);
    return info.hostHwnd;
  }

  #finishDetach(reason: string): void {
    this.windows.unregisterChild();
    this.windows.setVisible(false);
    this.#setState('READY', reason);
  }

  #setState(next: LifecycleState, reason: string): void {
    if (!this.machine.transition(next, reason)) {
      this.log('warn', 'electron', `state machine refused ${this.machine.state} -> ${next}`);
    }
  }

  #fail(operation: string, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    this.#error = `${operation}: ${message}`;
    this.log('error', 'electron', `${operation} failed: ${message}`);
    this.#setState('ERROR', `${operation} failed`);
    this.#broadcast();
  }

  #handleQtEvent(event: QtEvent): void {
    this.#lastQtEvent = event.type;

    const buffered = this.#buffer.findIndex((candidate) => candidate.type === event.type);
    if (this.#waiter !== null && this.#waiter.event === event.type && this.#waiter.predicate(event)) {
      const waiter = this.#waiter;
      this.#waiter = null;
      clearTimeout(waiter.timer);
      waiter.resolve(event);
    } else if (this.#waiter === null && buffered === -1 && AWAITABLE.has(event.type)) {
      this.#buffer.push(event);
      if (this.#buffer.length > 16) {
        this.#buffer.shift();
      }
    }

    switch (event.type) {
      case 'error': {
        const code = typeof event.code === 'string' ? event.code : 'UNKNOWN';
        const message = typeof event.message === 'string' ? event.message : '(no message)';
        this.#error = `${code}: ${message}`;
        this.log('error', 'qt', `${code}: ${message}`);
        if (this.machine.state === 'ATTACHING' || this.machine.state === 'DETACHING') {
          this.#setState('ERROR', `Qt reported ${code}`);
        }
        break;
      }
      case 'detached': {
        const origin = typeof event.origin === 'string' ? event.origin : 'unknown';
        this.log('info', 'qt', `detached (origin=${origin})`);
        if (origin === 'qt-ui' && this.machine.isAttached()) {
          // The user pressed "Detach" inside the Qt UI: do the same bookkeeping.
          this.#finishDetach('detached from the Qt UI');
        }
        break;
      }
      case 'attached':
      case 'ready':
      case 'closed':
        break;
      case 'session-report':
      case 'gerber-opened':
        this.#applySessionEvent(event);
        break;
      default:
        this.log('info', 'qt', `event '${event.type}'`);
        break;
    }
    this.#broadcast();
  }

  #handleQtExit(code: number | null, signal: NodeJS.Signals | null, expected: boolean): void {
    const reason = `Qt exited (code=${String(code)} signal=${String(signal)} expected=${expected})`;
    this.log(expected ? 'info' : 'error', 'electron', reason);

    if (this.#waiter !== null) {
      const waiter = this.#waiter;
      this.#waiter = null;
      clearTimeout(waiter.timer);
      waiter.reject(new Error(`Qt exited while waiting for '${waiter.event}'`));
    }

    // Drop every reference to the dead process' window before the UI can reuse it.
    try {
      this.windows.unregisterChild();
    } catch {
      // The host may already be gone; nothing to clean up.
    }
    this.#qtHwnd = null;
    this.#qtAwareness = null;
    this.#buffer.length = 0;
    this.windows.setVisible(false);

    this.#setState('EXITED', reason);
  }

  #waitFor(event: string, timeoutMs: number): Promise<QtEvent> {
    if (this.#waiter !== null) {
      return Promise.reject(new Error(`already waiting for '${this.#waiter.event}'`));
    }

    const buffered = this.#buffer.findIndex((candidate) => candidate.type === event);
    if (buffered >= 0) {
      const [queued] = this.#buffer.splice(buffered, 1);
      return Promise.resolve(queued);
    }

    return new Promise<QtEvent>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#waiter = null;
        reject(new Error(`timed out after ${timeoutMs}ms waiting for '${event}'`));
      }, timeoutMs);
      this.#waiter = { event, predicate: () => true, resolve, reject, timer };
    });
  }
}

// ---------------------------------------------------------------------------
// IPC surface
// ---------------------------------------------------------------------------

function assertBounds(value: unknown): WorkspaceBounds {
  if (value === null || typeof value !== 'object') {
    throw new TypeError('bounds must be an object');
  }
  const candidate = value as Partial<WorkspaceBounds>;
  const fields: Array<keyof WorkspaceBounds> = ['x', 'y', 'width', 'height', 'devicePixelRatio'];
  for (const field of fields) {
    const number = candidate[field];
    if (typeof number !== 'number' || !Number.isFinite(number)) {
      throw new TypeError(`bounds.${field} must be a finite number`);
    }
  }
  const bounds = candidate as WorkspaceBounds;
  if (bounds.width <= 0 || bounds.height <= 0 || bounds.width > 20000 || bounds.height > 20000) {
    throw new RangeError('bounds size out of range');
  }
  if (Math.abs(bounds.x) > 50000 || Math.abs(bounds.y) > 50000) {
    throw new RangeError('bounds origin out of range');
  }
  if (bounds.devicePixelRatio <= 0 || bounds.devicePixelRatio > 8) {
    throw new RangeError('bounds.devicePixelRatio out of range');
  }
  return bounds;
}

const TABS: TabId[] = ['home', 'qt', 'another'];

/** Every field is optional and every field may be null (meaning "clear it"). */
function assertSessionInput(value: unknown): SessionInput {
  if (value === null || typeof value !== 'object') {
    throw new TypeError('session input must be an object');
  }
  const candidate = value as Record<string, unknown>;
  const input: SessionInput = {};
  for (const field of ['token', 'userId', 'gerberPath'] as const) {
    if (!(field in candidate)) {
      continue;
    }
    const raw = candidate[field];
    if (raw !== null && typeof raw !== 'string') {
      throw new TypeError(`session.${field} must be a string or null`);
    }
    if (typeof raw === 'string' && raw.length > 4096) {
      throw new RangeError(`session.${field} is too long`);
    }
    input[field] = raw as string | null;
  }
  return input;
}

function assertTab(value: unknown): TabId {
  if (typeof value !== 'string' || !TABS.includes(value as TabId)) {
    throw new TypeError(`tab must be one of ${TABS.join(', ')}`);
  }
  return value as TabId;
}

export function registerIpc(runtime: DemoRuntime): void {
  ipcMain.handle(IPC.getSnapshot, () => runtime.snapshot());
  ipcMain.handle(IPC.initHost, (_event, bounds: unknown) => runtime.initHost(assertBounds(bounds)));
  ipcMain.handle(IPC.setBounds, (_event, bounds: unknown) => {
    runtime.setBounds(assertBounds(bounds));
  });
  ipcMain.handle(IPC.launch, () => runtime.launch());
  ipcMain.handle(IPC.attach, () => runtime.attach());
  ipcMain.handle(IPC.detach, () => runtime.detach());
  ipcMain.handle(IPC.show, () => runtime.show());
  ipcMain.handle(IPC.hide, () => runtime.hide());
  ipcMain.handle(IPC.focus, () => runtime.focus());
  ipcMain.handle(IPC.restart, () => runtime.restart());
  ipcMain.handle(IPC.terminate, () => runtime.terminate());
  ipcMain.handle(IPC.ping, () => runtime.ping());
  ipcMain.handle(IPC.setSession, (_event, input: unknown) => runtime.setSession(assertSessionInput(input)));
  ipcMain.handle(IPC.openGerber, (_event, gerberPath: unknown) => {
    if (typeof gerberPath !== 'string') {
      throw new TypeError('gerberPath must be a string');
    }
    return runtime.openGerber(gerberPath);
  });
  ipcMain.handle(IPC.pickGerberDir, () => runtime.pickGerberDir());
  ipcMain.handle(IPC.setActiveTab, (_event, tab: unknown) => runtime.setActiveTab(assertTab(tab)));

  ipcMain.handle(IPC.windowMinimize, () => {
    runtime.windows.browserWindow?.minimize();
  });
  ipcMain.handle(IPC.windowMaximize, () => {
    const window = runtime.windows.browserWindow;
    if (window === null) {
      return;
    }
    if (window.isMaximized()) {
      window.unmaximize();
    } else {
      window.maximize();
    }
  });
  ipcMain.handle(IPC.windowClose, () => {
    runtime.windows.browserWindow?.close();
  });
}
