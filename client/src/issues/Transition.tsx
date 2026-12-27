import { useEffect, useRef, useState } from 'react';
import type { IssueDetail, IssueStatus, IssueTransitionInput } from '@shared/issues';
import { parseIssueKey } from '@shared/issues';
import { issuesApi } from './api';
import { conflictOf } from './edit';
import { useIssueDraft } from './issue-form-draft';
import { statusLabel, transitionNeeds } from './view';

/**
 * A status change that needs more than a click (2026-11-19, package B1): a reason for blocked, cancelled and reopened; for
 * closing, how (resolved, with the owner's acceptance or waiver and its scope when nothing verifies the fix, or a duplicate
 * of another issue); for reopening, whether it is a regression. It changes the issue's metadata only: it never starts,
 * sends or dispatches anything. A stale revision comes back as a conflict, shown, never retried silently.
 */

export interface TransitionTarget { projectId: string; issueId: string; key: string; from: IssueStatus; to: IssueStatus; revision: number; verifiedStrongly?: boolean }

export function TransitionForm({ target, onDone, onCancel }: { target: TransitionTarget; onDone: (d: IssueDetail) => void; onCancel: () => void }) {
  const needs = transitionNeeds(target.from, target.to);
  const draft = useIssueDraft({ projectId: target.projectId, id: target.issueId, revision: target.revision },
    'move:' + target.from + ':' + target.to, {
      reason: '', duplicateReason: '', how: 'resolved', acceptKind: target.verifiedStrongly ? 'none' : 'acceptance',
      scope: '', waiverScope: '', dupKey: '', regression: '',
    });
  const { fields } = draft;
  const how = needs.close && fields.how === 'duplicate' ? 'duplicate' : 'resolved';
  const acceptKind = fields.acceptKind === 'waiver' ? 'waiver' : fields.acceptKind === 'none' && target.verifiedStrongly ? 'none' : 'acceptance';
  const reasonKey = how === 'duplicate' ? 'duplicateReason' : 'reason';
  const scopeKey = acceptKind === 'waiver' ? 'waiverScope' : 'scope';
  const reason = fields[reasonKey], scope = fields[scopeKey], dupKey = fields.dupKey, regression = fields.regression === 'yes';
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [conflict, setConflict] = useState<IssueDetail>();
  const first = useRef<HTMLTextAreaElement>(null);
  const waiting = !!draft.waiting;
  useEffect(() => { if (!waiting) first.current?.focus(); }, [waiting]);
  const accepting = needs.close && how === 'resolved' && acceptKind !== 'none';
  const ready = !busy && (needs.reason !== 'required' || !!reason.trim()) && (!needs.close || how === 'resolved' ? !accepting || !!scope.trim() : !!parseIssueKey(dupKey) && !!reason.trim());
  const send = async (revision = draft.revision) => {
    const release = draft.retain();
    setBusy(true); setError(undefined); setConflict(undefined);
    try {
      const input: IssueTransitionInput = { expectedRevision: revision, to: target.to, ...(reason.trim() ? { reason: reason.trim() } : {}) };
      if (needs.reopen && regression) input.regression = true;
      if (needs.close) {
        input.resolution = how;
        if (how === 'duplicate') {
          const other = await issuesApi.byKey(dupKey.trim().toUpperCase());
          input.duplicateOf = other.issue.id;
        } else if (accepting) input.accept = { kind: acceptKind as 'acceptance' | 'waiver', scope: scope.trim() };
      }
      const r = await issuesApi.transition(target.projectId, target.issueId, input);
      if (draft.clear()) onDone(r);
    } catch (e) {
      const cur = conflictOf(e);
      // a stale revision: the record as it is now is shown; the move is only sent again on the person's word
      if (cur && cur.issue.revision !== revision) setConflict(cur);
      else setError((e as Error).message);
    } finally { release(); setBusy(false); }
  };
  if (draft.waiting) return draft.waiting;
  return (
    <form className="is-sheet" aria-label={`Move ${target.key} to ${statusLabel(target.to)}`} onSubmit={(e) => { e.preventDefault(); if (ready) void send(); }}>
      <h4>Move {target.key} from {statusLabel(target.from)} to {statusLabel(target.to)}</h4>
      {draft.notice}
      {needs.close ? (
        <fieldset className="is-field">
          <legend>How is it closed?</legend>
          <label className="is-radio"><input type="radio" name="how" checked={how === 'resolved'} onChange={() => draft.edit({ how: 'resolved' })} /> Resolved</label>
          <label className="is-radio"><input type="radio" name="how" checked={how === 'duplicate'} onChange={() => draft.edit({ how: 'duplicate' })} /> A duplicate of another issue</label>
        </fieldset>
      ) : null}
      {needs.close && how === 'resolved' ? (
        <fieldset className="is-field">
          <legend>Your verification</legend>
          {target.verifiedStrongly ? <label className="is-radio"><input type="radio" name="acc" checked={acceptKind === 'none'} onChange={() => draft.edit({ acceptKind: 'none' })} /> Close on the verification it has</label> : <p className="faint">Nothing verifies the current fix strongly enough to close it. Record your acceptance, or waive the check, and say its scope.</p>}
          <label className="is-radio"><input type="radio" name="acc" checked={acceptKind === 'acceptance'} onChange={() => draft.edit({ acceptKind: 'acceptance' })} /> I accept the result (stored as Owner accepted)</label>
          <label className="is-radio"><input type="radio" name="acc" checked={acceptKind === 'waiver'} onChange={() => draft.edit({ acceptKind: 'waiver' })} /> I waive the check (stored as a waiver, never as a pass)</label>
          {acceptKind !== 'none' ? <label className="is-field"><span>Scope: what you looked at</span><input value={scope} maxLength={2000} onChange={(e) => draft.edit({ [scopeKey]: e.target.value })} placeholder="Checked the Issues panel at 3440 wide; did not check the remote view" /></label> : null}
        </fieldset>
      ) : null}
      {needs.close && how === 'duplicate' ? <label className="is-field"><span>The issue it duplicates (its key)</span><input value={dupKey} onChange={(e) => draft.edit({ dupKey: e.target.value })} placeholder="AOS-12" aria-invalid={!!dupKey && !parseIssueKey(dupKey)} /></label> : null}
      {needs.reason !== 'none' || (needs.close && how === 'duplicate') ? (
        <label className="is-field"><span>{needs.close && how === 'duplicate' ? 'Why is it a duplicate?' : needs.reasonLabel}</span><textarea ref={first} rows={2} value={reason} maxLength={1000} onChange={(e) => draft.edit({ [reasonKey]: e.target.value })} required={needs.reason === 'required' || how === 'duplicate'} /></label>
      ) : null}
      {needs.reopen ? <label className="is-check"><input type="checkbox" checked={regression} onChange={(e) => draft.edit({ regression: e.target.checked ? 'yes' : '' })} /> It’s a regression of the earlier fix (a new attempt starts, and earlier attempts, verification and builds are kept)</label> : null}
      {conflict ? (
        <div className="sw-banner warn" role="alert">
          <span className="grow">{target.key} changed elsewhere since this was opened: it is now {statusLabel(conflict.issue.status)} (revision {conflict.issue.revision}). Nothing was changed.</span>
          {conflict.issue.status !== target.to ? <button type="button" className="btn sm" onClick={() => void send(conflict.issue.revision)}>Move it anyway</button> : null}
        </div>
      ) : null}
      {error ? <p className="err" role="alert">{error}</p> : null}
      <div className="is-sheet-foot">
        <button type="submit" className="btn sm primary" disabled={!ready}>{needs.close ? 'Close it' : needs.reopen ? 'Reopen' : `Move to ${statusLabel(target.to)}`}</button>
        <button type="button" className="btn sm ghost" disabled={busy} onClick={() => { if (draft.clear()) onCancel(); }}>{draft.cancelLabel}</button>
        <span className="grow" />
        <span className="faint">Changes the issue only. Nothing is started.</span>
      </div>
    </form>
  );
}
