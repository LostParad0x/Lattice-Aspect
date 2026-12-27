import { ARTIFACT_KINDS, AVAILABILITY, VERSION_STATES, type ArtifactVersionView, type Availability, type TransferView, type VersionState } from '@shared/collab/artifacts';
import {
  EVIDENCE_KINDS, VERIFICATION_LABEL, VERIFICATION_POLICIES, closeProblem, type AttemptFacts, type EvidenceKind, type EvidenceView, type SharedIssueView, type SharedVerificationState, type VerificationFacts, type VerificationPolicy,
} from '@shared/collab/issues';
import { ISSUE_STATUS_LABEL, type IssueStatus } from '@shared/issues';

/**
 * Artifacts, shared issues and evidence in plain words (package P1). Every availability, version state, transfer state,
 * evidence kind, verification state and policy has its words here, in tables the tests walk.
 */

/** Where a version's bytes stand on this PC. Missing, fetched on demand and damaged are three different things, said so. */
export const AVAILABILITY_WORDS: Record<Availability, { label: string; about: string; tone: 'ok' | 'busy' | 'warn' | 'bad' | 'idle' }> = {
  available: { label: 'On this PC', about: 'Here and checked against its hash.', tone: 'ok' },
  fetching: { label: 'Being received', about: 'Arriving in checked pieces. It resumes by itself after a cut.', tone: 'busy' },
  'on-demand': { label: 'Fetched on demand', about: 'A generated output: it is not fetched to every member. Fetch it when you need it.', tone: 'idle' },
  queued: { label: 'Waiting its turn', about: 'It is fetched after the transfers ahead of it.', tone: 'busy' },
  missing: { label: 'Not available yet', about: 'Its author’s device has not sent it to the host yet, or it is not on this PC. Nothing is wrong with it. It arrives once its author is online.', tone: 'warn' },
  corrupt: { label: 'Damaged copy', about: 'The copy here does not match its hash, so it is never used or shown as available. Fetch it again.', tone: 'bad' },
  uploading: { label: 'Being sent to the host', about: 'This PC made this version and is sending it to the host.', tone: 'busy' },
};
export const VERSION_STATE_WORDS: Record<VersionState, { label: string; tone: 'ok' | 'idle' | 'busy' }> = {
  head: { label: 'Current version', tone: 'ok' },
  accepted: { label: 'Earlier version', tone: 'idle' },
  proposal: { label: 'Proposal: not accepted', tone: 'busy' },
};
export const ARTIFACT_KIND_WORDS: Record<(typeof ARTIFACT_KINDS)[number], string> = { file: 'File: every member fetches it', generated: 'Generated output: fetched on demand' };
export const TRANSFER_WORDS: Record<TransferView['state'], string> = { running: 'Receiving', waiting: 'Waiting to resume', done: 'Received and checked', failed: 'Stopped', cancelled: 'Cancelled' };
/** Why a transfer stopped or waits, from its code (the engine's and the store's). */
export function transferCodeWords(code: string | null): string | null {
  if (!code) return null;
  if (code === 'cut') return 'The connection was cut. It resumes from the last checked piece.';
  if (code === 'cancelled') return 'You cancelled it.';
  if (code === 'corrupt') return 'A piece arrived damaged three times. The damaged copy is never used.';
  if (code === 'missing') return 'The host does not have it yet: its author has not sent it.';
  if (/disk|space/.test(code)) return 'Not enough disk space on this PC.';
  if (/quota/.test(code)) return 'Over the project’s storage limit.';
  return `Stopped (${code}).`;
}

export function bytesWords(n: number): string {
  if (n < 1024) return `${n} B`;
  const u = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024, i = 0;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(2)} ${u[i]}`;
}
export const progressWords = (t: Pick<TransferView, 'received' | 'total'>) => (t.total > 0 ? `${bytesWords(t.received)} of ${bytesWords(t.total)} (${Math.floor((t.received / t.total) * 100)}%)` : `${bytesWords(t.received)}`);
export const hashWords = (h: string) => `${h.slice(0, 12)}…`;

/** Siblings: proposals made on the same base as the head or another proposal (two replacements both kept). */
export function siblingsOf(versions: readonly ArtifactVersionView[], headId: string): ArtifactVersionView[] {
  const head = versions.find((v) => v.versionId === headId);
  return versions.filter((v) => v.state === 'proposal' && (!head || v.base === head.base || v.base === head.versionId));
}

/** A reservation in words: whose, until when by the host's clock, lapsed or not. */
export function reservationWords(r: { until: number; mine: boolean } | null, now = Date.now()): { label: string; lapsed: boolean } | null {
  if (!r) return null;
  const left = r.until - now;
  if (left <= 0) return { label: 'The reservation lapsed: anyone who may edit can reserve it now, and the holder’s work is kept as a proposal.', lapsed: true };
  const m = Math.ceil(left / 60_000);
  const span = m < 60 ? `${m} minute${m === 1 ? '' : 's'}` : `${Math.floor(m / 60)} h ${m % 60} min`;
  return { label: `${r.mine ? 'You hold' : 'Reserved'} for editing: it lapses in ${span} (at ${new Date(r.until).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}, by the host’s clock).`, lapsed: false };
}
export const RESERVE_CHOICES: ReadonlyArray<{ ms: number; label: string }> = [{ ms: 15 * 60_000, label: '15 minutes' }, { ms: 30 * 60_000, label: '30 minutes' }, { ms: 2 * 3600_000, label: '2 hours' }, { ms: 8 * 3600_000, label: '8 hours' }];

// ---------------------------------------------------------------- evidence

/**
 * Each kind of evidence with its own mark, word and tone, so a reported fix, a tested revision, a packaged artifact and
 * observed installed behaviour never look the same (the mark is always beside its word, never alone).
 */
export const EVIDENCE_WORDS: Record<EvidenceKind, { label: string; mark: string; tone: 'claim' | 'check' | 'build' | 'observed'; about: string }> = {
  'reported-fix': { label: 'Reported fix', mark: '○', tone: 'claim', about: 'Someone says it is fixed. A claim, not a check: it verifies nothing by itself.' },
  'tested-revision': { label: 'Tested revision', mark: '◆', tone: 'check', about: 'A check ran against a named revision. It applies to that revision and environment only.' },
  'packaged-artifact': { label: 'Packaged artifact', mark: '▣', tone: 'build', about: 'A build was produced. That it exists says nothing about whether it works.' },
  'installed-behaviour': { label: 'Observed installed behaviour', mark: '◉', tone: 'observed', about: 'Someone watched one installed application behave. Each installation is verified on its own.' },
};

/** One line saying what a piece of evidence is about: the check and its result, the build, the installed application. */
export function evidenceLine(ev: EvidenceView): string {
  const bits: string[] = [];
  if (ev.check) bits.push(`${ev.check.result === 'passed' ? 'Passed' : 'Failed'}: ${ev.check.command}${ev.check.exitCode !== null ? ` (exit ${ev.check.exitCode})` : ''}`);
  if (ev.build) bits.push(`Build ${ev.build.label || ev.build.buildId || (ev.build.artifactSha256 ? hashWords(ev.build.artifactSha256) : '')}`);
  if (ev.instance) bits.push(`Installed: ${ev.instance}`);
  if (!bits.length && ev.summary) bits.push(ev.summary);
  return bits.join(' · ');
}
/** The revision evidence was recorded against, in words. */
export function revisionWords(ev: Pick<EvidenceView, 'source' | 'document'>): string {
  if (ev.source?.commit) return `commit ${ev.source.commit.slice(0, 10)}${ev.source.dirty ? ' with uncommitted changes' : ''}`;
  if (ev.source?.fingerprint) return `source ${ev.source.fingerprint.slice(0, 16)}`;
  if (ev.source?.buildId) return `build ${ev.source.buildId}`;
  if (ev.source?.artifactSha256) return `artifact ${hashWords(ev.source.artifactSha256)}`;
  if (ev.document) return `document ${ev.document.docId.slice(0, 12)} at r${ev.document.revision}`;
  return 'no revision named';
}

// ---------------------------------------------------------------- issues

export const POLICY_WORDS: Record<VerificationPolicy, string> = {
  check: 'Closes as resolved only after a person verifies the fix with test evidence recorded against the revision it is on.',
  acceptance: 'Closes as resolved after an owner or maintainer accepts the fix, or a person verifies it with test evidence.',
  none: 'Closes as resolved once a fix is reported on its current attempt.',
};
export const VERIFICATION_TONE: Record<SharedVerificationState, 'ok' | 'bad' | 'warn' | 'idle'> = { passed: 'ok', failed: 'bad', stale: 'warn', unverified: 'idle' };
export const VERIFICATION_WORDS = VERIFICATION_LABEL;
export const ATTEMPT_STATE_WORDS: Record<'open' | 'reported' | 'failed' | 'superseded', string> = { open: 'In progress', reported: 'Fix reported', failed: 'Failed', superseded: 'Superseded' };

/** Every table above covers its whole vocabulary (the tests walk these). */
export const VOCABULARIES = { AVAILABILITY, VERSION_STATES, ARTIFACT_KINDS, EVIDENCE_KINDS, VERIFICATION_POLICIES } as const;

/**
 * Whether the issue may be closed as resolved now, and if not, what is missing: the shared rule the host applies
 * (`closeProblem`), on what this PC holds of the issue.
 */
export function closeCheck(issue: Pick<SharedIssueView, 'policy' | 'attempts' | 'currentAttemptId' | 'verifications'>): string | null {
  const a = issue.attempts.find((x) => x.attemptId === issue.currentAttemptId) ?? null;
  const attempt: AttemptFacts | null = a ? { id: a.attemptId, state: a.state, source: a.source } : null;
  // the page holds the records in log order, so their place in the list stands in for the host's sequence
  const records: VerificationFacts[] = issue.verifications.map((v, i) => ({ attemptId: v.attemptId, kind: v.kind, result: v.result, source: v.source, seq: i + 1 }));
  return closeProblem(issue.policy, attempt, records);
}

/** The statuses an issue can be moved to from where it is (closing is its own step, with the policy's check). */
export function nextStatuses(from: IssueStatus): IssueStatus[] {
  const order: IssueStatus[] = ['inbox', 'backlog', 'ready', 'in-progress', 'blocked', 'testing'];
  if (from === 'closed' || from === 'cancelled') return ['backlog', 'ready'];
  return [...order.filter((s) => s !== from), 'cancelled'];
}
export const statusWords = (s: IssueStatus) => ISSUE_STATUS_LABEL[s];
