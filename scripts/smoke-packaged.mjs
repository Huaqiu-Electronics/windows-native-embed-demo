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
  const tab = [...document.querySelectorAll('.tab')].find((b) => b.textContent.includes('Qt Workspace'));
  if (tab) { tab.click(); }
  await new Promise((r) => setTimeout(r, 1500));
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
  const result = await window.embedApi.attach();
  await new Promise((r) => setTimeout(r, 2000));
  const snapshot = await window.embedApi.getSnapshot();
  return JSON.stringify({ state: result.state, error: result.error, host: snapshot.hostHwnd, qt: snapshot.qtHwnd });
`);

ws.close();
process.stdout.write(attached);
