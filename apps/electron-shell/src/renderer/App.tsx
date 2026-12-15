import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactElement } from 'react';

import type { DemoSnapshot, TabId, WorkspaceBounds } from '../shared/types';

import { EventLog } from './components/EventLog';
import { StatusPanel } from './components/StatusPanel';
import { ToolbarAction } from './components/DemoToolbar';
import { Workspace } from './components/Workspace';

const TABS: Array<{ id: TabId; label: string; badge?: string }> = [
  { id: 'home', label: 'Home' },
  { id: 'qt', label: 'Qt Workspace', badge: 'native' },
  { id: 'another', label: 'Another Tab', badge: 'react' },
];

const REACT_DEMO_ROWS = [
  { id: 'row-1', name: 'Workspace layout', detail: 'ResizeObserver → IPC bounds' },
  { id: 'row-2', name: 'Native host window', detail: 'CreateWindowExW + WS_CHILD' },
  { id: 'row-3', name: 'Qt process', detail: 'stdin/stdout JSON Lines' },
  { id: 'row-4', name: 'Lifecycle machine', detail: 'STOPPED → READY → ATTACHED' },
  { id: 'row-5', name: 'DPI conversion', detail: 'host HWND DPI / 96' },
];

function TitleBar(): ReactElement {
  return (
    <header className="titlebar">
      <span className="titlebar__logo" />
      <span className="titlebar__title">Native Embed Demo</span>
      <span className="titlebar__subtitle">Qt Widgets inside an Electron workspace</span>
      <span className="titlebar__spacer" />
      <div className="titlebar__buttons">
        <button
          type="button"
          className="titlebar__button"
          title="Minimize"
          onClick={() => void window.embedApi.minimize()}
        >
          —
        </button>
        <button
          type="button"
          className="titlebar__button"
          title="Maximize / restore"
          onClick={() => void window.embedApi.maximize()}
        >
          ▢
        </button>
        <button
          type="button"
          className="titlebar__button titlebar__button--close"
          title="Close"
          onClick={() => void window.embedApi.close()}
        >
          ✕
        </button>
      </div>
    </header>
  );
}

function HomeTab({ snapshot }: { snapshot: DemoSnapshot | null }): ReactElement {
  return (
    <div className="home">
      <section className="panel home__panel">
        <span className="panel__title">Objective</span>
        <h1>An independent Qt app inside an Electron workspace</h1>
        <p>
          This shell does not imitate a native window with a WebView or a screenshot. It starts a
          real <strong>qt-demo.exe</strong> process, waits for the process to report its HWND, and
          then asks the Qt application to reparent its own top-level window into a Win32 child
          window that belongs to this Electron window.
        </p>
        <ul>
          <li>Electron owns the BrowserWindow and the workspace host HWND.</li>
          <li>The C++ Node-API addon owns the host HWND and keeps the child sized.</li>
          <li>Qt owns its UI, its event loop and its window styles.</li>
          <li>Attachment is only accepted after <code>GetParent()</code> verification.</li>
        </ul>
        <p>
          Open the <strong>Qt Workspace</strong> tab and use the toolbar: Launch → Attach → Hide /
          Show → Focus → Detach → Terminate (crash test) → Restart.
        </p>
      </section>

      <section className="panel home__panel">
        <span className="panel__title">Runtime environment</span>
        <div className="kv">
          <span className="kv__key">shell</span>
          <span className="kv__value">
            Electron {(navigator.userAgent.match(/Electron\/([\d.]+)/) ?? [])[1] ?? '?'} · Chrome{' '}
            {(navigator.userAgent.match(/Chrome\/([\d.]+)/) ?? [])[1] ?? '?'}
          </span>
          <span className="kv__key">lifecycle</span>
          <span className="kv__value">{snapshot?.state ?? 'STOPPED'}</span>
          <span className="kv__key">devicePixelRatio</span>
          <span className="kv__value">{window.devicePixelRatio}</span>
          <span className="kv__key">addon</span>
          <span className="kv__value">{snapshot?.addonPath ?? '—'}</span>
          <span className="kv__key">qt executable</span>
          <span className="kv__value">{snapshot?.qtExecutable ?? '—'}</span>
          <span className="kv__key">host hwnd</span>
          <span className="kv__value">{snapshot?.hostHwnd ?? '—'}</span>
          <span className="kv__key">native awareness</span>
          <span className="kv__value">
            host {snapshot?.hostAwareness ?? '—'} · qt {snapshot?.qtAwareness ?? '—'}
          </span>
        </div>
      </section>
    </div>
  );
}

function AnotherTab(): ReactElement {
  const [filter, setFilter] = useState('');
  const visible = REACT_DEMO_ROWS.filter((row) =>
    `${row.name} ${row.detail}`.toLowerCase().includes(filter.toLowerCase())
  );

  return (
    <div className="another">
      <section className="panel another__panel">
        <span className="panel__title">Pure React tab</span>
        <h1 style={{ margin: '4px 0 6px', fontSize: 20 }}>This tab has no native content</h1>
        <p style={{ color: 'var(--text-dim)', margin: '6px 0' }}>
          Switching here hides the native host window but keeps the Qt process alive and attached.
          Switching back restores it at its current size — no relaunch, no reattach.
        </p>
        <input
          className="another__input"
          placeholder="Filter the list to prove this is live React state…"
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
        />
        <div className="another__list">
          {visible.map((row) => (
            <div className="another__item" key={row.id}>
              <strong style={{ fontWeight: 500 }}>{row.name}</strong>
              <span>{row.detail}</span>
            </div>
          ))}
          {visible.length === 0 ? <div className="another__item">No rows match “{filter}”.</div> : null}
        </div>
      </section>
    </div>
  );
}

export function App(): ReactElement {
  const [snapshot, setSnapshot] = useState<DemoSnapshot | null>(null);
  const [tab, setTab] = useState<TabId>('home');
  const [busy, setBusy] = useState(false);
  // The session the web layer wants the next launch to carry. It lives here, not in
  // the SessionBar, because "Launch Qt" is a toolbar action and the two must agree.
  const [token, setToken] = useState('');
  const [gerberPath, setGerberPath] = useState('');

  const snapshotRef = useRef<DemoSnapshot | null>(null);
  const sessionRef = useRef({ token: '', gerberPath: '' });
  const hostRequested = useRef(false);

  useEffect(() => {
    sessionRef.current = { token, gerberPath };
  }, [token, gerberPath]);

  // Adopt the directory Qt reports when the input is still empty: a launch that
  // carried `--gerber-path` (from the environment, say) should become visible and
  // editable instead of leaving the field blank next to a populated pane.
  useEffect(() => {
    const reported = snapshot?.session.gerberPath ?? null;
    if (reported !== null && gerberPath.length === 0) {
      setGerberPath(reported);
    }
  }, [snapshot?.session.gerberPath, gerberPath]);

  useEffect(() => {
    const api = window.embedApi;
    let active = true;

    void api.getSnapshot().then((initial) => {
      if (active) {
        snapshotRef.current = initial;
        setSnapshot(initial);
      }
    });

    const offSnapshot = api.onSnapshot((next) => {
      snapshotRef.current = next;
      setSnapshot(next);
    });

    const offCommand = api.onCommand((command) => {
      if (command.type === 'select-tab') {
        setTab(command.tab);
        void api.setActiveTab(command.tab);
      }
    });

    return () => {
      active = false;
      offSnapshot();
      offCommand();
    };
  }, []);

  const selectTab = useCallback((next: TabId) => {
    setTab(next);
    void window.embedApi.setActiveTab(next);
  }, []);

  const handleBounds = useCallback((bounds: WorkspaceBounds) => {
    const current = snapshotRef.current;
    if (current?.hostHwnd) {
      void window.embedApi.setBounds(bounds);
      return;
    }
    if (hostRequested.current) {
      return;
    }
    hostRequested.current = true;
    void window.embedApi.initHost(bounds).catch(() => {
      hostRequested.current = false;
    });
  }, []);

  const handleAction = useCallback(async (action: ToolbarAction) => {
    const api = window.embedApi;
    setBusy(true);
    try {
      if (action === 'launch') {
        // The session travels with the process. Storing it first means the command
        // line and the pane can never disagree about which token/directory was
        // asked for (docs/HQDFM-LITE.md §3.2).
        await api.setSession({
          token: sessionRef.current.token,
          gerberPath: sessionRef.current.gerberPath,
        });
      }
      const next = await api[action]();
      if (next) {
        snapshotRef.current = next;
        setSnapshot(next);
      }
    } catch {
      // The main process logs the failure and pushes an updated snapshot.
    } finally {
      setBusy(false);
    }
  }, []);

  const handleBrowse = useCallback(async () => {
    const picked = await window.embedApi.pickGerberDir();
    if (picked !== null) {
      setGerberPath(picked);
    }
  }, []);

  /** Runtime switch: the process keeps running, only the directory changes (§4.3). */
  const handleOpenGerber = useCallback(async () => {
    const api = window.embedApi;
    const target = sessionRef.current.gerberPath.trim();
    if (target.length === 0) {
      return;
    }
    setBusy(true);
    try {
      await api.setSession({ gerberPath: target });
      const next = await api.openGerber(target);
      if (next) {
        snapshotRef.current = next;
        setSnapshot(next);
      }
    } catch {
      // Reported through the main process log and the Qt session report.
    } finally {
      setBusy(false);
    }
  }, []);

  const handleFocusRequest = useCallback(() => {
    if (snapshotRef.current?.attached) {
      void window.embedApi.focus();
    }
  }, []);

  return (
    <div className="app">
      <TitleBar />

      <nav className="tabs" aria-label="Workspace tabs">
        {TABS.map((entry) => (
          <button
            key={entry.id}
            type="button"
            className={`tab${tab === entry.id ? ' tab--active' : ''}`}
            onClick={() => selectTab(entry.id)}
          >
            {entry.label}
            {entry.badge ? <span className="tab__badge">{entry.badge}</span> : null}
          </button>
        ))}
      </nav>

      <main className="content">
        {tab === 'home' ? <HomeTab snapshot={snapshot} /> : null}
        {tab === 'another' ? <AnotherTab /> : null}
        {tab === 'qt' && snapshot ? (
          <Workspace
            snapshot={snapshot}
            busy={busy}
            token={token}
            gerberPath={gerberPath}
            onAction={handleAction}
            onBounds={handleBounds}
            onFocusRequest={handleFocusRequest}
            onTokenChange={setToken}
            onGerberPathChange={setGerberPath}
            onBrowse={handleBrowse}
            onOpenGerber={handleOpenGerber}
          />
        ) : null}
        {tab === 'qt' && !snapshot ? (
          <div className="workspace__placeholder">
            <h2>Connecting to the main process…</h2>
          </div>
        ) : null}
      </main>

      <StatusPanel snapshot={snapshot} />
      <EventLog entries={snapshot?.log ?? []} />
    </div>
  );
}
