import type { ReactElement } from 'react';

import type { DemoSnapshot } from '../../shared/types';

export type ToolbarAction =
  | 'launch'
  | 'attach'
  | 'detach'
  | 'show'
  | 'hide'
  | 'focus'
  | 'restart'
  | 'terminate';

interface DemoToolbarProps {
  snapshot: DemoSnapshot;
  busy: boolean;
  onAction: (action: ToolbarAction) => void;
}

interface ButtonSpec {
  action: ToolbarAction;
  label: string;
  title: string;
  variant?: 'primary' | 'danger';
  enabled: (snapshot: DemoSnapshot, busy: boolean) => boolean;
}

const runningStates = new Set(['READY', 'ATTACHING', 'ATTACHED', 'DETACHING']);

const BUTTONS: ButtonSpec[] = [
  {
    action: 'launch',
    label: 'Launch Qt',
    title: 'Start qt-demo.exe as an independent process',
    variant: 'primary',
    enabled: (snapshot, busy) => !busy && snapshot.pid === null,
  },
  {
    action: 'attach',
    label: 'Attach Qt',
    title: 'Ask Qt to reparent its window into the workspace host',
    enabled: (snapshot, busy) => !busy && snapshot.pid !== null && !snapshot.attached,
  },
  {
    action: 'detach',
    label: 'Detach Qt',
    title: 'Return the Qt window to a standalone top-level window',
    enabled: (snapshot, busy) => !busy && snapshot.attached,
  },
  {
    action: 'show',
    label: 'Show',
    title: 'Show the native host window',
    enabled: (snapshot, busy) => !busy && snapshot.attached && !snapshot.hostVisible,
  },
  {
    action: 'hide',
    label: 'Hide',
    title: 'Hide the native host without touching the Qt process',
    enabled: (snapshot, busy) => !busy && snapshot.attached && snapshot.hostVisible,
  },
  {
    action: 'focus',
    label: 'Focus Qt',
    title: 'Move keyboard focus into the embedded application',
    enabled: (snapshot, busy) => !busy && snapshot.attached,
  },
  {
    action: 'restart',
    label: 'Restart Qt',
    title: 'Terminate the current process and launch a new one',
    enabled: (snapshot, busy) => !busy && snapshot.pid !== null,
  },
  {
    action: 'terminate',
    label: 'Terminate (crash test)',
    title: 'taskkill /F the Qt process to exercise crash handling',
    variant: 'danger',
    enabled: (snapshot, busy) => !busy && snapshot.pid !== null,
  },
];

export function DemoToolbar({ snapshot, busy, onAction }: DemoToolbarProps): ReactElement {
  const groups: ButtonSpec[][] = [BUTTONS.slice(0, 3), BUTTONS.slice(3, 6), BUTTONS.slice(6)];

  return (
    <div className="toolbar" role="toolbar" aria-label="Embedding actions">
      {groups.map((group, index) => (
        <div className="toolbar__group" key={index}>
          {group.map((button) => (
            <button
              key={button.action}
              type="button"
              className={[
                'toolbar__button',
                button.variant === 'primary' ? 'toolbar__button--primary' : '',
                button.variant === 'danger' ? 'toolbar__button--danger' : '',
              ]
                .filter(Boolean)
                .join(' ')}
              title={button.title}
              disabled={!button.enabled(snapshot, busy)}
              onClick={() => onAction(button.action)}
            >
              {button.label}
            </button>
          ))}
        </div>
      ))}

      <span className="toolbar__hint">
        {busy
          ? 'operation in flight…'
          : runningStates.has(snapshot.state)
            ? `Qt pid ${snapshot.pid ?? '—'} · ${snapshot.state.toLowerCase()}`
            : `state: ${snapshot.state.toLowerCase()}`}
      </span>
    </div>
  );
}
