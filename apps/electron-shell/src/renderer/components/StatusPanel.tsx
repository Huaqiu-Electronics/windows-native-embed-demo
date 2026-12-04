import type { ReactElement } from 'react';

import type { DemoSnapshot } from '../../shared/types';

interface StatusPanelProps {
  snapshot: DemoSnapshot | null;
}

function value(text: string | number | null | undefined, muted = false): ReactElement {
  if (text === null || text === undefined || text === '') {
    return <span className="status__value status__value--muted">—</span>;
  }
  return <span className={muted ? 'status__value status__value--muted' : 'status__value'}>{text}</span>;
}

export function StatusPanel({ snapshot }: StatusPanelProps): ReactElement {
  const state = snapshot?.state ?? 'STOPPED';
  const size = snapshot?.workspace;
  const dpi = snapshot?.dpi;
  const scale = snapshot?.scaleFactor;
  const last = snapshot?.lastNativeResult;

  return (
    <div className="status">
      <div className="status__item">
        <span className="status__label">state</span>
        <span className="state-badge" data-state={state}>
          <i className="state-badge__dot" />
          {state}
        </span>
      </div>

      <div className="status__item">
        <span className="status__label">pid</span>
        {value(snapshot?.pid ?? null)}
      </div>

      <div className="status__item">
        <span className="status__label">qt hwnd</span>
        {value(snapshot?.qtHwnd ?? null)}
      </div>

      <div className="status__item">
        <span className="status__label">host hwnd</span>
        {value(snapshot?.hostHwnd ?? null)}
      </div>

      <div className="status__item">
        <span className="status__label">workspace</span>
        {value(size ? `${size.width}×${size.height} css` : null)}
      </div>

      <div className="status__item">
        <span className="status__label">client</span>
        {value(
          snapshot?.hostClientSize
            ? `${snapshot.hostClientSize.width}×${snapshot.hostClientSize.height} px`
            : null
        )}
      </div>

      <div className="status__item">
        <span className="status__label">dpi</span>
        {value(dpi === null || dpi === undefined ? null : `${dpi} (${(scale ?? 1).toFixed(2)}×)`)}
      </div>

      <div className="status__item">
        <span className="status__label">dpr</span>
        {value(
          snapshot?.devicePixelRatio === null || snapshot?.devicePixelRatio === undefined
            ? null
            : `${snapshot.devicePixelRatio.toFixed(2)}${snapshot.dprMatchesHost === false ? ' ⚠' : ''}`
        )}
      </div>

      <div
        className={[
          'status__item',
          'status__native',
          last === null || last === undefined ? '' : last.ok ? 'status__native--ok' : 'status__native--error',
        ]
          .filter(Boolean)
          .join(' ')}
        title={last ? `${last.operation}: ${last.message}` : 'no native call yet'}
      >
        <span className="status__label">native</span>
        {value(last ? `${last.ok ? 'ok' : 'fail'} · ${last.operation} · ${last.message}` : null)}
      </div>
    </div>
  );
}
