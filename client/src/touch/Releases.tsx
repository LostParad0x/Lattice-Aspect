import { useCallback, useEffect, useRef, useState } from 'react';
import type { BuildRecord, IssueProjectSummary, ReleaseRecord, RuntimeView } from '@shared/issues';
import { issuesApi } from '../issues/api';
import type { TouchSession } from './session';
import { releaseStatus, when } from './release-view';
import { SavedHere, Section } from './ui';

/**
 * The essential release status of one project (docs/issues/notes/E.md "Release status"): what each known instance last
 * reported and how fresh that is, the latest builds and what each holds, and the latest releases. Read only.
 */
interface Data { builds: BuildRecord[]; runtime: RuntimeView; releases: ReleaseRecord[] }

export function Releases({ session, projects, projectId, refresh, onProject }: { session: TouchSession; projects?: IssueProjectSummary[]; projectId: string; refresh: number; onProject: (id: string) => void }) {
  const [state, setState] = useState<{ data?: Data; cachedAt?: string; error?: string; loading: boolean; at?: number }>({ loading: false });
  const seq = useRef(0);
  const load = useCallback(async () => {
    if (!projectId) return;
    const mine = ++seq.current;
    const cached = session.cache.get<Data>('release', projectId);
    setState({ ...(cached ? { data: cached.value, cachedAt: cached.at } : {}), loading: true });
    try {
      const [b, runtime, r] = await Promise.all([issuesApi.builds(projectId, { limit: 20 }), issuesApi.runtime(projectId), issuesApi.releases(projectId)]);
      if (mine !== seq.current) return;
      session.ok();
      const data = { builds: b.builds, runtime, releases: r.releases };
      session.cache.put('release', projectId, data);
      setState({ data, loading: false, at: Date.now() });
    } catch (error) {
      if (mine !== seq.current) return;
      session.note(error);
      setState((s) => ({ ...s, loading: false, error: (error as Error).message || 'The release status could not be fetched.' }));
    }
  }, [session, projectId]);
  useEffect(() => { void load(); }, [load, refresh]);

  const live = (projects ?? []).filter((p) => !p.archived);
  const view = state.data ? releaseStatus(state.data, state.at ?? Date.now()) : undefined;
  return (
    <div className="tv-releases">
      <label className="tv-field">
        <span>Project</span>
        <select value={projectId} onChange={(e) => onProject(e.target.value)}>
          {!projectId ? <option value="">Choose a project</option> : null}
          {live.map((p) => <option key={p.projectId} value={p.projectId}>{p.name}</option>)}
        </select>
      </label>
      {state.cachedAt && state.error ? <SavedHere at={state.cachedAt} /> : null}
      {state.error && !state.data ? <p className="tv-error" role="alert">{state.error} <button type="button" className="tv-btn" onClick={() => void load()}>Try again</button></p> : null}
      {!view ? (state.loading ? <p className="tv-empty">Loading…</p> : !projectId ? <p className="tv-empty">Choose a project.</p> : null) : (<>
        <Section title="What each instance runs">
          {view.instances.length ? <ul className="tv-cards">{view.instances.map((n) => (
            <li key={n.instanceId} className={`tv-card tv-inst-${n.state}`}>
              <div className="tv-card-top"><strong>{n.label}</strong><span className={`tv-word tv-${n.state === 'running' ? 'ok' : n.state === 'unknown' ? 'warn' : 'quiet'}`}>{n.headline}</span></div>
              <p className="tv-muted">{n.detail}</p>
              {n.install ? <p className="tv-muted">{n.install}</p> : null}
            </li>
          ))}</ul> : <p className="tv-muted">No instance has reported yet.</p>}
        </Section>
        <Section title="Latest builds">
          {view.builds.length ? <ul className="tv-cards">{view.builds.map((b) => (
            <li key={b.buildId} className="tv-card">
              <div className="tv-card-top"><strong>{b.label}</strong><span className="tv-muted">{when(b.builtAt)}</span></div>
              <p className="tv-muted">{b.provenance} · {b.source}</p>
              {b.holds.length ? <ul className="tv-holds" aria-label={`What ${b.label} holds`}>{b.holds.map((h, n) => <li key={`${h.key}-${n}`} className={h.firm ? 'firm' : ''}><span className="tv-key">{h.key}</span> {h.certainty}</li>)}{b.more ? <li>and {b.more} more</li> : null}</ul> : <p className="tv-muted">Holds no recorded issue fix.</p>}
            </li>
          ))}</ul> : <p className="tv-muted">No build recorded for this project.</p>}
        </Section>
        <Section title="Releases">
          {view.releases.length ? <ul className="tv-plain">{view.releases.map((r) => <li key={r.id}><strong>{r.label} · {r.state}</strong><span className="tv-muted">{r.channel} · {r.builds}</span></li>)}</ul> : <p className="tv-muted">No release recorded.</p>}
        </Section>
      </>)}
    </div>
  );
}
