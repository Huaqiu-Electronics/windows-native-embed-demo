// paths.ts -- resolves the two native artefacts Electron needs at runtime.
//
// The renderer never supplies a path: both the addon and the Qt executable are
// resolved here, from locations the main process controls.

import { app } from 'electron';
import * as fs from 'node:fs';
import * as path from 'node:path';
/**
 * Candidate directories, most-specific first:
 *  - packaged: <resources>/native, <resources>/qt-demo
 *  - dev:      <repo>/packages/win32-host/build/Release, <repo>/apps/qt-demo/build/bin
 */
function repositoryRootFromDist(): string {
  // dist/main/paths.js -> apps/electron-shell/dist/main
  return path.resolve(__dirname, '..', '..', '..', '..');
}

export function resolveAddonPath(): string {
  const candidates = [
    process.env.WIN32_HOST_ADDON,
    app.isPackaged ? path.join(process.resourcesPath, 'native', 'win32_host.node') : undefined,
    path.join(__dirname, '..', '..', 'native', 'win32_host.node'),
    path.join(repositoryRootFromDist(), 'packages', 'win32-host', 'build', 'Release', 'win32_host.node'),
  ].filter((value): value is string => typeof value === 'string' && value.length > 0);

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    `win32_host.node not found. Looked in:\n  ${candidates.join('\n  ')}\nRun "pnpm build".`
  );
}

export function resolveQtExecutable(): string {
  const devCandidates = [
    path.join(repositoryRootFromDist(), 'apps', 'qt-demo', 'build', 'bin', 'qt-demo.exe'),
    path.join(repositoryRootFromDist(), 'artifacts', 'qt-runtime', 'qt-demo.exe'),
  ];
  const packagedCandidate = path.join(process.resourcesPath, 'qt-demo', 'qt-demo.exe');

  const candidates = [
    process.env.DEMO_QT_EXE,
    app.isPackaged ? packagedCandidate : undefined,
    ...(app.isPackaged ? [] : devCandidates),
  ].filter((value): value is string => typeof value === 'string' && value.length > 0);

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    `qt-demo.exe not found. Looked in:\n  ${candidates.join('\n  ')}\nRun "pnpm build".`
  );
}

/** Everything the app loads at runtime, resolved once at startup. */
export interface AppPaths {
  addon: string;
  qtExecutable: string;
  /** Directory that holds index.html + renderer bundles. */
  shellRoot: string;
  /** Custom-scheme URL used to load the renderer (gives it a real origin). */
  rendererUrl: string;
  preload: string;
}

export const RENDERER_SCHEME = 'app';

export function resolveAppPaths(): AppPaths {
  // __dirname is <shell>/dist/main, so the bundle root is its parent.
  const shellRoot = path.resolve(__dirname, '..');
  return {
    addon: resolveAddonPath(),
    qtExecutable: resolveQtExecutable(),
    shellRoot,
    rendererUrl: `${RENDERER_SCHEME}://shell/index.html`,
    preload: path.join(__dirname, '..', 'preload', 'index.js'),
  };
}
