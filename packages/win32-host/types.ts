/**
 * Shared public types for the Win32 host package.
 *
 * These are the single source of truth; `index.d.ts` re-exports them so the
 * package has a conventional hand-authored declaration entry point.
 */

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Bounds as measured by the renderer, in CSS pixels. */
export interface WorkspaceBounds extends Rect {
  devicePixelRatio: number;
}

export interface Size {
  width: number;
  height: number;
}

export interface NativeHostInfo {
  hostHwnd: string;
  dpi: number;
  /** dpi / 96 -- the scale factor the native layer applied. */
  scaleFactor: number;
  /** Same value, kept separate so logs show what a specific call used. */
  usedScaleFactor: number;
  /** False when the renderer's devicePixelRatio disagrees with the window DPI. */
  dprMatchesHost: boolean;
  devicePixelRatio: number;
  awareness: string;
  /** Physical pixel bounds the host window ended up with. */
  bounds: Rect;
  clientSize: Size;
  visible: boolean;
  childHwnd: string | null;
  childAwareness?: string;
  childDpi?: number;
  childClientSize?: Size;
}

export interface VerifyResult {
  hostHwnd: string;
  childHwnd: string;
  hostAlive: boolean;
  childAlive: boolean;
  parentHwnd: string;
  isChildOfHost: boolean;
  isTopLevel: boolean;
  windowRect?: Rect;
  awareness?: string;
  dpi?: number;
  className?: string;
  visible?: boolean;
}

export interface WindowReport {
  hwnd: string;
  alive: boolean;
  className?: string;
  title?: string;
  parentHwnd?: string;
  ownerHwnd?: string;
  pid?: number;
  visible?: boolean;
  enabled?: boolean;
  awareness?: string;
  dpi?: number;
  style?: string;
  exStyle?: string;
  windowRect?: Rect;
  clientRect?: Rect;
}

export interface FocusResult {
  focused: boolean;
  focusHwnd: string;
  message?: string;
}

export interface Win32Host {
  create(parentHwnd: string, bounds: Rect | WorkspaceBounds): NativeHostInfo;
  resize(hostHwnd: string, bounds: Rect | WorkspaceBounds): NativeHostInfo;
  registerChild(hostHwnd: string, childHwnd: string): NativeHostInfo;
  unregisterChild(hostHwnd: string): NativeHostInfo;
  setVisible(hostHwnd: string, visible: boolean): { hostHwnd: string; visible: boolean };
  focus(hostHwnd: string): FocusResult;
  getInfo(hostHwnd: string): NativeHostInfo;
  destroy(hostHwnd: string): void;
}

/** Diagnostics-only capabilities, used by the demo shell and the test runner. */
export interface Win32HostDiagnostics {
  verify(hostHwnd: string, childHwnd: string): VerifyResult;
  describe(hwnd: string): WindowReport;
  shutdown(): { destroyed: number };
  hostCount(): number;
}

export interface Win32HostOptions {
  /** Absolute path to win32_host.node. Falls back to env/relative lookup. */
  addonPath?: string;
}
