// WebGlBadge.tsx -- the DOM half of the "two GPUs in one tab" check.
//
// It lives in the tag strip *above* the workspace surface, not inside it, because
// the native host window covers everything inside the surface rectangle. That is
// the only place in this tab where DOM pixels and the embedded Qt surface are on
// screen at the same time -- which is exactly the condition the check needs.
//
// The frame counter is kept in a module-level object (and mirrored on window) so
// it survives a tab switch: the numbers must keep climbing across the tab
// transition, not restart from zero.

import { useEffect, useRef } from 'react';
import type { ReactElement } from 'react';

export interface DomGlStats {
  frames: number;
  vendor: string;
  renderer: string;
  version: string;
  error: string | null;
  contextLost: boolean;
}

const globalScope = window as unknown as { __domGl?: DomGlStats };

const stats: DomGlStats = (globalScope.__domGl ??= {
  frames: 0,
  vendor: '',
  renderer: '',
  version: '',
  error: null,
  contextLost: false,
});

const VERTEX_SOURCE = `
attribute vec2 aPosition;
attribute vec3 aColor;
uniform float uTime;
varying vec3 vColor;
void main() {
  float c = cos(uTime);
  float s = sin(uTime);
  mat2 rotate = mat2(c, -s, s, c);
  gl_Position = vec4(rotate * aPosition, 0.0, 1.0);
  vColor = aColor;
}`;

const FRAGMENT_SOURCE = `
precision mediump float;
varying vec3 vColor;
void main() {
  gl_FragColor = vec4(vColor, 1.0);
}`;

function compile(gl: WebGLRenderingContext, type: number, source: string): WebGLShader | null {
  const shader = gl.createShader(type);
  if (shader === null) {
    return null;
  }
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    stats.error = `${type === gl.VERTEX_SHADER ? 'vertex' : 'fragment'} shader: ${gl.getShaderInfoLog(shader)}`;
    return null;
  }
  return shader;
}

export function WebGlBadge(): ReactElement {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const labelRef = useRef<HTMLSpanElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (canvas === null) {
      return undefined;
    }
    const gl = canvas.getContext('webgl', {
      alpha: false,
      antialias: true,
      // Keeps the last frame readable for a screenshot; compositing does not need
      // it, but evidence does.
      preserveDrawingBuffer: true,
    });
    if (gl === null) {
      stats.error = 'WebGL context unavailable';
      return undefined;
    }

    const vertex = compile(gl, gl.VERTEX_SHADER, VERTEX_SOURCE);
    const fragment = compile(gl, gl.FRAGMENT_SHADER, FRAGMENT_SOURCE);
    if (vertex === null || fragment === null) {
      return undefined;
    }
    const program = gl.createProgram();
    gl.attachShader(program, vertex);
    gl.attachShader(program, fragment);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      stats.error = `link: ${gl.getProgramInfoLog(program)}`;
      return undefined;
    }
    gl.useProgram(program);

    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([
        0.0, 0.78, 0.36, 0.66, 1.0,
        -0.66, -0.6, 0.26, 0.92, 0.5,
        0.66, -0.6, 1.0, 0.76, 0.22,
      ]),
      gl.STATIC_DRAW
    );

    const stride = 5 * Float32Array.BYTES_PER_ELEMENT;
    const positionLocation = gl.getAttribLocation(program, 'aPosition');
    const colorLocation = gl.getAttribLocation(program, 'aColor');
    gl.enableVertexAttribArray(positionLocation);
    gl.vertexAttribPointer(positionLocation, 2, gl.FLOAT, false, stride, 0);
    gl.enableVertexAttribArray(colorLocation);
    gl.vertexAttribPointer(colorLocation, 3, gl.FLOAT, false, stride, 2 * Float32Array.BYTES_PER_ELEMENT);

    const timeLocation = gl.getUniformLocation(program, 'uTime');

    const debug = gl.getExtension('WEBGL_debug_renderer_info');
    stats.vendor = String(
      debug ? gl.getParameter(debug.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR)
    );
    stats.renderer = String(
      debug ? gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER)
    );
    stats.version = String(gl.getParameter(gl.VERSION));

    const onLost = (event: Event): void => {
      event.preventDefault();
      stats.contextLost = true;
      stats.error = 'WebGL context lost';
    };
    const onRestored = (): void => {
      stats.contextLost = false;
      stats.error = null;
    };
    canvas.addEventListener('webglcontextlost', onLost);
    canvas.addEventListener('webglcontextrestored', onRestored);

    const dpr = window.devicePixelRatio || 1;
    const width = Math.max(1, Math.round(canvas.clientWidth * dpr));
    const height = Math.max(1, Math.round(canvas.clientHeight * dpr));
    canvas.width = width;
    canvas.height = height;

    const startedAt = performance.now();
    let raf = 0;
    let lastLabel = 0;

    const draw = (now: number): void => {
      const seconds = (now - startedAt) / 1000;
      gl.viewport(0, 0, width, height);
      gl.clearColor(0.055, 0.063, 0.078, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.uniform1f(timeLocation, seconds);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      stats.frames += 1;
      if (now - lastLabel > 250 && labelRef.current !== null) {
        lastLabel = now;
        labelRef.current.textContent = `webgl ${stats.frames}`;
      }
      raf = window.requestAnimationFrame(draw);
    };
    raf = window.requestAnimationFrame(draw);

    return () => {
      window.cancelAnimationFrame(raf);
      canvas.removeEventListener('webglcontextlost', onLost);
      canvas.removeEventListener('webglcontextrestored', onRestored);
    };
  }, []);

  return (
    <span className="webgl-badge" title="DOM WebGL surface, live in this tab">
      <canvas ref={canvasRef} className="webgl-badge__canvas" width={148} height={30} />
      <span ref={labelRef} className="webgl-badge__label">
        webgl 0
      </span>
      <span className="webgl-badge__hint">dom</span>
    </span>
  );
}
