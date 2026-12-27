import type { PersonId } from '../../../shared/collab/ids.js';
import type { LogEvent } from '../../../shared/collab/protocol.js';
import {
  DEFAULT_SOURCE_SETTINGS, SOURCE_LIMITS,
  sourceCommentPayload, sourceInitPayload, sourceIntegratePayload, sourceProposePayload, sourceRejectPayload, sourceResolvePayload, sourceReviewPayload,
  sourceRevisePayload, sourceSettingsPayload, sourceWithdrawPayload,
  type CommitMeta, type ProposalStatus, type ReviewVerdict, type SourceActor, type SourceFile, type SourceSettings,
} from '../../../shared/collab/source.js';
import type { SourceRows } from '../store/source-rows.js';

/**
 * Source proposals as this device holds them (package 4D), applied from projected events into the project's own rows
 * (store/source-rows.ts): the host applies its log, a member its copy. Applying is idempotent per event sequence (a
 * replayed or duplicated event changes nothing twice), and every payload is checked against its shape before it is applied:
 * a member trusts its host for the log's content, never for its own rows' bounds.
 */

export interface RevisionMeta { rev: number; base: { commit: string; tree: string }; tree: string; patch: { hash: string; length: number }; files: number; by: SourceActor; at: number; key: string }
export interface ReviewRow { rev: number; verdict: ReviewVerdict; body: string; by: PersonId; at: number; key: string }
export interface ThreadRow { threadId: string; rev: number; anchor: { path: string; line: number; side: 'old' | 'new' }; body: string; by: SourceActor; at: number; resolved: boolean; replies: Array<{ replyId: string; body: string; by: SourceActor; at: number }> }
export interface ProposalRow {
  proposalId: string; title: string; body: string; status: ProposalStatus; author: SourceActor; rev: number;
  links: { task: string | null; issue: string | null }; evidence: string[]; document: { docId: string; checkpointId: string } | null;
  createdAt: number; updatedAt: number; seq: number;
  revisions: RevisionMeta[]; reviews: ReviewRow[]; threads: ThreadRow[];
  integrated: { commit: string; seq: number; by: PersonId } | null; rejected: { reason: string; by: PersonId } | null;
}
export interface HistoryEntry { commit: string; tree: string; seq: number; key: string; parent: string | null; proposalId: string | null; rev: number | null; patch: { hash: string; length: number } | null; meta: CommitMeta | null }
export interface AcceptedRow { commit: string; tree: string; seq: number; proposalId: string | null; history: HistoryEntry[] }

/** An event as this device has it: a member's copy carries no log sequence, so order here is this device's own count. */
export type ModelEvent = Pick<LogEvent, 'type' | 'target' | 'actor' | 'issuedAt' | 'commandKey'> & { payload?: unknown };

export type SourceChange = { change: 'proposal' | 'accepted' | 'settings'; id: string | null };

const actorOf = (e: ModelEvent): SourceActor => ({ personId: e.actor.personId, deviceId: e.actor.deviceId, agent: e.actor.agent ? { ...e.actor.agent } : null });
export const proposalRowId = (id: string) => `p:${id}`;
export const filesRowId = (id: string, rev: number) => `f:${id}#${rev}`;

export class SourceModel {
  readonly rows: SourceRows;
  /** Payloads skipped as malformed, for the tests and the diagnostic. */
  skipped = 0;

  constructor(rows: SourceRows) { this.rows = rows; }

  proposal(id: string): ProposalRow | null { return this.rows.get<ProposalRow>(proposalRowId(id)); }
  files(id: string, rev: number): SourceFile[] { return this.rows.get<SourceFile[]>(filesRowId(id, rev)) ?? []; }
  accepted(): AcceptedRow | null { const s = this.rows.state('accepted'); return s ? JSON.parse(s) as AcceptedRow : null; }
  settings(): SourceSettings { const s = this.rows.state('settings'); return s ? JSON.parse(s) as SourceSettings : { ...DEFAULT_SOURCE_SETTINGS }; }

  list(afterPos: number, limit: number): Array<{ pos: number; row: ProposalRow }> {
    return this.rows.list<ProposalRow>('p:', afterPos, limit).map((r) => ({ pos: r.pos, row: r.value }));
  }

  /** Applies one projected event of a source type. Call inside the rows' transaction. */
  apply(event: ModelEvent): SourceChange[] {
    try { return this.applyInner(event); } catch { this.skipped += 1; return []; }
  }

  private applyInner(e: ModelEvent): SourceChange[] {
    const at = e.issuedAt, key = e.commandKey ?? '';
    if (!key) return this.skip();
    // this device's own order (a member's copy carries no log sequence); display only, never used to decide anything
    const seq = Number(this.rows.state('n') ?? '0') + 1;
    this.rows.setState('n', String(seq));
    switch (e.type) {
      case 'source.settings.set': {
        const p = sourceSettingsPayload.safeParse(e.payload);
        if (!p.success) return this.skip();
        this.rows.setState('settings', JSON.stringify(p.data));
        return [{ change: 'settings', id: null }];
      }
      case 'source.init': {
        const p = sourceInitPayload.safeParse(e.payload);
        if (!p.success || this.accepted()) return this.skip();
        const row: AcceptedRow = { commit: p.data.commit, tree: p.data.tree, seq, proposalId: null, history: [{ commit: p.data.commit, tree: p.data.tree, seq, key, parent: null, proposalId: null, rev: null, patch: null, meta: null }] };
        this.rows.setState('accepted', JSON.stringify(row));
        return [{ change: 'accepted', id: null }];
      }
      case 'source.propose': {
        const p = sourceProposePayload.safeParse(e.payload);
        const id = e.target.id;
        if (!p.success || this.proposal(id)) return this.skip();
        const d = p.data, by = actorOf(e);
        const row: ProposalRow = {
          proposalId: id, title: d.title, body: d.body, status: 'open', author: by, rev: 1, links: d.links, evidence: d.evidence, document: d.document,
          createdAt: at, updatedAt: at, seq, reviews: [], threads: [], integrated: null, rejected: null,
          revisions: [{ rev: 1, base: d.base, tree: d.tree, patch: d.patch, files: d.files.length, by, at, key }],
        };
        this.rows.put(proposalRowId(id), row);
        this.rows.put(filesRowId(id, 1), d.files);
        return [{ change: 'proposal', id }];
      }
      case 'source.revise': {
        const p = sourceRevisePayload.safeParse(stripExtra(e.payload, ['invalidated']));
        if (!p.success) return this.skip();
        const row = this.proposal(p.data.proposalId);
        if (!row || row.revisions.some((r) => r.key === key) || row.revisions.length >= SOURCE_LIMITS.revisions) return this.skip();
        const d = p.data, rev = row.rev + 1, by = actorOf(e);
        row.rev = rev;
        row.revisions.push({ rev, base: d.base, tree: d.tree, patch: d.patch, files: d.files.length, by, at, key });
        if (d.title !== undefined) row.title = d.title;
        if (d.body !== undefined) row.body = d.body;
        if (d.evidence !== undefined) row.evidence = d.evidence;
        row.updatedAt = at;
        this.rows.put(proposalRowId(row.proposalId), row);
        this.rows.put(filesRowId(row.proposalId, rev), d.files);
        return [{ change: 'proposal', id: row.proposalId }];
      }
      case 'source.withdraw':
      case 'source.reject': {
        const p = (e.type === 'source.withdraw' ? sourceWithdrawPayload : sourceRejectPayload).safeParse(e.payload);
        if (!p.success) return this.skip();
        const row = this.proposal(p.data.proposalId);
        if (!row || row.status !== 'open') return this.skip();
        row.status = e.type === 'source.withdraw' ? 'withdrawn' : 'rejected';
        if (e.type === 'source.reject') row.rejected = { reason: (p.data as unknown as { reason: string }).reason, by: e.actor.personId };
        row.updatedAt = at;
        this.rows.put(proposalRowId(row.proposalId), row);
        return [{ change: 'proposal', id: row.proposalId }];
      }
      case 'source.review': {
        const p = sourceReviewPayload.safeParse(e.payload);
        if (!p.success) return this.skip();
        const row = this.proposal(p.data.proposalId);
        if (!row || row.reviews.some((r) => r.key === key)) return this.skip();
        row.reviews.push({ rev: p.data.rev, verdict: p.data.verdict, body: p.data.body, by: e.actor.personId, at, key });
        if (row.reviews.length > SOURCE_LIMITS.reviews) row.reviews.splice(0, row.reviews.length - SOURCE_LIMITS.reviews);
        row.updatedAt = at;
        this.rows.put(proposalRowId(row.proposalId), row);
        return [{ change: 'proposal', id: row.proposalId }];
      }
      case 'source.comment': {
        const p = sourceCommentPayload.safeParse(e.payload);
        if (!p.success) return this.skip();
        const row = this.proposal(p.data.proposalId);
        if (!row) return this.skip();
        const by = actorOf(e);
        if (p.data.kind === 'thread') {
          if (row.threads.some((t) => t.threadId === p.data.threadId) || row.threads.length >= SOURCE_LIMITS.threads) return this.skip();
          row.threads.push({ threadId: p.data.threadId, rev: p.data.rev, anchor: p.data.anchor, body: p.data.body, by, at, resolved: false, replies: [] });
        } else {
          const d = p.data;
          const t = row.threads.find((x) => x.threadId === d.threadId);
          if (!t || t.replies.some((r) => r.replyId === d.replyId) || t.replies.length >= SOURCE_LIMITS.repliesPerThread) return this.skip();
          t.replies.push({ replyId: d.replyId, body: d.body, by, at });
        }
        row.updatedAt = at;
        this.rows.put(proposalRowId(row.proposalId), row);
        return [{ change: 'proposal', id: row.proposalId }];
      }
      case 'source.comment.resolve': {
        const p = sourceResolvePayload.safeParse(e.payload);
        if (!p.success) return this.skip();
        const row = this.proposal(p.data.proposalId);
        const t = row?.threads.find((x) => x.threadId === p.data.threadId);
        if (!row || !t) return this.skip();
        t.resolved = p.data.resolved;
        this.rows.put(proposalRowId(row.proposalId), row);
        return [{ change: 'proposal', id: row.proposalId }];
      }
      case 'source.integrate': {
        const p = sourceIntegratePayload.safeParse(e.payload);
        const acc = this.accepted();
        if (!p.success || !acc || acc.history.some((h) => h.key === key)) return this.skip();
        const d = p.data, row = this.proposal(d.proposalId);
        const revision = row?.revisions.find((r) => r.rev === d.rev) ?? null;
        acc.history.push({ commit: d.to, tree: d.tree, seq, key, parent: d.from, proposalId: d.proposalId, rev: d.rev, patch: revision ? revision.patch : null, meta: d.meta });
        if (acc.history.length > SOURCE_LIMITS.history) acc.history.splice(0, acc.history.length - SOURCE_LIMITS.history);
        Object.assign(acc, { commit: d.to, tree: d.tree, seq, proposalId: d.proposalId });
        this.rows.setState('accepted', JSON.stringify(acc));
        const out: SourceChange[] = [{ change: 'accepted', id: null }];
        if (row) {
          row.status = 'integrated';
          row.integrated = { commit: d.to, seq, by: e.actor.personId };
          row.updatedAt = at;
          this.rows.put(proposalRowId(row.proposalId), row);
          out.push({ change: 'proposal', id: row.proposalId });
        }
        return out;
      }
      default:
        return [];
    }
  }

  private skip(): SourceChange[] { this.skipped += 1; return []; }
}

/** A payload with fields the host adds beside the sender's (a revise's `invalidated`) taken off before the strict check. */
function stripExtra(payload: unknown, keys: string[]): unknown {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return payload;
  const copy: Record<string, unknown> = { ...(payload as Record<string, unknown>) };
  for (const k of keys) delete copy[k];
  return copy;
}

/** The people who approved, and who asked for changes on, the current revision (each person's newest review on it counts). */
export function reviewState(row: ProposalRow): { approvedBy: PersonId[]; changesBy: PersonId[] } {
  const last = new Map<PersonId, ReviewVerdict>();
  for (const r of row.reviews) if (r.rev === row.rev) last.set(r.by, r.verdict);
  const approvedBy: PersonId[] = [], changesBy: PersonId[] = [];
  for (const [p, v] of last) {
    if (v === 'approve' && p !== row.author.personId) approvedBy.push(p);
    else if (v === 'changes') changesBy.push(p);
  }
  return { approvedBy, changesBy };
}
