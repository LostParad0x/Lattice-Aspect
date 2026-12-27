import type { PersonId, ScopeId } from '../../../shared/collab/ids.js';
import type { LogEvent } from '../../../shared/collab/protocol.js';
import type { RoomActor, TaskOwner } from '../../../shared/collab/room.js';
import type { ArtifactCommentView, ArtifactKind, ArtifactSummary, ArtifactVersionView, ArtifactView, Availability } from '../../../shared/collab/artifacts.js';
import {
  VERIFICATION_LABEL, sharedVerification,
  type AttemptView, type EvidenceKind, type EvidenceView, type IssueLinkRef, type SharedChange, type SharedIssueSummary, type SharedIssueView, type VerificationPolicy,
} from '../../../shared/collab/issues.js';
import { sameSource, type IssuePriority, type IssueStatus, type IssueType, type SourceIdentity } from '../../../shared/issues.js';
import type { WorkRow, WorkRows } from '../store/work-rows.js';

/**
 * One device's copy of a shared project's artifacts, shared issues and evidence (package 3C), on the project's own
 * database (store/work-rows.ts). It applies events already projected for this device's person (by the core on the host,
 * by the host for a replica), so it holds only what that person may see, and it drops a scope's rows the moment the
 * person no longer holds it. Applying is idempotent: a record is made once, and a change to a record not held is ignored.
 *
 * Order is the order events were applied (the log's sequence); clocks in events are shown, never used to order.
 */

type Actor = RoomActor;
interface StoredVersion { versionId: string; base: string | null; hash: string; length: number; mediaType: string; note: string; author: Actor; accepted: boolean; acceptedBy: PersonId | null; at: number }
interface ArtifactRecord {
  artifactId: string; scopeId: ScopeId; path: string; name: string; kind: ArtifactKind; headId: string; versions: StoredVersion[];
  reservation: { personId: PersonId; deviceId: string; until: number } | null; comments: number; createdBy: Actor; at: number; revision: number;
}
interface StoredAttempt extends Omit<AttemptView, 'state'> { state: AttemptView['state'] }
interface StoredVerification { attemptId: string; kind: 'check' | 'acceptance'; result: 'passed' | 'failed'; source: SourceIdentity | null; evidenceIds: string[]; by: PersonId; note: string; seq: number }
interface IssueRecord {
  issueId: string; scopeId: ScopeId; title: string; description: string; type: IssueType; priority: IssuePriority; status: IssueStatus;
  resolution: 'resolved' | 'duplicate' | null; duplicateOf: string | null; criteria: string[]; owners: TaskOwner[]; dependsOn: string[]; links: IssueLinkRef[];
  policy: VerificationPolicy; attempts: StoredAttempt[]; currentAttemptId: string | null; verifications: StoredVerification[];
  history: Array<{ from: IssueStatus; to: IssueStatus; by: Actor; reason: string }>; createdBy: Actor; at: number; revision: number;
}
type EvidenceRecord = Omit<EvidenceView, 'order' | 'current'>;

export type WorkOutput =
  | { kind: 'change'; change: 'artifact' | 'comment' | 'issue' | 'evidence' | 'history'; id: string | null }
  /** A version this device now knows of, for the engine to check its bytes (reference, fetch or upload). */
  | { kind: 'version'; artifactId: string; versionId: string };

/** An event as applying reads it: the host's own, or as a replica received it (no sequence or chain cross the wire). */
export type WorkEvent = Pick<LogEvent, 'type' | 'target' | 'actor' | 'scopeId' | 'issuedAt' | 'revision'> & { payload?: unknown };

const actorOf = (e: WorkEvent): Actor => ({ personId: e.actor.personId, deviceId: e.actor.deviceId, agent: e.actor.agent ? { ...e.actor.agent } : null });
const HISTORY_KEPT = 64;

export class WorkModel {
  readonly rows: WorkRows;
  readonly personId: PersonId;
  /** Malformed payloads skipped (a replica trusts its host for content, never for its own resources). */
  skipped = 0;

  constructor(rows: WorkRows, personId: PersonId) {
    this.rows = rows;
    this.personId = personId;
  }

  // ---------------------------------------------------------------- applying

  apply(event: WorkEvent): WorkOutput[] {
    try { return this.applyOne(event); } catch { this.skipped += 1; return []; }
  }

  private read<T>(kind: WorkRow['kind'], id: string): T | null {
    const row = this.rows.get(kind, id);
    return row ? JSON.parse(row.body) as T : null;
  }

  private insert(kind: WorkRow['kind'], id: string, scope: string, parent: string, tag: string | null, body: unknown): boolean {
    return this.rows.insertNew({ kind, id, scope, parent, pos: this.rows.nextPos(), tag, body: JSON.stringify(body) });
  }

  private applyOne(e: WorkEvent): WorkOutput[] {
    const p = e.payload as Record<string, any>;
    const id = e.target.id;
    switch (e.type) {
      case 'artifact.create': {
        const v: StoredVersion = { versionId: id, base: null, hash: p.content.hash, length: p.content.length, mediaType: p.content.mediaType, note: p.note, author: actorOf(e), accepted: true, acceptedBy: e.actor.personId, at: e.issuedAt };
        const rec: ArtifactRecord = { artifactId: id, scopeId: e.scopeId, path: p.path, name: p.name, kind: p.kind, headId: id, versions: [v], reservation: null, comments: 0, createdBy: actorOf(e), at: e.issuedAt, revision: e.revision };
        if (typeof rec.path !== 'string' || typeof rec.name !== 'string' || typeof v.hash !== 'string') { this.skipped += 1; return []; }
        if (!this.insert('artifact', id, e.scopeId, '', null, rec)) return [];
        return [{ kind: 'change', change: 'artifact', id }, { kind: 'version', artifactId: id, versionId: id }];
      }
      case 'artifact.propose': case 'artifact.accept': case 'artifact.reserve': case 'artifact.release': {
        const rec = this.read<ArtifactRecord>('artifact', id);
        if (!rec || e.revision <= rec.revision) return [];
        const out: WorkOutput[] = [{ kind: 'change', change: 'artifact', id }];
        if (e.type === 'artifact.propose') {
          if (rec.versions.some((v) => v.versionId === p.versionId)) return [];
          rec.versions.push({ versionId: p.versionId, base: p.base, hash: p.content.hash, length: p.content.length, mediaType: p.content.mediaType, note: p.note, author: actorOf(e), accepted: !!p.accepted, acceptedBy: p.accepted ? e.actor.personId : null, at: e.issuedAt });
          if (p.accepted) rec.headId = p.versionId;
          out.push({ kind: 'version', artifactId: id, versionId: p.versionId });
        } else if (e.type === 'artifact.accept') {
          const v = rec.versions.find((x) => x.versionId === p.versionId);
          if (v) { v.accepted = true; v.acceptedBy = e.actor.personId; rec.headId = v.versionId; }
        } else if (e.type === 'artifact.reserve') {
          rec.reservation = { personId: e.actor.personId, deviceId: e.actor.deviceId, until: p.until };
        } else rec.reservation = null;
        rec.revision = e.revision;
        this.rows.update('artifact', id, { body: JSON.stringify(rec) });
        return out;
      }
      case 'artifact.comment': {
        const rec = this.read<ArtifactRecord>('artifact', p.artifactId);
        const view: ArtifactCommentView = { commentId: id, artifactId: p.artifactId, versionId: p.versionId, body: p.body, author: actorOf(e), at: e.issuedAt };
        if (!this.insert('comment', id, e.scopeId, p.artifactId, null, view)) return [];
        if (rec) { rec.comments += 1; this.rows.update('artifact', rec.artifactId, { body: JSON.stringify(rec) }); }
        return [{ kind: 'change', change: 'comment', id: p.artifactId }];
      }
      case 'issue.create': {
        const rec: IssueRecord = {
          issueId: id, scopeId: e.scopeId, title: p.title, description: p.description, type: p.type, priority: p.priority, status: p.status, resolution: null, duplicateOf: null,
          criteria: [...p.criteria], owners: p.owners, dependsOn: [...p.dependsOn], links: p.links, policy: p.policy, attempts: [], currentAttemptId: null, verifications: [], history: [],
          createdBy: actorOf(e), at: e.issuedAt, revision: e.revision,
        };
        if (typeof rec.title !== 'string') { this.skipped += 1; return []; }
        if (!this.insert('issue', id, e.scopeId, '', rec.status, rec)) return [];
        return [{ kind: 'change', change: 'issue', id }];
      }
      case 'issue.update': case 'issue.transition': case 'issue.attempt': case 'issue.fix': case 'issue.verify': {
        const rec = this.read<IssueRecord>('issue', id);
        if (!rec || e.revision <= rec.revision) return [];
        this.applyIssue(rec, e, p);
        rec.revision = e.revision;
        this.rows.update('issue', id, { body: JSON.stringify(rec), tag: rec.status });
        return [{ kind: 'change', change: 'issue', id }];
      }
      case 'evidence.record': {
        const view: EvidenceRecord = {
          evidenceId: id, kind: p.kind as EvidenceKind, scopeId: e.scopeId, issueId: p.issueId, attemptId: p.attemptId, actor: actorOf(e), executionDevice: p.executionDevice,
          source: p.source, document: p.document, check: p.check, environment: { ...p.environment }, outputs: p.outputs, build: p.build, instance: p.instance,
          receiptKey: p.receiptKey, causedBy: p.causedBy, summary: p.summary, reportedAt: p.reportedAt,
        };
        if (typeof view.executionDevice !== 'string') { this.skipped += 1; return []; }
        const tag = p.receiptKey ? `${p.executionDevice}:${p.receiptKey}` : null;
        if (!this.insert('evidence', id, e.scopeId, p.issueId ?? '', tag, view)) return [];
        return [{ kind: 'change', change: 'evidence', id }, ...(p.issueId ? [{ kind: 'change' as const, change: 'issue' as const, id: p.issueId as string }] : [])];
      }
      default: return [];
    }
  }

  private applyIssue(rec: IssueRecord, e: WorkEvent, p: Record<string, any>): void {
    const current = () => rec.attempts.find((a) => a.attemptId === rec.currentAttemptId) ?? null;
    switch (e.type) {
      case 'issue.update': {
        const s = p.set as Partial<IssueRecord>;
        for (const k of ['title', 'description', 'type', 'priority', 'criteria', 'owners', 'dependsOn', 'links', 'policy'] as const) if (s[k] !== undefined) (rec as any)[k] = s[k];
        break;
      }
      case 'issue.transition': {
        rec.history.push({ from: rec.status, to: p.to, by: actorOf(e), reason: p.reason });
        if (rec.history.length > HISTORY_KEPT) rec.history.splice(0, rec.history.length - HISTORY_KEPT);
        const reopened = (rec.status === 'closed' || rec.status === 'cancelled') && p.to !== 'closed' && p.to !== 'cancelled';
        if (reopened) { const cur = current(); if (cur?.state === 'reported') cur.state = 'failed'; }
        rec.status = p.to;
        rec.resolution = p.to === 'closed' ? p.resolution : null;
        rec.duplicateOf = p.to === 'closed' ? p.duplicateOf : null;
        break;
      }
      case 'issue.attempt': {
        for (const a of rec.attempts) if (a.state === 'open' || a.state === 'reported') a.state = 'superseded';
        rec.attempts.push({ attemptId: p.attemptId, number: p.number, taskId: p.taskId, executor: actorOf(e), state: 'open', reason: p.reason, changes: [], source: null, sourceHistory: [], summary: '', reportedBy: null });
        rec.currentAttemptId = p.attemptId;
        rec.status = 'in-progress';
        break;
      }
      case 'issue.fix': {
        const a = rec.attempts.find((x) => x.attemptId === p.attemptId);
        if (!a) break;
        if (a.source && !sameSource(a.source, p.source)) a.sourceHistory.push(a.source);
        a.state = 'reported';
        a.changes = p.changes as SharedChange[];
        a.source = p.source;
        a.summary = p.summary;
        a.reportedBy = actorOf(e);
        rec.status = 'testing';
        break;
      }
      case 'issue.verify': {
        rec.verifications.push({ attemptId: p.attemptId, kind: p.kind, result: p.result, source: p.source, evidenceIds: [...p.evidenceIds], by: e.actor.personId, note: p.note, seq: e.revision });
        break;
      }
    }
  }

  /** Drops the rows of every scope this person no longer holds; how many went. */
  reconcileScopes(held: ReadonlySet<string>): number {
    return this.rows.deleteOutside(held);
  }

  // ---------------------------------------------------------------- reading

  artifactRecord(id: string): ArtifactRecord | null { return this.read<ArtifactRecord>('artifact', id); }

  versionOf(artifactId: string, versionId: string): { artifact: ArtifactRecord; version: StoredVersion } | null {
    const artifact = this.artifactRecord(artifactId);
    const version = artifact?.versions.find((v) => v.versionId === versionId);
    return artifact && version ? { artifact, version } : null;
  }

  artifactView(rec: ArtifactRecord, availability: (rec: ArtifactRecord, v: StoredVersion) => Availability): ArtifactView {
    const versions: ArtifactVersionView[] = rec.versions.map((v) => ({
      versionId: v.versionId, base: v.base, hash: v.hash, length: v.length, mediaType: v.mediaType, note: v.note, author: v.author,
      state: v.versionId === rec.headId ? 'head' : v.accepted ? 'accepted' : 'proposal', acceptedBy: v.acceptedBy, availability: availability(rec, v), at: v.at,
    }));
    return {
      artifactId: rec.artifactId, scopeId: rec.scopeId, path: rec.path, name: rec.name, kind: rec.kind, onDemand: rec.kind === 'generated', headId: rec.headId, versions,
      proposals: versions.filter((v) => v.state === 'proposal').length,
      reservation: rec.reservation ? { ...rec.reservation, mine: rec.reservation.personId === this.personId } : null,
      comments: rec.comments, createdBy: rec.createdBy, at: rec.at, revision: rec.revision,
    };
  }

  artifactSummary(view: ArtifactView): ArtifactSummary {
    const { versions, ...rest } = view;
    return { ...rest, head: versions.find((v) => v.versionId === view.headId)! };
  }

  artifactsPage(after: number, limit: number): { items: ArtifactRecord[]; next: number | null; total: number } {
    const rows = this.rows.page('artifact', after, limit + 1);
    return { items: rows.slice(0, limit).map((r) => JSON.parse(r.body) as ArtifactRecord), next: rows.length > limit ? rows[limit - 1]!.pos : null, total: this.rows.count('artifact') };
  }

  allArtifacts(): ArtifactRecord[] { return this.rows.all('artifact').map((r) => JSON.parse(r.body) as ArtifactRecord); }

  commentsPage(artifactId: string, after: number, limit: number): { items: ArtifactCommentView[]; next: number | null } {
    const rows = this.rows.page('comment', after, limit + 1, { parent: artifactId });
    return { items: rows.slice(0, limit).map((r) => JSON.parse(r.body) as ArtifactCommentView), next: rows.length > limit ? rows[limit - 1]!.pos : null };
  }

  issueRecord(id: string): IssueRecord | null { return this.read<IssueRecord>('issue', id); }

  issueView(rec: IssueRecord, local: { projectId: string; issueId: string } | null): SharedIssueView {
    const cur = rec.attempts.find((a) => a.attemptId === rec.currentAttemptId) ?? null;
    const facts = rec.verifications.map((v) => ({ attemptId: v.attemptId, kind: v.kind, result: v.result, source: v.source, seq: v.seq }));
    const v = sharedVerification(cur ? { id: cur.attemptId, state: cur.state, source: cur.source } : null, facts);
    const applies = (x: StoredVerification) => !!cur && x.attemptId === cur.attemptId && (cur.source ? !!x.source && sameSource(x.source, cur.source) : !x.source);
    return {
      issueId: rec.issueId, scopeId: rec.scopeId, title: rec.title, description: rec.description, type: rec.type, priority: rec.priority, status: rec.status,
      resolution: rec.resolution, duplicateOf: rec.duplicateOf, criteria: rec.criteria, owners: rec.owners, dependsOn: rec.dependsOn, links: rec.links, policy: rec.policy,
      attempts: rec.attempts, currentAttemptId: rec.currentAttemptId,
      verifications: rec.verifications.map(({ seq: _s, ...x }) => ({ ...x, applies: applies({ ...x, seq: _s }) })),
      verification: { state: v.state, kind: v.kind, label: VERIFICATION_LABEL[v.state] },
      history: rec.history, evidence: this.rows.count('evidence', { parent: rec.issueId }), createdBy: rec.createdBy, at: rec.at, revision: rec.revision, local,
    };
  }

  issueSummary(view: SharedIssueView): SharedIssueSummary {
    const { description: _d, attempts: _a, verifications: _v, history: _h, ...rest } = view;
    return rest;
  }

  issuesPage(after: number, limit: number, status?: IssueStatus): { items: IssueRecord[]; next: number | null; total: number } {
    const filter = status ? { tag: status } : {};
    const rows = this.rows.page('issue', after, limit + 1, filter);
    return { items: rows.slice(0, limit).map((r) => JSON.parse(r.body) as IssueRecord), next: rows.length > limit ? rows[limit - 1]!.pos : null, total: this.rows.count('issue', filter) };
  }

  evidenceView(row: WorkRow): EvidenceView {
    const rec = JSON.parse(row.body) as EvidenceRecord;
    let current: boolean | null = null;
    if (rec.issueId && rec.kind === 'tested-revision' && rec.source) {
      const issue = this.issueRecord(rec.issueId);
      const cur = issue?.attempts.find((a) => a.attemptId === issue.currentAttemptId);
      current = !!cur?.source && sameSource(rec.source, cur.source);
    }
    return { ...rec, order: row.pos, current };
  }

  evidenceRow(id: string): WorkRow | null { return this.rows.get('evidence', id); }

  evidencePage(after: number, limit: number, issueId?: string): { items: EvidenceView[]; next: number | null; total: number } {
    const filter = issueId ? { parent: issueId } : {};
    const rows = this.rows.page('evidence', after, limit + 1, filter);
    return { items: rows.slice(0, limit).map((r) => this.evidenceView(r)), next: rows.length > limit ? rows[limit - 1]!.pos : null, total: this.rows.count('evidence', filter) };
  }

  /** The evidence a receipt key already made on an execution device, if this device holds it. */
  evidenceByReceipt(executionDevice: string, receiptKey: string): string | null {
    const rows = this.rows.page('evidence', 0, 1, { tag: `${executionDevice}:${receiptKey}` });
    return rows[0]?.id ?? null;
  }
}

export type { ArtifactRecord, StoredVersion, IssueRecord };
