// compositor.ts -- selects which Chromium presentation paths are enabled.
//
// The demo has to choose between "the native child stays visible" and "Chromium
// keeps the GPU", and the choice is not binary. Chromium has two separate paths
// that can paint over a child HWND:
//
//   * DirectComposition  -- the web content becomes a WS_EX_LAYERED child that DWM
//                           composites above every sibling, regardless of z-order.
//   * GPU compositing    -- the browser presents through DXGI/DWM into the whole
//                           client area, covering child HWNDs as a side effect.
//
// Switching both off is the known-good baseline (mode A), at the price of software
// rasterisation for the entire shell. Whether `disable-gpu-compositing` can replace
// the heavier `disable-gpu` -- keeping the GPU process (WebGL, video decode) alive
// while the page compositor stays software -- is an empirical question, so the mode
// is selectable and the result is measured rather than assumed.

import { app } from 'electron';

export type CompositorMode = 'A' | 'B' | 'C' | 'D';

export interface CompositorInfo {
  mode: CompositorMode;
  label: string;
  switches: string[];
  expectation: string;
}

interface Profile {
  label: string;
  switches: string[];
  expectation: string;
}

const PROFILES: Record<CompositorMode, Profile> = {
  A: {
    label: 'software baseline: no DirectComposition, no GPU at all',
    switches: ['disable-direct-composition', 'disable-gpu'],
    expectation: 'embedded window visible; every Chromium surface rasterised in software',
  },
  B: {
    label: 'default: no DirectComposition, software page compositing, GPU process kept',
    switches: ['disable-direct-composition', 'disable-gpu-compositing'],
    expectation: 'embedded window visible and stable; hardware WebGL/raster, CPU page compositing',
  },
  C: {
    label: 'no DirectComposition, GPU compositing',
    switches: ['disable-direct-composition'],
    expectation: 'looks right just after attach, then the child loses pixels (only self-updating widgets survive)',
  },
  D: {
    label: 'Chromium defaults: DirectComposition + GPU compositing',
    switches: [],
    expectation: 'fails: the DirectComposition layer covers the native child',
  },
};

const ALIASES: Record<string, CompositorMode> = {
  a: 'A',
  baseline: 'A',
  software: 'A',
  b: 'B',
  default: 'B',
  narrow: 'B',
  'gpu-compositing-off': 'B',
  c: 'C',
  dc: 'C',
  'dc-only': 'C',
  d: 'D',
  gpu: 'D',
  dcomp: 'D',
};

export function parseCompositorMode(value: string | undefined): CompositorMode {
  if (value === undefined || value.trim() === '') {
    // Mode B is the default because it is the only profile measured to keep the
    // native child correct *and* the GPU process alive (docs/gpu-experiment.md).
    // Mode A stays available as the fully-software fallback for machines where the
    // GPU path misbehaves.
    return 'B';
  }
  const mode = ALIASES[value.trim().toLowerCase()];
  if (mode === undefined) {
    throw new Error(
      `DEMO_COMPOSITOR_MODE="${value}" is not one of A|B|C|D (baseline|default|dc-only|dcomp)`
    );
  }
  return mode;
}

export function compositorInfo(mode: CompositorMode): CompositorInfo {
  const profile = PROFILES[mode];
  return { mode, ...profile, switches: [...profile.switches] };
}

/**
 * Applies the selected profile. Must run before `app.whenReady()`: command-line
 * switches are read when the GPU process and the browser compositor start.
 */
export function applyCompositorProfile(mode: CompositorMode): CompositorInfo {
  const info = compositorInfo(mode);
  for (const name of info.switches) {
    app.commandLine.appendSwitch(name);
  }
  return info;
}

export interface GpuDevice {
  vendorId?: number;
  deviceId?: number;
  vendorString?: string;
  deviceString?: string;
  driverVersion?: string;
}

export interface GpuReport {
  collectedAt: string;
  featureStatus: Record<string, string>;
  devices: GpuDevice[];
  auxAttributes: Record<string, unknown>;
}

/**
 * What Chromium actually enabled, as opposed to what we asked for. `featureStatus`
 * is the same data chrome://gpu renders; the device strings say whether WebGL is
 * running on hardware or on SwiftShader.
 */
export async function collectGpuReport(): Promise<GpuReport> {
  const featureStatus = { ...(app.getGPUFeatureStatus() as unknown as Record<string, string>) };
  let devices: GpuDevice[] = [];
  let auxAttributes: Record<string, unknown> = {};
  try {
    const info = (await app.getGPUInfo('basic')) as {
      gpuDevice?: GpuDevice[];
      auxAttributes?: Record<string, unknown>;
    };
    devices = (info.gpuDevice ?? []).map((device) => ({
      vendorId: device.vendorId,
      deviceId: device.deviceId,
      vendorString: device.vendorString,
      deviceString: device.deviceString,
      driverVersion: device.driverVersion,
    }));
    auxAttributes = info.auxAttributes ?? {};
  } catch (error) {
    auxAttributes = { error: error instanceof Error ? error.message : String(error) };
  }
  return {
    collectedAt: new Date().toISOString(),
    featureStatus,
    devices,
    auxAttributes,
  };
}
