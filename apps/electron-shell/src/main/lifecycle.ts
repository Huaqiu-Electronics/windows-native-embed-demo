// lifecycle.ts -- the explicit state machine that governs the Qt integration.
//
// Attachment is never inferred from "the process started". Every transition is
// triggered by an observed fact: a `ready` event, an `attached` event that was
// verified against GetParent(), a process exit, or a native API failure.

import { EventEmitter } from 'node:events';

import type { LifecycleState } from '../shared/types';

const TRANSITIONS: Record<LifecycleState, LifecycleState[]> = {
  STOPPED: ['STARTING'],
  STARTING: ['READY', 'EXITED', 'ERROR', 'STOPPED'],
  READY: ['ATTACHING', 'EXITED', 'ERROR', 'STOPPED', 'STARTING'],
  ATTACHING: ['ATTACHED', 'READY', 'ERROR', 'EXITED'],
  ATTACHED: ['DETACHING', 'EXITED', 'ERROR', 'STOPPED'],
  DETACHING: ['READY', 'ATTACHED', 'ERROR', 'EXITED'],
  EXITED: ['STARTING', 'STOPPED'],
  ERROR: ['STARTING', 'READY', 'STOPPED', 'EXITED'],
};

export interface TransitionRecord {
  from: LifecycleState;
  to: LifecycleState;
  reason: string;
  at: string;
}

export class LifecycleMachine extends EventEmitter {
  #state: LifecycleState = 'STOPPED';
  #previous: LifecycleState | null = null;
  readonly history: TransitionRecord[] = [];

  get state(): LifecycleState {
    return this.#state;
  }

  get previous(): LifecycleState | null {
    return this.#previous;
  }

  can(next: LifecycleState): boolean {
    return TRANSITIONS[this.#state].includes(next);
  }

  /**
   * Returns true when the transition was applied. An illegal transition is
   * reported (and rejected) instead of being silently forced, so a bug in the
   * orchestration code shows up as an error rather than a wrong UI state.
   */
  transition(next: LifecycleState, reason: string): boolean {
    if (next === this.#state) {
      return true;
    }
    if (!this.can(next)) {
      this.emit('invalid', { from: this.#state, to: next, reason });
      return false;
    }
    const from = this.#state;
    this.#previous = from;
    this.#state = next;
    const record: TransitionRecord = {
      from,
      to: next,
      reason,
      at: new Date().toISOString(),
    };
    this.history.push(record);
    if (this.history.length > 256) {
      this.history.shift();
    }
    this.emit('transition', record);
    return true;
  }

  /** Used only for teardown paths that must succeed regardless of state. */
  reset(reason: string): void {
    const from = this.#state;
    if (from === 'STOPPED') {
      return;
    }
    this.#previous = from;
    this.#state = 'STOPPED';
    this.emit('transition', {
      from,
      to: 'STOPPED',
      reason,
      at: new Date().toISOString(),
    } satisfies TransitionRecord);
  }

  isRunning(): boolean {
    return this.#state === 'READY' || this.#state === 'ATTACHING' || this.#state === 'ATTACHED' ||
      this.#state === 'DETACHING' || this.#state === 'STARTING';
  }

  isAttached(): boolean {
    return this.#state === 'ATTACHED';
  }
}
