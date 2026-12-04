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
  const tab = [...document.querySelectorAll('.tab')].find((b) => b.textContent.includes('Qt Workspace'));
  if (tab) { tab.click(); }
  await new Promise((r) => setTimeout(r, 1500));
  const snapshot0 = await window.embedApi.getSnapshot();
  if (snapshot0.state === 'STOPPED' || snapshot0.state === 'EXITED') {
    await window.embedApi.launch();
    await new Promise((r) => setTimeout(r, 2500));
  }
  const current = await window.embedApi.getSnapshot();
  if (current.state !== 'ATTACHED') {
    await window.embedApi.attach();
    await new Promise((r) => setTimeout(r, 2000));
  }
  await new Promise((r) => setTimeout(r, 1200));
  const s = await window.embedApi.getSnapshot();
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
