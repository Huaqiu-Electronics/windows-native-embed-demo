// Minimal Chrome DevTools Protocol driver used by the acceptance scripts.
//
// The shell already exposes a preload bridge, so the quickest way to drive it from a
// script is to evaluate one expression in the renderer. Usage:
//
//   node scripts/lib/cdp-eval.mjs 9222 "return await window.embedApi.getSnapshot()"
//
// The body is wrapped in an async function; return a JSON-serialisable value and it
// is printed as a single line on stdout.
const port = process.argv[2] ?? process.env.CDP_PORT ?? '9222';
const expression = process.argv[3];
if (!expression) {
  console.error('usage: node cdp-eval.mjs <port> "<async js body>"');
  process.exit(2);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function findPage(attempts = 60) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      const page = targets.find((target) => target.type === 'page');
      if (page) return page;
    } catch {
      // The app is still starting; keep polling.
    }
    await sleep(500);
  }
  throw new Error(`no page target on port ${port}`);
}

const page = await findPage();
const socket = new WebSocket(page.webSocketDebuggerUrl);
let nextId = 1;
const pending = new Map();
socket.addEventListener('message', (event) => {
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
    socket.send(JSON.stringify({ id, method, params }));
  });
await new Promise((resolve, reject) => {
  socket.addEventListener('open', resolve, { once: true });
  socket.addEventListener('error', reject, { once: true });
});

const reply = await send('Runtime.evaluate', {
  expression: `(async () => { ${expression} })()`,
  awaitPromise: true,
  returnByValue: true,
});
socket.close();

if (reply.result?.exceptionDetails) {
  console.error(JSON.stringify(reply.result.exceptionDetails));
  process.exit(1);
}
const value = reply.result?.result?.value;
process.stdout.write(typeof value === 'string' ? value : JSON.stringify(value));
