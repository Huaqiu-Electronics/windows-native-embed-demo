// dpi-probe.mjs -- measures one DPI configuration of the running shell.
//
// Windows in this environment has a single 96 DPI monitor, so real 125/150/200 %
// displays cannot be exercised. Chromium's --force-device-scale-factor makes the
// renderer and the compositor behave as if the display used that scale, which is
// enough to prove the CSS-pixel -> native-pixel conversion (the part the demo
// owns) rather than to certify Windows itself.
//
// usage: node scripts/dpi-probe.mjs <port> [screenScale]

const port = process.argv[2] ?? '9224';
const factor = process.argv[3] ?? '1';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function findPage(attempts = 40) {
  for (let i = 0; i < attempts; i++) {
    try {
      const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      const page = targets.find((t) => t.type === 'page');
      if (page) {
        return page;
      }
    } catch {
      // still starting
    }
    await sleep(500);
  }
  throw new Error(`no page target on port ${port}`);
}

const page = await findPage();
const ws = new WebSocket(page.webSocketDebuggerUrl);
let nextId = 1;
const pending = new Map();
ws.addEventListener('message', (event) => {
  const message = JSON.parse(event.data);
  if (message.id && pending.has(message.id)) {
    pending.get(message.id)(message);
    pending.delete(message.id);
  }
});
const send = (method, params) =>
  new Promise((resolve) => {
    const id = nextId++;
    pending.set(id, resolve);
    ws.send(JSON.stringify({ id, method, params }));
  });
await new Promise((resolve, reject) => {
  ws.addEventListener('open', resolve, { once: true });
  ws.addEventListener('error', reject, { once: true });
});

const evaluate = async (expression) => {
  const reply = await send('Runtime.evaluate', {
    expression: `(async () => { ${expression} })()`,
    awaitPromise: true,
    returnByValue: true,
  });
  if (reply.result?.exceptionDetails) {
    throw new Error(JSON.stringify(reply.result.exceptionDetails));
  }
  return reply.result?.result?.value;
};

const result = await evaluate(`
  const waitFor = async (probe, timeoutMs = 20000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = await probe();
      if (value) { return value; }
      await new Promise((r) => setTimeout(r, 250));
    }
    return null;
  };
  // The DevTools port opens before React has rendered, so the tab has to be waited
  // for: clicking a tab that does not exist yet leaves the Qt pane unmounted and the
  // shell then refuses to attach ("the workspace has not been measured yet").
  const tab = await waitFor(() =>
    [...document.querySelectorAll('.tab')].find((b) => b.textContent.includes('Qt Workspace')));
  if (tab) { tab.click(); }
  await waitFor(async () => {
    const snapshot = await window.embedApi.getSnapshot();
    return snapshot.workspace && snapshot.workspace.width > 0;
  });
  const snapshot0 = await window.embedApi.getSnapshot();
  if (snapshot0.state === 'STOPPED' || snapshot0.state === 'EXITED') {
    await window.embedApi.launch();
    await new Promise((r) => setTimeout(r, 2500));
  }
  let s = await window.embedApi.getSnapshot();
  for (let attempt = 0; attempt < 10 && s.state !== 'ATTACHED'; attempt++) {
    if (s.state === 'STOPPED' || s.state === 'EXITED') {
      await window.embedApi.launch().catch(() => {});
    } else {
      await window.embedApi.attach().catch(() => {});
    }
    await new Promise((r) => setTimeout(r, 700));
    s = await window.embedApi.getSnapshot();
  }
  await new Promise((r) => setTimeout(r, 1200));
  s = await window.embedApi.getSnapshot();
  return JSON.stringify({
    requestedScreenScale: ${JSON.stringify(factor)},
    rendererDevicePixelRatio: s.devicePixelRatio,
    hostScaleFactor: s.scaleFactor,
    hostDpi: s.dpi,
    dprMatchesHost: s.dprMatchesHost,
    workspaceCss: s.workspace,
    hostClientSize: s.hostClientSize,
    childClientSize: s.childClientSize,
    childDpi: s.dpi,
    state: s.state,
    hostHwnd: s.hostHwnd,
    qtHwnd: s.qtHwnd,
  });
`);

ws.close();
process.stdout.write(result);
