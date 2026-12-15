/**
 * index.ts -- typed, validated wrapper around the win32_host Node-API addon.
 *
 * This module is the single place where:
 *   * HWND strings are validated before they reach native code,
 *   * renderer CSS-pixel bounds are handed to the native layer that owns the
 *     DPI conversion,
 *   * native failures are turned into errors carrying the operation name.
 *
 * It is deliberately thin. There is no cross-platform abstraction layer: this
 * package manages exactly one Win32 concept (the workspace host window) on
 * exactly one platform.
 */

import { createRequire } from 'node:module';
import * as fs from 'node:fs';
import * as path from 'node:path';

import type {
  FocusResult,
  HitTestResult,
  NativeHostInfo,
  RaiseResult,
  Rect,
  VerifyResult,
  Win32Host,
  Win32HostDiagnostics,
  Win32HostOptions,
  WindowReport,
  WorkspaceBounds,
} from './types';

export * from './types';

export type Win32HostApi = Win32Host &
  Win32HostDiagnostics & { readonly addonPath: string };

const nodeRequire = createRequire(__filename);

const HEX_HWND = /^0x[0-9A-Fa-f]{1,16}$/;

interface NativeAddon {
  create(parentHwnd: string, bounds: Record<string, number>): NativeHostInfo;
  resize(hostHwnd: string, bounds: Record<string, number>): NativeHostInfo;
  registerChild(hostHwnd: string, childHwnd: string): NativeHostInfo;
  unregisterChild(hostHwnd: string): NativeHostInfo;
  findChild(hostHwnd: string): { hwnd: string } | null;
  setVisible(hostHwnd: string, visible: boolean): { hostHwnd: string; visible: boolean };
  focus(hostHwnd: string): FocusResult;
  raise(hostHwnd: string): RaiseResult;
  hitTest(hostHwnd: string): HitTestResult;
  getInfo(hostHwnd: string): NativeHostInfo;
  destroy(hostHwnd: string): boolean;
  verify(hostHwnd: string, childHwnd: string): VerifyResult;
  describe(hwnd: string): WindowReport;
  shutdown(): { destroyed: number };
  hostCount(): number;
}

export function resolveAddonPath(explicitPath?: string): string {
  const candidates: string[] = [];
  if (explicitPath) {
    candidates.push(explicitPath);
  }
  if (process.env.WIN32_HOST_ADDON) {
    candidates.push(process.env.WIN32_HOST_ADDON);
  }
  // dist/index.js -> ../build/Release
  candidates.push(path.join(__dirname, '..', 'build', 'Release', 'win32_host.node'));
  // Source layout: packages/win32-host/index.ts
  candidates.push(path.join(__dirname, 'build', 'Release', 'win32_host.node'));
  // Bundled into another package whose cwd is the repository root.
  candidates.push(
    path.join(process.cwd(), 'packages', 'win32-host', 'build', 'Release', 'win32_host.node')
  );

  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) {
      return candidate;
    }
  }

  throw new Error(
    `win32_host.node not found. Looked in:\n  ${candidates.join('\n  ')}\n` +
      'Run "pnpm build" (or set WIN32_HOST_ADDON) first.'
  );
}

function assertHwnd(value: unknown, label: string): string {
  if (typeof value !== 'string' || !HEX_HWND.test(value)) {
    throw new TypeError(
      `${label} must be a hexadecimal HWND string such as "0x1A2B3C4D", received ${JSON.stringify(value)}`
    );
  }
  return value;
}

function normalizeBounds(bounds: Rect | WorkspaceBounds): WorkspaceBounds {
  if (bounds === null || typeof bounds !== 'object') {
    throw new TypeError('bounds must be an object {x, y, width, height}');
  }
  const { x, y, width, height } = bounds;
  const values = [x, y, width, height];
  if (!values.every((value) => typeof value === 'number' && Number.isFinite(value))) {
    throw new TypeError('bounds must contain finite numbers for x, y, width and height');
  }
  if (width <= 0 || height <= 0) {
    throw new RangeError('bounds width and height must be greater than zero');
  }

  const dpr = (bounds as WorkspaceBounds).devicePixelRatio;
  return {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.round(width),
    height: Math.round(height),
    devicePixelRatio: typeof dpr === 'number' && Number.isFinite(dpr) && dpr > 0 ? dpr : 1,
  };
}

function toNativeBounds(bounds: WorkspaceBounds): Record<string, number> {
  return {
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    devicePixelRatio: bounds.devicePixelRatio,
  };
}

export function createWin32Host(options: Win32HostOptions = {}): Win32HostApi {
  const addonPath = resolveAddonPath(options.addonPath);
  const native = nodeRequire(addonPath) as NativeAddon;

  return {
    addonPath,

    create(parentHwnd, bounds) {
      const parent = assertHwnd(parentHwnd, 'parentHwnd');
      return native.create(parent, toNativeBounds(normalizeBounds(bounds)));
    },

    resize(hostHwnd, bounds) {
      const host = assertHwnd(hostHwnd, 'hostHwnd');
      return native.resize(host, toNativeBounds(normalizeBounds(bounds)));
    },

    registerChild(hostHwnd, childHwnd) {
      return native.registerChild(
        assertHwnd(hostHwnd, 'hostHwnd'),
        assertHwnd(childHwnd, 'childHwnd')
      );
    },

    unregisterChild(hostHwnd) {
      return native.unregisterChild(assertHwnd(hostHwnd, 'hostHwnd'));
    },

    findChild(hostHwnd) {
      return native.findChild(assertHwnd(hostHwnd, 'hostHwnd'));
    },

    setVisible(hostHwnd, visible) {
      return native.setVisible(assertHwnd(hostHwnd, 'hostHwnd'), Boolean(visible));
    },

    focus(hostHwnd) {
      return native.focus(assertHwnd(hostHwnd, 'hostHwnd'));
    },

    raise(hostHwnd) {
      return native.raise(assertHwnd(hostHwnd, 'hostHwnd'));
    },

    hitTest(hostHwnd) {
      return native.hitTest(assertHwnd(hostHwnd, 'hostHwnd'));
    },

    getInfo(hostHwnd) {
      return native.getInfo(assertHwnd(hostHwnd, 'hostHwnd'));
    },

    destroy(hostHwnd) {
      native.destroy(assertHwnd(hostHwnd, 'hostHwnd'));
    },

    verify(hostHwnd, childHwnd) {
      return native.verify(
        assertHwnd(hostHwnd, 'hostHwnd'),
        assertHwnd(childHwnd, 'childHwnd')
      );
    },

    describe(hwnd) {
      return native.describe(assertHwnd(hwnd, 'hwnd'));
    },

    shutdown() {
      return native.shutdown();
    },

    hostCount() {
      return native.hostCount();
    },
  };
}
