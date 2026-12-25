// index.ts -- Electron main entry point.
//
// Boot order: resolve native artefacts -> create the frameless shell window ->
// build the demo runtime -> register the validated IPC surface -> (optionally)
// run the automated acceptance pass.

import { app, nativeTheme, net, protocol } from 'electron';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

import { runAutotest } from './autotest';
import { applyCompositorProfile, collectGpuReport, parseCompositorMode } from './compositor';
import { DemoRuntime, registerIpc } from './ipc';
import { RENDERER_SCHEME, resolveAppPaths } from './paths';
import { WindowManager } from './window-manager';

const AUTOTEST = process.argv.includes('--demo-autotest');

app.setAppUserModelId('com.windows-native-embed-demo.shell');

// The host's theme preference follows the OS through Electron's `nativeTheme`
// (the same source Chromium's prefers-color-scheme uses) and is handed to Qt as
// `--theme light|dark` on every launch. `DEMO_THEME=light|dark` pins it so the
// automated checks assert a deterministic value instead of the desktop's setting.
const THEME_OVERRIDE = process.env.DEMO_THEME === 'light' || process.env.DEMO_THEME === 'dark' ? process.env.DEMO_THEME : null;
if (THEME_OVERRIDE !== null) {
  nativeTheme.themeSource = THEME_OVERRIDE;
}

// A GDI-rendered child HWND (the embedded Qt window) can never appear on top of
// Chromium's DirectComposition layer: that layer lives in a WS_EX_LAYERED child
// window which the DWM composites above every sibling, no matter what the z-order
// says. Turning DirectComposition off puts the web contents back into an ordinary
// redirection surface inside Chrome_RenderWidgetHostHWND, which z-order then
// applies to normally.
//
// GPU compositing is the second path that paints over native children, so the
// default profile disables that too. Which combination is actually required is an
// empirical question: `DEMO_COMPOSITOR_MODE` (A|B|C|D) selects the profile, the
// snapshot reports what Chromium ended up enabling, and `pnpm gpu-matrix` measures
// all four. See docs/gpu-experiment.md.
const COMPOSITOR = applyCompositorProfile(parseCompositorMode(process.env.DEMO_COMPOSITOR_MODE));

// A dedicated scheme gives the renderer a real, secure origin. Loading the UI
// from file:// would make CSP 'self' semantics awkward and is closer to how a
// production shell behaves.
protocol.registerSchemesAsPrivileged([
  {
    scheme: RENDERER_SCHEME,
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
  },
]);

let runtime: DemoRuntime | null = null;
let teardownStarted = false;

async function teardown(): Promise<void> {
  if (teardownStarted) {
    return;
  }
  teardownStarted = true;
  if (runtime !== null) {
    await runtime.shutdown();
    runtime.killRemainingProcesses();
  }
}

app.whenReady().then(async () => {
  const paths = resolveAppPaths();

  // Reported rather than asserted: what Chromium enabled and what we asked for are
  // two different facts, and only the first one decides whether the shell is really
  // GPU accelerated.
  const gpu = await collectGpuReport();

  protocol.handle(RENDERER_SCHEME, async (request) => {
    const url = new URL(request.url);
    const relative = decodeURIComponent(url.pathname).replace(/^\/+/, '');
    const resolved = path.resolve(paths.shellRoot, relative);
    if (process.env.DEMO_DEBUG_PROTOCOL === '1') {
      console.log(`[protocol] ${request.url} -> ${resolved}`);
    }
    if (resolved !== paths.shellRoot && !resolved.startsWith(paths.shellRoot + path.sep)) {
      return new Response('forbidden', { status: 403 });
    }
    try {
      return await net.fetch(pathToFileURL(resolved).toString());
    } catch {
      return new Response('not found', { status: 404 });
    }
  });

  const windows = new WindowManager(paths.addon);
  runtime = new DemoRuntime({
    windows,
    qtExecutable: paths.qtExecutable,
    shutdownPolicy: process.env.DEMO_SHUTDOWN_POLICY === 'detach' ? 'detach' : 'terminate',
    compositor: COMPOSITOR,
    gpu,
  });

  const window = windows.createWindow(paths.preload, paths.rendererUrl);
  runtime.attachRenderer(window);
  registerIpc(runtime);

  // Presentation recovery. While the shell is minimized or covered, Windows throws
  // away the child's pixels; when it comes back Qt still believes its backing store
  // is valid, so nothing repaints and the workspace shows a clock on black. These
  // are the transitions that actually restore a surface -- `resize` is handled by
  // the renderer's bounds report, which already forces a repaint.
  window.on('restore', () => runtime?.notifyExposed('restore'));
  window.on('show', () => runtime?.notifyExposed('show'));
  // Focus is deliberately not an expose. It does not destroy the child's surface,
  // and inside the workspace focus ping-pongs between the embedded Qt window and
  // Chromium's content window, so every click produced a 'focus' here -- which
  // turned into a full repaint of the whole Qt window and read as the pane blinking.
  // The transitions that really lose pixels are restore/show (above) and resize.

  runtime.log('info', 'electron', `addon   ${paths.addon}`);
  runtime.log('info', 'electron', `qt exe  ${paths.qtExecutable}`);
  runtime.log('info', 'electron', `electron ${process.versions.electron} · chrome ${process.versions.chrome}`);
  runtime.log(
    'info',
    'electron',
    `compositor ${COMPOSITOR.mode}: ${COMPOSITOR.label} [${COMPOSITOR.switches.join(', ') || 'defaults'}]`
  );
  runtime.log(
    'info',
    'electron',
    `gpu ${gpu.devices.map((device) => device.deviceString ?? 'unknown').join(' | ') || 'no device'} · ` +
      `gpu_compositing=${gpu.featureStatus.gpu_compositing ?? '?'} webgl=${gpu.featureStatus.webgl ?? '?'}`
  );

  // Renderer console output is forwarded to the main process log: without this a
  // failed bundle load is just a blank window with no explanation.
  window.webContents.on('console-message', (...args: unknown[]) => {
    // Electron 38 emits (event, level, message, line, sourceId); newer builds may
    // pass a details object instead, so accept both shapes.
    if (args[1] !== null && typeof args[1] === 'object') {
      const entry = args[1] as { level?: string; message?: string; lineNumber?: number; sourceId?: string };
      const level = entry.level === 'error' ? 'error' : entry.level === 'warning' ? 'warn' : 'info';
      runtime!.log(level, 'ui', `console.${entry.level ?? 'log'}: ${entry.message ?? ''} (${entry.sourceId ?? '?'}:${entry.lineNumber ?? 0})`);
      return;
    }
    const [levelArg, message, line, sourceId] = args as [number, string, number, string];
    const level = levelArg >= 3 ? 'error' : levelArg === 2 ? 'warn' : 'info';
    runtime!.log(level, 'ui', `console: ${message} (${sourceId ?? '?'}:${line ?? 0})`);
  });

  window.webContents.on('did-finish-load', () => {
    void window.webContents
      .executeJavaScript('({ nodes: document.body.children.length, text: document.body.innerText.slice(0, 80) })')
      .then((info: unknown) => runtime!.log('info', 'ui', `renderer loaded ${JSON.stringify(info)}`))
      .catch((error: unknown) => runtime!.log('error', 'ui', `renderer probe failed: ${String(error)}`));
  });

  // Closing the shell must not orphan the Qt process, and destroying the host
  // window out from under an attached child is exactly what we want to avoid.
  window.on('close', (event) => {
    if (teardownStarted) {
      return;
    }
    event.preventDefault();
    void teardown().finally(() => window.destroy());
  });

  if (AUTOTEST) {
    window.webContents.once('did-finish-load', () => {
      void runAutotest(runtime!, window, paths).catch((error: unknown) => {
        // eslint-disable-next-line no-console
        console.error('[autotest] failed', error);
        app.exit(1);
      });
    });
  }
});

app.on('window-all-closed', () => {
  app.quit();
});

app.on('before-quit', (event) => {
  if (teardownStarted) {
    return;
  }
  event.preventDefault();
  void teardown().finally(() => app.quit());
});

app.on('will-quit', () => {
  runtime?.killRemainingProcesses();
});

process.on('uncaughtException', (error) => {
  // A crash in the shell must still leave the machine clean.
  // eslint-disable-next-line no-console
  console.error('[shell] uncaught exception', error);
  runtime?.killRemainingProcesses();
});
