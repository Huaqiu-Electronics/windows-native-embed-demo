/**
 * index.d.ts -- public type entry point for @demo/win32-host.
 *
 * The shapes live in types.ts so the implementation and the declaration cannot
 * drift apart; this file only declares the module surface.
 */

export * from './types';

import type { Win32Host, Win32HostDiagnostics, Win32HostOptions } from './types';

export declare function resolveAddonPath(explicitPath?: string): string;

export declare function createWin32Host(
  options?: Win32HostOptions
): Win32Host & Win32HostDiagnostics;
