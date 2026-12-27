import { moduleOn } from '../modules';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Play, Square } from 'lucide-react';
import type { LocalServerState } from '@shared/local-runtimes';
import { useApp } from '../store';
import { managedApi } from './managed-api';
import { localServerView } from './local-server';

export { pickServer } from './local-server';

/**
 * A Local endpoint's server where a Local · Strata agent is used (WP11c, 2026-11-04, docs/LOCAL-MODELS.md §8): the
 * conversation, above the composer, and New agent › Local. When the server does not answer: "Start <server>", which runs
 * its configured launcher; then its state while it starts, and the error with the launcher's last lines if it fails
 * (local-server.ts says what each state shows). Starting sends nothing: the message goes when Send (or Start in New
 * agent) is pressed once the server answers.
 */

/** Said on the window when a server was started or stopped from elsewhere (the rail, the palette), so every block asks again. */
const CHANGED = 'aos:local-servers';
const changed = () => { try { window.dispatchEvent(new Event(CHANGED)); } catch { /* no window (tests) */ } };
/** Said by every other place that starts or stops a model server (2026-11-23: Local models' one-press card and Servers tab,
 * which kept their own state, so a Stop in one left "running" in the others), so every reader asks again. */
export const localServersChanged = changed;
/** Calls `on` whenever a model server was started or stopped anywhere in this window (localServersChanged). */
export function useLocalServersChanged(on: () => void) {
  const latest = useRef(on);
  latest.current = on;
  useEffect(() => {
    const again = () => latest.current();
    try { window.addEventListener(CHANGED, again); } catch { return undefined; }
    return () => window.removeEventListener(CHANGED, again);
  }, []);
}

/** Polls the endpoints while active: every 1.5 s while one starts or stops, every 10 s otherwise, and at once after a Start
 * or Stop from anywhere in the app. */
export function useLocalServers(active: boolean) {
  const [list, setList] = useState<LocalServerState[]>(), [error, setError] = useState('');
  const live = useRef(true), sequence = useRef(0), forcing = useRef(false);
  const refresh = useCallback(async (fresh = false) => {
    if (!moduleOn('local-models') || (!fresh && forcing.current)) return;
    const ticket = ++sequence.current;
    forcing.current = fresh;
    try {
      const r = await managedApi.localEndpoints(fresh);
      if (live.current && ticket === sequence.current) { setList(r.endpoints); setError(''); }
    } catch (e) {
      if (live.current && ticket === sequence.current) { setList(undefined); setError((e as Error).message); }
    } finally { if (ticket === sequence.current) forcing.current = false; }
  }, []);
  const busy = !!list?.some(s => s.state === 'starting' || s.state === 'stopping');
  useEffect(() => {
    live.current = true;
    sequence.current++;
    forcing.current = false;
    // never asked while the Local models module is off (upgrade plan 5.2): its routes would only say so
    if (!active || !moduleOn('local-models')) return () => { live.current = false; };
    void refresh();
    const t = setInterval(() => void refresh(), busy ? 1500 : 10_000);
    const again = () => void refresh();
    window.addEventListener(CHANGED, again);
    return () => { live.current = false; clearInterval(t); window.removeEventListener(CHANGED, again); };
  }, [active, busy, refresh]);
  const set = useCallback((s: LocalServerState) => setList(l => l?.map(x => (x.id === s.id ? s : x))), []);
  return { list, error, refresh, set };
}

/**
 * Start and Stop as one path for every place that offers them (wave 5 P2, 2026-11-05: this block, the rail's Local
 * servers and the palette): Start runs the configured launcher at once, as the block always has; Stop asks first, in the
 * window it was asked from. Each returns the server's new state, or undefined when Stop was cancelled.
 */
export async function startLocalServer(server: Pick<LocalServerState, 'id'>): Promise<LocalServerState> {
  const s = await managedApi.startLocalServer(server.id); changed(); return s;
}
export async function stopLocalServer(server: Pick<LocalServerState, 'id' | 'label'>, doc?: Document): Promise<LocalServerState | undefined> {
  const answer = await useApp.getState().ask({ title: `Stop ${server.label}?`, message: `Runs ${server.label}'s own clean stop. A Local agent on it cannot reply until it is started again.`, confirmLabel: `Stop ${server.label}`, doc });
  if (!answer.ok) return undefined;
  const s = await managedApi.stopLocalServer(server.id); changed(); return s;
}

/** One server's Start and Stop for a control: busy while a call runs, and the error it ended with. */
export function useLocalServerControl(server: LocalServerState, onChange: (s: LocalServerState) => void) {
  const [busy, setBusy] = useState(false), [issue, setIssue] = useState('');
  const act = async (fn: () => Promise<LocalServerState | undefined>) => { setBusy(true); setIssue(''); try { const s = await fn(); if (s) onChange(s); } catch (e) { setIssue((e as Error).message); } finally { setBusy(false); } };
  return { busy, issue, start: () => void act(() => startLocalServer(server)), stop: (doc?: Document) => void act(() => stopLocalServer(server, doc)) };
}

export function LocalServerBlock({ server, onChange }: { server: LocalServerState; onChange: (s: LocalServerState) => void }) {
  const { busy, issue, start, stop } = useLocalServerControl(server, onChange);
  const v = localServerView(server);
  return <div className={`local-server ${server.state}${server.contextShort ? ' short' : ''}`} role={v.tone === 'error' ? 'alert' : 'status'} aria-live="polite" aria-label={`${server.label} server`}>
    {v.tone === 'progress' ? <span className="ag-spinner sm" aria-hidden="true" /> : v.tone === 'quiet' ? <span className="local-server-dot" aria-hidden="true" /> : null}
    <span className="grow">{v.text}</span>
    {v.start ? <button className="btn primary sm" disabled={busy} onClick={start}><Play size={12} /> {v.start}</button> : null}
    {v.stop ? <button className="btn ghost sm" disabled={busy} onClick={(e) => stop(e.currentTarget.ownerDocument)}><Square size={12} /> Stop</button> : null}
    {issue ? <span className="err" role="alert">{issue}</span> : null}
    {v.lines ? <details className="local-server-lines" open={v.tone === 'error'}><summary>{v.tone === 'error' ? 'The launcher’s last lines' : 'Launcher output'}</summary><pre>{v.lines.join('\n')}</pre></details> : null}
  </div>;
}
