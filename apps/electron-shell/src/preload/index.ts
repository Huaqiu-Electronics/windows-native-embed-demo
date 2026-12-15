// preload/index.ts -- the only bridge between the sandboxed renderer and the
// main process.
//
// Exactly the operations the UI needs are exposed; no native addon object, no
// filesystem access and no arbitrary channel names reach the renderer.

import { contextBridge, ipcRenderer } from 'electron';

import { IPC } from '../shared/types';
import type {
  DemoSnapshot,
  EmbedApi,
  HostInitResult,
  RendererCommand,
  SessionInput,
  TabId,
  WorkspaceBounds,
} from '../shared/types';

const api: EmbedApi = {
  getSnapshot: () => ipcRenderer.invoke(IPC.getSnapshot) as Promise<DemoSnapshot>,
  initHost: (bounds: WorkspaceBounds) =>
    ipcRenderer.invoke(IPC.initHost, bounds) as Promise<HostInitResult>,
  setBounds: (bounds: WorkspaceBounds) =>
    ipcRenderer.invoke(IPC.setBounds, bounds) as Promise<void>,
  launch: () => ipcRenderer.invoke(IPC.launch) as Promise<DemoSnapshot>,
  attach: () => ipcRenderer.invoke(IPC.attach) as Promise<DemoSnapshot>,
  detach: () => ipcRenderer.invoke(IPC.detach) as Promise<DemoSnapshot>,
  show: () => ipcRenderer.invoke(IPC.show) as Promise<DemoSnapshot>,
  hide: () => ipcRenderer.invoke(IPC.hide) as Promise<DemoSnapshot>,
  focus: () => ipcRenderer.invoke(IPC.focus) as Promise<DemoSnapshot>,
  restart: () => ipcRenderer.invoke(IPC.restart) as Promise<DemoSnapshot>,
  terminate: () => ipcRenderer.invoke(IPC.terminate) as Promise<DemoSnapshot>,
  ping: () => ipcRenderer.invoke(IPC.ping) as Promise<DemoSnapshot>,
  setSession: (input: SessionInput) =>
    ipcRenderer.invoke(IPC.setSession, input) as Promise<DemoSnapshot>,
  openGerber: (gerberPath: string) =>
    ipcRenderer.invoke(IPC.openGerber, gerberPath) as Promise<DemoSnapshot>,
  pickGerberDir: () => ipcRenderer.invoke(IPC.pickGerberDir) as Promise<string | null>,
  setActiveTab: (tab: TabId) => ipcRenderer.invoke(IPC.setActiveTab, tab) as Promise<void>,
  minimize: () => ipcRenderer.invoke(IPC.windowMinimize) as Promise<void>,
  maximize: () => ipcRenderer.invoke(IPC.windowMaximize) as Promise<void>,
  close: () => ipcRenderer.invoke(IPC.windowClose) as Promise<void>,

  onSnapshot: (listener: (snapshot: DemoSnapshot) => void) => {
    const handler = (_event: unknown, snapshot: DemoSnapshot): void => listener(snapshot);
    ipcRenderer.on(IPC.snapshot, handler);
    return () => ipcRenderer.removeListener(IPC.snapshot, handler);
  },

  onCommand: (listener: (command: RendererCommand) => void) => {
    const handler = (_event: unknown, command: RendererCommand): void => listener(command);
    ipcRenderer.on(IPC.command, handler);
    return () => ipcRenderer.removeListener(IPC.command, handler);
  },
};

contextBridge.exposeInMainWorld('embedApi', api);
