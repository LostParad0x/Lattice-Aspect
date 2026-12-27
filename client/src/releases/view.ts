import {
  attemptKindOf, CERTAINTY_LABEL, deriveInstances, effectiveMembership, FACT_PROVENANCE_LABEL, refusedRollback, RUNTIME_FRESH_MS,
  type AttemptKind, type BuildMembership, type BuildRecord, type FactProvenance, type InstallReceipt, type InstanceState, type IssueStatus, type MembershipBasis,
  type MembershipCertainty, type MembershipCorrection, type ReceiptStage, type VersionView,
} from '@shared/issues';
import type { NotesRevisionInfo } from '../issues/api';
import type { IngestKindResult, IngestStatus } from '@shared/issues-ingest';
import { when } from '../issues/view';

/**
 * What the Releases panel shows, worded from the records (2026-11-20, package B2; docs/issues/notes/B2.md). Membership,
 * running state and install outcomes come from shared/issues.ts (`effectiveMembership`, `deriveInstances`), and notes from
 * shared/release-notes.ts; nothing here re-derives one of them. This file only words what they say, compares a planned
 * version's scope with what its builds hold, and groups receipts into install attempts. No word here claims more than the
 * record under it: a manual fact is "recorded manually", a stale or unverified report leaves the current state unknown.
 */

export type Member = BuildMembership & { corrected?: MembershipCorrection };

/** How a membership certainty is drawn: a distinct mark and its word each, never colour alone. */
export const CERTAINTY_MARK: Record<MembershipCertainty, { mark: string; tone: 'ok' | 'warn' | 'owner' | 'plain' }> = {
  confirmed: { mark: '◆', tone: 'ok' },
  candidate: { mark: '◇', tone: 'warn' },
  uncertain: { mark: '?', tone: 'warn' },
  manual: { mark: '●', tone: 'owner' },
  excluded: { mark: '×', tone: 'plain' },
};
export const certaintyWords = (c: MembershipCertainty) => CERTAINTY_LABEL[c];
const RANK: Record<MembershipCertainty, number> = { confirmed: 4, manual: 3, candidate: 2, uncertain: 1, excluded: 0 };

/** Where a membership came from, as the end of "known from …". */
export const BASIS_WORDS: Record<MembershipBasis, string> = {
  integration: 'an observed integration',
  commit: 'a commit in the build’s ancestry',
  'source-fingerprint': 'a matching source ID',
  manual: 'a person’s assertion',
};

export const STAGE_LABEL: Record<ReceiptStage, string> = {
  'artifact-produced': 'Artifact produced',
  'install-delivered': 'Install delivered',
  'restart-attempted': 'Restart attempted',
  'health-observed': 'Health observed',
  'identity-confirmed': 'Identity confirmed',
  failed: 'Failed',
  'rolled-back': 'Rolled back',
};
export type Outcome = NonNullable<InstanceState['install']>['outcome'];
export const OUTCOME_LABEL: Record<Outcome, string> = {
  confirmed: 'Confirmed: the expected identity was observed',
  failed: 'Failed',
  'rolled-back': 'Rolled back',
  'in-progress': 'Not confirmed',
};
export const provenanceWords = (p: FactProvenance) => FACT_PROVENANCE_LABEL[p];

/** A build's effective membership (corrections applied), the excluded rows apart. */
export function membershipRows(build: Pick<BuildRecord, 'membership' | 'corrections'>): { included: Member[]; excluded: Member[] } {
  const all = effectiveMembership(build);
  const order = (a: Member, b: Member) => RANK[b.certainty] - RANK[a.certainty] || keyNumber(a.issueKey) - keyNumber(b.issueKey);
  return { included: all.filter((m) => m.certainty !== 'excluded').sort(order), excluded: all.filter((m) => m.certainty === 'excluded').sort(order) };
}
const keyNumber = (key: string) => Number(/-(\d+)$/.exec(key)?.[1] ?? 0);

/** The sentence under a membership row: how it is known, and who reconciled it when someone did. */
export function membershipWhy(m: Member): string {
  if (m.corrected) return `Corrected by ${m.corrected.by.label} ${when(m.corrected.at)}: ${m.corrected.note}`;
  return `Known from ${BASIS_WORDS[m.basis]}${m.carriedFrom ? `, carried from ${m.carriedFrom}` : ''}: ${m.why}`;
}

/** A build's display label from its id, or what is known of an id no build of this project records. */
export function buildLabelOf(builds: ReadonlyArray<Pick<BuildRecord, 'buildId' | 'label'>>, id: string | null | undefined, legacy?: boolean): string {
  if (id) return builds.find((b) => b.buildId === id)?.label ?? `an unrecorded build (${id.slice(0, 12)})`;
  return legacy ? 'a build from before exact identity' : 'no identity';
}

/** One instance in words: a headline in section 7's wording, then each separate fact, never folded together. */
export interface InstanceLine { headline: string; facts: string[]; tone: 'ok' | 'warn' | 'bad' | 'plain'; relation?: 'this' | 'older' | 'newer' | 'other' | 'unknown' }
export function instanceLine(i: InstanceState, builds: ReadonlyArray<Pick<BuildRecord, 'buildId' | 'label' | 'number'>>, focus?: Pick<BuildRecord, 'buildId' | 'label' | 'number'>): InstanceLine {
  if (!i.last) return { headline: `${i.label} has reported nothing`, facts: ['Its current state is unknown.'], tone: 'warn', ...(focus ? { relation: 'unknown' as const } : {}) };
  const last = i.last;
  const build = buildLabelOf(builds, last.buildId, last.legacy);
  const facts: string[] = [];
  if (i.current) {
    const known = builds.find((b) => b.buildId === i.current!.buildId);
    facts.push(`Observed ${when(last.at)}, within the last ${Math.round(RUNTIME_FRESH_MS / 60_000)} minutes.`);
    let relation: InstanceLine['relation'];
    let tone: InstanceLine['tone'] = 'ok';
    if (focus) {
      if (focus.buildId === i.current.buildId) { relation = 'this'; facts.push(`It runs ${focus.label}.`); }
      else if (known && known.number < focus.number) { relation = 'older'; tone = 'warn'; facts.push(`That is an older build than ${focus.label}: ${focus.label} is not running there.`); }
      else if (known) { relation = 'newer'; facts.push(`That is a newer build than ${focus.label}.`); }
      else { relation = 'other'; tone = 'warn'; facts.push('That build is not recorded in this project.'); }
    }
    return { headline: `${i.label} reports ${build}`, facts, tone, ...(relation ? { relation } : {}) };
  }
  facts.push(`At ${when(last.at)}.`);
  if (last.legacy) { facts.push('Health recovered.'); facts.push('Identity unknown: the build there predates exact identity reporting.'); }
  if (i.freshness === 'stale') facts.push(`That report is older than ${Math.round(RUNTIME_FRESH_MS / 60_000)} minutes: the current state is unknown (stale or offline).`);
  if (last.provenance !== 'observed') facts.push(`${provenanceWords(last.provenance)}, not observed: it does not say what runs there now.`);
  else if (!last.verified && !last.legacy && i.freshness === 'fresh') facts.push('Its identity is unverified, so the current state is unknown.');
  if (focus) facts.push(`Whether it runs ${focus.label} is unknown.`);
  return { headline: `${i.label} last reported ${build}`, facts, tone: 'warn', ...(focus ? { relation: 'unknown' as const } : {}) };
}

/** Where an instance's last fact came from, its age class and when. */
export function instanceSource(i: InstanceState): string {
  if (!i.last) return 'No report yet';
  const from = i.last.from === 'observation' ? `${i.last.component ?? 'service'} observation` : `install receipt (${i.last.stage ? STAGE_LABEL[i.last.stage].toLowerCase() : 'stage unknown'})`;
  return `${from} · ${provenanceWords(i.last.provenance).toLowerCase()} · ${i.freshness === 'fresh' ? 'fresh' : 'stale'} · ${when(i.last.at)}`;
}

/** One install attempt on one instance: its receipts in order and the outcome shared/issues.ts gives them. kind: an
 * install, or a rollback or restore by hand (attemptKindOf), whose expected build is the build it put back; refused: a
 * rollback the controller refused before it changed anything. */
export interface AttemptView {
  key: string; attemptId: string; instanceId: string; instanceLabel: string; environment?: string; expectedBuildId: string;
  receipts: InstallReceipt[]; outcome: Outcome; legacy: boolean; at: string; provenance: FactProvenance[];
  kind: AttemptKind; refused: boolean;
}
/** What the attempt was, in words: "install of B105", "rollback to B104", "restore of B105". */
export function attemptTitle(a: Pick<AttemptView, 'kind' | 'expectedBuildId'>, builds: ReadonlyArray<Pick<BuildRecord, 'buildId' | 'label'>>): string {
  const label = buildLabelOf(builds, a.expectedBuildId === 'unknown' ? null : a.expectedBuildId, a.expectedBuildId === 'unknown');
  return a.kind === 'rollback' ? `rollback to ${label}` : a.kind === 'restore' ? `restore of ${label}` : `install of ${label}`;
}
/** The outcome flag's words: a refused rollback says that nothing changed, never that something failed part-way. */
export const outcomeWords = (a: Pick<AttemptView, 'outcome' | 'refused'>): string => (a.refused ? 'Refused; nothing changed' : OUTCOME_LABEL[a.outcome]);
export function installAttempts(receipts: readonly InstallReceipt[]): AttemptView[] {
  const groups = new Map<string, InstallReceipt[]>();
  for (const r of receipts) { const k = `${r.instance.id}\u0000${r.attemptId}`; groups.set(k, [...(groups.get(k) ?? []), r]); }
  const out: AttemptView[] = [];
  for (const [key, list] of groups) {
    const sorted = [...list].sort((a, b) => a.at.localeCompare(b.at));
    const first = sorted[0]!;
    // the outcome is the shared derivation's, applied to this attempt's receipts alone
    const outcome = deriveInstances(sorted, [], Date.parse(sorted.at(-1)!.at))[0]?.install?.outcome ?? 'in-progress';
    out.push({
      key, attemptId: first.attemptId, instanceId: first.instance.id, instanceLabel: first.instance.label, ...(first.environment ? { environment: first.environment } : {}),
      expectedBuildId: first.expectedBuildId, receipts: sorted, outcome, legacy: sorted.some((r) => r.observed?.legacy), at: sorted.at(-1)!.at,
      provenance: [...new Set(sorted.map((r) => r.provenance))], kind: attemptKindOf(sorted), refused: refusedRollback(sorted),
    });
  }
  return out.sort((a, b) => b.at.localeCompare(a.at));
}

/** A receipt in words: the stage, then each fact it carries (what was expected, what answered, how it is known). */
export function receiptFacts(r: InstallReceipt, builds: ReadonlyArray<Pick<BuildRecord, 'buildId' | 'label'>>): string[] {
  const out = [`Expected ${buildLabelOf(builds, r.expectedBuildId)}`];
  if (r.observed) {
    if (r.observed.legacy) out.push('health recovered', 'identity unknown');
    else if (r.observed.buildId === null) out.push('answered with no identity');
    else {
      out.push(`answered ${buildLabelOf(builds, r.observed.buildId)}`);
      if (r.observed.buildId !== r.expectedBuildId) out.push('not the expected build');
      else if (r.stage === 'identity-confirmed' && r.provenance === 'observed') out.push('the expected identity');
    }
  }
  out.push(provenanceWords(r.provenance).toLowerCase());
  return out;
}

/** A rollback in words: the instance's newest report and what is kept of the newer build. */
export function rollbackWords(a: AttemptView, builds: ReadonlyArray<Pick<BuildRecord, 'buildId' | 'label'>>): string | undefined {
  if (a.outcome !== 'rolled-back') return undefined;
  // by hand: the attempt's expected build is the one put back, and the build it replaced is not named in its receipts
  if (a.kind === 'rollback') return `Rolled back by hand to ${attemptTitle(a, builds).replace(/^rollback to /, '')}. The build it replaced keeps its contents and history; until ${a.instanceLabel} reports again, what runs there is not confirmed.`;
  // the return of an install: what answered after the rolled-back stage, if anything did
  const at = a.receipts.findIndex((r) => r.stage === 'rolled-back');
  const back = [...a.receipts.slice(at)].reverse().find((r) => r.observed);
  const to = back?.observed ? buildLabelOf(builds, back.observed.buildId, back.observed.legacy) : undefined;
  return `Rolled back: ${to ? `${a.instanceLabel} reported ${to} after the return` : `${a.instanceLabel} reported nothing after the return`}. ${buildLabelOf(builds, a.expectedBuildId)} keeps its contents and history; only what runs there changed.`;
}

// ---------------------------------------------------------------- planned against built

export interface ScopeRow {
  issueId: string; key: string; title?: string; status?: IssueStatus; projectId?: string;
  builds: Array<{ label: string; certainty: MembershipCertainty }>;
  /** The strongest certainty any build of the version holds it with. */
  certainty?: MembershipCertainty;
}
/**
 * A planned version's intended scope against what its builds actually hold: planned and built, planned but in no build of
 * the version, and built though not planned for it. A candidate or uncertain membership counts as built with its word
 * beside it; an excluded one does not count.
 */
export function compareScope(v: Pick<VersionView, 'planned' | 'built'>): { built: ScopeRow[]; plannedNotBuilt: ScopeRow[]; builtNotPlanned: ScopeRow[] } {
  const held = new Map<string, ScopeRow>();
  for (const b of v.built) {
    for (const m of b.membership) {
      if (m.certainty === 'excluded') continue;
      const row = held.get(m.issueId) ?? { issueId: m.issueId, key: m.issueKey || m.issueId, builds: [] };
      if (!row.builds.some((x) => x.label === b.label)) row.builds.push({ label: b.label, certainty: m.certainty });
      if (!row.certainty || RANK[m.certainty] > RANK[row.certainty]) row.certainty = m.certainty;
      held.set(m.issueId, row);
    }
  }
  const planned = new Set(v.planned.map((i) => i.id));
  const built: ScopeRow[] = [], plannedNotBuilt: ScopeRow[] = [];
  for (const i of v.planned) {
    const h = held.get(i.id);
    const base = { issueId: i.id, key: i.key, title: i.title, status: i.status, projectId: i.projectId };
    if (h) built.push({ ...base, builds: h.builds, ...(h.certainty ? { certainty: h.certainty } : {}) });
    else plannedNotBuilt.push({ ...base, builds: [] });
  }
  const builtNotPlanned = [...held.values()].filter((r) => !planned.has(r.issueId));
  const byKey = (a: ScopeRow, b: ScopeRow) => keyNumber(a.key) - keyNumber(b.key);
  return { built: built.sort(byKey), plannedNotBuilt: plannedNotBuilt.sort(byKey), builtNotPlanned: builtNotPlanned.sort(byKey) };
}

// ---------------------------------------------------------------- notes

/** The words on a Copy or Download action: the format and exactly which notes revision, Draft or Finalized. */
export function notesActionLabel(action: 'Copy' | 'Download', format: 'md' | 'txt', rev: Pick<NotesRevisionInfo, 'state' | 'revision'>): string {
  return `${action} ${format === 'md' ? 'Markdown' : 'plain text'} (${rev.state}, revision ${rev.revision})`;
}
/** A revision's line in the revision picker. */
export function revisionWords(r: NotesRevisionInfo): string {
  return `Revision ${r.revision} · ${r.state}${r.current ? ' · current' : ''}${r.savedAt ? ` · ${when(r.savedAt)}` : ''}${r.builds.length ? ` · ${r.builds.join(', ')}` : ''}`;
}

/** A short "known how" for a build: observed by the release controller, or recorded by a person. */
export function buildProvenance(b: Pick<BuildRecord, 'provenance' | 'recordedBy'>): string {
  return b.provenance === 'observed' ? 'Observed by the release controller' : `${provenanceWords(b.provenance)} by ${b.recordedBy.label}`;
}
/** A build's source in one line. */
export function sourceLine(b: Pick<BuildRecord, 'source'>): string {
  const s = b.source;
  if (!s.commit && !s.fingerprint) return 'No source identity recorded';
  return [s.commit ? `commit ${s.commit.slice(0, 10)}` : '', s.dirty === true ? 'with uncommitted changes' : s.dirty === false ? 'clean' : 'clean or dirty not recorded', s.fingerprint ? `fingerprint ${s.fingerprint.slice(0, 16)}` : ''].filter(Boolean).join(' · ');
}

/**
 * The last read of the release controller's records, in plain words (G1, 2026-11-20): when, what was taken in, what was
 * skipped and what matched no project. Read from the service's own status (GET /api/issues/release-records); the page
 * never supplies a fact.
 */
export function recordsPassWords(status: IngestStatus | undefined): { line: string; detail: string[] } {
  if (!status) return { line: 'Reading when the release records were last read…', detail: [] };
  if (status.running) return { line: 'Reading the release records now…', detail: [] };
  const p = status.lastPass;
  if (!p) return { line: 'The release records have not been read since this service started.', detail: [] };
  if (!p.recordsFound) return { line: `Last read ${when(p.endedAt)}: no files to import. Versions and builds you record here are listed separately.`, detail: [] };
  const kind = (name: string, k: IngestKindResult) => `${k.recorded} new ${name}${k.recorded === 1 ? '' : 's'}${k.already ? ` (${k.already} already recorded)` : ''}`;
  const skipped = p.builds.skipped + p.receipts.skipped + p.checks.skipped, refused = p.builds.refused + p.receipts.refused + p.checks.refused;
  const unassigned = p.builds.unassigned + p.receipts.unassigned;
  const detail = [
    skipped ? `${skipped} record${skipped === 1 ? ' was' : 's were'} skipped (unreadable or of a newer format).` : '',
    refused ? `${refused} ${refused === 1 ? 'was' : 'were'} refused: ${p.problems.slice(0, 2).join(' ')}` : '',
    unassigned ? `${unassigned} matched no registered project and wait${unassigned === 1 ? 's' : ''} in the controller's folder.` : '',
    p.builds.truncated || p.receipts.truncated || p.checks.truncated ? 'More records wait for the next read.' : '',
  ].filter(Boolean);
  return { line: `Last read ${when(p.endedAt)}: ${kind('build', p.builds)}, ${kind('receipt', p.receipts)}, ${kind('check', p.checks)}.`, detail };
}