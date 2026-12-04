// window-manager.ts -- owns the Electron BrowserWindow and the native host window
// that lives inside its client area.

import { BrowserWindow, shell } from 'electron';
import * as path from 'node:path';

import { createWin32Host, Win32HostApi, NativeHostInfo } from '@demo/win32-host';

import type {
  HostInitResult,
  NativeOperationResult,
  Size,
  WorkspaceBounds,
} from '../shared/types';

/** BrowserWindow.getNativeWindowHandle() returns raw pointer bytes. */
export function handleToHex(buffer: Buffer): string {
  if (buffer.length >= 8) {
    return `0x${buffer.readBigUInt64LE(0).toString(16).toUpperCase()}`;
  }
  return `0x${buffer.readUInt32LE(0).toString(16).toUpperCase()}`;
}

export class WindowManager {
  readonly host: Win32HostApi;

  #window: BrowserWindow | null = null;
  #hostHwnd: string | null = null;
  #bounds: WorkspaceBounds | null = null;
  #visible = true;
  #info: NativeHostInfo | null = null;
  #lastResult: NativeOperationResult | null = null;

  constructor(addonPath: string) {
    this.host = createWin32Host({ addonPath });
  }

  get browserWindow(): BrowserWindow | null {
    return this.#window;
  }

  get hostHwnd(): string | null {
    return this.#hostHwnd;
  }

  get info(): NativeHostInfo | null {
    return this.#info;
  }

  get lastResult(): NativeOperationResult | null {
    return this.#lastResult;
  }

  get hostVisible(): boolean {
    return this.#visible;
  }

  get hostClientSize(): Size | null {
    return this.#info?.clientSize ?? null;
  }

  get childClientSize(): Size | null {
    return this.#info?.childClientSize ?? null;
  }

  get qtChildHwnd(): string | null {
    return this.#info?.childHwnd ?? null;
  }

  createWindow(preloadPath: string, rendererUrl: string): BrowserWindow {
    const window = new BrowserWindow({
      width: 1280,
      height: 860,
      minWidth: 960,
      minHeight: 620,
      show: false,
      frame: false, // React renders the title bar: renderer coords == client coords
      backgroundColor: '#0F1115',
      title: 'Native Embed Demo',
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        preload: preloadPath,
        spellcheck: false,
      },
    });

    this.#window = window;

    window.once('ready-to-show', () => window.show());

    window.webContents.setWindowOpenHandler(({ url }) => {
      void shell.openExternal(url);
      return { action: 'deny' };
    });

    window.on('closed', () => {
      this.#window = null;
    });

    void window.loadURL(rendererUrl);
    return window;
  }

  /** Native parent handle of the BrowserWindow, as a hex string. */
  nativeParentHandle(): string | null {
    if (this.#window === null || this.#window.isDestroyed()) {
      return null;
    }
    return handleToHex(this.#window.getNativeWindowHandle());
  }

  ensureHost(bounds: WorkspaceBounds): HostInitResult {
    this.#bounds = bounds;

    if (this.#hostHwnd === null) {
      const parent = this.nativeParentHandle();
      if (parent === null) {
        throw new Error('BrowserWindow is not available yet');
      }
      const info = this.#record('create', () => this.host.create(parent, bounds));
      this.#hostHwnd = info.hostHwnd;
      this.#info = info;
      return {
        hostHwnd: info.hostHwnd,
        dpi: info.dpi,
        scaleFactor: info.scaleFactor,
        dprMatchesHost: info.dprMatchesHost,
      };
    }

    const info = this.#record('resize', () => this.host.resize(this.#hostHwnd!, bounds));
    this.#info = info;
    return {
      hostHwnd: info.hostHwnd,
      dpi: info.dpi,
      scaleFactor: info.scaleFactor,
      dprMatchesHost: info.dprMatchesHost,
    };
  }

  updateBounds(bounds: WorkspaceBounds): void {
    this.#bounds = bounds;
    if (this.#hostHwnd === null) {
      return;
    }
    const info = this.#record('resize', () => this.host.resize(this.#hostHwnd!, bounds));
    this.#info = info;
  }

  get bounds(): WorkspaceBounds | null {
    return this.#bounds;
  }

  registerChild(childHwnd: string): NativeHostInfo {
    if (this.#hostHwnd === null) {
      throw new Error('cannot register a child before the host window exists');
    }
    const info = this.#record('registerChild', () =>
      this.host.registerChild(this.#hostHwnd!, childHwnd)
    );
    this.#info = info;
    return info;
  }

  unregisterChild(): void {
    if (this.#hostHwnd === null) {
      return;
    }
    const info = this.#record('unregisterChild', () => this.host.unregisterChild(this.#hostHwnd!));
    this.#info = info;
  }

  verifyChild(childHwnd: string) {
    if (this.#hostHwnd === null) {
      throw new Error('no host window');
    }
    return this.#record('verify', () => this.host.verify(this.#hostHwnd!, childHwnd));
  }

  setVisible(visible: boolean): void {
    this.#visible = visible;
    if (this.#hostHwnd === null) {
      return;
    }
    this.#record('setVisible', () => this.host.setVisible(this.#hostHwnd!, visible));
    // Keep the cached snapshot in sync without a second native call.
    if (this.#info !== null) {
      this.#info = { ...this.#info, visible };
    }
  }

  focusHost(): { focused: boolean; message: string } {
    if (this.#hostHwnd === null) {
      throw new Error('no host window to focus');
    }
    const window = this.#window;
    if (window !== null && !window.isDestroyed()) {
      if (window.isMinimized()) {
        window.restore();
      }
      window.focus();
    }
    const result = this.#record('focus', () => this.host.focus(this.#hostHwnd!));
    return {
      focused: result.focused,
      message: result.focused
        ? `focus moved to ${result.focusHwnd}`
        : (result.message ?? 'focus was not accepted'),
    };
  }

  describeHost(): ReturnType<Win32HostApi['describe']> | null {
    if (this.#hostHwnd === null) {
      return null;
    }
    return this.host.describe(this.#hostHwnd);
  }

  destroyHost(): void {
    if (this.#hostHwnd !== null) {
      this.#record('destroy', () => {
        this.host.destroy(this.#hostHwnd!);
        return true;
      });
      this.#hostHwnd = null;
      this.#info = null;
    }
  }

  shutdown(): void {
    try {
      this.host.shutdown();
    } catch {
      // Nothing useful can be done during teardown.
    }
    this.#hostHwnd = null;
    this.#info = null;
  }

  /**
   * Runs a native call, records its outcome for the status panel, and rethrows
   * with context so the caller can decide how to recover.
   */
  #record<T>(operation: string, action: () => T): T {
    const at = new Date().toISOString();
    try {
      const result = action();
      this.#lastResult = { ok: true, operation, message: 'ok', at };
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.#lastResult = { ok: false, operation, message, at };
      throw new Error(`${operation} failed: ${message}`);
    }
  }
}

export function defaultPreloadPath(mainDir: string): string {
  return path.join(mainDir, '..', 'preload', 'index.js');
}
