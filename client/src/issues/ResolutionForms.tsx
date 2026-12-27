import { useRef, useState } from 'react';
import type { IssueDetail, SourceIdentity } from '@shared/issues';
import { issuesApi, newRequestKey } from './api';
import { useIssueDraft } from './issue-form-draft';
import { conflictOf } from './edit';

/**
 * The owner's own resolution report and an attempt's source (G1, 2026-11-20; assignment section 4: a structured resolution
 * comes from an agent or the user). Both through the routes A1 built (POST …/report, POST …/attempts/:id/source).
 *
 * The owner's report records what he says he changed: cause, changes, limitations, how to verify it, the release-note text.
 * It carries no checks: a claim of his is not a verification, so the report moves the issue to Testing and leaves its
 * verification as it was (unverified until an observed check or his deliberate acceptance). Setting the source moves the
 * attempt to another source; verification bound to the earlier one becomes stale and stays visible.
 */

export interface FixFields { cause: string; changes: string; limitations: string; proposedVerification: string; releaseNote: string }
type FixChange = { kind: 'commit'; sha: string } | { kind: 'file'; path: string } | { kind: 'manual'; text: string };

/** One line per change: a commit hash, else a file path, else a sentence. */
export function changesOf(text: string): FixChange[] {
  return text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 50).map((l): FixChange => {
    if (/^[a-f0-9]{7,64}$/i.test(l)) return { kind: 'commit', sha: l.toLowerCase() };
    if (/^[\w.@-]+(?:[\\/][\w.@ -]+)+$/.test(l) || /^[\w-]+\.[a-z0-9]{1,8}$/i.test(l)) return { kind: 'file', path: l.slice(0, 400) };
    return { kind: 'manual', text: l.slice(0, 1000) };
  });
}

/** The report the form sends: the owner's words only, and never a check (so nothing of it reads as a pass). */
export function fixReportInput(f: FixFields, revision: number, key: string, attemptId?: string) {
  const t = (s: string) => s.trim();
  return {
    expectedRevision: revision, idempotencyKey: key, ...(attemptId ? { attemptId } : {}),
    ...(t(f.cause) ? { cause: t(f.cause) } : {}), changes: changesOf(f.changes), ...(t(f.limitations) ? { limitations: t(f.limitations) } : {}),
    ...(t(f.proposedVerification) ? { proposedVerification: t(f.proposedVerification) } : {}), ...(t(f.releaseNote) ? { releaseNote: t(f.releaseNote) } : {}),
    checks: [] as never[], taskIds: [] as never[],
  };
}

/** The source the form sets, in the attempt's form (commit, dirty, fingerprint); undefined when nothing is named. */
export function sourceInput(f: { commit: string; state: 'clean' | 'dirty' | 'unknown'; fingerprint: string }): SourceIdentity | undefined {
  const commit = f.commit.trim().toLowerCase(), fingerprint = f.fingerprint.trim();
  const s: SourceIdentity = { ...(commit ? { commit } : {}), ...(f.state !== 'unknown' ? { dirty: f.state === 'dirty' } : {}), ...(fingerprint ? { fingerprint } : {}) };
  return s.commit || s.fingerprint ? s : undefined;
}

export function ReportFixForm({ detail, onDone, onCancel }: { detail: IssueDetail; onDone: (d: IssueDetail) => void; onCancel: () => void }) {
  const draft = useIssueDraft<FixFields>(detail.issue, 'report', { cause: '', changes: '', limitations: '', proposedVerification: '', releaseNote: detail.issue.releaseNote ?? '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const key = useRef(newRequestKey());
  const set = (k: keyof FixFields) => (e: { target: { value: string } }) => draft.edit({ [k]: e.target.value });
  const f = draft.fields;
  const filled = !!(f.cause.trim() || f.changes.trim());
  const send = async (revision = detail.issue.revision) => {
    const release = draft.retain();
    setBusy(true); setError(undefined);
    try {
      const r = await issuesApi.reportFix(detail.issue.projectId, detail.issue.id, fixReportInput(f, revision, key.current));
      if (draft.clear()) onDone(r.detail);
    }
    catch (e) {
      // a stale revision with the same words is sent once more on the current record, under a new key
      const cur = conflictOf(e);
      if (cur && cur.issue.revision !== revision) { key.current = newRequestKey(); await send(cur.issue.revision); return; }
      setError((e as Error).message);
    } finally { release(); setBusy(false); }
  };
  if (draft.waiting) return draft.waiting;
  return (
    <form className="is-sheet" aria-label={`Report a fix for ${detail.key}`} onSubmit={(e) => { e.preventDefault(); if (filled) void send(); }}>
      <h4>Report a fix for {detail.key}</h4>
      {draft.notice}
      <p className="faint">Saved as your report on the current attempt, and the issue moves to Testing. This doesn’t verify the fix: a check you ran isn’t recorded as passed. Verify it with a check the app sees, or accept it yourself afterwards.</p>
      <label className="is-field"><span>Cause</span><textarea rows={2} value={f.cause} maxLength={8000} onChange={set('cause')} autoFocus placeholder="The drop-down closed on mouse-down." /></label>
      <label className="is-field"><span>What changed <i className="faint">one per line: a commit, a file or a sentence</i></span><textarea rows={3} value={f.changes} maxLength={20000} onChange={set('changes')} placeholder={'4e1a9c2\nclient/src/Picker.tsx'} /></label>
      <label className="is-field"><span>Limitations <i className="faint">optional</i></span><textarea rows={2} value={f.limitations} maxLength={8000} onChange={set('limitations')} /></label>
      <label className="is-field"><span>How to verify it <i className="faint">optional</i></span><textarea rows={2} value={f.proposedVerification} maxLength={8000} onChange={set('proposedVerification')} placeholder="Open the model drop-down and pick another model." /></label>
      <label className="is-field"><span>Release-note text <i className="faint">optional. Fills the issue’s note only while it’s empty</i></span><textarea rows={2} value={f.releaseNote} maxLength={2000} onChange={set('releaseNote')} /></label>
      {error ? <p className="err" role="alert">{error}</p> : null}
      <div className="is-sheet-foot"><button type="submit" className="btn sm primary" disabled={busy || !filled}>Report the fix</button><button type="button" className="btn sm ghost" disabled={busy} onClick={() => { draft.clear(); onCancel(); }}>{draft.cancelLabel}</button></div>
    </form>
  );
}

export function SourceForm({ detail, onDone, onCancel }: { detail: IssueDetail; onDone: (d: IssueDetail) => void; onCancel: () => void }) {
  const attempt = detail.issue.attempts.find((a) => a.id === detail.issue.currentAttemptId);
  const draft = useIssueDraft(detail.issue, 'source:' + (attempt?.id ?? ''), {
    commit: attempt?.source?.commit ?? '', fingerprint: attempt?.source?.fingerprint ?? '',
    state: attempt?.source?.dirty === undefined ? 'unknown' : attempt.source.dirty ? 'dirty' : 'clean',
  });
  const { commit, fingerprint } = draft.fields;
  const state = (['clean', 'dirty'] as const).find(s => s === draft.fields.state) ?? 'unknown';
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const source = sourceInput({ commit, state, fingerprint });
  if (!attempt) return <div className="is-sheet"><p className="faint">{detail.key} has no attempt yet, and a source belongs to an attempt.</p><div className="is-sheet-foot"><button type="button" className="btn sm ghost" onClick={onCancel}>Close</button></div></div>;
  const send = async () => {
    if (!source) return;
    const release = draft.retain();
    setBusy(true); setError(undefined);
    try {
      const current = await issuesApi.setAttemptSource(detail.issue.projectId, detail.issue.id, attempt.id, { expectedRevision: detail.issue.revision, source });
      if (draft.clear()) onDone(current);
    }
    catch (e) { const cur = conflictOf(e); setError(cur ? `${detail.key} changed elsewhere (now revision ${cur.issue.revision}). Nothing was set; close this and look again.` : (e as Error).message); }
    finally { release(); setBusy(false); }
  };
  if (draft.waiting) return draft.waiting;
  return (
    <form className="is-sheet" aria-label={`Set the source of attempt ${attempt.number}`} onSubmit={(e) => { e.preventDefault(); void send(); }}>
      <h4>Set the source of attempt {attempt.number}</h4>
      {draft.notice}
      <p className="faint">The exact source the fix is in, as a check receipt records it. Verification bound to an earlier source becomes stale and stays visible; an observed check applies only to its own source.</p>
      <label className="is-field"><span>Commit</span><input value={commit} maxLength={64} onChange={(e) => draft.edit({ commit: e.target.value })} placeholder="4e1a9c2…" autoComplete="off" /></label>
      <fieldset className="is-field"><legend>Working tree</legend>
        {(['clean', 'dirty', 'unknown'] as const).map((s) => <label key={s} className="is-radio"><input type="radio" name="is-src-state" checked={state === s} onChange={() => draft.edit({ state: s })} /> {s === 'clean' ? 'Clean (only what is committed)' : s === 'dirty' ? 'With uncommitted changes' : 'Not known'}</label>)}
      </fieldset>
      <label className="is-field"><span>Source ID <i className="faint">the ID a check record or build list gives</i></span><input value={fingerprint} maxLength={160} onChange={(e) => draft.edit({ fingerprint: e.target.value })} autoComplete="off" /></label>
      {error ? <p className="err" role="alert">{error}</p> : null}
      <div className="is-sheet-foot"><button type="submit" className="btn sm primary" disabled={busy || !source}>Set the source</button><button type="button" className="btn sm ghost" disabled={busy} onClick={() => { draft.clear(); onCancel(); }}>{draft.cancelLabel}</button></div>
    </form>
  );
}
