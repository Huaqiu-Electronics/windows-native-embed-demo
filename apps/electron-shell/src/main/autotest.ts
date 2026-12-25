// autotest.ts -- drives the same runtime the UI buttons drive, in a fixed order,
// and records evidence (state snapshots, HWND relationships, screenshots) for
// every acceptance criterion that can be observed programmatically.
//
// This is not a UI automation harness: it calls the runtime API directly, which
// is exactly what the preload bridge calls through IPC. Screenshots are taken
// with a Win32 screen capture because the embedded window is not part of
// Chromium's compositor.

import { BrowserWindow, app, nativeTheme, screen } from 'electron';
import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

import type { AppPaths } from './paths';
import type { DemoRuntime } from './ipc';

interface StepResult {
  id: string;
  criterion: string;
  title: string;
  ok: boolean;
  detail: Record<string, unknown>;
  screenshot?: string;
  error?: string;
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export async function runAutotest(
  runtime: DemoRuntime,
  window: BrowserWindow,
  paths: AppPaths
): Promise<void> {
  const repoRoot = path.resolve(__dirname, '..', '..', '..', '..');
  const screenshotDir = path.join(repoRoot, 'artifacts', 'screenshots');
  const reportDir = path.join(repoRoot, 'artifacts', 'test-report');
  const captureScript = path.join(repoRoot, 'scripts', 'capture-window.ps1');
  fs.mkdirSync(screenshotDir, { recursive: true });
  fs.mkdirSync(reportDir, { recursive: true });

  const steps: StepResult[] = [];
  const startedAt = new Date();

  const capture = async (hwnd: string | null, name: string, foreground = true): Promise<string | undefined> => {
    if (hwnd === null) {
      return undefined;
    }
    const target = path.join(screenshotDir, `${name}.png`);
    const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', captureScript, '-Hwnd', hwnd, '-Out', target];
    if (foreground) {
      args.push('-Foreground');
    }
    await new Promise<void>((resolve) => {
      execFile('pwsh', args, { windowsHide: true }, () => resolve());
    });
    return fs.existsSync(target) ? path.relative(repoRoot, target) : undefined;
  };

  const step = async (
    id: string,
    criterion: string,
    title: string,
    body: () => Promise<{ ok: boolean; detail: Record<string, unknown>; screenshot?: string }>
  ): Promise<void> => {
    try {
      const result = await body();
      steps.push({ id, criterion, title, ...result });
      runtime.log(result.ok ? 'info' : 'warn', 'ui', `[autotest] ${id} ${result.ok ? 'PASS' : 'FAIL'} — ${title}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      steps.push({ id, criterion, title, ok: false, detail: {}, error: message });
      runtime.log('error', 'ui', `[autotest] ${id} FAIL — ${title}: ${message}`);
    }
  };

  const waitFor = async (
    predicate: () => boolean,
    timeoutMs = 15000,
    intervalMs = 100
  ): Promise<boolean> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate()) {
        return true;
      }
      await delay(intervalMs);
    }
    return false;
  };

  const electronHwnd = (): string | null => runtime.windows.nativeParentHandle();

  runtime.log('info', 'ui', '[autotest] starting acceptance pass');

  // Make sure the renderer has measured the workspace and created the host.
  await waitFor(() => runtime.windows.bounds !== null, 15000);
  if (runtime.windows.hostHwnd === null) {
    const bounds = runtime.windows.bounds;
    if (bounds !== null) {
      runtime.initHost(bounds);
    }
  }

  await step('AC-01', 'AC-01', 'Electron starts independently', async () => {
    const hwnd = electronHwnd();
    const screenshot = await capture(hwnd, '01-electron-home');
    return {
      ok: hwnd !== null && !window.isDestroyed(),
      detail: {
        electron: process.versions.electron,
        chrome: process.versions.chrome,
        node: process.versions.node,
        windowHwnd: hwnd,
        windowBounds: window.getBounds(),
        hostHwnd: runtime.windows.hostHwnd,
      },
      screenshot,
    };
  });

  // The launch below is supposed to carry a session, so the web layer fills one in
  // first -- exactly what the session bar does before "Launch Qt". The token is not a
  // real credential: AC-21 asserts that it is *not* reported as valid.
  const sessionToken = 'dsh-e2e-not-a-real-token';
  const sessionUserId = '1001';
  const expectedTheme = nativeTheme.shouldUseDarkColors ? 'dark' : 'light';
  const gerberA = path.join(repoRoot, 'tests', 'fixtures', 'gerber-a');
  const gerberB = path.join(repoRoot, 'tests', 'fixtures', 'gerber-b');
  const gerberMissing = path.join(repoRoot, 'tests', 'fixtures', 'no-such-board');
  runtime.setSession({ token: sessionToken, userId: sessionUserId, gerberPath: gerberA });

  await step('AC-02', 'AC-02', 'Qt starts as a separate process', async () => {
    await runtime.launch();
    const ok = await waitFor(() => runtime.snapshot().state === 'READY', 20000);
    const snapshot = runtime.snapshot();
    const screenshot = await capture(snapshot.qtHwnd, '02-qt-standalone-from-shell');
    return {
      ok: ok && snapshot.pid !== null,
      detail: {
        state: snapshot.state,
        pid: snapshot.pid,
        qtHwnd: snapshot.qtHwnd,
        startedFromElectron: true,
      },
      screenshot,
    };
  });

  await step('AC-21', 'AC-21', 'Qt accepts the token and Gerber directory handed over by the web layer', async () => {
    // The token verdict is a network round trip, so the launch is answered with
    // "checking" first and the real verdict second.
    const settled = await waitFor(() => {
      const status = runtime.snapshot().session.tokenStatus;
      return status !== 'checking' && status !== 'not-supplied';
    }, 20000);
    const session = runtime.snapshot().session;
    await delay(400);
    const screenshot = await capture(electronHwnd(), '14-session-launch');

    // Cross-check what Qt reported against the directory itself: every file it
    // listed must exist, and the ones it left out must be the ones it counted as
    // "other" (README.txt in this fixture).
    const onDisk = fs.readdirSync(gerberA).filter((name) => fs.statSync(path.join(gerberA, name)).isFile());
    const reported = session.layers.map((layer) => layer.file);
    const unreported = onDisk.filter((name) => !reported.includes(name));

    return {
      ok:
        settled &&
        session.tokenProvided &&
        session.tokenSource === 'launch' &&
        session.tokenStatus !== 'valid' &&
        session.userId === sessionUserId &&
        session.theme === expectedTheme &&
        session.gerberSource === 'launch' &&
        session.gerberOk &&
        session.gerberPath === gerberA &&
        session.layerCount === reported.length &&
        session.layerCount === onDisk.length - session.otherFileCount &&
        unreported.length === session.otherFileCount &&
        reported.every((file) => onDisk.includes(file)),
      detail: {
        tokenStatus: session.tokenStatus,
        tokenDetail: session.tokenDetail,
        tokenSource: session.tokenSource,
        tokenProvided: session.tokenProvided,
        userId: session.userId,
        theme: session.theme,
        expectedTheme,
        gerberPath: session.gerberPath,
        gerberSource: session.gerberSource,
        layerCount: session.layerCount,
        filesOnDisk: onDisk.length,
        otherFileCount: session.otherFileCount,
        unreportedFiles: unreported,
        layers: reported,
        error: session.error,
        note: 'The token is a placeholder, so "invalid" or "unavailable" are the correct verdicts; the criterion is that Qt never claims a never-issued token is valid.',
      },
      screenshot,
    };
  });

  await step('AC-03', 'AC-03', 'Qt runs standalone (own top-level window)', async () => {
    const snapshot = runtime.snapshot();
    const report = snapshot.qtHwnd ? runtime.windows.host.describe(snapshot.qtHwnd) : null;
    return {
      ok: report !== null && report.alive === true && report.parentHwnd === '0x0',
      detail: {
        describe: report,
        note: 'parentHwnd 0x0 == no parent, i.e. an ordinary top-level application window',
      },
    };
  });

  await step('AC-04', 'AC-04 / AC-05', 'Qt embedded in the workspace with GetParent verified', async () => {
    runtime.sendCommand({ type: 'select-tab', tab: 'qt' });
    await delay(500);
    await runtime.attach();
    const snapshot = runtime.snapshot();
    const childHwnd = snapshot.qtHwnd;
    const hostHwnd = snapshot.hostHwnd;
    const verification =
      childHwnd !== null && hostHwnd !== null
        ? runtime.windows.host.verify(hostHwnd, childHwnd)
        : null;
    await delay(400);
    const screenshot = await capture(electronHwnd(), '03-qt-embedded');
    return {
      ok:
        snapshot.state === 'ATTACHED' &&
        verification !== null &&
        verification.isChildOfHost === true,
      detail: { state: snapshot.state, hostHwnd, childHwnd, verification },
      screenshot,
    };
  });

  await step('AC-06', 'AC-06', 'Resizing Electron resizes the embedded Qt window', async () => {
    const before = runtime.snapshot();
    const outer = window.getBounds();
    window.setBounds({ x: outer.x, y: outer.y, width: Math.max(1024, outer.width - 220), height: Math.max(700, outer.height - 160) });
    const resized = await waitFor(() => {
      const host = runtime.windows.hostClientSize;
      const child = runtime.windows.childClientSize;
      return host !== null && child !== null && host.width === child.width && host.height === child.height;
    }, 6000);
    await delay(300);
    const after = runtime.snapshot();
    const screenshot = await capture(electronHwnd(), '04-qt-embedded-resized');
    return {
      ok: resized && before.state === 'ATTACHED' && after.state === 'ATTACHED',
      detail: {
        beforeClient: before.hostClientSize,
        afterHostClient: after.hostClientSize,
        afterChildClient: after.childClientSize,
        windowBounds: window.getBounds(),
      },
      screenshot,
    };
  });

  await step('AC-07', 'AC-07', 'Switching tabs hides Qt without terminating it', async () => {
    runtime.sendCommand({ type: 'select-tab', tab: 'another' });
    const hidden = await waitFor(() => runtime.snapshot().hostVisible === false, 5000);
    const snapshot = runtime.snapshot();
    const child = snapshot.qtHwnd ? runtime.windows.host.describe(snapshot.qtHwnd) : null;
    const screenshot = await capture(electronHwnd(), '05-tab-switch-other');
    return {
      ok: hidden && snapshot.state === 'ATTACHED' && snapshot.pid !== null,
      detail: {
        hostVisible: snapshot.hostVisible,
        processStillRunning: snapshot.pid !== null,
        state: snapshot.state,
        qtWindowVisible: child?.visible ?? null,
      },
      screenshot,
    };
  });

  await step('AC-08', 'AC-08', 'Returning to the Qt tab restores visibility', async () => {
    runtime.sendCommand({ type: 'select-tab', tab: 'qt' });
    const visible = await waitFor(() => runtime.snapshot().hostVisible === true, 5000);
    await delay(400);
    const screenshot = await capture(electronHwnd(), '06-tab-switch-back');
    return {
      ok: visible,
      detail: { hostVisible: runtime.snapshot().hostVisible },
      screenshot,
    };
  });

  await step('AC-09', 'AC-09 / AC-10', 'Focus and input reach the embedded Qt window', async () => {
    const focus = runtime.windows.focusHost();
    const snapshot = runtime.snapshot();
    const pong = await runtime.ping();
    // Focus alone proves nothing about the mouse: a click goes to whatever window
    // the z-order puts under the cursor, and Chromium's web content shares this
    // exact rectangle. Ask Windows the same question a click would.
    const hit = runtime.windows.hitTestHost();
    await delay(300);
    const screenshot = await capture(electronHwnd(), '13-input-routing');
    return {
      ok:
        focus.focused &&
        snapshot.state === 'ATTACHED' &&
        pong.lastQtEvent === 'pong' &&
        (hit.isChild || hit.isHost),
      detail: {
        focus,
        expectedTarget: snapshot.qtHwnd,
        lastQtEvent: pong.lastQtEvent,
        hitTest: hit,
        note: 'Hit test proves routing only; actual clicks and keys are exercised interactively (see docs/test-report.md).',
      },
      screenshot,
    };
  });

  await step('AC-18', 'AC-18', 'Invalid native input reports a meaningful error', async () => {
    const hwnd = runtime.windows.hostHwnd;
    let message = '';
    try {
      runtime.windows.host.resize('0xDEADBEEF', { x: 0, y: 0, width: 10, height: 10, devicePixelRatio: 1 });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    return {
      ok: message.includes('unknown or destroyed host') || message.includes('not a valid window'),
      detail: { hostHwnd: hwnd, errorMessage: message },
    };
  });

  await step('AC-11', 'AC-11', 'Detach returns Qt to a standalone top-level window', async () => {
    await runtime.detach();
    const snapshot = runtime.snapshot();
    const verification =
      snapshot.qtHwnd !== null && snapshot.hostHwnd !== null
        ? runtime.windows.host.verify(snapshot.hostHwnd, snapshot.qtHwnd)
        : null;
    await delay(500);
    const screenshot = await capture(snapshot.qtHwnd, '07-qt-detached');
    const shellShot = await capture(electronHwnd(), '07-qt-detached-shell');
    return {
      ok: snapshot.state === 'READY' && verification?.isTopLevel === true && verification.childAlive === true,
      detail: { state: snapshot.state, verification, shellScreenshot: shellShot },
      screenshot,
    };
  });

  await step('AC-12', 'AC-12', 'Qt can be reattached after detachment', async () => {
    await runtime.attach();
    const snapshot = runtime.snapshot();
    const verification =
      snapshot.qtHwnd !== null && snapshot.hostHwnd !== null
        ? runtime.windows.host.verify(snapshot.hostHwnd, snapshot.qtHwnd)
        : null;
    await delay(400);
    const screenshot = await capture(electronHwnd(), '08-qt-reattached');
    return {
      ok: snapshot.state === 'ATTACHED' && verification?.isChildOfHost === true,
      detail: { state: snapshot.state, verification },
      screenshot,
    };
  });

  await step('AC-22', 'AC-22', 'The Gerber directory can be switched at runtime, and a bad one is rejected', async () => {
    const pidBefore = runtime.snapshot().pid;
    const launched = runtime.snapshot().session;
    // §4.3: another directory, same process -- no relaunch, no new window.
    const switched = (await runtime.openGerber(gerberB)).session;
    await delay(400);
    const screenshot = await capture(electronHwnd(), '15-session-runtime-gerber');

    const filesInB = fs
      .readdirSync(gerberB)
      .filter((name) => fs.statSync(path.join(gerberB, name)).isFile()).length;

    const rejected = (await runtime.openGerber(gerberMissing)).session;
    const afterReject = runtime.snapshot();

    return {
      ok:
        pidBefore !== null &&
        afterReject.pid === pidBefore &&
        switched.gerberPath === gerberB &&
        switched.gerberSource === 'runtime' &&
        switched.gerberOk &&
        switched.layerCount > 0 &&
        switched.layerCount !== launched.layerCount &&
        switched.layerCount === filesInB &&
        rejected.error !== null &&
        rejected.error.startsWith('missing') &&
        rejected.gerberPath === gerberB &&
        rejected.layerCount === switched.layerCount &&
        afterReject.pid === pidBefore,
      detail: {
        pid: pidBefore,
        launch: {
          gerberPath: launched.gerberPath,
          layerCount: launched.layerCount,
          gerberSource: launched.gerberSource,
        },
        switched: {
          gerberPath: switched.gerberPath,
          layerCount: switched.layerCount,
          gerberSource: switched.gerberSource,
          totalBytes: switched.totalBytes,
          layers: switched.layers.map((layer) => layer.file),
        },
        rejected: {
          error: rejected.error,
          stillShowing: rejected.gerberPath,
          layerCount: rejected.layerCount,
        },
        note: 'The rejected attempt proves the pane keeps a usable workspace instead of blanking out: the same pid still reports the previous layer set.',
      },
      screenshot,
    };
  });

  await step('AC-16', 'AC-16 / AC-17', 'DPI context is reported for both processes', async () => {
    const snapshot = runtime.snapshot();
    const displays = screen.getAllDisplays().map((display) => ({
      id: display.id,
      scaleFactor: display.scaleFactor,
      bounds: display.bounds,
      size: display.size,
    }));
    return {
      ok: snapshot.dpi !== null && snapshot.qtAwareness !== null,
      detail: {
        hostDpi: snapshot.dpi,
        hostScaleFactor: snapshot.scaleFactor,
        rendererDevicePixelRatio: snapshot.devicePixelRatio,
        dprMatchesHost: snapshot.dprMatchesHost,
        hostAwareness: snapshot.hostAwareness,
        qtAwareness: snapshot.qtAwareness,
        screens: displays,
        note: 'Scale factors above 1.00 are only exercised when a monitor uses that scaling.',
      },
    };
  });

  await step('AC-19', 'AC-19', 'Qt modal dialog stays a real owned top-level window', async () => {
    const dialog = await runtime.probeQtDialog();
    const dialogHwnd = typeof dialog.dialogHwnd === 'string' ? dialog.dialogHwnd : null;
    const owner = typeof dialog.ownerHwnd === 'string' ? dialog.ownerHwnd : null;
    const qtHwnd = runtime.snapshot().qtHwnd;
    await delay(500);
    const screenshot = await capture(dialogHwnd, '12-qt-modal-dialog');
    const describe = dialogHwnd !== null ? runtime.windows.host.describe(dialogHwnd) : null;
    // An owned popup reports its owner through GetParent(); what proves it is not
    // a child is the style bits, not a null parent.
    const style = typeof describe?.style === 'string' ? parseInt(describe.style, 16) : 0;
    const isPopup = (style & 0x80000000) !== 0;
    const isChild = (style & 0x40000000) !== 0;
    const ownerReport =
      owner !== null && owner !== '0x00000000' ? runtime.windows.host.describe(owner) : null;
    const closed = await runtime.closeProbeQtDialog();
    return {
      ok:
        dialogHwnd !== null &&
        describe?.alive === true &&
        isPopup &&
        !isChild &&
        owner !== null &&
        owner !== '0x00000000' &&
        ownerReport?.alive === true &&
        closed,
      detail: {
        dialogHwnd,
        ownerHwnd: owner,
        ownerReport,
        mainQtHwnd: qtHwnd,
        ownerIsEmbeddedWindow: owner?.toLowerCase() === (qtHwnd ?? '').toLowerCase(),
        ownerIsElectronWindow: ownerReport?.className === 'Chrome_WidgetWin_1',
        isPopup,
        isChild,
        expectedOwner:
          'a live top-level window: the Electron shell window once the Qt window is a child of the host, the Qt window itself when standalone',
        describe,
        closed,
        note: 'The dialog is intentionally not reparented into the workspace: Windows modal dialogs must remain top-level to own their parent correctly.',
      },
      screenshot,
    };
  });

  await step('AC-14', 'AC-14', 'Unexpected Qt termination does not crash Electron', async () => {
    const before = runtime.snapshot();
    await runtime.terminate();
    const exited = await waitFor(() => runtime.snapshot().state === 'EXITED', 8000);
    await delay(400);
    const after = runtime.snapshot();
    const screenshot = await capture(electronHwnd(), '09-after-qt-killed');
    return {
      ok: exited && !window.isDestroyed() && after.qtHwnd === null && before.pid !== null,
      detail: {
        pidBefore: before.pid,
        state: after.state,
        qtHwnd: after.qtHwnd,
        electronAlive: !window.isDestroyed(),
      },
      screenshot,
    };
  });

  await step('AC-13', 'AC-13', 'Qt can be restarted after termination', async () => {
    await runtime.launch();
    const ready = await waitFor(() => runtime.snapshot().state === 'READY', 20000);
    await runtime.attach();
    const attached = await waitFor(() => runtime.snapshot().state === 'ATTACHED', 8000);
    await delay(400);
    const screenshot = await capture(electronHwnd(), '10-restarted-and-reattached');
    return {
      ok: ready && attached,
      detail: { state: runtime.snapshot().state, pid: runtime.snapshot().pid },
      screenshot,
    };
  });

  const finishedAt = new Date();
  const passed = steps.filter((entry) => entry.ok).length;
  const report = {
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    durationMs: finishedAt.getTime() - startedAt.getTime(),
    environment: {
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      node: process.versions.node,
      platform: process.platform,
      arch: process.arch,
      osVersion: process.getSystemVersion(),
      qtExecutable: paths.qtExecutable,
      addon: paths.addon,
      screens: screen.getAllDisplays().map((display) => ({
        scaleFactor: display.scaleFactor,
        bounds: display.bounds,
      })),
    },
    summary: { total: steps.length, passed, failed: steps.length - passed },
    steps,
  };

  const reportPath = path.join(reportDir, `autotest-${startedAt.toISOString().replace(/[:.]/g, '-')}.json`);
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), 'utf8');
  runtime.log('info', 'ui', `[autotest] report written to ${path.relative(repoRoot, reportPath)} (${passed}/${steps.length} passed)`);

  await delay(600);
  // app.quit() (not app.exit) so the normal teardown path runs and the Qt
  // process is never left behind; the exit code still reports the result.
  process.exitCode = passed === steps.length ? 0 : 2;
  app.quit();
}
