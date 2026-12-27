import { redactSecrets } from '../agents/redact.js';
import { PROVENANCE_LABEL, attemptKindOf, effectiveMembership, refusedRollback, type IssueChangeEvent } from '../../shared/issues.js';
import type { NotificationCenter } from '../notifications/center.js';
import type { NoticeRecord } from '../../shared/notifications.js';
import type { IssueService } from './service.js';

/**
 * What of Issues and Releases deserves a notification (package D, 2026-11-19; docs/issues/notes/D.md): four transitions,
 * each said once by its key, read from the service's change events (ids only) and the records they name. Nothing is said
 * about an edit, a link, a new issue or anything the owner did himself at the page or the remote door:
 *
 * - verification failed: a check on an issue's current attempt came back failed (an agent's report or an observed check);
 * - owner review needed: an agent or assistant reported a fix, so the issue is in Testing and waits for his acceptance;
 * - a relevant build: a build was recorded that holds the current fix of an issue in Testing;
 * - install or identity confirmation failed: the release controller observed a failed or rolled-back install, or an
 *   identity that is not the build it installed.
 *
 * Under Needs you's own switch (kind 'needs', so the desktop app shows them with no change of its own), deduplicated by key
 * in the center's own record, and let go, not saved up, while Needs you is off. A click brings Agentic OS forward and opens
 * the issue or build it is about (G1: target 'app' with `open`, which an older installed desktop app ignores and still shows).
 * Only while both the issues and the notifications modules run (app.ts). Nothing here sends, starts or changes anything.
 */

/** open (G1): the issue or build a click opens in the app (a layout action; shared/notifications.ts NoticeRecord). */
export interface IssueNotice { key: string; title: string; body: string; open?: NoticeRecord }
const clip = (s: string | undefined, n: number) => { const one = redactSecrets(String(s ?? '')).replace(/\s+/g, ' ').trim(); return one.length > n ? `${one.slice(0, n - 1)}…` : one; };
/** How old a receipt may be and still be news when its event arrives (a replayed or late one is history, not news). */
const RECEIPT_NEWS_MS = 60 * 60_000;

/** The notices one change event calls for: none for most. Reads only the records the event names. */
export function issueNoticesFor(issues: IssueService, e: IssueChangeEvent, now = Date.now()): IssueNotice[] {
  const byOwner = e.actor?.kind === 'owner';
  if (e.kind === 'issue' && e.refs.issueId && !byOwner && (e.op === 'verification.record' || e.op === 'verification.observed' || e.op === 'attempt.report')) {
    const d = issues.detail(e.projectId, e.refs.issueId), v = d.verification, out: IssueNotice[] = [], open: NoticeRecord = { kind: 'issue', projectId: e.projectId, issueId: d.issue.id };
    const failed = v.state === 'failed' ? v.failed.at(-1) : undefined;
    if (failed) out.push({ key: `issue:verify-failed:${d.issue.id}:${failed.id}`, title: `${d.key}: verification failed`, body: `${clip(d.issue.title, 90)}: ${clip(failed.method, 80)} failed (${PROVENANCE_LABEL[failed.provenance].toLowerCase()}${failed.provenance === 'agent-reported' ? `, ${clip(failed.performer.label, 40)}` : ''}).`, open });
    const attempt = d.issue.attempts.find((a) => a.id === d.issue.currentAttemptId);
    if (e.op === 'attempt.report' && d.issue.status === 'testing' && !failed && attempt?.state === 'reported') out.push({ key: `issue:review:${d.issue.id}:${attempt.id}`, title: `${d.key} waits for your review`, body: `${clip(attempt.reportedBy?.label, 40) || 'An agent'} reported a fix for ${clip(d.issue.title, 90)}. ${v.label}.`, open });
    return out;
  }
  if (e.kind === 'build' && e.op === 'record' && e.refs.buildId && !byOwner) {
    const b = issues.build(e.projectId, e.refs.buildId), held: string[] = [];
    for (const m of effectiveMembership(b)) {
      if (m.certainty === 'excluded' || m.certainty === 'uncertain') continue;
      let issue;
      try { issue = issues.get(e.projectId, m.issueId); } catch { continue; }
      if (issue.status === 'testing' && issue.currentAttemptId === m.attemptId) held.push(`${m.issueKey || issues.keyOf(issue)}${m.certainty === 'candidate' ? ' (candidate)' : ''}`);
    }
    if (!held.length) return [];
    return [{ key: `issue:build:${e.projectId}:${b.buildId}`, title: held.length === 1 ? `Build ${b.label} holds the fix for ${held[0]!.replace(/ \(candidate\)$/, '')}` : `Build ${b.label} holds fixes for ${held.length} issues in Testing`, body: `${held.slice(0, 6).join(', ')}${held.length > 6 ? ` and ${held.length - 6} more` : ''} wait for your review; the build is recorded, not installed.`, open: { kind: 'build', projectId: e.projectId, buildRef: b.id } }];
  }
  if (e.kind === 'runtime' && e.op === 'receipt' && e.refs.instanceId && e.actor?.kind === 'collector') {
    const out: IssueNotice[] = [];
    const all = issues.runtime(e.projectId).receipts;
    for (const r of all.filter((x) => x.instance.id === e.refs.instanceId).slice(0, 5)) {
      if (r.provenance !== 'observed' || now - Date.parse(r.recordedAt) > RECEIPT_NEWS_MS) continue;
      const wrong = r.stage === 'identity-confirmed' && r.observed?.buildId !== r.expectedBuildId;
      if (r.stage !== 'failed' && r.stage !== 'rolled-back' && !wrong) continue;
      const label = (id: string | null | undefined) => { if (!id) return 'no identity'; try { return issues.build(e.projectId, id).label; } catch { return id.slice(0, 16); } };
      // a rollback by hand names the build it put back (attemptKindOf, package G): it is not an install that failed
      const attempt = all.filter((x) => x.attemptId === r.attemptId), byHand = attemptKindOf(attempt) === 'rollback';
      const what = refusedRollback(attempt) ? 'a rollback was refused; nothing changed' : byHand ? (r.stage === 'failed' ? 'a rollback failed' : `rolled back by hand to ${label(r.expectedBuildId)}`)
        : r.stage === 'failed' ? 'the install failed' : r.stage === 'rolled-back' ? 'the install was rolled back' : 'identity confirmation failed';
      // a click opens the build the install expected when this project recorded it, else the project's Releases
      let expected: string | undefined;
      try { expected = r.expectedBuildId ? issues.build(e.projectId, r.expectedBuildId).id : undefined; } catch { expected = undefined; }
      out.push({ key: `issue:install:${e.projectId}:${r.receiptId}`, title: `${clip(r.instance.label, 60)}: ${what}`, body: `${refusedRollback(attempt) ? 'The build it would have put back:' : byHand ? 'The build put back:' : 'Expected build'} ${label(r.expectedBuildId)}${r.observed ? `; it reports ${label(r.observed.buildId)}` : ''}.${r.detail ? ` ${clip(r.detail, 120)}` : ''}`, open: expected ? { kind: 'build', projectId: e.projectId, buildRef: expected } : { kind: 'releases', projectId: e.projectId } });
    }
    return out;
  }
  return [];
}

/** Hands each change event's notices to the center (app.ts, only while both modules run). Returns the unsubscribe. */
export function connectIssueNotices(issues: IssueService, center: Pick<NotificationCenter, 'issues'>): () => void {
  return issues.onChange((e) => {
    let due: IssueNotice[] = [];
    try { due = issueNoticesFor(issues, e); } catch { return; }
    if (due.length) center.issues(due);
  });
}
