import { useCallback, useEffect, useRef, useState } from 'react';
import { CERTAINTY_LABEL, EVIDENCE_LIMITS, FACT_PROVENANCE_LABEL, ISSUE_STATUS_LABEL, PROVENANCE_LABEL, currentAttempt, type EvidenceRecord, type IssueDetail, type VerificationRecord } from '@shared/issues';
import { evidenceUrl, issuesApi } from '../issues/api';
import type { TouchSession } from './session';
import { PRIORITY_LABEL, SavedHere, Section, TYPE_LABEL, bytes, day } from './ui';
import { when } from './release-view';

/**
 * One issue in brief (docs/issues/notes/E.md "Detail"): the problem, its status, whether a fix is available (the labels the
 * service derived, shared/issues.ts issueLabels, never worked out again here), the evidence (thumbnails, excerpts, files),
 * the attempts and the verification with their provenance words, the builds and instances, and the release-note text.
 * Read only: changing an issue is done in the workspace.
 */
const EXCERPT = 600;
const VERIFY_KIND: Record<VerificationRecord['kind'], string> = { check: 'Check', acceptance: 'Acceptance', waiver: 'Waiver' };
const ATTEMPT_STATE = { open: 'Open', reported: 'Fix reported', failed: 'Failed', superseded: 'Superseded' } as const;
const RUNNING = { yes: 'runs the fix', no: 'does not run the fix', uncertain: 'may run the fix', unknown: 'unknown now' } as const;

export function IssueView({ session, projectId, issueId, refresh, onBack }: { session: TouchSession; projectId: string; issueId: string; refresh: number; onBack?: () => void }) {
  const [state, setState] = useState<{ detail?: IssueDetail; cachedAt?: string; error?: string; loading: boolean }>(() => {
    const cached = session.cache.get<IssueDetail>('detail', `${projectId}/${issueId}`);
    return cached ? { detail: cached.value, cachedAt: cached.at, loading: true } : { loading: true };
  });
  const seq = useRef(0);
  const load = useCallback(async () => {
    const mine = ++seq.current;
    setState((s) => ({ ...s, loading: true, error: undefined }));
    try {
      const detail = await issuesApi.get(projectId, issueId);
      if (mine !== seq.current) return;
      session.ok();
      session.cache.put('detail', `${projectId}/${issueId}`, detail);
      setState({ detail, loading: false });
    } catch (error) {
      if (mine !== seq.current) return;
      session.note(error);
      setState((s) => ({ ...s, loading: false, error: (error as Error).message || 'The issue could not be fetched.' }));
    }
  }, [session, projectId, issueId]);
  useEffect(() => { void load(); }, [load, refresh]);

  const d = state.detail;
  return (
    <article className="tv-detail" aria-label={d ? `${d.key} ${d.issue.title}` : 'Issue'}>
      {onBack ? <button type="button" className="tv-back" onClick={onBack}>‹ Issues</button> : null}
      {state.cachedAt && state.error ? <SavedHere at={state.cachedAt} /> : null}
      {state.error && !d ? <p className="tv-error" role="alert">{state.error} <button type="button" className="tv-btn" onClick={() => void load()}>Try again</button></p> : null}
      {!d ? (state.loading ? <p className="tv-empty">Loading…</p> : null) : <DetailBody detail={d} />}
    </article>
  );
}

export function DetailBody({ detail: d }: { detail: IssueDetail }) {
  const i = d.issue, cur = currentAttempt(i);
  const releaseNote = i.releaseNote ?? cur?.releaseNote;
  const evidence = i.evidence.slice().reverse();
  // the newest records first, applicable and stale alike (a failure stays listed whatever came after it)
  const verifs = [...d.verification.applicable, ...d.verification.stale].sort((a, b) => b.at.localeCompare(a.at)).slice(0, 8);
  return (<>
    <header className="tv-detail-head">
      <div className="tv-row-top"><span className="tv-key">{d.key}</span><span className={`tv-status tv-st-${i.status} ic-s-${i.status}`}>{ISSUE_STATUS_LABEL[i.status]}</span></div>
      <h1>{i.title}</h1>
      <p className="tv-row-meta">{[d.projectName, TYPE_LABEL[i.type], i.priority !== 'none' ? PRIORITY_LABEL[i.priority] : '', `opened ${day(i.createdAt)} by ${i.createdBy.label}`, i.affected?.buildLabel ? `affects ${i.affected.buildLabel}` : ''].filter(Boolean).join(' · ')}</p>
      {i.statusReason ? <p className="tv-reason">{i.statusReason.text}</p> : null}
    </header>

    <Section title="Is a fix available?">
      {d.labels.length ? <ul className="tv-labels">{d.labels.map((l) => <li key={l}>{l}</li>)}</ul> : <p className="tv-muted">No fix reported yet.</p>}
    </Section>

    <Section title="Problem">
      {i.description ? <p className="tv-prose">{i.description}</p> : <p className="tv-muted">No description.</p>}
      {i.details.expected ? <p className="tv-prose"><strong>Expected:</strong> {i.details.expected}</p> : null}
      {i.details.actual ? <p className="tv-prose"><strong>Actual:</strong> {i.details.actual}</p> : null}
      {i.details.repro ? <p className="tv-prose"><strong>Steps:</strong> {i.details.repro}</p> : null}
    </Section>

    <Section title={`Evidence (${i.evidence.filter((e) => !e.removed).length})`}>
      {evidence.length ? <ul className="tv-evidence">{evidence.map((e) => <EvidenceItem key={e.id} projectId={i.projectId} issueId={i.id} e={e} />)}</ul> : <p className="tv-muted">No evidence yet.</p>}
    </Section>

    <Section title="Attempts">
      {i.attempts.length ? <ul className="tv-plain">{i.attempts.slice(-5).reverse().map((a) => (
        <li key={a.id}>
          <strong>Attempt {a.number}{a.id === cur?.id ? ' (current)' : ''}: {ATTEMPT_STATE[a.state]}</strong>
          <span className="tv-muted">{a.reportedAt ? `${a.provenance ? PROVENANCE_LABEL[a.provenance] : 'Reported'} by ${a.reportedBy?.label ?? 'someone'} · ${when(a.reportedAt)}` : `Started ${when(a.startedAt)} by ${a.startedBy.label}`}{a.regression ? ' · regression' : ''}</span>
          {a.cause ? <span className="tv-clamp">{a.cause}</span> : null}
          {a.limitations ? <span className="tv-clamp">Limits: {a.limitations}</span> : null}
        </li>
      ))}</ul> : <p className="tv-muted">No attempt yet.</p>}
    </Section>

    <Section title="Verification">
      <p className="tv-strong">{d.verification.label}</p>
      {verifs.length ? <ul className="tv-plain">{verifs.map((v) => (
        <li key={v.id}>
          <strong>{VERIFY_KIND[v.kind]} {v.result}{d.verification.stale.includes(v) ? ' · stale (an earlier source)' : ''}</strong>
          <span className="tv-muted">{PROVENANCE_LABEL[v.provenance]} · {v.performer.label} · {when(v.at)}</span>
          {v.method ? <span className="tv-clamp">{v.method}</span> : null}
        </li>
      ))}</ul> : null}
    </Section>

    <Section title="Builds and instances">
      {d.availability.builds.length ? <ul className="tv-plain">{d.availability.builds.slice().reverse().map((b) => (
        <li key={`${b.buildId}/${b.attemptId}`}><strong>{b.label}: {CERTAINTY_LABEL[b.certainty]}</strong><span className="tv-muted">Attempt {b.attemptNumber}{b.current ? ' (current)' : ''} · {FACT_PROVENANCE_LABEL[b.provenance]} · built {when(b.builtAt)}</span></li>
      ))}</ul> : <p className="tv-muted">No recorded build holds a fix for this issue.</p>}
      {d.availability.instances.length ? <ul className="tv-plain">{d.availability.instances.map((n) => (
        <li key={n.instanceId}><strong>{n.label}: {n.freshness === 'fresh' ? RUNNING[n.runningFix] : 'unknown now'}</strong><span className="tv-muted">{n.last ? `Last reported ${n.last.buildLabel ?? (n.last.buildId ? `an unrecorded build (${n.last.buildId.slice(0, 12)})` : 'no identity')} at ${when(n.last.at)}${n.freshness === 'stale' ? ' (stale)' : ''}` : 'No report yet'}</span></li>
      ))}</ul> : null}
    </Section>

    <Section title="Release note">
      {releaseNote ? <p className="tv-prose">{releaseNote}</p> : <p className="tv-muted">No release-note text yet.</p>}
    </Section>

    {d.tasks.length ? (
      <Section title="Linked tasks">
        <ul className="tv-plain">{d.tasks.map((t) => <li key={t.linkId}><strong>{t.number ? `T${t.number} ` : ''}{t.title}</strong><span className="tv-muted">{[t.teamName, t.status, t.gone ? 'no longer exists' : t.teamArchived ? 'team archived' : ''].filter(Boolean).join(' · ')}</span></li>)}</ul>
      </Section>
    ) : null}
    <p className="tv-hint">To change this issue, use the workspace on the PC.</p>
  </>);
}

function EvidenceItem({ projectId, issueId, e }: { projectId: string; issueId: string; e: EvidenceRecord }) {
  const [broken, setBroken] = useState(false);
  if (e.removed) return <li className="tv-ev tv-ev-gone"><strong>{e.name}</strong><span className="tv-muted">Removed by {e.removed.by.label} on {day(e.removed.at)}: {e.removed.reason}</span></li>;
  const meta = `${FACT_PROVENANCE_LABEL[e.provenance]} · added by ${e.addedBy.label} · ${day(e.addedAt)}`;
  if (e.blob?.image && !broken) {
    return (
      <li className="tv-ev tv-ev-image">
        <a href={evidenceUrl(projectId, issueId, e.id)} target="_blank" rel="noreferrer" aria-label={`Open ${e.name}`}>
          <img src={evidenceUrl(projectId, issueId, e.id)} alt={e.name} loading="lazy" onError={() => setBroken(true)} />
        </a>
        <span className="tv-ev-name">{e.name}</span><span className="tv-muted">{meta}</span>
      </li>
    );
  }
  if (e.text !== undefined) {
    const text = e.text.length > EXCERPT ? `${e.text.slice(0, EXCERPT)}…` : e.text;
    return <li className="tv-ev"><strong>{e.name}</strong><pre className="tv-excerpt">{text}</pre><span className="tv-muted">{meta}{e.truncated || e.text.length > EXCERPT ? ` · excerpt (up to ${EVIDENCE_LIMITS.excerptChars.toLocaleString('en')} characters kept)` : ''}</span></li>;
  }
  return (
    <li className="tv-ev">
      <strong>{e.name}</strong>
      <span className="tv-muted">{e.blob ? bytes(e.blob.bytes) : ''}{broken ? ' · the image could not be shown' : ''} · {meta}</span>
      {e.blob ? <a className="tv-btn" href={evidenceUrl(projectId, issueId, e.id, true)} download>Download</a> : null}
    </li>
  );
}
