import {
  currentAttempt, ISSUE_PRIORITIES, ISSUE_STATUS_LABEL, ISSUE_STATUSES, ISSUE_TYPES, isOpenStatus, PROVENANCE_LABEL, verifiedStrongly,
  type IssueDetail, type IssuePriority, type IssueStatus, type IssueType, type ProvenanceClass, type SourceIdentity, type VerificationRecord,
} from '@shared/issues';

/**
 * What the Issues panel shows, worked out from the records (2026-11-19, package B1; docs/issues/notes/B1.md). Every label
 * about verification, builds and running state comes from shared/issues.ts (`issueLabels`, `deriveVerification`,
 * `deriveAvailability`), which the service has already applied to `IssueDetail`; nothing here re-derives one. This file
 * only words the vocabulary, orders the board and says which next step the records point to.
 */

export const TYPE_LABEL: Record<IssueType, string> = { bug: 'Bug', idea: 'Idea', improvement: 'Improvement', general: 'General' };
export const PRIORITY_LABEL: Record<IssuePriority, string> = { none: 'No priority', low: 'Low', medium: 'Medium', high: 'High', urgent: 'Urgent' };
export const TYPES = ISSUE_TYPES;
export const PRIORITIES = ISSUE_PRIORITIES;
export const STATUSES = ISSUE_STATUSES;
export const statusLabel = (s: IssueStatus) => ISSUE_STATUS_LABEL[s];

/** The board's columns, in the order work moves; closed and cancelled stand last. */
export const BOARD_COLUMNS: readonly IssueStatus[] = ['inbox', 'backlog', 'ready', 'in-progress', 'blocked', 'testing', 'closed', 'cancelled'];

/** How a provenance class is drawn: a distinct mark and word each, never colour alone. */
export const PROVENANCE_MARK: Record<ProvenanceClass, { mark: string; tone: 'observed' | 'owner' | 'agent' | 'imported' }> = {
  'observed-check': { mark: '◆', tone: 'observed' },
  'owner-accepted': { mark: '●', tone: 'owner' },
  'agent-reported': { mark: '○', tone: 'agent' },
  imported: { mark: '◇', tone: 'imported' },
};
export const provenanceWords = (p: ProvenanceClass) => PROVENANCE_LABEL[p];

/** A verification record in words: what was done, its result, who and how it is known. */
export function verificationLine(v: VerificationRecord): string {
  const what = v.kind === 'acceptance' ? 'Acceptance' : v.kind === 'waiver' ? 'Waiver' : v.method;
  return `${what}${v.scope ? ` (scope: ${v.scope})` : ''} · ${v.result === 'passed' ? 'passed' : 'failed'}${v.exitCode !== undefined ? ` · exit ${v.exitCode}` : ''}`;
}

/**
 * The tone of a derived label, for its signal colour. The words carry the meaning; the colour only repeats it: green for a
 * strong pass or a fix running, amber for "needed", "possibly", "stale" or "unknown", red for a failure.
 */
export function labelTone(label: string): 'ok' | 'warn' | 'bad' | 'plain' {
  const l = label.toLowerCase();
  if (/failed|not in it/.test(l)) return 'bad';
  if (/needed|needs verifying|possibly|stale|unknown|unverified|may be|awaiting|waiting for a build|candidate|uncertain|imported/.test(l)) return 'warn';
  if (/verified by an observed check|accepted by the owner|waived by the owner|included in build|running on/.test(l)) return 'ok';
  return 'plain';
}

/** What a move to `to` asks for before it can be sent (service rules: server/issues/service.ts transition). */
export interface TransitionNeeds { reason: 'required' | 'optional' | 'none'; reopen: boolean; close: boolean; reasonLabel: string }
export function transitionNeeds(from: IssueStatus, to: IssueStatus): TransitionNeeds {
  const reopen = !isOpenStatus(from) && isOpenStatus(to);
  if (reopen) return { reason: 'required', reopen, close: false, reasonLabel: 'Why is it reopened?' };
  if (to === 'blocked') return { reason: 'required', reopen, close: false, reasonLabel: 'What is it blocked on?' };
  if (to === 'cancelled') return { reason: 'required', reopen, close: false, reasonLabel: 'Why is it cancelled?' };
  if (to === 'closed') return { reason: 'optional', reopen, close: true, reasonLabel: 'A note for the record (optional)' };
  return { reason: 'none', reopen, close: false, reasonLabel: '' };
}
/** Whether a board move can be sent at once (it needs no reason or choice). */
export const moveIsPlain = (from: IssueStatus, to: IssueStatus) => from !== to && transitionNeeds(from, to).reason === 'none';

/** The one next step the records point to, with the action the panel offers for it. */
export type NextAction =
  | { kind: 'triage'; text: string }
  | { kind: 'criteria'; text: string }
  | { kind: 'work'; text: string }
  | { kind: 'verify'; text: string }
  | { kind: 'failed'; text: string }
  | { kind: 'close'; text: string }
  | { kind: 'build'; text: string }
  | { kind: 'wait'; text: string }
  | { kind: 'reopen'; text: string };
export function nextAction(d: IssueDetail): NextAction {
  const { issue, verification } = d;
  const attempt = currentAttempt(issue);
  if (issue.status === 'closed' || issue.status === 'cancelled') return { kind: 'reopen', text: issue.status === 'closed' ? `Closed${issue.resolution === 'duplicate' ? ' as a duplicate' : ' as resolved'}. Reopen it if it comes back.` : 'Cancelled. Reopen it if it is wanted after all.' };
  if (verification.state === 'failed') return { kind: 'failed', text: `${verification.label}. Send it back for another attempt, or record what the owner decides.` };
  if (verifiedStrongly(verification)) {
    const inBuild = d.availability.builds.some((b) => b.current && (b.certainty === 'confirmed' || b.certainty === 'manual'));
    return inBuild ? { kind: 'close', text: `${verification.label}, and a build holds it. Close it as resolved.` } : { kind: 'build', text: `${verification.label}. No recorded build has this fix yet. You can close it now, or once a build has it.` };
  }
  if (attempt?.state === 'reported') return { kind: 'verify', text: `A fix is reported (${attempt.provenance ? provenanceWords(attempt.provenance).toLowerCase() : 'reported'}); nothing has verified it. Check it, then record your acceptance or the check.` };
  if (issue.status === 'inbox') return { kind: 'triage', text: 'New in the inbox. Give it a priority and move it to Backlog or Ready.' };
  if (!issue.details.acceptance.length) return { kind: 'criteria', text: 'No acceptance criteria yet: say what "fixed" means before work starts.' };
  if (!d.tasks.some((t) => !t.gone && t.status !== 'cancelled')) return { kind: 'work', text: 'No task works on it. Work on this makes a task for a team (it starts nothing).' };
  return { kind: 'wait', text: `${d.tasks.length === 1 ? 'A task works on it' : `${d.tasks.length} tasks work on it`}; a fix report moves it to Testing.` };
}

/** The exact identity of an attempt's source, in words and in full, for the expandable section. */
export function sourceFull(s: SourceIdentity | undefined): Array<[string, string]> {
  if (!s) return [];
  const rows: Array<[string, string]> = [];
  if (s.commit) rows.push(['Commit', `${s.commit}${s.dirty ? ' (with uncommitted changes)' : s.dirty === false ? ' (clean)' : ''}`]);
  if (s.fingerprint) rows.push(['Source ID', s.fingerprint]);
  if (s.buildId) rows.push(['Build id', s.buildId]);
  if (s.artifactSha256) rows.push(['File SHA-256', s.artifactSha256]);
  return rows;
}

/** A short "when", in the reader's own clock. */
export function when(iso: string | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

/** Bytes in words. */
export function bytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10_240 ? 1 : 0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}
