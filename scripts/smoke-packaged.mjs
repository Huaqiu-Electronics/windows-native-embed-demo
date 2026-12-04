// smoke-packaged.mjs -- drives a *packaged* build through its DevTools endpoint.
//
// The packaged app has no harness of its own: the autotest runs from the repo and
// writes into artifacts/. This script proves the shipped files work by talking to
// the same preload bridge the buttons use, then printing the HWND relationship so
// the caller can capture the window.
//
// usage: node scripts/smoke-packaged.mjs [port]

const port = process.argv[2] ?? '9223';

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
      // the app is still starting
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

await evaluate(`
  // findPage() resolves as soon as a page target exists, which is before React has
  // mounted. Waiting for the tab instead of a fixed delay is what makes a cold
  // packaged start reliable: without it the click hits nothing, the native view is
  // never mounted, and the workspace is never measured.
  let tab = null;
  for (let i = 0; i < 60 && tab === null; i += 1) {
    tab = [...document.querySelectorAll('.tab')].find((b) => b.textContent.includes('Qt Workspace')) ?? null;
    if (tab === null) await new Promise((r) => setTimeout(r, 250));
  }
  if (tab === null) throw new Error('the Qt Workspace tab never appeared');
  tab.click();
  await new Promise((r) => setTimeout(r, 500));
`);

const launched = await evaluate(`
  const snapshot = await window.embedApi.getSnapshot();
  if (snapshot.state === 'STOPPED' || snapshot.state === 'EXITED') {
    await window.embedApi.launch();
    await new Promise((r) => setTimeout(r, 2500));
  }
  return true;
`);

if (!launched) {
  throw new Error('launch failed');
}

const attached = await evaluate(`
  // The shell refuses to attach before the renderer has reported the workspace
  // rectangle, and a packaged start is slower than a repo start. Wait for the
  // measurement instead of guessing a delay, and retry once if the first attempt
  // still loses the race.
  for (let i = 0; i < 40; i += 1) {
    const s = await window.embedApi.getSnapshot();
    if (s.workspace && s.workspace.width > 0 && s.workspace.height > 0) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  let result = await window.embedApi.attach();
  for (let attempt = 0; attempt < 3 && result.state !== 'ATTACHED'; attempt += 1) {
    await new Promise((r) => setTimeout(r, 800));
    result = await window.embedApi.attach();
  }
  // Long enough for the embedded UI to finish its post-attach repaint passes; a
  // screenshot taken before that shows only the clock.
  await new Promise((r) => setTimeout(r, 3500));
  const snapshot = await window.embedApi.getSnapshot();
  return JSON.stringify({ state: result.state, error: result.error, host: snapshot.hostHwnd, qt: snapshot.qtHwnd });`);

ws.close();
process.stdout.write(attached);
