// Types shared by the Electron main process, the preload bridge and the React
// renderer. Keeping one definition avoids the usual IPC type drift.

export type LifecycleState =
  | 'STOPPED'
  | 'STARTING'
  | 'READY'
  | 'ATTACHING'
  | 'ATTACHED'
  | 'DETACHING'
  | 'EXITED'
  | 'ERROR';

export type TabId = 'home' | 'qt' | 'another';

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface WorkspaceBounds extends Rect {
  devicePixelRatio: number;
}

export interface Size {
  width: number;
  height: number;
}

export type LogSource = 'electron' | 'native' | 'qt' | 'ui';
export type LogLevel = 'info' | 'warn' | 'error';

export interface LogEntry {
  id: number;
  at: string;
  level: LogLevel;
  source: LogSource;
  message: string;
}

export interface NativeOperationResult {
  ok: boolean;
  operation: string;
  message: string;
  at: string;
}

export type CompositorMode = 'A' | 'B' | 'C' | 'D';

export interface CompositorInfo {
  mode: CompositorMode;
  label: string;
  switches: string[];
  expectation: string;
}

export interface GpuDeviceInfo {
  vendorId?: number;
  deviceId?: number;
  vendorString?: string;
  deviceString?: string;
  driverVersion?: string;
}

export interface GpuInfo {
  collectedAt: string;
  featureStatus: Record<string, string>;
  devices: GpuDeviceInfo[];
  auxAttributes: Record<string, unknown>;
}

/**
 * Live state of the Qt window's own OpenGL surface, as reported by the Qt process
 * in its `pong` reply. `frames` is the number of GL frames it has drawn since
 * start, so two samples a second apart prove the animation is really running.
 */
export interface QtGlInfo {
  vendor: string;
  renderer: string;
  version: string;
  frames: number;
  error: string;
  sampledAt: string;
}

/**
 * The DSH session handed to the Qt app: a token that establishes the business
 * context and a Gerber directory to load. The Qt side owns the truth -- it
 * validates the token against the service and scans the directory -- and reports
 * the result back over the control channel; this type is that report.
 *
 * The token itself is never part of it: `tokenStatus` is the verdict, not the
 * secret (docs/HQDFM-LITE.md §5.3).
 */
export type SessionTokenStatus =
  | 'not-supplied'
  | 'checking'
  | 'valid'
  | 'invalid'
  | 'unavailable';

export type SessionSource = 'launch' | 'runtime' | 'none';

/**
 * The host's light/dark theme preference as echoed back by the Qt app. Qt reports
 * `not-supplied` when the launch carried no `--theme`, and `unknown` when the value
 * was not `light` or `dark`.
 */
export type HostTheme = 'light' | 'dark' | 'unknown' | 'not-supplied';

export interface GerberLayerInfo {
  file: string;
  layer: string;
  kind: string;
  bytes: number;
}

export interface SessionInfo {
  tokenStatus: SessionTokenStatus;
  tokenDetail: string;
  tokenProvided: boolean;
  tokenSource: SessionSource;
  userId: string | null;
  /** Host theme preference echoed by Qt after the launch hand-off. */
  theme: HostTheme;
  gerberPath: string | null;
  gerberSource: SessionSource;
  gerberOk: boolean;
  layerCount: number;
  fileCount: number;
  otherFileCount: number;
  totalBytes: number;
  layers: GerberLayerInfo[];
  error: string | null;
  updatedAt: string;
}

/** What the web layer tells the shell before the next launch. */
export interface SessionInput {
  token?: string | null;
  userId?: string | null;
  gerberPath?: string | null;
}


export interface DemoSnapshot {
  state: LifecycleState;
  previousState: LifecycleState | null;
  pid: number | null;
  qtHwnd: string | null;
  hostHwnd: string | null;
  windowHwnd: string | null;
  attached: boolean;
  hostVisible: boolean;
  workspace: WorkspaceBounds | null;
  dpi: number | null;
  scaleFactor: number | null;
  devicePixelRatio: number | null;
  dprMatchesHost: boolean | null;
  hostClientSize: Size | null;
  childClientSize: Size | null;
  hostAwareness: string | null;
  qtAwareness: string | null;
  lastNativeResult: NativeOperationResult | null;
  lastQtEvent: string | null;
  activeTab: TabId;
  addonPath: string | null;
  qtExecutable: string | null;
  compositor: CompositorInfo;
  gpu: GpuInfo | null;
  qtGl: QtGlInfo | null;
  session: SessionInfo;
  log: LogEntry[];
  error: string | null;
}

export interface HostInitResult {
  hostHwnd: string;
  dpi: number;
  scaleFactor: number;
  dprMatchesHost: boolean;
}

export type RendererCommand =
  | { type: 'select-tab'; tab: TabId }
  | { type: 'notify'; message: string };

export interface EmbedApi {
  getSnapshot(): Promise<DemoSnapshot>;
  initHost(bounds: WorkspaceBounds): Promise<HostInitResult>;
  setBounds(bounds: WorkspaceBounds): Promise<void>;
  launch(): Promise<DemoSnapshot>;
  attach(): Promise<DemoSnapshot>;
  detach(): Promise<DemoSnapshot>;
  show(): Promise<DemoSnapshot>;
  hide(): Promise<DemoSnapshot>;
  focus(): Promise<DemoSnapshot>;
  restart(): Promise<DemoSnapshot>;
  terminate(): Promise<DemoSnapshot>;
  ping(): Promise<DemoSnapshot>;
  setSession(input: SessionInput): Promise<DemoSnapshot>;
  openGerber(gerberPath: string): Promise<DemoSnapshot>;
  pickGerberDir(): Promise<string | null>;
  setActiveTab(tab: TabId): Promise<void>;
  minimize(): Promise<void>;
  maximize(): Promise<void>;
  close(): Promise<void>;
  onSnapshot(listener: (snapshot: DemoSnapshot) => void): () => void;
  onCommand(listener: (command: RendererCommand) => void): () => void;
}

export const IPC = {
  getSnapshot: 'demo:get-snapshot',
  initHost: 'demo:init-host',
  setBounds: 'demo:set-bounds',
  launch: 'demo:launch',
  attach: 'demo:attach',
  detach: 'demo:detach',
  show: 'demo:show',
  hide: 'demo:hide',
  focus: 'demo:focus',
  restart: 'demo:restart',
  terminate: 'demo:terminate',
  ping: 'demo:ping',
  setSession: 'demo:set-session',
  openGerber: 'demo:open-gerber',
  pickGerberDir: 'demo:pick-gerber-dir',
  setActiveTab: 'demo:set-active-tab',
  windowMinimize: 'window:minimize',
  windowMaximize: 'window:maximize',
  windowClose: 'window:close',
  snapshot: 'demo:snapshot',
  command: 'demo:command',
} as const;

declare global {
  interface Window {
    embedApi: EmbedApi;
  }
}
