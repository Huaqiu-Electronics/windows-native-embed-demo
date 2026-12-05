// gpu-probe.mjs -- drives one shell instance (already started with a debug port)
// through "open the Qt tab -> launch -> attach" and measures what the compositor
// actually delivered.
//
// Prints one JSON object on stdout:
//   { snapshot, probe, hitTest, attachedAfterMs }
//
// The WebGL part deliberately calls gl.finish(): without it the driver would accept
// the commands and return immediately, and a software fallback would look exactly as
// fast as hardware.

const port = process.argv[2] ?? process.env.CDP_PORT ?? '9222';
// How long to let the compositor settle after attach before judging the pixels.
const settleMs = Number(process.argv[3] ?? 3000);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function findPage(attempts = 80) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      const page = targets.find((target) => target.type === 'page');
      if (page) return page;
    } catch {
      // still starting
    }
    await sleep(500);
  }
  throw new Error(`no page target on port ${port}`);
}

const BODY = `
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (fn, budget = 20000) => {
  const started = Date.now();
  while (Date.now() - started < budget) {
    const value = await fn();
    if (value) return value;
    await sleep(200);
  }
  return null;
};

// The Qt tab has to be active before attach: that is what mounts the Workspace
// element and makes the renderer report its bounds.
const tab = await waitFor(() => [...document.querySelectorAll('button')].find((b) => /Qt Workspace/.test(b.textContent)));
if (!tab) throw new Error('Qt Workspace tab never appeared');
tab.click();
await sleep(1500);

const before = await window.embedApi.getSnapshot();
if (before.state !== 'READY' && before.state !== 'ATTACHED') {
  await window.embedApi.launch();
}
await sleep(600);

const attachStarted = Date.now();
await window.embedApi.attach();
const attachedAfterMs = Date.now() - attachStarted;

// The z-order guard runs every 500 ms; give it a couple of beats before judging.
await sleep(${settleMs});
const snapshot = await window.embedApi.getSnapshot();

const hitLine = [...snapshot.log].reverse().find((entry) => /workspace hit-test/.test(entry.message));
const hitTest = hitLine ? hitLine.message.replace(/^.*workspace hit-test -> /, '') : null;

const probe = (() => {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 256;
  const gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
  if (!gl) return { webgl: false, reason: 'no context' };
  const debug = gl.getExtension('WEBGL_debug_renderer_info');
  const vendor = debug ? gl.getParameter(debug.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR);
  const renderer = debug ? gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
  const started = performance.now();
  for (let i = 0; i < 200; i += 1) {
    gl.clearColor((i % 10) / 10, 0.2, 0.3, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.finish();
  }
  const ms = performance.now() - started;
  return {
    webgl: true,
    version: gl.getParameter(gl.VERSION),
    vendor: String(vendor),
    renderer: String(renderer),
    softwareLikely: /swiftshader|software|basic render/i.test(String(renderer)),
    ms200Frames: Math.round(ms),
    contextLost: gl.isContextLost(),
  };
})();

// Canvas2D runs through Skia's raster path, which follows the browser's raster
// backend: a large gap between modes is the cheapest evidence that the page itself
// (not only WebGL) changed acceleration.
const canvas2d = (() => {
  const canvas = document.createElement('canvas');
  canvas.width = 1024;
  canvas.height = 768;
  const ctx = canvas.getContext('2d');
  if (!ctx) return { available: false };
  const started = performance.now();
  for (let frame = 0; frame < 120; frame += 1) {
    ctx.clearRect(0, 0, 1024, 768);
    for (let i = 0; i < 150; i += 1) {
      ctx.fillStyle = 'hsl(' + ((i * 7 + frame) % 360) + ',70%,50%)';
      ctx.fillRect((i * 37 + frame * 11) % 1000, (i * 53 + frame * 17) % 744, 24, 18);
    }
  }
  return { available: true, ms120Frames: Math.round(performance.now() - started) };
})();

const frames = await new Promise((resolve) => {
  const deltas = [];
  let last = performance.now();
  let count = 0;
  const step = () => {
    const now = performance.now();
    deltas.push(now - last);
    last = now;
    count += 1;
    if (count < 60) requestAnimationFrame(step);
    else resolve(deltas);
  };
  requestAnimationFrame(step);
});
const mean = frames.reduce((a, b) => a + b, 0) / frames.length;
const p95 = [...frames].sort((a, b) => a - b)[Math.floor(frames.length * 0.95)];

return {
  attachedAfterMs,
  hitTest,
  snapshot: {
    state: snapshot.state,
    attached: snapshot.attached,
    hostVisible: snapshot.hostVisible,
    hostHwnd: snapshot.hostHwnd,
    windowHwnd: snapshot.windowHwnd,
    qtHwnd: snapshot.qtHwnd,
    pid: snapshot.pid,
    workspace: snapshot.workspace,
    hostClientSize: snapshot.hostClientSize,
    childClientSize: snapshot.childClientSize,
    devicePixelRatio: snapshot.devicePixelRatio,
    dpi: snapshot.dpi,
    compositor: snapshot.compositor,
    gpu: snapshot.gpu,
    qtGl: snapshot.qtGl ?? null,
    log: snapshot.log.slice(-14).map((entry) => entry.message),
  },
  probe: {
    ...probe,
    canvas2d,
    rafMeanMs: Math.round(mean * 10) / 10,
    rafP95Ms: Math.round(p95 * 10) / 10,
  },
};
`;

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
  expression: `(async () => { ${BODY} })()`,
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
