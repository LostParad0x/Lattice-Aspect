import { useCallback, useEffect, useRef, useState } from 'react';
import type { Terminal } from '@xterm/xterm';
import type { FitAddon } from '@xterm/addon-fit';
import { createTerminalRenderer, terminalFontSize } from './terminalRenderer';
import { ColdParkController, DEFAULT_COLD_PARK_IDLE_MS, resolveTerminalColdParkEnabled } from './terminalColdPark';
import { AlertTriangle, Copy, Eraser, FolderOpen, MoreHorizontal, Play, Plus, Power, RotateCcw, SquareTerminal } from 'lucide-react';
import type { PanelProps } from './types';
import { wsApi, type FileRoot, type TerminalRecord } from '../workspaces/api';
import { dock } from '../workspaces/dock';
import { useWorkspaces } from '../workspaces/store';
import { openMenu, openMenuAt, type MenuEntry } from '../workspaces/Menu';
import { useApp } from '../store';
import { relTime } from '../components/ui';
import { copyText } from './util';

/**
 * The Terminal: a real PowerShell session in a project folder. It starts only when the user presses Start; opening,
 * moving, restoring or closing the panel never starts, ends or retargets a process. The session belongs to the service:
 * this view attaches to it (and gets its recent output back), so a panel can move, pop out or close and come back.
 * "End session" ends it. Links in the output open only after the user confirms the address.
 */

// the terminal's colours are the theme's (Theme Studio, 2026-11-20: terminalTheme.ts), set in place when it changes
const shellLabel = (p: string) => (/pwsh/i.test(p) ? 'PowerShell 7' : /powershell/i.test(p) ? 'Windows PowerShell' : (p.split(/[\\/]/).pop() ?? p));

export default function TerminalPanel(props: PanelProps) {
  const id = typeof props.params.terminalId === 'string' ? props.params.terminalId : undefined;
  return (
    <div className="sw-fill sw-terminal">
      {id ? <Session key={id} id={id} {...props} /> : <NewSession {...props} />}
    </div>
  );
}

// ---------------------------------------------------------------- starting one (explicitly)

function NewSession({ params, setParams, context, setTitle, panelId }: PanelProps) {
  const [roots, setRoots] = useState<FileRoot[]>();
  const [avail, setAvail] = useState<{ ok: boolean; reason?: string; shells: string[] }>();
  const [sessions, setSessions] = useState<TerminalRecord[]>([]);
  const [rootId, setRootId] = useState(typeof params.root === 'string' ? params.root : '');
  const [sub, setSub] = useState(typeof params.path === 'string' ? params.path : '');
  const [shell, setShell] = useState('');
  // until the user picks a folder, the one offered follows the workspace's project
  const picked = useRef(typeof params.root === 'string');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  useEffect(() => setTitle('Terminal'), [setTitle]);
  useEffect(() => {
    let live = true;
    void Promise.all([wsApi.roots(), wsApi.terminals()])
      .then(([r, t]) => {
        if (!live) return;
        const projects = r.roots.filter((x) => x.kind === 'project');
        setRoots(projects);
        setAvail(t.availability);
        setSessions(t.sessions);
        setShell((cur) => cur || t.availability.shells[0] || '');
        // nothing runs yet, so the folder offered follows the workspace's project when the panel names none
        const wanted = context.projectId ?? context.workspaceProjectId;
        const offered = projects.find((x) => x.projectId === wanted)?.id ?? projects[0]?.id ?? '';
        setRootId((cur) => (picked.current && cur && projects.some((x) => x.id === cur) ? cur : offered));
      })
      .catch((err) => live && setError((err as Error).message));
    return () => {
      live = false;
    };
  }, [context.projectId, context.workspaceProjectId]);

  const start = async () => {
    if (!rootId) return;
    setBusy(true);
    setError(undefined);
    try {
      const rec = await wsApi.createTerminal({ root: rootId, path: sub.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, ''), shell: shell || undefined, cols: 100, rows: 30 });
      setParams({ terminalId: rec.id, root: rootId, path: rec.cwdRel });
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  // a running session can be shown here again (it was never ended by closing its panel)
  const showHere = (rec: TerminalRecord) => {
    const ws = dock.workspaceOf(panelId);
    const other = ws ? Object.values(ws.panels).find((p) => p.id !== panelId && p.type === 'terminal' && p.params.terminalId === rec.id) : undefined;
    if (other) return dock.focus(other.id);
    setParams({ terminalId: rec.id, root: rec.rootId, path: rec.cwdRel });
  };

  const running = sessions.filter((s) => s.live);
  const root = roots?.find((r) => r.id === rootId);
  return (
    <div className="tm-new">
      <div className="tm-new-card">
        <SquareTerminal size={20} aria-hidden />
        <h3>New PowerShell session</h3>
        <p className="faint">A real shell on this PC, in a project folder. It starts when you click Start and runs until you end it. Closing the panel doesn’t end it. Programs you start in it, servers included, stop when the session ends or Lattice Aspect quits, unless they detach.</p>
        {avail && !avail.ok ? (
          <p className="sw-quiet err" role="alert">
            {avail.reason ?? 'The terminal is not available.'}
          </p>
        ) : null}
        {roots && !roots.length ? <p className="faint">No project folder is available. Add a project with a folder first.</p> : null}
        {roots?.length && avail?.ok ? (
          <form
            className="tm-form"
            onSubmit={(e) => {
              e.preventDefault();
              void start();
            }}
          >
            <label className="label" htmlFor={`${panelId}-root`}>
              Project folder
            </label>
            <select
              id={`${panelId}-root`}
              className="select"
              value={rootId}
              onChange={(e) => {
                picked.current = true;
                setRootId(e.target.value);
              }}
            >
              {roots.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.label}
                </option>
              ))}
            </select>
            <label className="label" htmlFor={`${panelId}-sub`}>
              Subfolder (optional)
            </label>
            <input id={`${panelId}-sub`} className="input" value={sub} onChange={(e) => setSub(e.target.value)} placeholder="client/src" spellCheck={false} />
            <p className="tm-where faint" title={root?.path}>
              Starts in {root ? `${root.path}${sub.trim() ? `\\${sub.trim().replace(/\//g, '\\')}` : ''}` : '…'}
            </p>
            {avail.shells.length > 1 ? (
              <>
                <label className="label" htmlFor={`${panelId}-shell`}>
                  Shell
                </label>
                <select id={`${panelId}-shell`} className="select" value={shell} onChange={(e) => setShell(e.target.value)}>
                  {avail.shells.map((s) => (
                    <option key={s} value={s}>
                      {shellLabel(s)}
                    </option>
                  ))}
                </select>
              </>
            ) : null}
            <div className="tl-row">
              <button className="btn primary sm" type="submit" disabled={busy || !rootId}>
                <Play size={12} /> {busy ? 'Starting…' : 'Start'}
              </button>
              <span className="faint tiny">{avail.shells[0] ? shellLabel(shell || avail.shells[0]) : ''}</span>
            </div>
          </form>
        ) : null}
        {error ? (
          <p className="sw-quiet err" role="alert">
            {error}
          </p>
        ) : null}
        {running.length ? (
          <div className="ed-none-sec">
            <h4>Running sessions</h4>
            <ul className="tm-list">
              {running.map((s) => (
                <li key={s.id}>
                  <button className="ed-draft" onClick={() => showHere(s)} title={`${s.cwd}\nStarted ${relTime(s.createdAt)}`}>
                    <SquareTerminal size={12} aria-hidden /> <span>{s.title}</span> <span className="faint">{relTime(s.createdAt)}</span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        {!running.length && sessions.length ? <p className="faint tiny">{sessions.length} earlier session{sessions.length === 1 ? '' : 's'} ended.</p> : null}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- one session's view

type Conn = 'connecting' | 'live' | 'reconnecting' | 'ended' | 'unknown';

/** The Windows build (the view's reflow follows the ConPTY version), asked once. */
let buildInfo: Promise<number | undefined> | undefined;
const windowsBuildOnce = () =>
  (buildInfo ??= wsApi
    .terminals()
    .then((t) => t.availability.windowsBuild)
    .catch(() => undefined));

function Session({ id, panelId, setParams, setTitle, visible, active, popout }: PanelProps & { id: string }) {
  const toast = useApp((s) => s.toast);
  const ask = useApp((s) => s.ask);
  const coldParkEnabled = useApp((s) => resolveTerminalColdParkEnabled(s.ws?.preferences.terminalColdPark, s.ws?.installChannel));
  const savePrefs = useApp((s) => s.savePrefs);
  const [record, setRecord] = useState<TerminalRecord>();
  const [conn, setConn] = useState<Conn>('connecting');
  const [controller, setController] = useState(true);
  const [error, setError] = useState<string>();
  // null until known, so the view is built once with the right settings
  const [windowsBuild, setWindowsBuild] = useState<number | undefined | null>(null);
  const [coldParked, setColdParked] = useState(false);
  const [resumeEpoch, setResumeEpoch] = useState(0);
  const rootEl = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | undefined>(undefined);
  const coldParkRef = useRef<ColdParkController | undefined>(undefined);

  useEffect(() => setTitle(record?.title ?? 'Terminal'), [record?.title, setTitle]);
  useEffect(() => {
    let live = true;
    void windowsBuildOnce().then((b) => live && setWindowsBuild(b));
    return () => {
      live = false;
    };
  }, []);

  // closing the panel leaves the shell running (only End session ends it): say so, once, as it closes
  useEffect(
    () =>
      dock.registerGuard(panelId, async () => {
        if (conn === 'live' || conn === 'reconnecting') toast('The PowerShell session keeps running. Show it again from a new Terminal panel, or end it there.', 'info');
        return true;
      }),
    [panelId, conn, toast],
  );

  const end = async () => {
    const r = await ask({ title: 'End this PowerShell session?', message: `${record?.title ?? 'The session'} and every program started in it are stopped, a server included, unless it detached. Its output stays visible here.`, confirmLabel: 'End session', danger: true, doc: rootEl.current?.ownerDocument });
    if (!r.ok) return;
    try {
      await wsApi.endTerminal(id);
    } catch (err) {
      toast((err as Error).message, 'danger');
    }
  };

  const again = async () => {
    if (!record) return;
    try {
      const rec = await wsApi.createTerminal({ root: record.rootId, path: record.cwdRel, cols: termRef.current?.cols ?? 100, rows: termRef.current?.rows ?? 30 });
      setParams({ terminalId: rec.id, root: rec.rootId, path: rec.cwdRel });
    } catch (err) {
      toast((err as Error).message, 'danger');
    }
  };

  const toggleColdPark = async () => {
    const next = !coldParkEnabled;
    await savePrefs({ terminalColdPark: next });
    toast(
      next
        ? 'Hidden terminals now pause their display when idle. What runs in them keeps running.'
        : 'Hidden terminals now keep their display live.',
      'info',
    );
  };

  const menu = (el: HTMLElement) => {
    const entries: MenuEntry[] = [
      { id: 'clear', label: 'Clear the view', icon: <Eraser size={13} />, onSelect: () => termRef.current?.clear() },
      { id: 'copy-all', label: 'Copy all output', icon: <Copy size={13} />, onSelect: () => void copyText(allText(termRef.current), toast) },
      'separator',
      { id: 'cold-park', label: coldParkEnabled ? 'Keep hidden terminals live' : 'Pause hidden terminals', onSelect: () => void toggleColdPark() },
      'separator',
      ...(record ? [{ id: 'cwd', label: 'Copy folder path', onSelect: () => void copyText(record.cwd, toast) }, { id: 'reveal', label: 'Show folder in Explorer', icon: <FolderOpen size={13} />, onSelect: () => dock.open('explorer', { root: record.rootId, path: record.cwdRel }, { from: panelId }) }] : []),
      { id: 'new', label: 'New session in another panel', icon: <Plus size={13} />, onSelect: () => dock.open('terminal', record ? { root: record.rootId, path: record.cwdRel } : {}, { another: true, position: { referencePanel: panelId, direction: 'within' } }) },
    ];
    openMenuAt(el, entries, 'Terminal actions');
  };

  const ended = conn === 'ended' || conn === 'unknown';
  const visibleOrEndedRef = useRef(visible || ended);
  visibleOrEndedRef.current = visible || ended;
  // Cold-park only the offscreen xterm canvas/WebSocket observer when hidden past idle timeout; never ends the session.
  useEffect(() => {
    const parker = new ColdParkController({
      idleMs: DEFAULT_COLD_PARK_IDLE_MS,
      enabled: resolveTerminalColdParkEnabled(useApp.getState().ws?.preferences.terminalColdPark, useApp.getState().ws?.installChannel),
      initialVisible: visibleOrEndedRef.current,
      onPark: () => setColdParked(true),
      onResume: ({ needsRepaint }) => {
        setColdParked(false);
        if (needsRepaint) setResumeEpoch((n) => n + 1);
      },
    });
    coldParkRef.current = parker;
    setColdParked(false);
    return () => {
      parker.dispose();
      coldParkRef.current = undefined;
    };
  }, [id]);
  useEffect(() => {
    coldParkRef.current?.setVisible(visible || ended);
  }, [id, visible, ended]);
  useEffect(() => {
    coldParkRef.current?.setEnabled(coldParkEnabled);
  }, [id, coldParkEnabled]);

  return (
    <>
      <div className="sw-ph tm-head" ref={rootEl}>
        <SquareTerminal size={14} aria-hidden />
        <span className="sw-ph-title">{record?.title ?? 'Terminal'}</span>
        <span className="tm-cwd faint" title={record?.cwd}>
          {record?.cwd}
        </span>
        <span className={`sw-badge tm-state c-${conn}`} role="status">
          {conn === 'live' ? 'Running' : conn === 'connecting' ? 'Connecting…' : conn === 'reconnecting' ? 'Reconnecting…' : conn === 'unknown' ? 'Not found' : 'Ended'}
        </span>
        {conn === 'live' && !controller ? (
          <span className="sw-badge" title="Another view of this session sets its size. Typing here makes this view the one it follows.">
            Size set elsewhere
          </span>
        ) : null}
        <span className="grow" />
        {!ended ? (
          <button className="btn sm ghost tm-end" onClick={() => void end()} disabled={conn !== 'live'} title="End this session (stops the shell and what runs in it)">
            <Power size={12} /> End session
          </button>
        ) : null}
        <button className="sw-icon-btn" onClick={(e) => menu(e.currentTarget)} aria-label="More terminal actions" title="More">
          <MoreHorizontal size={14} />
        </button>
      </div>
      {error ? (
        <div className="sw-banner warn ed-banner" role="alert">
          <AlertTriangle size={13} aria-hidden /> {error}
        </div>
      ) : null}
      {windowsBuild !== null && !coldParked ? <XtermView key={`${popout ? 'popout' : 'main'}:${resumeEpoch}`} id={id} visible={visible} active={active} windowsBuild={windowsBuild} termRef={termRef} onRecord={setRecord} onConn={setConn} onController={setController} onError={setError} /> : <div className="tm-host" data-cold-parked={coldParked ? 'true' : undefined} />}
      {ended ? (
        <div className="tm-ended" role="status">
          <span className="grow">{endedText(record, conn)}</span>
          {record && conn !== 'unknown' ? (
            <button className="btn sm" onClick={() => void again()}>
              <RotateCcw size={12} /> Start a new session here
            </button>
          ) : null}
          <button className="btn sm ghost" onClick={() => setParams({ terminalId: undefined })}>
            Choose another
          </button>
        </div>
      ) : null}
    </>
  );
}

function endedText(rec: TerminalRecord | undefined, conn: Conn): string {
  if (conn === 'unknown' || !rec) return 'Lattice Aspect doesn’t know this session. It may be from another copy of the app.';
  const when = rec.endedAt ? ` ${relTime(rec.endedAt)}` : '';
  switch (rec.endedReason) {
    case 'ended':
      return `You ended this session${when}.`;
    case 'service-stopped':
      return `This session ended when Lattice Aspect quit${when}.`;
    case 'service-restart':
      return 'This session ended when Lattice Aspect last stopped. A shell never keeps running out of sight.';
    case 'failed':
      return `This session failed${when}.`;
    default:
      return `PowerShell exited${rec.exitCode !== undefined && rec.exitCode >= 0 ? ` with code ${rec.exitCode}` : ''}${when}.`;
  }
}

function allText(t: Terminal | undefined): string {
  if (!t) return '';
  const buf = t.buffer.active;
  const lines: string[] = [];
  for (let i = 0; i < buf.length; i++) lines.push(buf.getLine(i)?.translateToString(true) ?? '');
  while (lines.length && !lines[lines.length - 1]) lines.pop();
  return lines.join('\r\n');
}

/** The xterm view and its connection to the service. Recreated when the panel moves to another window. */
function XtermView({ id, visible, active, windowsBuild, termRef, onRecord, onConn, onController, onError }: { id: string; visible: boolean; active: boolean; windowsBuild?: number; termRef: React.MutableRefObject<Terminal | undefined>; onRecord: (r: TerminalRecord) => void; onConn: (c: Conn) => void; onController: (c: boolean) => void; onError: (e: string | undefined) => void }) {
  const host = useRef<HTMLDivElement>(null);
  const fitRef = useRef<FitAddon | undefined>(undefined);
  const sendRef = useRef<(msg: object) => void>(() => undefined);
  const ask = useApp((s) => s.ask);
  const toast = useApp((s) => s.toast);
  const cb = useRef({ onRecord, onConn, onController, onError, ask, toast });
  cb.current = { onRecord, onConn, onController, onError, ask, toast };

  const fit = useCallback(() => {
    const f = fitRef.current;
    const t = termRef.current;
    if (!f || !t || !host.current?.offsetParent) return;
    try {
      f.fit();
    } catch {
      return;
    }
    sendRef.current({ t: 'resize', cols: t.cols, rows: t.rows });
  }, [termRef]);
  // the reading text size (workspaces/ScaleControls.tsx): the terminal's characters grow, then the grid is fitted again
  const textScale = useWorkspaces((st) => st.prefs.textScale);
  useEffect(() => {
    const t = termRef.current;
    if (!t) return;
    const size = terminalFontSize(textScale);
    if (t.options.fontSize === size) return;
    t.options.fontSize = size;
    fit();
  }, [textScale, termRef, fit]);

  useEffect(() => {
    const el = host.current!;
    // the app's one terminal renderer (terminalRenderer.ts): its options, its confirming link handler and its theme
    const renderer = createTerminalRenderer(el, { ...(windowsBuild ? { windowsBuild } : {}), fontSize: terminalFontSize(useWorkspaces.getState().prefs.textScale), deps: () => cb.current });
    const { term, fit: fitAddon } = renderer;
    termRef.current = term;
    fitRef.current = fitAddon;

    // copy with a selection; paste goes through the browser's own paste (bracketed when the shell asks for it)
    term.attachCustomKeyEventHandler((e) => {
      if (e.type !== 'keydown') return true;
      const ctrl = e.ctrlKey || e.metaKey;
      const k = e.key.toLowerCase();
      if (ctrl && k === 'c' && (e.shiftKey || term.hasSelection())) {
        if (term.hasSelection()) void navigator.clipboard?.writeText(term.getSelection()).catch(() => undefined);
        if (!e.shiftKey) term.clearSelection();
        e.preventDefault();
        return false;
      }
      if (ctrl && k === 'v') return false;
      if (ctrl && e.shiftKey && k === 'p') return false;
      return true;
    });

    let ws: WebSocket | undefined;
    let closed = false;
    let retry = 0;
    let retryTimer = 0;
    let gotInit = false;
    const send = (msg: object) => {
      if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
    };
    sendRef.current = send;
    const dataSub = term.onData((d) => send({ t: 'in', d }));
    const onFocus = () => send({ t: 'focus' });
    term.textarea?.addEventListener('focus', onFocus);

    const connect = () => {
      if (closed) return;
      const url = new URL(`/api/terminals/${encodeURIComponent(id)}/socket`, window.location.href);
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
      const sock = new WebSocket(url);
      ws = sock;
      sock.onmessage = (ev) => {
        let msg: { t: string; record?: TerminalRecord; scrollback?: string; d?: string; controller?: boolean; message?: string };
        try {
          msg = JSON.parse(String(ev.data));
        } catch {
          return;
        }
        if (msg.t === 'init' && msg.record) {
          retry = 0;
          // the service replays recent output; the view starts clean so nothing is shown twice
          term.reset();
          if (msg.scrollback) term.write(msg.scrollback);
          gotInit = true;
          cb.current.onRecord(msg.record);
          cb.current.onConn('live');
          cb.current.onController(!!msg.controller);
          cb.current.onError(undefined);
          requestAnimationFrame(() => fitRef.current && fitNow());
        } else if (msg.t === 'out' && typeof msg.d === 'string') term.write(msg.d);
        else if (msg.t === 'exit' && msg.record) {
          if (!gotInit) {
            term.reset();
            term.write('\x1b[2m(The session had ended before this view attached; its output is not kept after it ends.)\x1b[0m\r\n');
          }
          cb.current.onRecord(msg.record);
          cb.current.onConn('ended');
          closed = true;
          sock.close();
        } else if (msg.t === 'control') cb.current.onController(!!msg.controller);
        else if (msg.t === 'error') {
          cb.current.onError(msg.message);
          cb.current.onConn('unknown');
          closed = true;
          sock.close();
        }
      };
      sock.onclose = () => {
        if (closed || ws !== sock) return;
        // the connection dropped (the service restarted, the PC slept): look again, then reconnect while it runs
        cb.current.onConn('reconnecting');
        void wsApi
          .terminal(id)
          .then((rec) => {
            if (closed) return;
            if (!rec.live) {
              cb.current.onRecord(rec);
              cb.current.onConn('ended');
              closed = true;
              return;
            }
            retryTimer = window.setTimeout(connect, Math.min(10_000, 400 * 2 ** retry++));
          })
          .catch((err) => {
            if (closed) return;
            if ((err as { status?: number }).status === 404) {
              cb.current.onConn('unknown');
              closed = true;
              return;
            }
            retryTimer = window.setTimeout(connect, Math.min(10_000, 400 * 2 ** retry++));
          });
      };
    };
    const fitNow = () => {
      try {
        fitAddon.fit();
        send({ t: 'resize', cols: term.cols, rows: term.rows });
      } catch {
        // not laid out yet
      }
    };
    fitNow();
    connect();

    const RO = el.ownerDocument.defaultView?.ResizeObserver ?? ResizeObserver;
    let frame = 0;
    const ro = new RO(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        if (el.offsetParent) fitNow();
      });
    });
    ro.observe(el);
    return () => {
      closed = true;
      cancelAnimationFrame(frame);
      window.clearTimeout(retryTimer);
      ro.disconnect();
      dataSub.dispose();
      term.textarea?.removeEventListener('focus', onFocus);
      ws?.close();
      renderer.dispose();
      termRef.current = undefined;
      fitRef.current = undefined;
      sendRef.current = () => undefined;
    };
    // the view is rebuilt only for another session or window
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, windowsBuild]);

  useEffect(() => {
    if (visible) requestAnimationFrame(fit);
  }, [visible, fit]);
  useEffect(() => {
    if (active && visible) termRef.current?.focus();
  }, [active, visible, termRef]);

  return (
    <div
      className="tm-host"
      ref={host}
      onContextMenu={(e) => {
        e.preventDefault();
        const t = termRef.current;
        const entries: MenuEntry[] = [
          { id: 'copy', label: 'Copy', hint: 'Ctrl+C', disabled: !t?.hasSelection(), onSelect: () => t && void navigator.clipboard?.writeText(t.getSelection()).catch(() => undefined) },
          {
            id: 'paste',
            label: 'Paste',
            hint: 'Ctrl+V',
            onSelect: () =>
              void navigator.clipboard
                ?.readText()
                .then((s) => s && t?.paste(s))
                .catch(() => toast('Press Ctrl+V to paste here.', 'info')),
          },
          { id: 'all', label: 'Select all', onSelect: () => t?.selectAll() },
          'separator',
          { id: 'clear', label: 'Clear the view', onSelect: () => t?.clear() },
        ];
        openMenu({ x: e.clientX, y: e.clientY, entries, doc: e.currentTarget.ownerDocument, label: 'Terminal' });
      }}
    />
  );
}
