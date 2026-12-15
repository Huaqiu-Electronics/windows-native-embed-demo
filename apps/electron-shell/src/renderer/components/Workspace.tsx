import type { ReactElement } from 'react';

import type { DemoSnapshot } from '../../shared/types';

import { DemoToolbar, ToolbarAction } from './DemoToolbar';
import { NativeView } from './NativeView';
import { SessionBar } from './SessionBar';
import { WebGlBadge } from './WebGlBadge';

interface WorkspaceProps {
  snapshot: DemoSnapshot;
  busy: boolean;
  token: string;
  gerberPath: string;
  onAction: (action: ToolbarAction) => void;
  onBounds: (bounds: { x: number; y: number; width: number; height: number; devicePixelRatio: number }) => void;
  onFocusRequest: () => void;
  onTokenChange: (value: string) => void;
  onGerberPathChange: (value: string) => void;
  onBrowse: () => void;
  onOpenGerber: () => void;
}

function placeholderFor(snapshot: DemoSnapshot): { title: string; body: ReactElement } {
  switch (snapshot.state) {
    case 'STOPPED':
      return {
        title: 'No Qt process yet',
        body: (
          <p>
            Press <code>Launch Qt</code> to start <code>qt-demo.exe</code> as a separate process.
            It opens as an ordinary window first; this pane stays empty until you attach it.
          </p>
        ),
      };
    case 'STARTING':
      return { title: 'Starting Qt…', body: <p>Waiting for the process to report its HWND.</p> };
    case 'READY':
      return {
        title: 'Qt is running as a standalone window',
        body: (
          <p>
            The Qt app owns a normal top-level window right now. Press <code>Attach Qt</code> to
            reparent it into this workspace with <code>SetParent</code>.
          </p>
        ),
      };
    case 'ATTACHING':
      return { title: 'Attaching…', body: <p>Waiting for Qt to confirm the reparenting.</p> };
    case 'DETACHING':
      return { title: 'Detaching…', body: <p>Restoring the standalone window.</p> };
    case 'ATTACHED':
      return {
        title: 'Embedded window is hidden',
        body: <p>Press <code>Show</code> to bring the native host window back.</p>,
      };
    case 'EXITED':
      return {
        title: 'Qt process has exited',
        body: <p>The shell is still healthy. Press <code>Launch Qt</code> to start a new process.</p>,
      };
    case 'ERROR':
      return {
        title: 'Native operation failed',
        body: <p>{snapshot.error ?? 'See the event log for details.'}</p>,
      };
    default:
      return { title: snapshot.state, body: <p /> };
  }
}

export function Workspace({
  snapshot,
  busy,
  token,
  gerberPath,
  onAction,
  onBounds,
  onFocusRequest,
  onTokenChange,
  onGerberPathChange,
  onBrowse,
  onOpenGerber,
}: WorkspaceProps): ReactElement {
  const showPlaceholder = !snapshot.attached || !snapshot.hostVisible;
  const placeholder = placeholderFor(snapshot);

  return (
    <div className="workspace">
      <SessionBar
        snapshot={snapshot}
        token={token}
        gerberPath={gerberPath}
        busy={busy}
        onTokenChange={onTokenChange}
        onGerberPathChange={onGerberPathChange}
        onBrowse={onBrowse}
        onOpenGerber={onOpenGerber}
      />

      <DemoToolbar snapshot={snapshot} busy={busy} onAction={onAction} />

      {/*
        Kept *outside* the surface on purpose. The native host window is an
        ordinary sibling window that sits above the web content, so anything the
        DOM draws inside the workspace rectangle is covered by the embedded
        application -- an absolutely positioned badge would simply disappear.
      */}
      {snapshot.attached && snapshot.hostVisible ? (
        <div className="workspace__tag">
          <span className="workspace__tagText">
            native host {snapshot.hostHwnd} · qt child {snapshot.qtHwnd}
            {snapshot.childClientSize
              ? ` · ${snapshot.childClientSize.width}×${snapshot.childClientSize.height}px`
              : ''}
          </span>
          <WebGlBadge />
        </div>
      ) : null}

      <div className="workspace__surface">
        <NativeView onBounds={onBounds} onFocusRequest={onFocusRequest} />

        {showPlaceholder ? (
          <div className="workspace__placeholder">
            <h2>{placeholder.title}</h2>
            {placeholder.body}
          </div>
        ) : null}
      </div>
    </div>
  );
}
