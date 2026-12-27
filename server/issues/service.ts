import fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { coded } from '../lib/http.js';
import { newId } from '../lib/ids.js';
import { safeAttachmentName } from '../attachments/store.js';
import type { AttachmentRecord } from '../../shared/attachments.js';
import { TEAM_LIMITS } from '../../shared/teams.js';
import {
  EVIDENCE_LIMITS, ISSUE_LIMITS, ISSUE_STATUS_LABEL, ISSUES_SCHEMA_VERSION, NOT_STARTED_STATUSES, OPEN_STATUSES, PRIORITY_RANK, addTally, emptyTally,
  type IssueCounts, type IssueProjectCounts, type IssueTally,
  buildFactSchema, currentAttempt, defaultPrefix, deriveAvailability, deriveInstances, deriveVerification, effectiveMembership,
  factProvenanceOf, isOpenStatus, issueKey, issueLabels, observationFactSchema, observedCheckFactSchema, parseIssueKey, receiptFactSchema,
  sameSource, taskBrief, verificationClassOf, verifiedStrongly,
  type ActivityEvent, type BuildFact, type BuildRecord, type ChangeRef, type EvidenceRecord, type FixReportInput, type InstallReceipt, type Issue,
  type IssueActor, type IssueChangeEvent, type IssueCreateInput, type IssueDetail, type IssueLink, type IssueLinkInput, type IssueListItem, type IssueOrigin,
  type IssueListPage, type IssueProjectMeta, type IssueProjectSummary, type IssueQuery, type IssueStatus, type IssueTaskView,
  type IssueTransitionInput, type IssueUpdateInput, type ObservationFact, type ObservedCheck, type ObservedCheckFact, type PlannedVersion,
  type ReceiptFact, type ReleaseRecord, type ResolutionAttempt, type RuntimeObservation, type RuntimeView, type SourceIdentity,
  type VerificationInput, type VerificationRecord, type VersionView, type WorkPreview, type WorkPreviewInput, RECORDS_PAGE, type RecordsPage,
} from '../../shared/issues.js';
import type { z } from 'zod/v3';
import type { changeInputSchema, evidenceAttachmentSchema, evidenceTextSchema, manualBuildSchema, manualObservationSchema, manualReceiptSchema, membershipCorrectionSchema, releaseCreateSchema, releaseEventSchema, releaseUpdateSchema, versionCreateSchema, versionUpdateSchema, workCreateSchema } from '../../shared/issues.js';
import { IssuesStore, type IndexEntry, type OutboxEntry } from './store.js';
import { EvidenceStore } from './evidence.js';
import { computeMembership } from './membership.js';
import { isCollector } from './collector.js';
import type { IssueTaskSummary, IssueTeamsPort } from './teams-port.js';

/**
 * The one authoritative domain service of Issues and Releases (2026-11-19; BUILD-RECORD rule 2, docs/issues/notes/A1.md).
 * Every surface writes through it: the page and the remote door (routes.ts), and, in later packages, agents, the MCP
 * gateway, voice, imports and the release-record reader. It decides every rule: lifecycle (section 3), provenance from
 * the actor (section 4), task links and the Work on this outbox (section 5), and build membership, releases, receipts and
 * observations (section 6). A record operation never builds, restarts, installs, publishes, sends or starts anything.
 *
 * Writes are synchronous and whole-file atomic, so the service's single thread orders them: an issue number is read and
 * raised in one synchronous step (the store lock is the event loop plus the data folder's own lock, lib/data-lock.ts,
 * which keeps a second service off the same folder). The only awaits are evidence uploads, which run under a per-issue
 * queue (locked) and touch the issue record only after the bytes are in.
 */

export interface IssueServiceDeps {
  dataDir: string;
  attachmentsRoot: string;
  projects: () => ReadonlyArray<{ id: string; name: string; archived?: boolean }>;
  teams?: IssueTeamsPort;
  attachments?: { get(kind: string, id: string, fileId: string): AttachmentRecord; pathOf(kind: 'managed' | 'room', id: string, record: Pick<AttachmentRecord, 'file'>): string };
  now?: () => number;
  /** Tests only: called between the steps of a cross-store write, to stand for a crash there. */
  faults?: { beforeTaskCreated?: (entry: OutboxEntry) => void; afterTaskCreated?: (entry: OutboxEntry) => void; afterEvidenceBlob?: () => void };
}

/**
 * The generic adapter boundary (assignment section 6, "Other registered projects"): what a provider adapter for a
 * project's own build or deployment system would implement. None ships in this delivery; a project records its facts
 * manually (recordBuild, recordReceipt, recordObservation), labelled by provenance. An adapter that is added later turns
 * its provider's records into these facts and hands them to the restricted ingestion methods with a collector minted for
 * it, and only after it has been implemented and validated against that provider.
 */
export interface ReleaseFactAdapter {
  id: string; label: string;
  /** Builds the provider produced since a cursor, as facts (the adapter's own cursor; read-only at the provider). */
  builds(since?: string): Promise<{ facts: BuildFact[]; cursor?: string }>;
  /** Deployment stages per environment, as receipts. */
  receipts(since?: string): Promise<{ facts: ReceiptFact[]; cursor?: string }>;
  /** What each environment reports running, as observations. */
  observations(): Promise<ObservationFact[]>;
}

type ManualBuild = z.infer<typeof manualBuildSchema>;
type Keyed<T> = T & { replayed: boolean };
const RESERVED_PROJECT_IDS = new Set(['projects', 'by-key']);
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const nowIso = (deps: IssueServiceDeps) => new Date(deps.now?.() ?? Date.now()).toISOString();
/** One page of a newest-first list: an offset cursor and a bounded limit (RECORDS_PAGE). */
function paged<T>(all: readonly T[], q: { cursor?: string; limit?: number }, kind: keyof typeof RECORDS_PAGE): { builds: T[]; page: RecordsPage } {
  const bound = RECORDS_PAGE[kind], limit = Math.min(Math.max(1, Math.floor(q.limit ?? bound.default)), bound.max);
  const offset = q.cursor && /^\d{1,7}$/.test(q.cursor) ? Number(q.cursor) : 0;
  return { builds: all.slice(offset, offset + limit), page: { total: all.length, ...(offset + limit < all.length ? { nextCursor: String(offset + limit) } : {}) } };
}
const canonical = (value: unknown): string => JSON.stringify(value, (_k, v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b))) : v));

export class IssueService {
  readonly store: IssuesStore;
  readonly evidence: EvidenceStore;
  private readonly listeners = new Set<(e: IssueChangeEvent) => void>();
  private readonly recent: IssueChangeEvent[] = [];
  private seq = 0;
  private readonly queues = new Map<string, Promise<unknown>>();
  /** The count cards' figures per project (2026-11-20), dropped by emit() when that project's issues change. */
  private readonly tallies = new Map<string, IssueTally>();

  constructor(private readonly deps: IssueServiceDeps) {
    this.store = new IssuesStore(deps.dataDir);
    if (this.store.tooNew) throw coded(`${this.store.tooNew} This build cannot read it; it was left as it is.`, 'UNAVAILABLE');
    this.evidence = new EvidenceStore({ dataDir: deps.dataDir, attachmentsRoot: deps.attachmentsRoot });
  }

  private now() { return nowIso(this.deps); }

  // ================================================================ change events and activity

  /** Bounded in-process change events (no content): the page's stream subscribes; the gateway and notifications can later. */
  onChange(listener: (e: IssueChangeEvent) => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  /** The events after a sequence number still held (at most ISSUE_LIMITS.changeEvents), and whether some were missed. */
  changesSince(seq: number): { events: IssueChangeEvent[]; gap: boolean } {
    const events = this.recent.filter((e) => e.seq > seq);
    return { events, gap: !!this.recent.length && seq < this.recent[0]!.seq - 1 };
  }
  /**
   * Package D (2026-11-19): what a cursor over the change events is measured against. The events live in memory only, so
   * their numbers start again with each service: `changeEpoch` names this run, and a cursor of another run, or one older
   * than `oldest` - 1, is a gap the reader is told about (the gateway's issue events, the agents' `changes` action).
   */
  readonly changeEpoch = randomUUID();
  changeWindow(): { epoch: string; head: number; oldest: number } { return { epoch: this.changeEpoch, head: this.seq, oldest: this.recent[0]?.seq ?? this.seq + 1 }; }
  /** actor (package D): who made the change, by kind and id only, so a subscriber's own write never wakes it. */
  private emit(projectId: string, kind: IssueChangeEvent['kind'], op: string, refs: IssueChangeEvent['refs'], actor?: IssueActor) {
    const event: IssueChangeEvent = { seq: ++this.seq, id: newId('chg'), at: this.now(), projectId, kind, op, refs, ...(actor ? { actor: { kind: actor.kind, id: actor.id } } : {}) };
    // the count cards' cache (2026-11-20): an issue's or the project's change makes that project's counts be worked out again
    if (kind === 'issue' || kind === 'evidence' || kind === 'project') this.tallies.delete(projectId);
    this.recent.push(event);
    if (this.recent.length > ISSUE_LIMITS.changeEvents) this.recent.splice(0, this.recent.length - ISSUE_LIMITS.changeEvents);
    for (const l of this.listeners) { try { l(event); } catch { /* a subscriber cannot undo a saved change */ } }
  }
  private act(projectId: string, actor: IssueActor, op: string, refs: ActivityEvent['refs'], text: string) {
    this.store.appendActivity({ id: newId('act'), at: this.now(), projectId, actor: { kind: actor.kind, id: actor.id, label: actor.label, via: actor.via, ...(actor.claimedAuthor ? { claimedAuthor: actor.claimedAuthor } : {}) }, op, refs, text: clip(text, ISSUE_LIMITS.activityText) });
  }
  /** A project's activity, newest first, paged (`before`: an event id), optionally for one issue. */
  activity(projectId: string, q: { issueId?: string; before?: string; limit?: number } = {}): { events: ActivityEvent[]; next?: string } {
    const limit = Math.min(Math.max(1, q.limit ?? 50), ISSUE_LIMITS.activityPage);
    let all = this.store.readActivity(projectId).reverse();
    if (q.issueId) all = all.filter((e) => e.refs.issueId === q.issueId);
    if (q.before) { const at = all.findIndex((e) => e.id === q.before); all = at >= 0 ? all.slice(at + 1) : all; }
    const events = all.slice(0, limit);
    return { events, ...(all.length > limit ? { next: events.at(-1)!.id } : {}) };
  }

  // ================================================================ actors and idempotency

  /** Public mutations take an actor the route or tool layer built; a collector only ever ingests, through its own methods. */
  private actor(actor: IssueActor): IssueActor {
    if (!actor || typeof actor.id !== 'string' || typeof actor.label !== 'string') throw coded('No actor for this change.', 'FORBIDDEN');
    if (actor.kind === 'collector') throw coded('Observed facts come in only through the restricted ingestion path. Nothing was changed.', 'FORBIDDEN');
    return actor;
  }
  private collector(actor: IssueActor): IssueActor {
    if (!isCollector(actor)) throw coded('Only a collector the service itself trusts can record observed facts. Nothing was recorded.', 'FORBIDDEN');
    return actor;
  }

  /**
   * Runs a create or report once per idempotency key (scoped to the operation and the actor). The ledger line is written
   * as pending, with the ids the effect will use, before the effect, and marked done after it: a retry after a crash in
   * between finds the pending line and finishes the same effect with the same ids, so it happens once. The same key with
   * a different payload fails and changes nothing.
   */
  private keyed<T>(op: string, actor: IssueActor, key: string, payload: unknown, plan: () => Record<string, string>, run: (ids: Record<string, string>) => T, replay: (ids: Record<string, string>) => T, opts: { keepOnError?: (ids: Record<string, string>) => boolean } = {}): Keyed<{ value: T }> {
    const scope = `${op}:${actor.kind}:${actor.id}:${key}`, hash = IssuesStore.payloadHash(canonical(payload));
    const prior = this.store.ledgerGet(scope);
    if (prior && prior.hash !== hash) throw coded('This request key was already used for a different request. Nothing was changed.', 'CONFLICT');
    if (prior?.state === 'done') return { value: replay(prior.result), replayed: true };
    const ids = prior?.result ?? plan();
    this.store.ledgerPut({ scope, hash, state: 'pending', result: ids });
    let value: T;
    try { value = run(ids); }
    catch (error) {
      // a refusal before any effect frees the key; once part of a cross-store effect is written, the line stays pending so a
      // retry (or recovery at start) finishes the same effect instead of starting a second one
      if (!opts.keepOnError?.(ids)) this.store.ledgerDrop(scope);
      throw error;
    }
    this.store.ledgerPut({ scope, hash, state: 'done', result: ids });
    return { value, replayed: !!prior };
  }

  /**
   * Package D (2026-11-19): a change that edits a record by its expected revision (update, transition, link, a version's
   * edit), made safe to retry for the agent and gateway tools, which carry a request key on every change. The same key with
   * the same request answers with the record as it is now and changes nothing again; the same key with another request is
   * refused. Keyed per actor and per operation, in the same ledger as the creates and reports (`tool-<op>`).
   */
  idempotent<T>(op: string, actor: IssueActor, key: string, payload: unknown, run: () => T, replay: () => T): Keyed<{ value: T }> {
    this.actor(actor);
    return this.keyed(`tool-${op}`, actor, key, payload, () => ({}), () => run(), () => replay());
  }
  /** G1: whether `idempotent(op, …)` already finished for this actor and key (a retry then replays, reading nothing new). */
  idempotentDone(op: string, actor: IssueActor, key: string): boolean { return this.store.ledgerGet(`tool-${op}:${actor.kind}:${actor.id}:${key}`)?.state === 'done'; }
  /**
   * The issue import (2026-11-20, server/issues/import-issues.ts): where a create under this actor and key stands in the
   * ledger. Absent: nothing of it was written (or a refusal freed the key); pending or done: a retry finishes or replays it.
   */
  createState(actor: IssueActor, key: string): 'pending' | 'done' | undefined { return this.store.ledgerGet(`create:${actor.kind}:${actor.id}:${key}`)?.state; }

  // ================================================================ projects and keys

  private project(projectId: string): { id: string; name: string; archived?: boolean } | undefined { return this.deps.projects().find((p) => p.id === projectId); }
  private projectName(projectId: string): string { return this.project(projectId)?.name ?? `${projectId} (no longer registered)`; }

  /** The project's issue settings, made (with a unique default prefix) the first time the project is used here. */
  private ensureMeta(projectId: string, opts: { requireRegistered?: boolean } = {}): IssueProjectMeta {
    if (RESERVED_PROJECT_IDS.has(projectId)) throw coded('Not a project id.', 'BAD_REQUEST');
    const found = this.store.meta(projectId);
    if (found) return found;
    const p = this.project(projectId);
    if (!p && opts.requireRegistered !== false) throw coded('That project is not registered in Lattice Aspect.', 'NOT_FOUND');
    const taken = new Set(this.store.projectIds().flatMap((id) => { const m = this.store.meta(id); return m ? [m.prefix, ...m.aliases] : []; }));
    let prefix = defaultPrefix(p?.name ?? projectId);
    for (let i = 2; taken.has(prefix); i++) prefix = `${defaultPrefix(p?.name ?? projectId).slice(0, ISSUE_LIMITS.prefix.max - String(i).length)}${i}`;
    const at = this.now();
    const meta: IssueProjectMeta = { projectId, prefix, aliases: [], nextNumber: 1, nextBuildNumber: 1, revision: 1, createdAt: at, updatedAt: at };
    this.store.writeMeta(meta);
    return meta;
  }
  keyOf(issue: Pick<Issue, 'projectId' | 'number'>): string { return issueKey(this.store.meta(issue.projectId)?.prefix ?? 'ISSUE', issue.number); }

  /** Every registered project, and any project that has issue data but is no longer registered, with its prefix and counts. */
  projects(): IssueProjectSummary[] {
    const ids = new Set([...this.deps.projects().map((p) => p.id), ...this.store.projectIds()]);
    return [...ids].filter((id) => !RESERVED_PROJECT_IDS.has(id) && /^[A-Za-z0-9_-]{1,160}$/.test(id)).map((id) => {
      const p = this.project(id), meta = this.store.meta(id), index = meta ? this.store.index(id) : new Map<string, IndexEntry>();
      const entries = [...index.values()];
      return { projectId: id, name: p?.name ?? id, registered: !!p, archived: !!p?.archived || !!meta?.archived, prefix: meta?.prefix ?? defaultPrefix(p?.name ?? id), aliases: meta?.aliases ?? [], revision: meta?.revision ?? 0, counts: { total: entries.length, open: entries.filter((e) => OPEN_STATUSES.includes(e.status) && !e.archived).length } };
    }).sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * The count cards (2026-11-20; docs/ISSUES-RELEASES.md "The count cards"): for each registered project with issue data,
   * or the one named, its figures from the index alone (no issue file is opened), cached per project until one of its
   * issues changes (emit). A project that is not registered or has no issue data is left out; an unknown id gives none.
   */
  counts(projectId?: string): IssueCounts {
    if (projectId !== undefined && !/^[A-Za-z0-9_-]{1,160}$/.test(projectId)) throw coded('Not a project id.', 'BAD_REQUEST');
    const registered = this.deps.projects();
    const withData = new Set(this.store.projectIds());
    const projects: IssueProjectCounts[] = [];
    const totals = emptyTally();
    for (const p of registered) {
      if ((projectId && p.id !== projectId) || RESERVED_PROJECT_IDS.has(p.id) || !withData.has(p.id)) continue;
      const meta = this.store.meta(p.id);
      if (!meta) continue;
      const t = this.tally(p.id);
      projects.push({ projectId: p.id, name: p.name, prefix: meta.prefix, archived: !!p.archived || !!meta.archived, ...t });
      addTally(totals, t);
    }
    projects.sort((a, b) => a.name.localeCompare(b.name));
    return { projects, totals, at: this.now() };
  }
  private tally(projectId: string): IssueTally {
    const hit = this.tallies.get(projectId);
    if (hit) return hit;
    const t = emptyTally();
    for (const e of this.store.index(projectId).values()) {
      if (e.archived) continue;
      t.total++;
      t.byStatus[e.status]++;
      if (!OPEN_STATUSES.includes(e.status)) continue;
      t.open++;
      t.byType[e.type]++;
      t.byPriority[e.priority]++;
      if (e.type === 'bug' && e.priority === 'urgent') t.facts.urgentBugs++;
      if (e.priority === 'urgent' && e.status === 'in-progress') t.facts.urgentInProgress++;
      if (e.priority === 'high' && NOT_STARTED_STATUSES.includes(e.status)) t.facts.highNotStarted++;
      if (e.type === 'bug' && (!t.facts.oldestOpenBugAt || e.createdAt < t.facts.oldestOpenBugAt)) t.facts.oldestOpenBugAt = e.createdAt;
    }
    this.tallies.set(projectId, t);
    // bounded like the store's caches: a request cannot grow memory (only registered projects with data are tallied)
    if (this.tallies.size > 200) this.tallies.delete(this.tallies.keys().next().value!);
    return t;
  }

  /** Changes a project's key prefix. Old keys keep resolving through the aliases; numbers never change. */
  setPrefix(projectId: string, input: { expectedRevision: number; prefix: string }, actor: IssueActor): IssueProjectMeta {
    this.actor(actor);
    if (actor.kind !== 'owner') throw coded('Only the owner changes a project\'s key prefix.', 'FORBIDDEN');
    const meta = this.ensureMeta(projectId);
    if (meta.revision !== input.expectedRevision) throw coded('These issue settings were changed elsewhere since they were opened.', 'CONFLICT', { current: meta });
    if (input.prefix === meta.prefix) return meta;
    for (const id of this.store.projectIds()) { if (id === projectId) continue; const m = this.store.meta(id); if (m && (m.prefix === input.prefix || m.aliases.includes(input.prefix))) throw coded(`${input.prefix} is already another project's prefix.`, 'CONFLICT'); }
    const aliases = [...new Set([meta.prefix, ...meta.aliases])].filter((a) => a !== input.prefix).slice(0, ISSUE_LIMITS.aliases);
    const next: IssueProjectMeta = { ...meta, prefix: input.prefix, aliases, revision: meta.revision + 1, updatedAt: this.now() };
    this.store.writeMeta(next);
    this.store.reindex(projectId, (n) => issueKey(input.prefix, n));
    this.act(projectId, actor, 'project.prefix', {}, `${actor.label} changed the key prefix from ${meta.prefix} to ${input.prefix}; ${meta.prefix} keys still resolve.`);
    this.emit(projectId, 'project', 'prefix', {}, actor);
    return next;
  }

  /**
   * Archives a project's issues explicitly (assignment section 3): new captures are refused, every issue, build, release,
   * receipt and piece of evidence stays readable, and nothing is erased.
   */
  archiveProject(projectId: string, reason: string, actor: IssueActor): IssueProjectMeta {
    this.actor(actor);
    if (actor.kind !== 'owner') throw coded('Only the owner archives a project\'s issues.', 'FORBIDDEN');
    const meta = this.ensureMeta(projectId, { requireRegistered: false });
    if (meta.archived) return meta;
    const next: IssueProjectMeta = { ...meta, archived: { at: this.now(), by: actor, reason: clip(reason, ISSUE_LIMITS.reason) }, revision: meta.revision + 1, updatedAt: this.now() };
    this.store.writeMeta(next);
    this.act(projectId, actor, 'project.archive', {}, `${actor.label} archived this project's issues: ${reason}. Nothing was deleted; releases and builds stay.`);
    this.emit(projectId, 'project', 'archive', {}, actor);
    return next;
  }

  /** An issue by its key, through the current prefix or an alias; projectId narrows it when given. */
  resolveKey(key: string, projectId?: string): Issue {
    const parsed = parseIssueKey(key);
    if (!parsed) throw coded('That is not an issue key.', 'BAD_REQUEST');
    const ids = projectId ? [projectId] : this.store.projectIds();
    for (const id of ids) {
      const meta = this.store.meta(id);
      if (!meta || (meta.prefix !== parsed.prefix && !meta.aliases.includes(parsed.prefix))) continue;
      const entry = [...this.store.index(id).values()].find((e) => e.number === parsed.number);
      if (entry) return this.get(id, entry.id);
    }
    throw coded('Issue not found.', 'NOT_FOUND');
  }

  // ================================================================ issues: read

  get(projectId: string, id: string): Issue {
    if (RESERVED_PROJECT_IDS.has(projectId)) throw coded('Issue not found.', 'NOT_FOUND');
    const issue = this.store.meta(projectId) ? this.store.issue(projectId, id) : undefined;
    if (!issue) throw coded('Issue not found.', 'NOT_FOUND');
    return issue;
  }

  private builds(projectId: string): BuildRecord[] {
    // a project with no issue data has no builds, and is not cached (a request cannot grow memory with made-up ids)
    if (!this.store.meta(projectId)) return [];
    // the store keeps the list and drops it on every build write, so a write through the store is never answered stale
    return this.store.builds(projectId);
  }

  private taskView(link: IssueLink): IssueTaskView {
    let live: IssueTaskSummary | undefined;
    try { live = this.deps.teams?.task(link.ref.teamId!, link.ref.taskId!); } catch { live = undefined; }
    return {
      linkId: link.id, teamId: link.ref.teamId!, taskId: link.ref.taskId!, ...(link.attemptId ? { attemptId: link.attemptId } : {}),
      teamName: live?.teamName ?? link.summary.teamName ?? 'a team that no longer exists', ...(live?.number ?? link.summary.number ? { number: live?.number ?? link.summary.number } : {}),
      title: live?.title ?? link.summary.title, ...(live?.status ?? link.summary.status ? { status: live?.status ?? link.summary.status } : {}), ...(live?.kind ?? link.summary.kind ? { kind: live?.kind ?? link.summary.kind } : {}),
      ...(live?.owner ?? link.summary.owner ? { owner: live?.owner ?? link.summary.owner } : {}),
      integrations: live?.integrations.length ?? 0, gone: !live, teamArchived: !!live?.teamArchived,
    };
  }

  /** One issue with everything derived from its records: verification, availability per build and instance, the labels. */
  detail(projectId: string, id: string): IssueDetail {
    const issue = this.get(projectId, id), meta = this.store.meta(projectId)!;
    const checks = this.store.checks();
    const verification = deriveVerification(issue, checks);
    const runtime = this.store.runtime(projectId);
    const availability = deriveAvailability(issue, this.builds(projectId), deriveInstances(runtime.receipts, runtime.observations, this.deps.now?.() ?? Date.now()));
    const version = issue.targetVersionId ? this.store.versions(projectId).find((v) => v.id === issue.targetVersionId) : undefined;
    return {
      issue, key: this.keyOf(issue), aliases: meta.aliases.map((a) => issueKey(a, issue.number)), projectName: this.projectName(projectId), registered: !!this.project(projectId),
      verification, availability, labels: issueLabels(issue, verification, availability),
      tasks: issue.links.filter((l) => l.kind === 'task' && !l.removedAt).map((l) => this.taskView(l)),
      ...(version ? { targetVersion: { id: version.id, label: version.label } } : {}),
    };
  }

  /**
   * An issue's live links to other issues (2026-11-21, the agents' `get`), each with the other issue's key, title and status
   * now, read from its project's index (no issue file is opened). A link whose other issue cannot be read is left out.
   * Blocking links come first, then the rest, each in the order they were made.
   */
  linkedIssues(issue: Issue): Array<{ issueId: string; projectId: string; key: string; relation: NonNullable<IssueLink['relation']>; title: string; status: IssueStatus; archived: boolean }> {
    const order: Array<NonNullable<IssueLink['relation']>> = ['blocked-by', 'blocks', 'regression-of', 'regressed-by', 'duplicate-of', 'duplicated-by', 'related'];
    const out: ReturnType<IssueService['linkedIssues']> = [];
    for (const l of issue.links) {
      if (l.kind !== 'issue' || l.removedAt || !l.ref.issueId || !l.relation) continue;
      const pid = l.ref.projectId ?? issue.projectId, meta = this.store.meta(pid), e = meta ? this.store.index(pid).get(l.ref.issueId) : undefined;
      if (!meta || !e) continue;
      out.push({ issueId: e.id, projectId: pid, key: issueKey(meta.prefix, e.number), relation: l.relation, title: e.title, status: e.status, archived: e.archived });
    }
    return out.sort((a, b) => order.indexOf(a.relation) - order.indexOf(b.relation));
  }

  /** The list: filters, text search over the index, sorting, paging and counts; across projects when none is named. */
  list(q: IssueQuery = {}): IssueListPage {
    const projects = q.projectId ? [q.projectId] : this.store.projectIds();
    const names = new Map(this.deps.projects().map((p) => [p.id, p.name]));
    const text = q.text?.trim().toLowerCase().slice(0, ISSUE_LIMITS.search);
    const rows: Array<IndexEntry & { projectId: string }> = [];
    for (const pid of projects) {
      if (!this.store.meta(pid)) continue;
      for (const e of this.store.index(pid).values()) {
        if (e.archived && !q.includeArchived) continue;
        if (q.targetVersionId && e.targetVersionId !== q.targetVersionId) continue;
        if (q.teamId && !e.teamIds.includes(q.teamId)) continue;
        if (q.owner && !e.owners.some((o) => o.replace(/^@/, '').toLowerCase() === q.owner!.replace(/^@/, '').toLowerCase())) continue;
        if (q.priority?.length && !q.priority.includes(e.priority)) continue;
        if (text && !text.split(/\s+/).every((w) => e.search.includes(w))) continue;
        rows.push({ ...e, projectId: pid });
      }
    }
    const byStatus: IssueListPage['counts']['byStatus'] = {}, byType: IssueListPage['counts']['byType'] = {};
    for (const r of rows) { byStatus[r.status] = (byStatus[r.status] ?? 0) + 1; byType[r.type] = (byType[r.type] ?? 0) + 1; }
    const filtered = rows.filter((r) => (!q.status?.length || q.status.includes(r.status)) && (!q.type?.length || q.type.includes(r.type)));
    const byProject: Record<string, number> = {};
    for (const r of filtered) byProject[r.projectId] = (byProject[r.projectId] ?? 0) + 1;
    const sort = q.sort ?? 'updated';
    filtered.sort((a, b) => sort === 'created' ? b.createdAt.localeCompare(a.createdAt) : sort === 'priority' ? PRIORITY_RANK[b.priority] - PRIORITY_RANK[a.priority] || b.updatedAt.localeCompare(a.updatedAt) : sort === 'number' ? a.projectId.localeCompare(b.projectId) || b.number - a.number : b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
    const limit = Math.min(Math.max(1, q.limit ?? ISSUE_LIMITS.page.default), ISSUE_LIMITS.page.max);
    const offset = q.cursor && /^\d{1,7}$/.test(q.cursor) ? Number(q.cursor) : 0;
    const page = filtered.slice(offset, offset + limit);
    const items: IssueListItem[] = page.map((e) => ({ id: e.id, projectId: e.projectId, projectName: names.get(e.projectId) ?? `${e.projectId} (no longer registered)`, key: issueKey(this.store.meta(e.projectId)!.prefix, e.number), number: e.number, title: e.title, type: e.type, priority: e.priority, labels: e.labels, status: e.status, ...(e.targetVersionId ? { targetVersionId: e.targetVersionId } : {}), teamIds: e.teamIds, owners: e.owners, archived: e.archived, createdAt: e.createdAt, updatedAt: e.updatedAt, revision: e.revision, ...(e.attempt ? { attempt: e.attempt as ResolutionAttempt['state'] } : {}), evidence: e.evidence }));
    return { items, total: filtered.length, counts: { byStatus, byType, byProject }, ...(offset + limit < filtered.length ? { nextCursor: String(offset + limit) } : {}) };
  }

  // ================================================================ issues: write

  private conflict(issue: Issue): Error {
    return coded(`${this.keyOf(issue)} was changed elsewhere since it was opened (now revision ${issue.revision}). Nothing was changed; reload it and apply your change again.`, 'CONFLICT', { current: this.detail(issue.projectId, issue.id) });
  }
  /**
   * Applies one change to an issue: checks the expected revision, works on a copy (a throw leaves the record as it was),
   * raises the revision, writes it whole and atomically, appends the activity and tells subscribers.
   */
  private mutate(projectId: string, id: string, expected: number | undefined, actor: IssueActor, op: string, change: (draft: Issue) => { text: string; refs?: ActivityEvent['refs'] } | undefined): Issue {
    const issue = this.get(projectId, id);
    if (expected !== undefined && issue.revision !== expected) throw this.conflict(issue);
    const draft = structuredClone(issue);
    const said = change(draft);
    if (!said) return issue;
    draft.revision = issue.revision + 1;
    draft.updatedAt = this.now();
    this.store.writeIssue(draft, this.keyOf(draft));
    this.act(projectId, actor, op, { issueId: id, key: this.keyOf(draft), ...said.refs }, said.text);
    this.emit(projectId, op.startsWith('evidence') ? 'evidence' : 'issue', op, { issueId: id }, actor);
    return draft;
  }

  /**
   * Quick capture (section 7, flow 1): title and project are enough. Idempotent by key: a retry returns the first issue.
   * `opts.origin` (2026-11-20, the issue import): where an imported issue came from; only an import actor may give one, and
   * it only labels the record (its source note and origin), never its trust: an import still creates a plain issue.
   */
  create(input: IssueCreateInput, actor: IssueActor, opts: { origin?: Omit<IssueOrigin, 'importedAt'> } = {}): Keyed<{ issue: Issue }> {
    this.actor(actor);
    if (opts.origin && actor.kind !== 'import') throw coded('Only an import records where an issue was imported from.', 'FORBIDDEN');
    const p = this.project(input.projectId);
    if (!p) throw coded('That project is not registered in Lattice Aspect.', 'NOT_FOUND');
    const r = this.keyed('create', actor, input.idempotencyKey, input, () => ({ issueId: newId('iss') }), (ids) => {
      if (this.store.meta(input.projectId) && this.store.hasIssue(input.projectId, ids.issueId!)) return this.get(input.projectId, ids.issueId!);
      if (p.archived) throw coded('That project is archived in Lattice Aspect. Restore it to capture issues for it.', 'CONFLICT');
      const meta = this.ensureMeta(input.projectId);
      if (meta.archived) throw coded('This project\'s issues are archived. Nothing was captured.', 'CONFLICT');
      if (this.store.index(input.projectId).size >= ISSUE_LIMITS.issuesPerProject) throw coded(`A project keeps at most ${ISSUE_LIMITS.issuesPerProject} issues. Nothing was captured.`, 'TOO_LARGE');
      if (input.targetVersionId && !this.store.versions(input.projectId).some((v) => v.id === input.targetVersionId)) throw coded('That planned version is not in this project.', 'BAD_REQUEST');
      // the number is read and raised in one synchronous step, written before the issue: a crash between skips it, never reuses it
      const number = meta.nextNumber, at = this.now();
      this.store.writeMeta({ ...meta, nextNumber: number + 1, updatedAt: at });
      const key = issueKey(meta.prefix, number);
      const issue: Issue = {
        schema: ISSUES_SCHEMA_VERSION, id: ids.issueId!, projectId: input.projectId, number, createdKey: key,
        title: input.title, description: input.description, type: input.type, priority: input.priority, labels: cleanLabels(input.labels), status: input.status,
        ...(input.affected ? { affected: input.affected } : {}), ...(input.targetVersionId ? { targetVersionId: input.targetVersionId } : {}),
        details: { ...(input.expected ? { expected: input.expected } : {}), ...(input.actual ? { actual: input.actual } : {}), ...(input.repro ? { repro: input.repro } : {}), acceptance: input.acceptance },
        ...(input.releaseNote ? { releaseNote: input.releaseNote } : {}),
        createdBy: actor, source: { channel: actor.via, ...(input.conversation ? { conversation: input.conversation } : {}), ...(opts.origin ? { note: clip(`Imported from a file${opts.origin.file ? ` (${opts.origin.file})` : ''}${opts.origin.author ? ` written by ${opts.origin.author}, as the file says` : ''}; submitted by ${actor.label}.`, ISSUE_LIMITS.note) } : {}) },
        createdAt: at, updatedAt: at, revision: 1, links: [], attempts: [], verifications: [], evidence: [], history: [],
        ...(opts.origin ? { origin: { ...opts.origin, importedAt: at } } : {}),
      };
      const cv = input.conversation;
      // an observed session (G1) is referenced by its provider, session id and transcript event; the excerpt is the evidence
      if (cv?.kind === 'observed') issue.links.push({ id: newId('lnk'), kind: cv.event ? 'message' : 'conversation', ref: { sessionId: cv.id, provider: cv.provider!, ...(cv.event ? { event: cv.event } : {}) }, summary: { title: 'Captured from an observed session' }, addedAt: at, addedBy: actor });
      else if (cv) issue.links.push({ id: newId('lnk'), kind: cv.seq !== undefined ? 'message' : 'conversation', ref: cv.kind === 'room' ? { roomId: cv.id, ...(cv.seq !== undefined ? { seq: cv.seq } : {}) } : { sessionId: cv.id, ...(cv.seq !== undefined ? { seq: cv.seq } : {}) }, summary: { title: 'Captured from this conversation' }, addedAt: at, addedBy: actor });
      this.store.writeIssue(issue, key);
      this.act(input.projectId, actor, 'issue.create', { issueId: issue.id, key }, opts.origin
        ? `${actor.label} imported ${key} "${clip(input.title, 120)}" (${input.type}) from a file${opts.origin.author ? ` written by ${clip(opts.origin.author, 120)}, as the file says` : ''} (ref ${opts.origin.ref}).`
        : `${actor.label} captured ${key} "${clip(input.title, 120)}" (${input.type}) via ${actor.via}.`);
      this.emit(input.projectId, 'issue', 'create', { issueId: issue.id }, actor);
      return issue;
    }, (ids) => this.get(input.projectId, ids.issueId!));
    return { issue: r.value, replayed: r.replayed };
  }

  update(projectId: string, id: string, input: IssueUpdateInput, actor: IssueActor): Issue {
    this.actor(actor);
    if (actor.kind === 'import') throw coded('An import changes an issue only through a result it carries.', 'FORBIDDEN');
    return this.mutate(projectId, id, input.expectedRevision, actor, 'issue.update', (d) => {
      const changed: string[] = [];
      const set = <K extends keyof Issue>(k: K, v: Issue[K] | undefined | null, label: string) => {
        if (v === undefined) return;
        if (v === null) { if (d[k] !== undefined) { delete d[k]; changed.push(`cleared ${label}`); } return; }
        if (canonical(d[k]) !== canonical(v)) { d[k] = v; changed.push(label); }
      };
      set('title', input.title, 'the title'); set('description', input.description, 'the description'); set('type', input.type, 'the type'); set('priority', input.priority, 'the priority');
      if (input.labels) set('labels', cleanLabels(input.labels), 'the labels');
      set('affected', input.affected, 'the affected build');
      if (input.targetVersionId !== undefined) {
        if (input.targetVersionId && !this.store.versions(projectId).some((v) => v.id === input.targetVersionId)) throw coded('That planned version is not in this project.', 'BAD_REQUEST');
        // moving the planned version changes this issue only: no build's contents change with it
        set('targetVersionId', input.targetVersionId, 'the planned version');
      }
      set('releaseNote', input.releaseNote, 'the release-note text'); set('technicalResolution', input.technicalResolution, 'the technical resolution');
      for (const k of ['expected', 'actual', 'repro'] as const) {
        const v = input[k];
        if (v === undefined) continue;
        if (v === null) { if (d.details[k] !== undefined) { delete d.details[k]; changed.push(`cleared ${k}`); } }
        else if (d.details[k] !== v) { d.details[k] = v; changed.push(k === 'repro' ? 'the steps to reproduce' : `the ${k} behaviour`); }
      }
      if (input.acceptance && canonical(input.acceptance) !== canonical(d.details.acceptance)) { d.details.acceptance = input.acceptance; changed.push('the acceptance criteria'); }
      return changed.length ? { text: `${actor.label} changed ${changed.join(', ')} of ${this.keyOf(d)}.` } : undefined;
    });
  }

  private newAttempt(d: Issue, actor: IssueActor, extra: Partial<ResolutionAttempt> = {}): ResolutionAttempt {
    if (d.attempts.length >= ISSUE_LIMITS.attempts) throw coded(`An issue keeps at most ${ISSUE_LIMITS.attempts} attempts.`, 'TOO_LARGE');
    const a: ResolutionAttempt = { id: newId('att'), number: d.attempts.length + 1, state: 'open', startedAt: this.now(), startedBy: actor, changes: [], sourceHistory: [], ...extra };
    d.attempts.push(a);
    d.currentAttemptId = a.id;
    return a;
  }
  private ensureAttempt(d: Issue, actor: IssueActor): ResolutionAttempt { return currentAttempt(d) ?? this.newAttempt(d, actor); }
  private moveStatus(d: Issue, to: IssueStatus, actor: IssueActor, reason?: string) {
    if (d.status === to) return;
    d.history.push({ from: d.status, to, at: this.now(), by: actor, ...(reason ? { reason: clip(reason, ISSUE_LIMITS.reason) } : {}) });
    if (d.history.length > ISSUE_LIMITS.links) d.history.splice(0, d.history.length - ISSUE_LIMITS.links);
    d.status = to;
  }

  /**
   * A lifecycle transition (section 3). Blocked and cancelled carry their reason; Testing is reached by a fix report (or the
   * owner); closing as resolved needs verification that applies to the current attempt (an observed check), or the owner's
   * attributable acceptance or waiver with its scope; closing as a duplicate names the other issue and a reason; reopening
   * keeps every attempt, verification, piece of evidence and build membership and starts a new attempt. A task becoming
   * Done is never a transition here.
   */
  transition(projectId: string, id: string, input: IssueTransitionInput, actor: IssueActor): Issue {
    this.actor(actor);
    if (actor.kind === 'import') throw coded('An import changes an issue\'s status only through a fix report it carries.', 'FORBIDDEN');
    const reason = input.reason?.trim();
    const found: { dup?: Issue } = {};
    const result = this.mutate(projectId, id, input.expectedRevision, actor, 'issue.transition', (d) => {
      const from = d.status, to = input.to, key = this.keyOf(d);
      if (from === to) throw coded(`${key} is already ${ISSUE_STATUS_LABEL[to]}.`, 'BAD_REQUEST');
      const agent = actor.kind === 'agent' || actor.kind === 'assistant';
      if (input.accept && actor.kind !== 'owner') throw coded('Only the owner accepts a result or waives a check.', 'FORBIDDEN');
      if (!isOpenStatus(from) && isOpenStatus(to)) {
        if (!reason) throw coded('Say why it is reopened.', 'BAD_REQUEST');
        const prev = currentAttempt(d);
        if (prev && !prev.closedAt) prev.closedAt = this.now();
        const next = this.newAttempt(d, actor, { reason, ...(input.regression ? { regression: true } : {}), ...(prev ? { previousAttemptId: prev.id } : {}) });
        delete d.resolution; delete d.duplicateOf;
        d.statusReason = { kind: 'reopened', text: reason, at: this.now(), by: actor };
        this.moveStatus(d, to, actor, reason);
        return { text: `${actor.label} reopened ${key}${input.regression ? ' as a regression' : ''}: ${reason}. Attempt ${next.number} starts; earlier attempts, verification, evidence and builds are kept.`, refs: { attemptId: next.id } };
      }
      if (to === 'testing' && agent) throw coded('An agent moves an issue to Testing by reporting its fix (the report carries what changed and how it was checked).', 'FORBIDDEN');
      if (to === 'blocked' && !reason) throw coded('Say what it is blocked on.', 'BAD_REQUEST');
      if (to === 'cancelled') {
        if (!reason) throw coded('Say why it is cancelled.', 'BAD_REQUEST');
        if (agent) throw coded('Only the owner cancels an issue.', 'FORBIDDEN');
        d.statusReason = { kind: 'cancelled', text: reason, at: this.now(), by: actor };
        const a = currentAttempt(d); if (a && !a.closedAt) a.closedAt = this.now();
        this.moveStatus(d, to, actor, reason);
        return { text: `${actor.label} cancelled ${key}: ${reason}.` };
      }
      if (to === 'closed') {
        const resolution = input.resolution;
        if (!resolution) throw coded('Say how it is closed: resolved, or a duplicate of another issue.', 'BAD_REQUEST');
        if (resolution === 'duplicate') {
          if (!input.duplicateOf || input.duplicateOf === d.id) throw coded('Name the issue this one duplicates.', 'BAD_REQUEST');
          if (!reason) throw coded('Say why it is a duplicate.', 'BAD_REQUEST');
          const dup = this.findIssue(input.duplicateOf);
          found.dup = dup;
          if (!dup) throw coded('The issue it duplicates was not found.', 'NOT_FOUND');
          d.resolution = 'duplicate'; d.duplicateOf = dup.id;
          d.links.push({ id: newId('lnk'), kind: 'issue', relation: 'duplicate-of', ref: { issueId: dup.id, projectId: dup.projectId }, summary: { title: dup.title, note: this.keyOf(dup) }, addedAt: this.now(), addedBy: actor });
          d.statusReason = { kind: 'duplicate', text: reason, at: this.now(), by: actor };
          this.moveStatus(d, to, actor, reason);
          return { text: `${actor.label} closed ${key} as a duplicate of ${this.keyOf(dup)}: ${reason}.` };
        }
        const attempt = currentAttempt(d);
        if (input.accept) {
          const a = attempt ?? this.newAttempt(d, actor);
          d.verifications.push({ id: newId('ver'), attemptId: a.id, kind: input.accept.kind, method: input.accept.kind === 'waiver' ? 'Check waived by the owner' : 'Accepted by the owner', scope: input.accept.scope, result: 'passed', provenance: 'owner-accepted', performer: actor, at: this.now(), ...(a.source ? { source: a.source } : {}), ...(input.accept.note ? { summary: input.accept.note } : {}), evidenceIds: [] });
        }
        const v = deriveVerification(d, this.store.checks());
        const allowed = actor.kind === 'owner' ? verifiedStrongly(v) || v.ownerAccepted || v.waived : v.state === 'passed' && v.provenance === 'observed-check';
        if (!allowed) throw coded(actor.kind === 'owner'
          ? `${key} has no verification that applies to its current fix (${v.label.toLowerCase()}). Close it with your acceptance or a waiver, and say its scope.`
          : `${key} can be closed by an agent only with an observed check on its current source (${v.label.toLowerCase()}). Ask the owner to accept it.`, 'CONFLICT');
        d.resolution = 'resolved';
        if (attempt && !attempt.closedAt) attempt.closedAt = this.now();
        d.statusReason = { kind: 'resolved', text: reason || v.label, at: this.now(), by: actor };
        this.moveStatus(d, to, actor, reason || v.label);
        return { text: `${actor.label} closed ${key} as resolved (${v.label}${input.accept ? `; ${input.accept.kind === 'waiver' ? 'waived' : 'accepted'} for: ${input.accept.scope}` : ''}).` };
      }
      if (to === 'blocked') d.statusReason = { kind: 'blocked', text: reason!, at: this.now(), by: actor };
      else if (from === 'blocked') delete d.statusReason;
      this.moveStatus(d, to, actor, reason);
      return { text: `${actor.label} moved ${key} from ${ISSUE_STATUS_LABEL[from]} to ${ISSUE_STATUS_LABEL[to]}${reason ? `: ${reason}` : ''}.` };
    });
    // the other side of a duplicate: a link back, written after this one (display only)
    if (found.dup) {
      const other = found.dup;
      try { this.mutate(other.projectId, other.id, undefined, actor, 'issue.link', (d) => { if (d.links.some((l) => l.relation === 'duplicated-by' && l.ref.issueId === id && !l.removedAt)) return undefined; d.links.push({ id: newId('lnk'), kind: 'issue', relation: 'duplicated-by', ref: { issueId: id, projectId }, summary: { title: result.title, note: this.keyOf(result) }, addedAt: this.now(), addedBy: actor }); return { text: `${this.keyOf(result)} was closed as a duplicate of ${this.keyOf(d)}.` }; }); } catch { /* the closed issue already names it */ }
    }
    return result;
  }

  private findIssue(issueId: string): Issue | undefined {
    for (const pid of this.store.projectIds()) { const i = this.store.index(pid).get(issueId); if (i) return this.store.issue(pid, issueId); }
    return undefined;
  }

  /**
   * Links an issue to a task, another issue, a conversation or message, a run or a change. Removing keeps the history.
   * Another issue (2026-11-21): the other issue must have room for its side of the link (ISSUE_LIMITS.links) unless it holds
   * that side already; a link already live on this issue with the same issue and relation changes nothing here (no new
   * revision) and only makes sure the other issue's side is there, so a link that reached one side is repaired by making it
   * again; a blocking link is refused while the opposite one is live between the same two issues (longer cycles are not
   * checked).
   */
  link(projectId: string, id: string, input: IssueLinkInput, actor: IssueActor): Issue {
    this.actor(actor);
    const ref = this.refFor(projectId, id);
    let task: IssueTaskSummary | undefined, other: Issue | undefined;
    if (input.kind === 'task') {
      task = this.deps.teams?.task(input.teamId, input.taskId);
      if (!task) throw coded('That task was not found.', 'NOT_FOUND');
    }
    if (input.kind === 'issue') { other = this.findIssue(input.issueId); if (!other || (input.projectId && other.projectId !== input.projectId)) throw coded('The other issue was not found.', 'NOT_FOUND'); if (other.id === id) throw coded('An issue cannot link to itself.', 'BAD_REQUEST'); }
    const live = (l: IssueLink, issueId: string, relation: IssueLink['relation']) => l.kind === 'issue' && !l.removedAt && l.ref.issueId === issueId && l.relation === relation;
    const updated = this.mutate(projectId, id, input.expectedRevision, actor, 'issue.link', (d) => {
      if (input.kind === 'issue') {
        // the other issue's side needs room there too, unless it is there already: a hub never goes past the limit
        const o = other!;
        if (!o.links.some((l) => live(l, id, inverse(input.relation))) && o.links.filter((l) => !l.removedAt).length >= ISSUE_LIMITS.links) throw coded(`${this.keyOf(o)} already keeps ${ISSUE_LIMITS.links} links, the most an issue keeps. Nothing was linked.`, 'TOO_LARGE');
        if (d.links.some((l) => live(l, o.id, input.relation))) return undefined;
      }
      if (d.links.filter((l) => !l.removedAt).length >= ISSUE_LIMITS.links) throw coded(`An issue keeps at most ${ISSUE_LIMITS.links} links.`, 'TOO_LARGE');
      const at = this.now(), key = this.keyOf(d);
      if (input.kind === 'task') {
        if (d.links.some((l) => l.kind === 'task' && !l.removedAt && l.ref.taskId === input.taskId && l.ref.teamId === input.teamId)) return undefined;
        const attempt = input.attemptId ? d.attempts.find((a) => a.id === input.attemptId) : this.ensureAttempt(d, actor);
        if (!attempt) throw coded('That attempt is not on this issue.', 'NOT_FOUND');
        const link: IssueLink = { id: newId('lnk'), kind: 'task', attemptId: attempt.id, ref: { teamId: task!.teamId, taskId: task!.taskId }, summary: { title: task!.title, status: task!.status, teamName: task!.teamName, number: task!.number, kind: task!.kind, ...(task!.owner ? { owner: task!.owner } : {}) }, addedAt: at, addedBy: actor };
        d.links.push(link);
        return { text: `${actor.label} linked ${key} to T${task!.number} "${clip(task!.title, 80)}" in ${task!.teamName} (attempt ${attempt.number}). Nothing was started.`, refs: { teamId: task!.teamId, taskId: task!.taskId, linkId: link.id } };
      }
      if (input.kind === 'issue') {
        const o = other!, rel = input.relation;
        // the opposite blocking link, read on both sides (a reciprocal may be missing): A blocked by B while B is blocked by A
        if ((rel === 'blocks' || rel === 'blocked-by') && (d.links.some((l) => live(l, o.id, inverse(rel))) || o.links.some((l) => live(l, id, rel)))) {
          const k = this.keyOf(o);
          throw coded(rel === 'blocked-by' ? `${key} cannot be blocked by ${k}: ${k} is already blocked by ${key}. Nothing was linked.` : `${key} cannot block ${k}: ${k} already blocks ${key}. Nothing was linked.`, 'BAD_REQUEST');
        }
        d.links.push({ id: newId('lnk'), kind: 'issue', relation: rel, ref: { issueId: o.id, projectId: o.projectId }, summary: { title: o.title, note: this.keyOf(o) }, addedAt: at, addedBy: actor });
        return { text: `${actor.label} linked ${key} to ${this.keyOf(o)} (${rel}).` };
      }
      if (input.kind === 'conversation' || input.kind === 'message') {
        const r = input.conversationKind === 'room' ? { roomId: input.id } : { sessionId: input.id };
        d.links.push({ id: newId('lnk'), kind: input.kind, ref: { ...r, ...(input.kind === 'message' ? { seq: input.seq } : {}) }, summary: { title: input.title ?? (input.kind === 'message' ? 'A message' : 'A conversation') }, addedAt: at, addedBy: actor });
        return { text: `${actor.label} linked ${key} to a ${input.kind}.` };
      }
      if (input.kind === 'run') {
        d.links.push({ id: newId('lnk'), kind: 'run', ref: { teamId: input.teamId, runId: input.runId }, summary: { title: input.title ?? 'A Team Run' }, addedAt: at, addedBy: actor });
        return { text: `${actor.label} linked ${key} to a Team Run.` };
      }
      const attempt = input.attemptId ? d.attempts.find((a) => a.id === input.attemptId) : this.ensureAttempt(d, actor);
      if (!attempt) throw coded('That attempt is not on this issue.', 'NOT_FOUND');
      const change = claimChange(input.change);
      if (attempt.changes.length >= ISSUE_LIMITS.changes) throw coded(`An attempt names at most ${ISSUE_LIMITS.changes} changes.`, 'TOO_LARGE');
      attempt.changes.push(change);
      d.links.push({ id: newId('lnk'), kind: 'change', attemptId: attempt.id, ref: { change }, summary: { title: describeChange(change) }, addedAt: at, addedBy: actor });
      return { text: `${actor.label} named a change for attempt ${attempt.number} of ${key}: ${describeChange(change)}.` };
    });
    // the reciprocal reference on the task: metadata only; a failure leaves the issue's link (the stable id is the link)
    if (task) { try { this.deps.teams?.linkIssue(task.teamId, task.taskId, ref); } catch { /* shown from the issue's side */ } }
    // the other issue's side, the inverse relation, whenever this side is live (just added, or already there: a repair),
    // unless it is live there already; room for it was checked above. A failure here leaves one side, repaired by linking again
    if (other) { const back = input.kind === 'issue' ? inverse(input.relation) : 'related'; try { this.mutate(other.projectId, other.id, undefined, actor, 'issue.link', (d) => { if (d.links.some((l) => live(l, id, back))) return undefined; d.links.push({ id: newId('lnk'), kind: 'issue', relation: back, ref: { issueId: id, projectId }, summary: { title: updated.title, note: this.keyOf(updated) }, addedAt: this.now(), addedBy: actor }); return { text: `${this.keyOf(updated)} was linked to ${this.keyOf(d)}.` }; }); } catch { /* one side is enough to read */ } }
    return updated;
  }
  private refFor(projectId: string, id: string) { const i = this.get(projectId, id); return { issueId: i.id, projectId, key: this.keyOf(i), at: this.now() }; }

  unlink(projectId: string, id: string, linkId: string, expectedRevision: number, actor: IssueActor): Issue {
    this.actor(actor);
    const gone: { link?: IssueLink } = {};
    const issue = this.mutate(projectId, id, expectedRevision, actor, 'issue.unlink', (d) => {
      const l = d.links.find((x) => x.id === linkId && !x.removedAt);
      if (!l) throw coded('That link is not on this issue.', 'NOT_FOUND');
      l.removedAt = this.now(); l.removedBy = actor; gone.link = l;
      return { text: `${actor.label} removed the link to "${clip(l.summary.title, 80)}" from ${this.keyOf(d)} (kept in its history).`, refs: { linkId } };
    });
    const removed = gone.link;
    if (removed?.kind === 'task' && !issue.links.some((l) => l.kind === 'task' && !l.removedAt && l.ref.taskId === removed.ref.taskId)) { try { this.deps.teams?.linkIssue(removed.ref.teamId!, removed.ref.taskId!, this.refFor(projectId, id), true); } catch { /* the task may be gone */ } }
    return issue;
  }

  /** Starts a new attempt explicitly (the previous one stays, superseded if it was never reported). */
  startAttempt(projectId: string, id: string, input: { expectedRevision: number; reason: string }, actor: IssueActor): Issue {
    this.actor(actor);
    return this.mutate(projectId, id, input.expectedRevision, actor, 'attempt.start', (d) => {
      if (!isOpenStatus(d.status)) throw coded(`${this.keyOf(d)} is ${ISSUE_STATUS_LABEL[d.status]}. Reopen it to start a new attempt.`, 'CONFLICT');
      const prev = currentAttempt(d);
      if (prev) { if (prev.state === 'open') prev.state = 'superseded'; else if (!prev.closedAt) prev.closedAt = this.now(); }
      const a = this.newAttempt(d, actor, { reason: input.reason, ...(prev ? { previousAttemptId: prev.id } : {}) });
      return { text: `${actor.label} started attempt ${a.number} of ${this.keyOf(d)}: ${input.reason}.`, refs: { attemptId: a.id } };
    });
  }

  /** Copies the observed checks that match an attempt's source into its verification (kept with the check's identity). */
  private adoptChecks(d: Issue, attempt: ResolutionAttempt) {
    if (!attempt.source) return;
    const have = new Set(d.verifications.map((v) => v.checkId).filter(Boolean));
    for (const c of this.store.checks()) {
      if (have.has(c.checkId) || !sameSource(c.source, attempt.source)) continue;
      d.verifications.push({ id: newId('ver'), attemptId: attempt.id, kind: 'check', method: c.command, result: c.result, provenance: 'observed-check', performer: { kind: 'collector', id: c.collector, label: c.collector, via: 'release-controller' }, at: c.endedAt, source: c.source, command: c.command, exitCode: c.exitCode, ...(c.summary ? { summary: clip(c.summary, ISSUE_LIMITS.summary) } : {}), evidenceIds: [], checkId: c.checkId });
    }
    if (d.verifications.length > ISSUE_LIMITS.verifications) throw coded(`An issue keeps at most ${ISSUE_LIMITS.verifications} verification records.`, 'TOO_LARGE');
  }

  /**
   * A structured fix report (sections 3 and 4): cause, changes, source identity, checks and their results, limitations and
   * proposed release-note text, on the current attempt. Its checks are stored as claims of the reporter's class (an agent's
   * are agent-reported) bound to the attempt's source; it moves an open issue to Testing; it verifies, builds and installs
   * nothing. Idempotent by key.
   */
  reportFix(projectId: string, id: string, input: FixReportInput, actor: IssueActor): Keyed<{ issue: Issue }> {
    this.actor(actor);
    const r = this.keyed('report', actor, input.idempotencyKey, { projectId, id, ...input }, () => ({ reportId: newId('rep') }), (ids) => {
      const done = this.get(projectId, id);
      if (done.attempts.some((a) => (a as ResolutionAttempt & { reportIds?: string[] }).reportIds?.includes(ids.reportId!))) return done;
      const tasks = input.taskIds.map((t) => { const s = this.deps.teams?.task(t.teamId, t.taskId); if (!s) throw coded('A task the report names was not found.', 'NOT_FOUND'); return s; });
      this.mutate(projectId, id, input.expectedRevision, actor, 'attempt.report', (d) => {
        if (!isOpenStatus(d.status)) throw coded(`${this.keyOf(d)} is ${ISSUE_STATUS_LABEL[d.status]}. Reopen it before reporting a fix.`, 'CONFLICT');
        const attempt = input.attemptId ? d.attempts.find((a) => a.id === input.attemptId) : this.ensureAttempt(d, actor);
        if (!attempt) throw coded('That attempt is not on this issue.', 'NOT_FOUND');
        if (attempt.state === 'superseded') throw coded(`Attempt ${attempt.number} was superseded; report on the current attempt.`, 'CONFLICT');
        const at = this.now(), cls = verificationClassOf(actor);
        if (input.source && attempt.source && !sameSource(input.source, attempt.source)) attempt.sourceHistory.push({ source: attempt.source, at, by: actor });
        if (input.source) attempt.source = input.source;
        for (const c of input.changes) { const ch = claimChange(c); if (!attempt.changes.some((x) => canonical(x) === canonical(ch))) attempt.changes.push(ch); }
        if (attempt.changes.length > ISSUE_LIMITS.changes) throw coded(`An attempt names at most ${ISSUE_LIMITS.changes} changes.`, 'TOO_LARGE');
        if (input.cause) attempt.cause = input.cause;
        if (input.limitations) attempt.limitations = input.limitations;
        if (input.proposedVerification) attempt.proposedVerification = input.proposedVerification;
        if (input.releaseNote) attempt.releaseNote = input.releaseNote;
        if (input.technical) attempt.technical = input.technical;
        attempt.state = 'reported'; attempt.reportedAt = at; attempt.reportedBy = actor; attempt.provenance = cls;
        const withIds = attempt as ResolutionAttempt & { reportIds?: string[] };
        withIds.reportIds = [...(withIds.reportIds ?? []), ids.reportId!].slice(-20);
        for (const c of input.checks) d.verifications.push({ id: newId('ver'), attemptId: attempt.id, kind: 'check', method: c.command, result: c.passed ? 'passed' : 'failed', provenance: cls, performer: actor, at, ...(attempt.source ? { source: attempt.source } : {}), command: c.command, summary: c.result, evidenceIds: [] });
        this.adoptChecks(d, attempt);
        // the user-facing note and the technical resolution are the issue's own: a report fills them only while empty
        if (input.releaseNote && !d.releaseNote) d.releaseNote = input.releaseNote;
        if ((input.technical ?? input.cause) && !d.technicalResolution) d.technicalResolution = clip(input.technical ?? input.cause!, ISSUE_LIMITS.technical);
        for (const t of tasks) if (!d.links.some((l) => l.kind === 'task' && !l.removedAt && l.ref.taskId === t.taskId && l.ref.teamId === t.teamId)) d.links.push({ id: newId('lnk'), kind: 'task', attemptId: attempt.id, ref: { teamId: t.teamId, taskId: t.taskId }, summary: { title: t.title, status: t.status, teamName: t.teamName, number: t.number, kind: t.kind, ...(t.owner ? { owner: t.owner } : {}) }, addedAt: at, addedBy: actor });
        if (d.status !== 'testing') this.moveStatus(d, 'testing', actor, 'A fix was reported.');
        return { text: `${actor.label} reported a fix for ${this.keyOf(d)} (attempt ${attempt.number}, ${cls}): ${attempt.changes.length} change${attempt.changes.length === 1 ? '' : 's'}, ${input.checks.length} check${input.checks.length === 1 ? '' : 's'} reported. Nothing was verified, built or installed by this report.`, refs: { attemptId: attempt.id } };
      });
      for (const t of tasks) { try { this.deps.teams?.linkIssue(t.teamId, t.taskId, this.refFor(projectId, id)); } catch { /* the issue keeps its side */ } }
      return this.syncIntegrations(projectId, id, actor);
    }, () => this.get(projectId, id));
    return { issue: r.value, replayed: r.replayed };
  }

  /** The attempt's source changed (a new commit, more edits): verification bound to the earlier one becomes stale, kept. */
  setAttemptSource(projectId: string, id: string, attemptId: string, input: { expectedRevision: number; source: SourceIdentity }, actor: IssueActor): Issue {
    this.actor(actor);
    return this.mutate(projectId, id, input.expectedRevision, actor, 'attempt.source', (d) => {
      const a = d.attempts.find((x) => x.id === attemptId);
      if (!a) throw coded('That attempt is not on this issue.', 'NOT_FOUND');
      if (a.source && sameSource(a.source, input.source)) return undefined;
      if (a.source) a.sourceHistory.push({ source: a.source, at: this.now(), by: actor });
      a.source = input.source;
      this.adoptChecks(d, a);
      return { text: `${actor.label} recorded a new source for attempt ${a.number} of ${this.keyOf(d)}; verification of the earlier source is now stale and kept.`, refs: { attemptId } };
    });
  }

  /**
   * A verification record. Its class comes from the actor: an agent's or assistant's check is agent-reported, an import's
   * imported, the owner's an acceptance or waiver (owner-accepted; a "check" the owner records is kept as his acceptance or
   * rejection). No payload can make an observed check: those come only from ingestObservedCheck.
   */
  recordVerification(projectId: string, id: string, input: VerificationInput, actor: IssueActor): Keyed<{ issue: Issue; verification: VerificationRecord }> {
    this.actor(actor);
    const cls = verificationClassOf(actor);
    if (input.kind !== 'check' && actor.kind !== 'owner') throw coded('Only the owner accepts a result or waives a check.', 'FORBIDDEN');
    const r = this.keyed('verify', actor, input.idempotencyKey, { projectId, id, ...input }, () => ({ verificationId: newId('ver') }), (ids) => {
      const existing = this.get(projectId, id).verifications.find((v) => v.id === ids.verificationId);
      if (existing) return { issue: this.get(projectId, id), verification: existing };
      let record!: VerificationRecord;
      const issue = this.mutate(projectId, id, input.expectedRevision, actor, 'verification.record', (d) => {
        const attempt = input.attemptId ? d.attempts.find((a) => a.id === input.attemptId) : currentAttempt(d);
        if (!attempt) throw coded('There is no attempt to verify yet: report a fix or start an attempt first.', 'CONFLICT');
        if (d.verifications.length >= ISSUE_LIMITS.verifications) throw coded(`An issue keeps at most ${ISSUE_LIMITS.verifications} verification records.`, 'TOO_LARGE');
        for (const e of input.evidenceIds) if (!d.evidence.some((x) => x.id === e && !x.removed)) throw coded('A piece of evidence it names is not on this issue.', 'BAD_REQUEST');
        const kind = actor.kind === 'owner' && input.kind === 'check' ? 'acceptance' : input.kind;
        // a claim that names no source is about the attempt's source as it is now
        const source = input.source ?? attempt.source;
        record = { id: ids.verificationId!, attemptId: attempt.id, kind, method: input.method, ...(input.scope ? { scope: input.scope } : {}), result: input.result, provenance: cls, performer: actor, at: this.now(), ...(source ? { source } : {}), ...(input.command ? { command: input.command } : {}), ...(input.exitCode !== undefined ? { exitCode: input.exitCode } : {}), ...(input.summary ? { summary: input.summary } : {}), evidenceIds: input.evidenceIds };
        d.verifications.push(record);
        return { text: `${actor.label} recorded ${kind === 'check' ? 'a check' : kind === 'waiver' ? 'a waiver' : input.result === 'passed' ? 'an acceptance' : 'a rejection'} on ${this.keyOf(d)} attempt ${attempt.number}: ${input.method}, ${input.result} (${cls}).`, refs: { attemptId: attempt.id, verificationId: record.id } };
      });
      return { issue, verification: record };
    }, (ids) => { const issue = this.get(projectId, id); return { issue, verification: issue.verifications.find((v) => v.id === ids.verificationId)! }; });
    return { ...r.value, replayed: r.replayed };
  }

  /**
   * Reads the linked tasks' integration records from the team service and records each as an observed change on the
   * attempt its link belongs to. Observed because the service read it from the team's own record (built from the worktree),
   * whoever asked; a task's report alone is never read as integration.
   */
  syncIntegrations(projectId: string, id: string, actor: IssueActor): Issue {
    const issue = this.get(projectId, id);
    const found: Array<{ attemptId?: string; change: Extract<ChangeRef, { kind: 'integration' }> }> = [];
    const known = new Set(issue.attempts.flatMap((a) => a.changes.filter((c): c is Extract<ChangeRef, { kind: 'integration' }> => c.kind === 'integration' && c.observed).map((c) => c.integrationId)));
    for (const l of issue.links) {
      if (l.kind !== 'task' || l.removedAt) continue;
      let task: IssueTaskSummary | undefined;
      try { task = this.deps.teams?.task(l.ref.teamId!, l.ref.taskId!); } catch { task = undefined; }
      for (const rec of task?.integrations ?? []) {
        if (known.has(rec.id)) continue;
        const files = rec.integrated.filter((f) => !/conflict|fail|skip|error/i.test(f.outcome) && f.after !== undefined).map((f) => ({ path: f.path, after: f.after ?? null }));
        if (!files.length) continue;
        known.add(rec.id);
        found.push({ ...(l.attemptId ? { attemptId: l.attemptId } : {}), change: { kind: 'integration', teamId: task!.teamId, taskId: task!.taskId, integrationId: rec.id, at: rec.at, files: files.slice(0, 200), observed: true } });
      }
    }
    if (!found.length) return issue;
    return this.mutate(projectId, id, undefined, actor, 'attempt.integration', (d) => {
      for (const f of found) {
        const a = (f.attemptId ? d.attempts.find((x) => x.id === f.attemptId) : undefined) ?? this.ensureAttempt(d, actor);
        if (a.changes.length < ISSUE_LIMITS.changes) a.changes.push(f.change);
      }
      return { text: `Lattice Aspect recorded ${found.length} observed integration${found.length === 1 ? '' : 's'} into the project for ${this.keyOf(d)}, from the linked tasks' own records.` };
    });
  }

  // ================================================================ evidence

  private queue<T>(key: string, work: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(key) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(work);
    this.queues.set(key, next.catch(() => undefined));
    return next;
  }
  private evidenceRoom(issue: Issue) {
    if (issue.evidence.filter((e) => !e.removed && e.blob).length >= EVIDENCE_LIMITS.perIssueFiles) throw coded(`An issue keeps at most ${EVIDENCE_LIMITS.perIssueFiles} files of evidence. Remove one first; nothing was kept.`, 'TOO_LARGE');
  }
  private async addBlob(projectId: string, id: string, idempotencyKey: string, actor: IssueActor, meta: { name: string; kind: EvidenceRecord['kind']; origin: EvidenceRecord['origin']; attemptId?: string }, put: (holder: string) => Promise<{ sha256: string; bytes: number; type: string; image?: boolean }>): Promise<Keyed<{ issue: Issue; evidence: EvidenceRecord }>> {
    this.actor(actor);
    return this.queue(`${projectId}/${id}`, async () => {
      const scope = `evidence:${actor.kind}:${actor.id}:${idempotencyKey}`, hash = IssuesStore.payloadHash(canonical({ projectId, id, name: meta.name, origin: meta.origin }));
      const prior = this.store.ledgerGet(scope);
      if (prior && prior.hash !== hash) throw coded('This request key was already used for a different request. Nothing was changed.', 'CONFLICT');
      const issue = this.get(projectId, id);
      const evidenceId = prior?.result.evidenceId ?? newId('evd');
      const done = issue.evidence.find((e) => e.id === evidenceId);
      if (done) return { issue, evidence: done, replayed: true };
      if (meta.attemptId && !issue.attempts.some((a) => a.id === meta.attemptId)) throw coded('That attempt is not on this issue.', 'NOT_FOUND');
      this.evidenceRoom(issue);
      this.store.ledgerPut({ scope, hash, state: 'pending', result: { evidenceId } });
      const holder = `${projectId}/${id}:${evidenceId}`;
      let blob: Awaited<ReturnType<typeof put>>;
      try { blob = await put(holder); }
      catch (error) { this.store.ledgerDrop(scope); throw error; }
      this.deps.faults?.afterEvidenceBlob?.();
      let record!: EvidenceRecord;
      const updated = this.mutate(projectId, id, undefined, actor, 'evidence.add', (d) => {
        this.evidenceRoom(d);
        record = { id: evidenceId, kind: meta.kind === 'file' && blob.image ? 'screenshot' : meta.kind, name: meta.name, blob, origin: meta.origin, ...(meta.attemptId ? { attemptId: meta.attemptId } : {}), addedAt: this.now(), addedBy: actor, provenance: factProvenanceOf(actor) };
        d.evidence.push(record);
        return { text: `${actor.label} added evidence "${clip(meta.name, 80)}" to ${this.keyOf(d)} (${blob.type}, ${blob.bytes} bytes).`, refs: { evidenceId } };
      });
      this.store.ledgerPut({ scope, hash, state: 'done', result: { evidenceId } });
      return { issue: updated, evidence: record, replayed: !!prior };
    });
  }

  /** An uploaded file or screenshot (streamed, counted, refused past a limit). */
  addEvidenceUpload(projectId: string, id: string, input: { name: string; body: ReadableStream<Uint8Array> | Uint8Array | null | undefined; declared?: number; idempotencyKey: string; attemptId?: string }, actor: IssueActor): Promise<Keyed<{ issue: Issue; evidence: EvidenceRecord }>> {
    const name = safeAttachmentName(input.name);
    return this.addBlob(projectId, id, input.idempotencyKey, actor, { name, kind: 'file', origin: { kind: 'upload' }, ...(input.attemptId ? { attemptId: input.attemptId } : {}) }, (holder) => this.evidence.put(projectId, `${projectId}/${id}`, holder, name, input.body, input.declared));
  }

  /** A conversation's attachment, copied into the issue's own store (copy-on-attach): it outlives the conversation's. */
  addEvidenceFromAttachment(projectId: string, id: string, input: z.infer<typeof evidenceAttachmentSchema>, actor: IssueActor): Promise<Keyed<{ issue: Issue; evidence: EvidenceRecord }>> {
    if (!this.deps.attachments) throw coded('Attachments are not available here.', 'UNAVAILABLE');
    const rec = this.deps.attachments.get(input.conversationKind, input.conversationId, input.attachmentId);
    const file = this.deps.attachments.pathOf(input.conversationKind, input.conversationId, rec);
    if (!fs.existsSync(file)) throw coded('That attachment is no longer kept.', 'GONE');
    return this.addBlob(projectId, id, input.idempotencyKey, actor, { name: rec.name, kind: 'file', origin: { kind: 'attachment', conversationKind: input.conversationKind, conversationId: input.conversationId, attachmentId: input.attachmentId }, ...(input.attemptId ? { attemptId: input.attemptId } : {}) }, (holder) => this.evidence.copy(projectId, `${projectId}/${id}`, holder, rec.name, file));
  }

  /** A retained copy of a message excerpt, test output or a log excerpt (bounded; the rest is cut and says so). */
  addEvidenceText(projectId: string, id: string, input: z.infer<typeof evidenceTextSchema>, actor: IssueActor): Keyed<{ issue: Issue; evidence: EvidenceRecord }> {
    this.actor(actor);
    let record!: EvidenceRecord;
    const r = this.keyed('evidence-text', actor, input.idempotencyKey, { projectId, id, ...input }, () => ({ evidenceId: newId('evd') }), (ids) => {
      const prior = this.get(projectId, id).evidence.find((e) => e.id === ids.evidenceId);
      if (prior) { record = prior; return this.get(projectId, id); }
      return this.mutate(projectId, id, undefined, actor, 'evidence.add', (d) => {
        if (d.evidence.filter((e) => !e.removed).length >= EVIDENCE_LIMITS.perIssueFiles * 2) throw coded('This issue keeps as much evidence as it may. Remove some first.', 'TOO_LARGE');
        if (input.attemptId && !d.attempts.some((a) => a.id === input.attemptId)) throw coded('That attempt is not on this issue.', 'NOT_FOUND');
        const truncated = input.text.length > EVIDENCE_LIMITS.excerptChars;
        record = { id: ids.evidenceId!, kind: input.kind, name: input.name, text: truncated ? input.text.slice(0, EVIDENCE_LIMITS.excerptChars) : input.text, ...(truncated ? { truncated: true } : {}), origin: input.message ? { kind: 'message', conversationKind: input.message.conversationKind, conversationId: input.message.id, ...(input.message.seq !== undefined ? { seq: input.message.seq } : {}), ...(input.message.provider ? { provider: input.message.provider } : {}), ...(input.message.event ? { event: input.message.event } : {}), ...(input.message.label ? { label: input.message.label } : {}) } : { kind: 'text' }, ...(input.attemptId ? { attemptId: input.attemptId } : {}), addedAt: this.now(), addedBy: actor, provenance: factProvenanceOf(actor) };
        d.evidence.push(record);
        return { text: `${actor.label} kept ${input.kind.replace('-', ' ')} "${clip(input.name, 80)}" on ${this.keyOf(d)}${truncated ? ' (cut to the limit)' : ''}.`, refs: { evidenceId: record.id } };
      });
    }, (ids) => { const issue = this.get(projectId, id); record = issue.evidence.find((e) => e.id === ids.evidenceId)!; return issue; });
    return { issue: r.value, evidence: record, replayed: r.replayed };
  }

  /** The issue's evidence, without bytes or paths; for an agent, excerpts are cut to EVIDENCE_LIMITS.agentExcerptChars. */
  listEvidence(projectId: string, id: string, opts: { agent?: boolean } = {}): Array<EvidenceRecord & { available: boolean }> {
    return this.get(projectId, id).evidence.map((e) => ({ ...e, ...(e.text && opts.agent && e.text.length > EVIDENCE_LIMITS.agentExcerptChars ? { text: e.text.slice(0, EVIDENCE_LIMITS.agentExcerptChars), truncated: true } : {}), available: !e.removed && (!e.blob || fs.existsSync(this.evidence.pathOf(projectId, e.blob.sha256))) }));
  }
  /** One excerpt, bounded (an agent fetches more on demand, never more than the record keeps). */
  evidenceExcerpt(projectId: string, id: string, evidenceId: string, opts: { offset?: number; max?: number } = {}): { id: string; text: string; offset: number; total: number; more: boolean } {
    const e = this.get(projectId, id).evidence.find((x) => x.id === evidenceId);
    if (!e) throw coded('Evidence not found.', 'NOT_FOUND');
    if (e.removed) throw coded('This evidence was removed; only its record is kept.', 'GONE');
    if (e.text === undefined) throw coded('This evidence is a file: download it.', 'BAD_REQUEST');
    const offset = Math.max(0, opts.offset ?? 0), max = Math.min(opts.max ?? EVIDENCE_LIMITS.previewChars, EVIDENCE_LIMITS.excerptChars);
    const text = e.text.slice(offset, offset + max);
    return { id: e.id, text, offset, total: e.text.length, more: offset + max < e.text.length };
  }
  /** What a download serves: the file inside the store (never named to the caller), the safe name and the type. */
  evidenceFile(projectId: string, id: string, evidenceId: string): { file: string; name: string; type: string; image: boolean; bytes: number } {
    const e = this.get(projectId, id).evidence.find((x) => x.id === evidenceId);
    if (!e) throw coded('Evidence not found.', 'NOT_FOUND');
    if (e.removed) throw coded('This evidence was removed; only its record is kept.', 'GONE');
    if (!e.blob) throw coded('This evidence is text: read its excerpt.', 'BAD_REQUEST');
    const file = this.evidence.pathOf(projectId, e.blob.sha256);
    if (!fs.existsSync(file)) throw coded('This evidence\'s bytes are no longer kept.', 'GONE');
    return { file, name: e.name, type: e.blob.type, image: !!e.blob.image, bytes: e.blob.bytes };
  }
  /** Removes evidence: an attributable tombstone stays on the issue and the bytes become unavailable (shared bytes stay for the others). */
  removeEvidence(projectId: string, id: string, evidenceId: string, reason: string, actor: IssueActor): Issue {
    this.actor(actor);
    const out: { released?: EvidenceRecord } = {};
    const issue = this.mutate(projectId, id, undefined, actor, 'evidence.remove', (d) => {
      const e = d.evidence.find((x) => x.id === evidenceId);
      if (!e) throw coded('Evidence not found.', 'NOT_FOUND');
      if (e.removed) return undefined;
      e.removed = { at: this.now(), by: actor, reason: clip(reason, ISSUE_LIMITS.reason) };
      if (e.text !== undefined) { e.text = ''; delete e.truncated; }
      out.released = e;
      return { text: `${actor.label} removed evidence "${clip(e.name, 80)}" from ${this.keyOf(d)}: ${reason}. Its record stays; its contents are no longer available.`, refs: { evidenceId } };
    });
    if (out.released?.blob) this.evidence.release(projectId, out.released.blob.sha256, `${projectId}/${id}:${evidenceId}`);
    return issue;
  }

  // ================================================================ work on this (section 5)

  /** The compact brief a task gets, and an agent reads first. */
  brief(projectId: string, id: string, evidenceIds?: readonly string[]): string {
    const issue = this.get(projectId, id);
    const version = issue.targetVersionId ? this.store.versions(projectId).find((v) => v.id === issue.targetVersionId)?.label : undefined;
    const evidence = issue.evidence.filter((e) => !e.removed && (!evidenceIds || evidenceIds.includes(e.id)));
    return taskBrief({ key: this.keyOf(issue), issue, projectName: this.projectName(projectId), ...(version ? { targetVersion: version } : {}), evidence, maxChars: Math.min(5000, TEAM_LIMITS.detail) });
  }

  /** What Work on this would create: nothing is created, started or sent by a preview. */
  workPreview(projectId: string, id: string, input: WorkPreviewInput): WorkPreview {
    const issue = this.get(projectId, id);
    if (!this.deps.teams) throw coded('Team Workspaces are not available here.', 'UNAVAILABLE');
    const team = this.deps.teams.team(input.teamId);
    if (!team) throw coded('That team was not found.', 'NOT_FOUND');
    if (team.archived) throw coded('That team is archived. Restore it, or pick another team.', 'CONFLICT');
    for (const e of input.evidenceIds) if (!issue.evidence.some((x) => x.id === e && !x.removed)) throw coded('A piece of evidence it names is not on this issue.', 'BAD_REQUEST');
    const key = this.keyOf(issue), warnings: string[] = [];
    if (team.projectId !== issue.projectId) warnings.push(team.projectId ? `${team.name} works on another project.` : `${team.name} is not bound to a project.`);
    if (team.running) warnings.push(`${team.name} has a Team Run running, so the task is created paused: nothing picks it up until you resume it.`);
    if (!issue.details.acceptance.length) warnings.push('The issue has no acceptance criteria yet.');
    const existing = issue.links.filter((l) => l.kind === 'task' && !l.removedAt).map((l) => this.taskView(l));
    return {
      team: { id: team.id, name: team.name, ...(team.projectId ? { projectId: team.projectId } : {}), running: team.running },
      kind: input.kind, title: clip(input.title || `${key}: ${issue.title}`, TEAM_LIMITS.title), brief: this.brief(projectId, id, input.evidenceIds.length ? input.evidenceIds : undefined),
      acceptance: issue.details.acceptance.slice(0, TEAM_LIMITS.criteria).map((c) => clip(c, TEAM_LIMITS.criterion)),
      evidence: issue.evidence.filter((e) => input.evidenceIds.includes(e.id)).map((e) => ({ id: e.id, name: e.name, kind: e.kind })),
      existing, paused: team.running, warnings,
    };
  }

  /**
   * Work on this: creates a task in the team (through the team service's own idempotent createTask) and links it, as one
   * recoverable operation. The outbox entry is written before the task, the task is created under the entry's key, then the
   * entry, then the link: a crash anywhere is finished by recover() at start, with one task and one link, and no success is
   * reported before both are written. Creating or linking a task never starts an agent or dispatches work.
   */
  workCreate(projectId: string, id: string, input: z.infer<typeof workCreateSchema>, actor: IssueActor): Keyed<{ issue: Issue; task: IssueTaskView }> {
    this.actor(actor);
    if (!this.deps.teams) throw coded('Team Workspaces are not available here.', 'UNAVAILABLE');
    const teams = this.deps.teams;
    const r = this.keyed('work', actor, input.idempotencyKey, { projectId, id, ...input }, () => ({ outboxId: newId('obx') }), (ids) => {
      let entry = this.store.outbox().find((e) => e.id === ids.outboxId);
      if (!entry) {
        const issue = this.get(projectId, id);
        if (issue.revision !== input.expectedRevision) throw this.conflict(issue);
        if (!isOpenStatus(issue.status)) throw coded(`${this.keyOf(issue)} is ${ISSUE_STATUS_LABEL[issue.status]}. Reopen it to work on it.`, 'CONFLICT');
        const preview = this.workPreview(projectId, id, input);
        entry = { id: ids.outboxId!, key: input.idempotencyKey, state: 'pending', projectId, issueId: id, teamId: input.teamId, taskKey: `issue-work:${ids.outboxId}`, input: { title: preview.title, detail: preview.brief, acceptance: preview.acceptance, kind: input.kind, paused: preview.paused }, by: actor, createdAt: this.now(), updatedAt: this.now() };
        this.store.writeOutbox([...this.store.outbox(), entry]);
      }
      const task = this.finishWork(entry, teams);
      return { issue: this.get(projectId, id), task };
    }, (ids) => {
      const entry = this.store.outbox().find((e) => e.id === ids.outboxId);
      const issue = this.get(projectId, id), link = issue.links.find((l) => l.kind === 'task' && entry?.taskId && l.ref.taskId === entry.taskId);
      if (!link) throw coded('That request did not finish; it is recovered when Lattice Aspect starts.', 'UNAVAILABLE');
      return { issue, task: this.taskView(link) };
    }, { keepOnError: (ids) => this.store.outbox().some((e) => e.id === ids.outboxId && e.state !== 'abandoned') });
    return { ...r.value, replayed: r.replayed };
  }
  private finishWork(entry: OutboxEntry, teams: IssueTeamsPort): IssueTaskView {
    const save = (patch: Partial<OutboxEntry>) => { Object.assign(entry, patch, { updatedAt: this.now() }); this.store.writeOutbox(this.store.outbox().map((e) => (e.id === entry.id ? entry : e))); };
    if (entry.state === 'pending') {
      this.deps.faults?.beforeTaskCreated?.(entry);
      let task: IssueTaskSummary;
      try { task = teams.taskByKey(entry.teamId, entry.taskKey) ?? teams.createTask(entry.teamId, { key: entry.taskKey, ...entry.input }); }
      catch (error) { save({ state: 'abandoned', note: `The team refused the task: ${(error as Error).message}` }); throw error; }
      save({ state: 'task-created', taskId: task.taskId });
      this.deps.faults?.afterTaskCreated?.(entry);
    }
    const task = teams.task(entry.teamId, entry.taskId!);
    if (!task) { save({ state: 'abandoned', note: 'The task it created no longer exists.' }); throw coded('The task was created but no longer exists. Nothing was linked.', 'GONE'); }
    const actor = entry.by;
    let issue = this.get(entry.projectId, entry.issueId);
    if (!issue.links.some((l) => l.kind === 'task' && !l.removedAt && l.ref.taskId === task.taskId && l.ref.teamId === task.teamId)) {
      issue = this.mutate(entry.projectId, entry.issueId, undefined, actor, 'issue.work', (d) => {
        const attempt = this.ensureAttempt(d, actor);
        d.links.push({ id: newId('lnk'), kind: 'task', attemptId: attempt.id, ref: { teamId: task.teamId, taskId: task.taskId }, summary: { title: task.title, status: task.status, teamName: task.teamName, number: task.number, kind: task.kind, ...(task.owner ? { owner: task.owner } : {}) }, addedAt: this.now(), addedBy: actor });
        if (d.status === 'inbox' || d.status === 'backlog' || d.status === 'ready') this.moveStatus(d, 'in-progress', actor, `Work on this: T${task.number} in ${task.teamName}.`);
        return { text: `${actor.label} created T${task.number} "${clip(task.title, 80)}" in ${task.teamName} for ${this.keyOf(d)} and linked it${entry.input.paused ? ' (paused: a Team Run is running there)' : ''}. Nothing was started.`, refs: { teamId: task.teamId, taskId: task.taskId } };
      });
    }
    try { teams.linkIssue(task.teamId, task.taskId, { issueId: issue.id, projectId: issue.projectId, key: this.keyOf(issue), at: this.now() }); } catch { /* the issue's side is the record */ }
    save({ state: 'done' });
    const link = issue.links.find((l) => l.kind === 'task' && !l.removedAt && l.ref.taskId === task.taskId)!;
    return this.taskView(link);
  }

  /**
   * At start: Work on this entries an interruption left are finished (the task created under the entry's key is found,
   * never made twice, and linked) or, when no task was created, abandoned with a note (nothing is created at start that the
   * owner did not see finish; his retry makes it fresh); evidence holders a crash left without a record are let go.
   */
  recover(): { finished: number; abandoned: number; evidenceReleased: number } {
    let finished = 0, abandoned = 0;
    const teams = this.deps.teams;
    for (const entry of this.store.outbox().filter((e) => e.state === 'pending' || e.state === 'task-created')) {
      try {
        if (!teams) continue;
        if (entry.state === 'pending' && !teams.taskByKey(entry.teamId, entry.taskKey)) {
          Object.assign(entry, { state: 'abandoned', note: 'Lattice Aspect stopped before the task was created. Nothing was created; ask again if you still want it.', updatedAt: this.now() });
          this.store.writeOutbox(this.store.outbox().map((e) => (e.id === entry.id ? entry : e)));
          for (const scope of [`work:${entry.by.kind}:${entry.by.id}:${entry.key}`]) this.store.ledgerDrop(scope);
          abandoned++;
          continue;
        }
        if (entry.state === 'pending') { const t = teams.taskByKey(entry.teamId, entry.taskKey)!; Object.assign(entry, { state: 'task-created', taskId: t.taskId }); this.store.writeOutbox(this.store.outbox().map((e) => (e.id === entry.id ? entry : e))); }
        this.finishWork(entry, teams);
        const scope = `work:${entry.by.kind}:${entry.by.id}:${entry.key}`, line = this.store.ledgerGet(scope);
        if (line?.state === 'pending') this.store.ledgerPut({ scope, hash: line.hash, state: 'done', result: line.result });
        finished++;
      } catch (error) { console.warn(`[issues] a Work on this entry could not be finished: ${(error as Error).message}`); }
    }
    const { released } = this.evidence.reconcile((holder) => {
      const m = /^([A-Za-z0-9_-]+)\/([A-Za-z0-9_-]+):([A-Za-z0-9_-]+)$/.exec(holder);
      if (!m) return true;
      const issue = this.store.meta(m[1]!) ? this.store.issue(m[1]!, m[2]!) : undefined;
      return !!issue?.evidence.some((e) => e.id === m[3] && !e.removed);
    });
    return { finished, abandoned, evidenceReleased: released };
  }

  // ================================================================ planned versions

  versions(projectId: string): PlannedVersion[] { return this.store.meta(projectId) ? this.store.versions(projectId) : []; }
  createVersion(projectId: string, input: z.infer<typeof versionCreateSchema>, actor: IssueActor): Keyed<{ version: PlannedVersion }> {
    this.actor(actor);
    this.ensureMeta(projectId);
    const r = this.keyed('version', actor, input.idempotencyKey, { projectId, ...input }, () => ({ versionId: newId('ver') }), (ids) => {
      const list = this.store.versions(projectId), have = list.find((v) => v.id === ids.versionId);
      if (have) return have;
      if (list.length >= ISSUE_LIMITS.versions) throw coded(`A project keeps at most ${ISSUE_LIMITS.versions} planned versions.`, 'TOO_LARGE');
      if (list.some((v) => v.label.toLowerCase() === input.label.toLowerCase())) throw coded(`There is already a version called ${input.label}.`, 'CONFLICT');
      const at = this.now(), v: PlannedVersion = { id: ids.versionId!, projectId, label: input.label, notesDraft: input.notesDraft, state: input.state, createdAt: at, updatedAt: at, createdBy: actor, revision: 1 };
      this.store.writeVersions(projectId, [...list, v]);
      this.act(projectId, actor, 'version.create', { versionId: v.id }, `${actor.label} planned version ${v.label}.`);
      this.emit(projectId, 'version', 'create', { versionId: v.id }, actor);
      return v;
    }, (ids) => this.store.versions(projectId).find((v) => v.id === ids.versionId)!);
    return { version: r.value, replayed: r.replayed };
  }
  updateVersion(projectId: string, versionId: string, input: z.infer<typeof versionUpdateSchema>, actor: IssueActor): PlannedVersion {
    this.actor(actor);
    const list = this.store.versions(projectId), cur = list.find((v) => v.id === versionId);
    if (!cur) throw coded('Planned version not found.', 'NOT_FOUND');
    if (cur.revision !== input.expectedRevision) throw coded(`Version ${cur.label} was changed elsewhere since it was opened.`, 'CONFLICT', { current: cur });
    if (input.label && input.label.toLowerCase() !== cur.label.toLowerCase() && list.some((v) => v.label.toLowerCase() === input.label!.toLowerCase())) throw coded(`There is already a version called ${input.label}.`, 'CONFLICT');
    const next: PlannedVersion = { ...cur, ...(input.label ? { label: input.label } : {}), ...(input.notesDraft !== undefined ? { notesDraft: input.notesDraft } : {}), ...(input.state ? { state: input.state } : {}), updatedAt: this.now(), revision: cur.revision + 1 };
    this.store.writeVersions(projectId, list.map((v) => (v.id === versionId ? next : v)));
    this.act(projectId, actor, 'version.update', { versionId }, `${actor.label} edited version ${next.label}.`);
    this.emit(projectId, 'version', 'update', { versionId }, actor);
    return next;
  }
  /** Moves the unfinished issues planned for one version to another: only those issues change; no build changes. */
  moveUnfinished(projectId: string, fromId: string, toId: string, actor: IssueActor): { moved: string[] } {
    this.actor(actor);
    const list = this.store.versions(projectId), from = list.find((v) => v.id === fromId), to = list.find((v) => v.id === toId);
    if (!from || !to) throw coded('Planned version not found.', 'NOT_FOUND');
    const moved: string[] = [];
    for (const e of [...this.store.index(projectId).values()]) {
      if (e.targetVersionId !== fromId || !OPEN_STATUSES.includes(e.status) || e.archived) continue;
      this.mutate(projectId, e.id, undefined, actor, 'issue.update', (d) => { d.targetVersionId = toId; return { text: `${actor.label} moved ${this.keyOf(d)} from ${from.label} to ${to.label} (unfinished).`, refs: { versionId: toId } }; });
      moved.push(e.id);
    }
    this.emit(projectId, 'version', 'move', { versionId: toId }, actor);
    return { moved };
  }
  /** Planned against actually built: the issues planned for the version, and the builds and releases tied to it. */
  versionView(projectId: string, versionId: string): VersionView {
    const version = this.store.versions(projectId).find((v) => v.id === versionId);
    if (!version) throw coded('Planned version not found.', 'NOT_FOUND');
    const releases = this.store.releases(projectId).filter((r) => r.versionId === versionId);
    const buildIds = new Set(releases.flatMap((r) => r.buildIds));
    const built = this.builds(projectId).filter((b) => b.versionId === versionId || buildIds.has(b.buildId)).map((b) => ({ buildId: b.buildId, label: b.label, builtAt: b.builtAt, membership: effectiveMembership(b) }));
    return { version, planned: this.list({ projectId, targetVersionId: versionId, limit: ISSUE_LIMITS.page.max }).items, built, releases: releases.map((r) => ({ id: r.id, label: r.label, channel: r.channel, state: r.state })) };
  }

  // ================================================================ builds

  listBuilds(projectId: string): BuildRecord[] { return this.store.meta(projectId) ? [...this.builds(projectId)].reverse() : []; }
  /**
   * G1 (2026-11-20; assignment sections 7 and 9: bounded reads, long lists paged): a project's builds newest first, a page at
   * a time (`cursor` is the offset a previous page gave). The page's routes and the touch view read through this.
   */
  buildsPage(projectId: string, q: { cursor?: string; limit?: number } = {}): { builds: BuildRecord[]; page: RecordsPage } {
    return paged(this.listBuilds(projectId), q, 'builds');
  }
  /** Receipts or observations newest first, a page at a time (the runtime view holds only the newest 200 of each). */
  runtimePage(projectId: string, kind: 'receipts', q?: { cursor?: string; limit?: number }): { receipts: InstallReceipt[]; page: RecordsPage };
  runtimePage(projectId: string, kind: 'observations', q?: { cursor?: string; limit?: number }): { observations: RuntimeObservation[]; page: RecordsPage };
  runtimePage(projectId: string, kind: 'receipts' | 'observations', q: { cursor?: string; limit?: number } = {}): Record<string, unknown> {
    const rt = this.store.meta(projectId) ? this.store.runtime(projectId) : { receipts: [], observations: [] };
    const r = paged([...(kind === 'receipts' ? rt.receipts : rt.observations)].reverse() as unknown[], q, kind);
    return { [kind]: r.builds, page: r.page };
  }
  /** A build by its internal id, its build id or its label (B105). */
  build(projectId: string, ref: string): BuildRecord {
    const b = this.builds(projectId).find((x) => x.id === ref || x.buildId === ref || x.label.toLowerCase() === ref.toLowerCase());
    if (!b) throw coded('Build not found.', 'NOT_FOUND');
    return b;
  }
  private buildFileId(buildId: string) { return `b_${createHash('sha256').update(buildId).digest('hex').slice(0, 24)}`; }

  private takeBuild(fact: BuildFact, actor: IssueActor, observed: boolean, extra: { asserted?: ManualBuild['issues']; versionId?: string } = {}): Keyed<{ build: BuildRecord }> {
    const projectId = fact.projectId, meta = this.ensureMeta(projectId, { requireRegistered: !observed });
    const fileId = this.buildFileId(fact.buildId), existing = this.store.build(projectId, fileId);
    const { projectId: _p, ...facts } = fact;
    if (existing) {
      const same = canonical({ builtAt: existing.builtAt, source: existing.source, artifacts: existing.artifacts, ancestry: existing.ancestry }) === canonical({ builtAt: fact.builtAt, source: fact.source, artifacts: fact.artifacts, ancestry: fact.ancestry });
      if (!same) throw coded(`Build ${existing.label} is already recorded under that build id with different contents. Nothing was changed: different bytes get a new build id.`, 'CONFLICT');
      return { build: existing, replayed: true };
    }
    if (this.builds(projectId).length >= ISSUE_LIMITS.buildsPerProject) throw coded(`A project keeps at most ${ISSUE_LIMITS.buildsPerProject} builds.`, 'TOO_LARGE');
    if (extra.versionId && !this.store.versions(projectId).some((v) => v.id === extra.versionId)) throw coded('That planned version is not in this project.', 'BAD_REQUEST');
    // observed integrations first, so membership reads them (the linked tasks of issues with an attempt)
    const index = this.store.index(projectId);
    if (observed) for (const e of index.values()) if (e.teamIds.length && !e.archived) { try { this.syncIntegrations(projectId, e.id, actor); } catch { /* the build is still recorded */ } }
    // an issue asserted into a manual build is held through an attempt: one with none gets its first attempt now
    for (const a of extra.asserted ?? []) {
      if (!index.has(a.issueId)) throw coded('An issue it names is not in this project.', 'BAD_REQUEST');
      if (!a.attemptId && !this.get(projectId, a.issueId).attempts.length) this.mutate(projectId, a.issueId, undefined, actor, 'attempt.start', (d) => { const at = this.newAttempt(d, actor, { reason: `Recorded as included in a build by ${actor.label}.` }); return { text: `${actor.label} recorded ${this.keyOf(d)} as included in a build; attempt ${at.number} holds it.`, refs: { attemptId: at.id } }; });
    }
    const named = new Set(fact.ancestry.flatMap((c) => c.issueKeys).map((k) => { try { return this.resolveKey(k, projectId).id; } catch { return ''; } }).filter(Boolean));
    const issues = [...index.values()].filter((e) => e.attempt || named.has(e.id) || extra.asserted?.some((a) => a.issueId === e.id)).map((e) => this.store.issue(projectId, e.id)).filter((i): i is Issue => !!i);
    const prior = this.builds(projectId).filter((b) => b.builtAt < fact.builtAt);
    const previous = (fact.previousBuildCommit ? prior.filter((b) => b.source.commit && fact.previousBuildCommit!.startsWith(b.source.commit.slice(0, 7))).at(-1) : undefined) ?? prior.at(-1);
    const { membership, verification } = computeMembership({ fact, observed, issues, keyOf: (i) => this.keyOf(i), resolveKey: (k) => { try { return this.resolveKey(k, projectId); } catch { return undefined; } }, ...(previous ? { previous } : {}), checks: this.store.checks() });
    for (const a of extra.asserted ?? []) {
      const issue = issues.find((i) => i.id === a.issueId);
      if (!issue) throw coded('An issue it names is not in this project.', 'BAD_REQUEST');
      const attempt = a.attemptId ? issue.attempts.find((x) => x.id === a.attemptId) : currentAttempt(issue);
      if (!attempt) throw coded(`${this.keyOf(issue)} has no attempt to include.`, 'BAD_REQUEST');
      const at = membership.findIndex((m) => m.issueId === issue.id && m.attemptId === attempt.id);
      const row = { issueId: issue.id, issueKey: this.keyOf(issue), attemptId: attempt.id, attemptNumber: attempt.number, basis: 'manual' as const, certainty: 'manual' as const, why: a.note ?? `asserted by ${actor.label} when the build was recorded` };
      if (at >= 0) membership[at] = { ...membership[at]!, ...row }; else membership.push(row);
    }
    // the number is allocated when the build is first recorded, written before the build: a crash skips it, never reuses it
    const number = meta.nextBuildNumber, at = this.now();
    this.store.writeMeta({ ...this.store.meta(projectId)!, nextBuildNumber: number + 1, updatedAt: at });
    const build: BuildRecord = {
      schema: ISSUES_SCHEMA_VERSION, id: fileId, buildId: fact.buildId, projectId, number, label: `B${number}`, builtAt: fact.builtAt, recordedAt: at,
      provenance: factProvenanceOf(actor), recordedBy: actor, ...(facts.repository ? { repository: facts.repository } : {}), source: fact.source,
      components: fact.components, artifacts: fact.artifacts, ancestry: fact.ancestry, ...(fact.previousBuildCommit ? { previousBuildCommit: fact.previousBuildCommit } : {}),
      membership, corrections: [], verification, ...(extra.versionId ? { versionId: extra.versionId } : {}),
    };
    this.store.writeBuild(build);
    this.act(projectId, actor, 'build.record', { buildId: build.buildId }, `${observed ? 'Observed' : `${actor.label} recorded`} build ${build.label}${fact.source.commit ? ` at ${fact.source.commit.slice(0, 10)}${fact.source.dirty ? ' with uncommitted changes' : ''}` : ''}: ${membership.filter((m) => m.certainty !== 'excluded').length} issue attempt${membership.length === 1 ? '' : 's'} in it.`);
    for (const m of membership.slice(0, 200)) this.act(projectId, actor, 'build.member', { buildId: build.buildId, issueId: m.issueId, key: m.issueKey, attemptId: m.attemptId }, `${m.issueKey} attempt ${m.attemptNumber}: ${m.certainty} in ${build.label} (${m.basis}; ${m.why}).`);
    this.emit(projectId, 'build', 'record', { buildId: build.buildId }, actor);
    return { build, replayed: false };
  }

  /** Manual or structured recording of a build for any registered project: labelled by the recorder's provenance. */
  recordBuild(projectId: string, input: ManualBuild, actor: IssueActor): Keyed<{ build: BuildRecord }> {
    this.actor(actor);
    const { idempotencyKey, issues, versionId, ...rest } = input;
    const fact = buildFactSchema.parse({ ...rest, projectId });
    const r = this.keyed('build', actor, idempotencyKey, { projectId, ...input }, () => ({ buildId: fact.buildId }), () => this.takeBuild(fact, actor, false, { asserted: issues, ...(versionId ? { versionId } : {}) }).build, () => this.build(projectId, fact.buildId));
    return { build: r.value, replayed: r.replayed };
  }

  /** Attributable reconciliation of a build's membership, appended: "confirmed" from a person is kept as asserted (manual). */
  reconcileBuild(projectId: string, ref: string, input: z.infer<typeof membershipCorrectionSchema>, actor: IssueActor): BuildRecord {
    this.actor(actor);
    if (actor.kind !== 'owner') throw coded('Only the owner reconciles a build\'s contents.', 'FORBIDDEN');
    const build = this.build(projectId, ref), issue = this.get(projectId, input.issueId);
    const attemptId = input.attemptId ?? build.membership.find((m) => m.issueId === issue.id)?.attemptId ?? currentAttempt(issue)?.id;
    if (!attemptId || !issue.attempts.some((a) => a.id === attemptId)) throw coded('That attempt is not on this issue.', 'NOT_FOUND');
    const certainty = input.certainty === 'confirmed' ? 'manual' : input.certainty;
    const next: BuildRecord = { ...build, corrections: [...build.corrections, { id: newId('cor'), issueId: issue.id, attemptId, certainty, basis: certainty === 'manual' ? 'manual' : (build.membership.find((m) => m.issueId === issue.id && m.attemptId === attemptId)?.basis ?? 'manual'), note: input.note, by: actor, at: this.now() }] };
    this.store.writeBuild(next);
    this.act(projectId, actor, 'build.reconcile', { buildId: build.buildId, issueId: issue.id, key: this.keyOf(issue), attemptId }, `${actor.label} reconciled ${this.keyOf(issue)} in ${build.label}: ${certainty} (${input.note}).`);
    this.emit(projectId, 'build', 'reconcile', { buildId: build.buildId, issueId: issue.id }, actor);
    return next;
  }

  // ================================================================ releases

  listReleases(projectId: string): ReleaseRecord[] { return this.store.meta(projectId) ? this.store.releases(projectId) : []; }
  private releaseOf(projectId: string, releaseId: string): ReleaseRecord { const r = this.store.releases(projectId).find((x) => x.id === releaseId); if (!r) throw coded('Release not found.', 'NOT_FOUND'); return r; }
  private writeRelease(projectId: string, next: ReleaseRecord) { this.store.writeReleases(projectId, this.store.releases(projectId).map((r) => (r.id === next.id ? next : r))); }
  createRelease(projectId: string, input: z.infer<typeof releaseCreateSchema>, actor: IssueActor): Keyed<{ release: ReleaseRecord }> {
    this.actor(actor);
    // package F: free-text notes are the owner's (an agent's wording goes through the notes draft, notes.ts)
    if (actor.kind !== 'owner' && input.notesDraft.trim()) throw coded('Release notes are written by the owner, or reworded by an agent through the notes draft.', 'FORBIDDEN');
    this.ensureMeta(projectId);
    const r = this.keyed('release', actor, input.idempotencyKey, { projectId, ...input }, () => ({ releaseId: newId('rel') }), (ids) => {
      const list = this.store.releases(projectId), have = list.find((x) => x.id === ids.releaseId);
      if (have) return have;
      if (list.length >= ISSUE_LIMITS.releasesPerProject) throw coded(`A project keeps at most ${ISSUE_LIMITS.releasesPerProject} releases.`, 'TOO_LARGE');
      if (input.versionId && !this.store.versions(projectId).some((v) => v.id === input.versionId)) throw coded('That planned version is not in this project.', 'BAD_REQUEST');
      const at = this.now(), release: ReleaseRecord = { id: ids.releaseId!, projectId, label: input.label, channel: input.channel, ...(input.versionId ? { versionId: input.versionId } : {}), buildIds: input.buildIds.map((b) => this.build(projectId, b).buildId), notes: { draft: input.notesDraft, draftRevision: 1 }, events: [], state: 'draft', createdAt: at, updatedAt: at, createdBy: actor, revision: 1 };
      this.store.writeReleases(projectId, [...list, release]);
      this.act(projectId, actor, 'release.create', { releaseId: release.id }, `${actor.label} started release ${release.label} (${release.channel}).`);
      this.emit(projectId, 'release', 'create', { releaseId: release.id }, actor);
      return release;
    }, (ids) => this.releaseOf(projectId, ids.releaseId!));
    return { release: r.value, replayed: r.replayed };
  }
  /**
   * Edits a release. Package F (docs/issues/notes/F.md): only the owner changes which builds a release holds or writes its
   * notes as free text; an agent, assistant or import changes the notes only through the notes draft (notes.ts, which
   * passes `notesFromDraft` after keeping the edit to the builds' contents and to rewording), so none can change what the
   * notes say shipped.
   */
  updateRelease(projectId: string, releaseId: string, input: z.infer<typeof releaseUpdateSchema>, actor: IssueActor, opts: { notesFromDraft?: boolean } = {}): ReleaseRecord {
    this.actor(actor);
    if (actor.kind !== 'owner' && input.buildIds) throw coded('Only the owner chooses which builds a release holds.', 'FORBIDDEN');
    if (actor.kind !== 'owner' && input.notesDraft !== undefined && !opts.notesFromDraft) throw coded('Release notes are changed by an agent only through the notes draft, which keeps them to what the selected builds hold.', 'FORBIDDEN');
    const cur = this.releaseOf(projectId, releaseId);
    if (cur.revision !== input.expectedRevision) throw coded(`Release ${cur.label} was changed elsewhere since it was opened.`, 'CONFLICT', { current: cur });
    if (cur.state === 'finalized' && (input.buildIds || input.notesDraft !== undefined)) throw coded(`Release ${cur.label} is finalized: its builds and notes are frozen. Start a new release for different contents.`, 'CONFLICT');
    const next: ReleaseRecord = { ...cur, ...(input.label ? { label: input.label } : {}), ...(input.channel ? { channel: input.channel } : {}), ...(input.buildIds ? { buildIds: input.buildIds.map((b) => this.build(projectId, b).buildId) } : {}), ...(input.notesDraft !== undefined && input.notesDraft !== cur.notes.draft ? { notes: { ...cur.notes, draft: input.notesDraft, draftRevision: cur.notes.draftRevision + 1 } } : {}), updatedAt: this.now(), revision: cur.revision + 1 };
    this.writeRelease(projectId, next);
    this.act(projectId, actor, 'release.update', { releaseId }, `${actor.label} edited release ${next.label}.`);
    this.emit(projectId, 'release', 'update', { releaseId }, actor);
    return next;
  }
  /** Freezes the notes as they are, with their revision and the builds they describe. */
  finalizeRelease(projectId: string, releaseId: string, expectedRevision: number, actor: IssueActor): ReleaseRecord {
    this.actor(actor);
    if (actor.kind !== 'owner') throw coded('Only the owner finalizes a release.', 'FORBIDDEN');
    const cur = this.releaseOf(projectId, releaseId);
    if (cur.revision !== expectedRevision) throw coded(`Release ${cur.label} was changed elsewhere since it was opened.`, 'CONFLICT', { current: cur });
    if (cur.state === 'finalized') return cur;
    const builds = cur.buildIds.map((id) => { const b = this.build(projectId, id); return { buildId: b.buildId, label: b.label }; });
    const next: ReleaseRecord = { ...cur, state: 'finalized', notes: { ...cur.notes, finalized: { text: cur.notes.draft, revision: cur.notes.draftRevision, at: this.now(), by: actor, builds } }, updatedAt: this.now(), revision: cur.revision + 1 };
    this.writeRelease(projectId, next);
    this.act(projectId, actor, 'release.finalize', { releaseId }, `${actor.label} finalized release ${next.label} (notes revision ${cur.notes.draftRevision}, builds ${builds.map((b) => b.label).join(', ') || 'none'}).`);
    this.emit(projectId, 'release', 'finalize', { releaseId }, actor);
    return next;
  }
  /** Records a distribution event: what someone did elsewhere. Recording it executes nothing. */
  recordReleaseEvent(projectId: string, releaseId: string, input: z.infer<typeof releaseEventSchema>, actor: IssueActor): Keyed<{ release: ReleaseRecord }> {
    this.actor(actor);
    const r = this.keyed('release-event', actor, input.idempotencyKey, { projectId, releaseId, ...input }, () => ({ eventId: newId('rev') }), (ids) => {
      const cur = this.releaseOf(projectId, releaseId);
      if (cur.events.some((e) => e.id === ids.eventId)) return cur;
      const next: ReleaseRecord = { ...cur, events: [...cur.events, { id: ids.eventId!, kind: input.kind, at: this.now(), by: actor, provenance: factProvenanceOf(actor), ...(input.target ? { target: input.target } : {}), ...(input.note ? { note: input.note } : {}) }].slice(-500), updatedAt: this.now() };
      this.writeRelease(projectId, next);
      this.act(projectId, actor, 'release.event', { releaseId }, `${actor.label} recorded that release ${cur.label} was ${input.kind}${input.target ? ` to ${input.target}` : ''} (a record; nothing was run).`);
      this.emit(projectId, 'release', 'event', { releaseId }, actor);
      return next;
    }, () => this.releaseOf(projectId, releaseId));
    return { release: r.value, replayed: r.replayed };
  }

  // ================================================================ receipts and observations

  runtime(projectId: string): RuntimeView {
    if (!this.store.meta(projectId)) return { instances: [], receipts: [], observations: [] };
    const rt = this.store.runtime(projectId);
    const view = { instances: deriveInstances(rt.receipts, rt.observations, this.deps.now?.() ?? Date.now()), receipts: rt.receipts.slice(-200).reverse(), observations: rt.observations.slice(-200).reverse() };
    // G1: the label of every build this view names, so a page that holds only the newest builds still names older ones
    const ids = new Set<string>();
    for (const i of view.instances) for (const id of [i.current?.buildId, i.last?.buildId, i.install?.expectedBuildId]) if (id) ids.add(id);
    for (const r of view.receipts) for (const id of [r.expectedBuildId, r.observed?.buildId]) if (id) ids.add(id);
    for (const o of view.observations) if (o.identity.buildId) ids.add(o.identity.buildId);
    const labels: Record<string, string> = {};
    for (const b of this.builds(projectId)) if (ids.has(b.buildId)) labels[b.buildId] = b.label;
    return { ...view, labels };
  }
  private takeReceipt(fact: ReceiptFact, actor: IssueActor): Keyed<{ receipt: InstallReceipt }> {
    this.ensureMeta(fact.projectId, { requireRegistered: !isCollector(actor) });
    const rt = this.store.runtime(fact.projectId);
    const have = rt.receipts.find((r) => r.receiptId === fact.receiptId);
    if (have) return { receipt: have, replayed: true };
    const receipt: InstallReceipt = { ...fact, ...(fact.detail ? { detail: clip(fact.detail, ISSUE_LIMITS.receiptDetail) } : {}), recordedAt: this.now(), provenance: factProvenanceOf(actor), recordedBy: actor };
    const receipts = [...rt.receipts, receipt].sort((a, b) => a.at.localeCompare(b.at));
    // one atomic write holds the receipt: a replay after a crash finds its id and records nothing more
    this.store.writeRuntime(fact.projectId, { receipts: receipts.slice(-ISSUE_LIMITS.receiptsPerProject), observations: rt.observations });
    this.act(fact.projectId, actor, 'runtime.receipt', { receiptId: fact.receiptId }, `${fact.instance.label}: ${fact.stage} for build ${fact.expectedBuildId.slice(0, 16)}${fact.observed ? `, observed ${fact.observed.buildId?.slice(0, 16) ?? (fact.observed.legacy ? 'a legacy build (identity unknown)' : 'no identity')}` : ''} (${factProvenanceOf(actor)}).`);
    this.emit(fact.projectId, 'runtime', 'receipt', { instanceId: fact.instance.id }, actor);
    return { receipt, replayed: false };
  }
  private takeObservation(fact: ObservationFact, actor: IssueActor, refresh = false): Keyed<{ observation: RuntimeObservation }> {
    this.ensureMeta(fact.projectId, { requireRegistered: !isCollector(actor) });
    const rt = this.store.runtime(fact.projectId);
    const have = rt.observations.find((o) => o.observationId === fact.observationId);
    if (have && refresh && fact.at > have.at) {
      // the same identity seen again (A3, a collector's refresh): its time moves on, when it was first seen is kept, and
      // history does not grow; an id names one identity, so anything else under it is refused
      if (canonical({ c: have.component, i: have.instanceId, id: have.identity, b: have.bootId ?? null }) !== canonical({ c: fact.component, i: fact.instanceId, id: fact.identity, b: fact.bootId ?? null })) throw coded('That observation id already names another identity. Nothing was recorded.', 'CONFLICT');
      const observation: RuntimeObservation = { ...have, at: fact.at, recordedAt: this.now(), firstAt: have.firstAt ?? have.at };
      this.store.writeRuntime(fact.projectId, { receipts: rt.receipts, observations: rt.observations.map((o) => (o.observationId === have.observationId ? observation : o)).sort((a, b) => a.at.localeCompare(b.at)) });
      this.emit(fact.projectId, 'runtime', 'observation', { instanceId: fact.instanceId });
      return { observation, replayed: true };
    }
    if (have) return { observation: have, replayed: true };
    const observation: RuntimeObservation = { ...fact, recordedAt: this.now(), provenance: factProvenanceOf(actor), recordedBy: actor };
    const all = [...rt.observations, observation].sort((a, b) => a.at.localeCompare(b.at));
    const kept: RuntimeObservation[] = [], counts = new Map<string, number>();
    for (const o of [...all].reverse()) { const k = `${o.instanceId}/${o.component}`, n = counts.get(k) ?? 0; if (n < ISSUE_LIMITS.observationsPerComponent) { kept.push(o); counts.set(k, n + 1); } }
    this.store.writeRuntime(fact.projectId, { receipts: rt.receipts, observations: kept.reverse() });
    this.emit(fact.projectId, 'runtime', 'observation', { instanceId: fact.instanceId }, actor);
    return { observation, replayed: false };
  }
  /** A receipt recorded by a person or an agent: kept with its provenance; it can never stand for an observed install. */
  recordReceipt(projectId: string, input: z.infer<typeof manualReceiptSchema>, actor: IssueActor): Keyed<{ receipt: InstallReceipt }> {
    this.actor(actor);
    const { idempotencyKey, ...rest } = input;
    const fact = receiptFactSchema.parse({ ...rest, projectId });
    const r = this.keyed('receipt', actor, idempotencyKey, { projectId, ...input }, () => ({ receiptId: fact.receiptId }), () => this.takeReceipt(fact, actor).receipt, () => this.store.runtime(projectId).receipts.find((x) => x.receiptId === fact.receiptId)!);
    return { receipt: r.value, replayed: r.replayed };
  }
  /** An observation recorded by a person or an agent: its source is manual and its identity unverified, whatever it claims. */
  recordObservation(projectId: string, input: z.infer<typeof manualObservationSchema>, actor: IssueActor): Keyed<{ observation: RuntimeObservation }> {
    this.actor(actor);
    const { idempotencyKey, ...rest } = input;
    const fact = observationFactSchema.parse({ ...rest, projectId, source: 'manual', identity: { ...rest.identity, verified: false } });
    const r = this.keyed('observation', actor, idempotencyKey, { projectId, ...input }, () => ({ observationId: fact.observationId }), () => this.takeObservation(fact, actor).observation, () => this.store.runtime(projectId).observations.find((x) => x.observationId === fact.observationId)!);
    return { observation: r.value, replayed: r.replayed };
  }

  // ================================================================ restricted ingestion (collector only; no public route)

  /** A build the release controller recorded: membership worked out now, once. Idempotent by build id. */
  ingestBuild(fact: BuildFact, collector: IssueActor): Keyed<{ build: BuildRecord }> {
    this.collector(collector);
    return this.takeBuild(buildFactSchema.parse(fact), collector, true);
  }
  /** An install stage the release controller recorded. Idempotent by receipt id (one atomic write: one effect). */
  ingestReceipt(fact: ReceiptFact, collector: IssueActor): Keyed<{ receipt: InstallReceipt }> {
    this.collector(collector);
    return this.takeReceipt(receiptFactSchema.parse(fact), collector);
  }
  /**
   * What a component reported loading. Idempotent by observation id. refresh (A3, the service's own observation on its
   * timer): the same id seen again later moves the observation's time on in place (first seen kept), so an unchanged
   * identity stays fresh without growing history.
   */
  ingestObservation(fact: ObservationFact, collector: IssueActor, opts: { refresh?: boolean } = {}): Keyed<{ observation: RuntimeObservation }> {
    this.collector(collector);
    return this.takeObservation(observationFactSchema.parse(fact), collector, !!opts.refresh);
  }
  /**
   * A check an authorized execution path ran and bound to the source it ran on. Idempotent by check id. It is kept in
   * checks.json and copied into every attempt whose source it matches, so verification never depends on it staying there.
   */
  ingestObservedCheck(fact: ObservedCheckFact, collector: IssueActor): Keyed<{ check: ObservedCheck }> {
    this.collector(collector);
    const f = observedCheckFactSchema.parse(fact);
    const checks = this.store.checks(), have = checks.find((c) => c.checkId === f.checkId);
    if (have) return { check: have, replayed: true };
    const check: ObservedCheck = { ...f, ...(f.summary ? { summary: clip(f.summary, ISSUE_LIMITS.summary) } : {}), recordedAt: this.now() };
    this.store.writeChecks([...checks, check].slice(-ISSUE_LIMITS.observedChecks));
    for (const pid of f.projectId ? [f.projectId] : this.store.projectIds()) {
      if (!this.store.meta(pid)) continue;
      for (const e of this.store.index(pid).values()) {
        if (!e.attempt || e.archived) continue;
        const issue = this.store.issue(pid, e.id), a = issue ? currentAttempt(issue) : undefined;
        if (!issue || !a?.source || !sameSource(a.source, check.source) || issue.verifications.some((v) => v.checkId === check.checkId)) continue;
        try { this.mutate(pid, e.id, undefined, collector, 'verification.observed', (d) => { const at = currentAttempt(d)!; this.adoptChecks(d, at); return { text: `Observed check "${clip(check.command, 80)}" ${check.result} on ${this.keyOf(d)}'s current source (by ${check.collector}).`, refs: { attemptId: at.id } }; }); } catch { /* kept in checks.json and read from there */ }
      }
    }
    return { check, replayed: false };
  }
}

// ---------------------------------------------------------------- helpers

function cleanLabels(labels: string[]): string[] {
  return [...new Set(labels.map((l) => l.replace(/[\p{Cc}]/gu, '').trim().toLowerCase()).filter(Boolean))].slice(0, ISSUE_LIMITS.labels);
}
/** A change named in a payload: an integration there is a claim, never observed. */
function claimChange(c: z.infer<typeof changeInputSchema>): ChangeRef {
  if (c.kind === 'integration') return { kind: 'integration', teamId: c.teamId, taskId: c.taskId, integrationId: c.integrationId, at: new Date().toISOString(), files: c.files, ...(c.commit ? { commit: c.commit } : {}), observed: false };
  return c as ChangeRef;
}
function describeChange(c: ChangeRef): string {
  switch (c.kind) {
    case 'commit': return `commit ${c.sha.slice(0, 10)}${c.summary ? ` (${c.summary})` : ''}`;
    case 'integration': return `${c.observed ? 'observed' : 'reported'} integration ${c.integrationId} (${c.files.length} file${c.files.length === 1 ? '' : 's'})`;
    case 'fingerprint': return `source fingerprint ${c.fingerprint.slice(0, 16)}`;
    case 'file': return `file ${c.path}`;
    default: return c.text;
  }
}
const inverse = (r: 'related' | 'blocks' | 'blocked-by' | 'regression-of'): IssueLink['relation'] => (r === 'blocks' ? 'blocked-by' : r === 'blocked-by' ? 'blocks' : r === 'regression-of' ? 'regressed-by' : 'related');
