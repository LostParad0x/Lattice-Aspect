import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import type { BuildRecord, IssueProjectSummary } from '@shared/issues';
import { issuesApi } from '../issues/api';
import { REACH_TEXT, type TouchSession } from './session';
import { Capture } from './CaptureScreen';
import { IssueList, forgetList } from './IssueList';
import { IssueView } from './IssueView';
import { Releases } from './Releases';
import { TOUCH_LIMITS } from './capture';
import { CACHE_LIMITS } from './cache';
import { TouchTheme } from './TouchTheme';

/**
 * The touch view (Issues and Releases E, 2026-11-20; docs/issues/notes/E.md): capture, the issue list and one issue, the
 * release status, and this device. Its own small page, served only through the remote door at /touch; the places are paths
 * under it, so a reload or a Home Screen icon opens the same place. Nothing here starts, sends or builds anything: an issue
 * is filed through the same routes the workspace uses, as the owner via this paired device.
 */
export type Route =
  | { name: 'capture' }
  | { name: 'issues' }
  | { name: 'issue'; projectId: string; issueId: string }
  | { name: 'releases'; projectId?: string }
  | { name: 'device' };

const SEG = /^[A-Za-z0-9_-]{1,160}$/;
export function parseRoute(pathname: string): Route {
  const parts = pathname.replace(/^\/touch(\.html)?\/?/, '').split('/').filter(Boolean).map((p) => { try { return decodeURIComponent(p); } catch { return ''; } });
  const [a, b, c] = parts;
  if (a === 'issues' && b && c && SEG.test(b) && SEG.test(c)) return { name: 'issue', projectId: b, issueId: c };
  if (a === 'issues') return { name: 'issues' };
  if (a === 'releases') return b && SEG.test(b) ? { name: 'releases', projectId: b } : { name: 'releases' };
  if (a === 'device') return { name: 'device' };
  return { name: 'capture' };
}
export function routePath(r: Route): string {
  switch (r.name) {
    case 'issues': return '/touch/issues';
    case 'issue': return `/touch/issues/${encodeURIComponent(r.projectId)}/${encodeURIComponent(r.issueId)}`;
    case 'releases': return r.projectId ? `/touch/releases/${encodeURIComponent(r.projectId)}` : '/touch/releases';
    case 'device': return '/touch/device';
    default: return '/touch';
  }
}

function useWide(): boolean {
  const q = '(min-width: 1000px)';
  const [wide, setWide] = useState(() => typeof window !== 'undefined' && window.matchMedia(q).matches);
  useEffect(() => { const m = window.matchMedia(q); const on = () => setWide(m.matches); m.addEventListener('change', on); return () => m.removeEventListener('change', on); }, []);
  return wide;
}

export function TouchApp({ session }: { session: TouchSession }) {
  const [route, setRoute] = useState<Route>(() => parseRoute(window.location.pathname));
  const [projects, setProjects] = useState<IssueProjectSummary[] | undefined>(() => session.cache.get<IssueProjectSummary[]>('projects', 'all')?.value);
  const [refresh, setRefresh] = useState(0);
  const reach = useSyncExternalStore(session.subscribe, session.getSnapshot, session.getSnapshot);
  const wide = useWide();

  const go = useCallback((r: Route) => {
    const path = routePath(r);
    if (path !== window.location.pathname) window.history.pushState(null, '', path);
    setRoute(r);
    if (r.name !== 'issue' || !wide) window.scrollTo(0, 0);
  }, [wide]);
  useEffect(() => { const on = () => setRoute(parseRoute(window.location.pathname)); window.addEventListener('popstate', on); return () => window.removeEventListener('popstate', on); }, []);

  const loadProjects = useCallback(async () => {
    try {
      const r = await issuesApi.projects();
      session.ok();
      session.cache.put('projects', 'all', r.projects);
      setProjects(r.projects);
    } catch (error) { session.note(error); }
  }, [session]);

  // at start and whenever the page comes back to the front: is the PC there, is the device still paired, is the feature on
  useEffect(() => {
    void session.capture.restore();
    void session.check().then((r) => { if (r === 'ok') void loadProjects(); });
    const on = () => { if (document.visibilityState === 'visible') void session.check(); };
    document.addEventListener('visibilitychange', on);
    return () => document.removeEventListener('visibilitychange', on);
  }, [session, loadProjects]);

  const doRefresh = () => { void session.check().then((r) => { if (r === 'ok') { void loadProjects(); setRefresh((n) => n + 1); } }); };
  const off = reach.reach === 'module-off';
  const reachable = reach.reach === 'ok' || reach.reach === 'checking';
  const tab = route.name === 'issue' ? 'issues' : route.name;
  const releaseProject = route.name === 'releases' ? route.projectId || session.capture.prefs().projectId || projects?.find((p) => p.registered && !p.archived)?.projectId || '' : '';
  const capturedProject = session.capture.snapshot.fields.projectId;
  const buildLabels = capturedProject ? session.cache.get<{ builds: BuildRecord[] }>('release', capturedProject)?.value.builds.map((b) => b.label).slice(0, 20) : undefined;

  return (
    <div className="tv-app">
      <header className="tv-top">
        <div className="tv-brand"><span className="tv-orb" aria-hidden="true" /> <span>Issues</span></div>
        <span className={`tv-reach tv-${reach.reach === 'ok' ? 'ok' : reach.reach === 'checking' ? 'quiet' : 'warn'}`} role="status" aria-live="polite">{REACH_TEXT[reach.reach]}</span>
        <button type="button" className="tv-btn tv-small" onClick={doRefresh} aria-label="Refresh from the PC">Refresh</button>
      </header>

      <main className={`tv-main tv-route-${route.name}${wide && (route.name === 'issues' || route.name === 'issue') ? ' tv-split' : ''}`}>
        {off && route.name !== 'device' ? <OffNotice /> : route.name === 'capture' ? (
          <Capture capture={session.capture} projects={projects} buildLabels={buildLabels} reachable={reachable} onOpen={(projectId, issueId) => go({ name: 'issue', projectId, issueId })} />
        ) : route.name === 'issues' || route.name === 'issue' ? (wide ? (<>
          <div className="tv-pane-list"><IssueList session={session} projects={projects} refresh={refresh} selected={route.name === 'issue' ? `${route.projectId}/${route.issueId}` : undefined} onOpen={(projectId, issueId) => go({ name: 'issue', projectId, issueId })} /></div>
          <div className="tv-pane-detail">{route.name === 'issue' ? <IssueView key={`${route.projectId}/${route.issueId}`} session={session} projectId={route.projectId} issueId={route.issueId} refresh={refresh} /> : <p className="tv-empty">Choose an issue.</p>}</div>
        </>) : route.name === 'issue' ? (
          <IssueView key={`${route.projectId}/${route.issueId}`} session={session} projectId={route.projectId} issueId={route.issueId} refresh={refresh} onBack={() => (window.history.length > 1 ? window.history.back() : go({ name: 'issues' }))} />
        ) : <IssueList session={session} projects={projects} refresh={refresh} onOpen={(projectId, issueId) => go({ name: 'issue', projectId, issueId })} />) : route.name === 'releases' ? (
          <Releases session={session} projects={projects} projectId={releaseProject} refresh={refresh} onProject={(projectId) => go({ name: 'releases', projectId })} />
        ) : <Device session={session} />}
      </main>

      <nav className="tv-tabs" aria-label="Places">
        {([['capture', 'Capture'], ['issues', 'Issues'], ['releases', 'Releases'], ['device', 'Device']] as const).map(([name, label]) => (
          <button key={name} type="button" className={tab === name ? 'on' : ''} aria-current={tab === name ? 'page' : undefined} onClick={() => go({ name } as Route)}>{label}</button>
        ))}
      </nav>
    </div>
  );
}

function OffNotice() {
  return (
    <div className="tv-off" role="status">
      <h1>Issues and Releases is off</h1>
      <p>This is turned off in Lattice Aspect on the PC, so nothing can be filed or read from here. Turn it on in Settings › Modules on the PC. It takes effect the next time Lattice Aspect starts.</p>
      <p className="tv-muted">A draft on this device is kept.</p>
    </div>
  );
}

function Device({ session }: { session: TouchSession }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  return (
    <div className="tv-device">
      <h1>This device</h1>
      <p>The touch view runs from Lattice Aspect on your PC, through remote access. The PC must be on and reachable to save an issue or get current lists. Nothing is kept offline or in the cloud.</p>
      {/* this device's own theme, never the PC's (touch/TouchTheme.tsx) */}
      <TouchTheme />
      <h2>What is kept on this device</h2>
      <ul className="tv-plain">
        <li><strong>The draft you are writing</strong><span className="tv-muted">Until it is saved on the PC or discarded.</span></li>
        <li><strong>Files waiting to upload</strong><span className="tv-muted">Up to {TOUCH_LIMITS.files} files of {TOUCH_LIMITS.fileBytes / 1024 / 1024} MB, and {TOUCH_LIMITS.keptBytes / 1024 / 1024} MB in all across reloads. Past that a file must be chosen again after a reload.</span></li>
        <li><strong>What it last fetched</strong><span className="tv-muted">The project list, the last {CACHE_LIMITS.list} lists, {CACHE_LIMITS.detail} issues and {CACHE_LIMITS.release} projects' release status, each dated when shown.</span></li>
      </ul>
      <p className="tv-muted">All of it is removed when this device is unpaired or revoked on the PC.</p>
      {error ? <p className="tv-error" role="alert">{error}</p> : null}
      <div className="tv-actions">
        <button type="button" className="tv-btn tv-wide" disabled={busy} onClick={() => { if (window.confirm('Remove the draft, queued files and saved lists from this device? The device stays paired.')) { forgetList(); void session.capture.clearPrivate().then(() => { session.cache.clear(); window.location.reload(); }); } }}>Clear what this device keeps</button>
        <button type="button" className="tv-btn tv-danger tv-wide" disabled={busy} onClick={() => {
          if (!window.confirm('Unpair this device? It must be paired again on the PC to come back, and everything it keeps is removed.')) return;
          setBusy(true); setError('');
          session.logout().catch((e: Error) => { setBusy(false); setError(e.message || 'The device could not be unpaired.'); });
        }}>Unpair this device</button>
      </div>
    </div>
  );
}
