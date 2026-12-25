import type { ReactElement } from 'react';

import type { DemoSnapshot, SessionInfo } from '../../shared/types';

interface SessionBarProps {
  snapshot: DemoSnapshot;
  token: string;
  gerberPath: string;
  busy: boolean;
  onTokenChange: (value: string) => void;
  onGerberPathChange: (value: string) => void;
  onBrowse: () => void;
  onOpenGerber: () => void;
}

/**
 * The DSH side of the handshake, in the web layer.
 *
 * Two different verbs on purpose:
 *   - the inputs feed the *next launch* (docs/HQDFM-LITE.md §3.2), which is why
 *     they are edited here and applied by "Launch Qt";
 *   - "Load in Qt" exercises the runtime path (§4.3): the process keeps running
 *     and only the Gerber directory changes.
 *
 * The verdict on the right is not computed here -- it is what Qt reported back
 * over the control channel, so the web layer can never disagree with the pane.
 */
export function SessionBar({
  snapshot,
  token,
  gerberPath,
  busy,
  onTokenChange,
  onGerberPathChange,
  onBrowse,
  onOpenGerber,
}: SessionBarProps): ReactElement {
  const session: SessionInfo = snapshot.session;
  const running = snapshot.pid !== null;
  const canSwitch = running && !busy && gerberPath.trim().length > 0;

  const verdict = (() => {
    if (session.error !== null) {
      // A rejected load does not clear the pane: name what is still loaded, then the error.
      const kept =
        session.gerberPath === null ? 'no Gerber directory' : `${session.layerCount} layers kept`;
      return `Qt: ${kept} · ${session.error}`;
    }
    if (session.gerberPath === null) {
      return session.tokenProvided || session.tokenStatus !== 'not-supplied'
        ? `Qt: token ${session.tokenStatus} · no Gerber directory`
        : 'Qt: no session yet';
    }
    return `Qt: token ${session.tokenStatus} · ${session.layerCount} layers · ${session.gerberSource}`;
  })();
  // The theme differs from the verdict: it is the host preference Qt echoed back,
  // shown here so it can be compared with what Qt's own strip displays.
  const themeNote = session.theme === 'not-supplied' ? '' : ` · theme ${session.theme}`;

  const tone =
    session.error !== null
      ? 'bad'
      : session.tokenStatus === 'valid'
        ? 'good'
        : session.tokenStatus === 'invalid'
          ? 'bad'
          : session.tokenStatus === 'unavailable'
            ? 'warn'
            : 'idle';

  const title = [
    `token: ${session.tokenStatus} (${session.tokenDetail})`,
    session.userId === null ? 'user: —' : `user: ${session.userId}`,
    `theme: ${session.theme}`,
    session.gerberPath === null ? 'gerber: —' : `gerber: ${session.gerberPath}`,
    session.error === null ? '' : `error: ${session.error}`,
  ]
    .filter(Boolean)
    .join('\n');

  return (
    <div className="session" role="group" aria-label="DSH session">
      <span className="session__label">DSH session</span>

      <input
        className="session__input session__input--token"
        type="password"
        placeholder="token (empty = DSH access_token.json)"
        aria-label="DSH token for the next launch"
        autoComplete="off"
        spellCheck={false}
        value={token}
        onChange={(event) => onTokenChange(event.target.value)}
      />

      <input
        className="session__input session__input--path"
        placeholder="Gerber directory for the next launch"
        aria-label="Gerber directory"
        spellCheck={false}
        value={gerberPath}
        onChange={(event) => onGerberPathChange(event.target.value)}
      />

      <button type="button" className="session__button" onClick={onBrowse} title="Pick a directory">
        Browse…
      </button>
      <button
        type="button"
        className="session__button"
        disabled={!canSwitch}
        onClick={onOpenGerber}
        title={
          running
            ? 'Ask the running Qt process to load this directory'
            : 'Launch Qt first: the runtime switch needs a running process'
        }
      >
        Load in Qt
      </button>

      <span className={`session__verdict session__verdict--${tone}`} title={title}>
        {verdict}
        {themeNote}
      </span>
    </div>
  );
}