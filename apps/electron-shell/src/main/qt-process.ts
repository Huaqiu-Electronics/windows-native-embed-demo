// qt-process.ts -- owns the Qt child process and its JSON-lines control channel.
//
// The Qt app is a completely independent program: this class only knows how to
// spawn it, pipe JSON to its stdin, read JSON from its stdout and notice when it
// dies. It never touches the Qt window.

import { ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import * as readline from 'node:readline';

export interface QtEvent {
  type: string;
  [key: string]: unknown;
}

export interface QtExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  expected: boolean;
}

export class QtProcess extends EventEmitter {
  #child: ChildProcessWithoutNullStreams | null = null;
  #expectedExit = false;

  get pid(): number | null {
    return this.#child?.pid ?? null;
  }

  isRunning(): boolean {
    return this.#child !== null && this.#child.exitCode === null && !this.#child.killed;
  }

  start(executable: string, args: string[] = [], env: NodeJS.ProcessEnv = {}): number {
    if (this.isRunning()) {
      throw new Error('Qt process is already running');
    }

    this.#expectedExit = false;
    const child = spawn(executable, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, ...env },
    });
    this.#child = child;

    // readline is the incremental parser: a pipe read may deliver half a frame
    // or several frames at once, and readline emits complete lines only.
    const stdout = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    stdout.on('line', (line: string) => this.#handleLine(line));

    const stderr = readline.createInterface({ input: child.stderr, crlfDelay: Infinity });
    stderr.on('line', (line: string) => {
      const trimmed = line.trimEnd();
      if (trimmed.length > 0) {
        this.emit('stderr', trimmed);
      }
    });

    child.on('error', (error: Error) => {
      this.emit('spawn-error', error);
      this.#handleExit(null, null, true);
    });

    child.on('exit', (code, signal) => {
      this.#handleExit(code, signal, this.#expectedExit);
    });

    child.stdin.on('error', () => {
      // EPIPE when the child died while we were writing; the exit handler is the
      // single place that reacts to a dead process.
    });

    return child.pid ?? -1;
  }

  /** Writes exactly one JSON object + newline. Returns false if not running. */
  send(command: Record<string, unknown>): boolean {
    const child = this.#child;
    if (child === null || child.stdin.destroyed || !this.isRunning()) {
      return false;
    }
    try {
      child.stdin.write(`${JSON.stringify(command)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  /** Friendly termination: close stdin (Qt then sees EOF) and wait for exit. */
  requestQuit(): void {
    const child = this.#child;
    if (child === null) {
      return;
    }
    this.#expectedExit = true;
    if (!this.send({ type: 'quit' })) {
      child.kill();
    }
  }

  /** Hard kill, used by the "Terminate (crash test)" button and by teardown. */
  forceKill(): void {
    const child = this.#child;
    if (child === null || child.pid === undefined) {
      return;
    }
    this.#expectedExit = true;
    // taskkill /T also reaps any child processes the Qt app may have spawned.
    spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
    }).on('error', () => child.kill('SIGKILL'));
  }

  dispose(): void {
    this.#child = null;
  }

  #handleLine(line: string): void {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      // Malformed frames must never crash the shell; surface them as diagnostics.
      this.emit('malformed', trimmed);
      return;
    }
    if (parsed === null || typeof parsed !== 'object' || typeof (parsed as QtEvent).type !== 'string') {
      this.emit('malformed', trimmed);
      return;
    }
    this.emit('event', parsed as QtEvent);
  }

  #handleExit(code: number | null, signal: NodeJS.Signals | null, expected: boolean): void {
    if (this.#child === null) {
      return;
    }
    this.#child = null;
    this.emit('exit', { code, signal, expected } satisfies QtExit);
  }
}
