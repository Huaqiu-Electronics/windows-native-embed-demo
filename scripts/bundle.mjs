// bundle.mjs -- esbuild driver for the three Electron bundles.
//
// Kept in JavaScript rather than a shell one-liner so the `process.env.NODE_ENV`
// define (which selects React's production build) survives without shell quoting
// games, and so the alias to the TypeScript source of @demo/win32-host is explicit.

import * as esbuild from 'esbuild';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const shellRoot = path.join(root, 'apps', 'electron-shell');
const dist = path.join(shellRoot, 'dist');
const hostEntry = path.join(root, 'packages', 'win32-host', 'index.ts');

fs.rmSync(dist, { recursive: true, force: true });
fs.mkdirSync(dist, { recursive: true });

const common = {
  bundle: true,
  logLevel: 'warning',
  sourcemap: true,
};

await esbuild.build({
  ...common,
  entryPoints: [path.join(shellRoot, 'src', 'main', 'index.ts')],
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  external: ['electron'],
  alias: { '@demo/win32-host': hostEntry },
  outfile: path.join(dist, 'main', 'index.js'),
});

await esbuild.build({
  ...common,
  entryPoints: [path.join(shellRoot, 'src', 'preload', 'index.ts')],
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  external: ['electron'],
  outfile: path.join(dist, 'preload', 'index.js'),
});

await esbuild.build({
  ...common,
  entryPoints: [path.join(shellRoot, 'src', 'renderer', 'index.tsx')],
  platform: 'browser',
  format: 'iife',
  target: 'chrome120',
  jsx: 'automatic',
  define: { 'process.env.NODE_ENV': '"production"' },
  outdir: path.join(dist, 'renderer'),
});

fs.copyFileSync(path.join(shellRoot, 'index.html'), path.join(dist, 'index.html'));

console.log(`bundled -> ${dist}`);
