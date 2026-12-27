import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { writeJsonAtomic } from '../store.js';
import { coded } from '../lib/http.js';
import { ISSUE_LIMITS, ISSUES_MIN_READER, ISSUES_SCHEMA_VERSION, type ActivityEvent, type BuildRecord, type InstallReceipt, type Issue, type IssueProjectMeta, type IssueStatus, type ObservedCheck, type PlannedVersion, type ReleaseRecord, type RuntimeObservation } from '../../shared/issues.js';

/**
 * The issues store (2026-11-19; docs/issues/notes/A1.md "Storage"): files under data/issues/, each written whole and
 * atomically (writeJsonAtomic), read on demand, and nothing here decides a rule: the domain service (service.ts) does.
 *
 *   data/issues/schema.json                     { store, version, minReader, ignoredByOlder, writtenAt } (the release
 *                                               controller's file contract; never lowered by an older build)
 *   data/issues/idempotency.json                the bounded idempotency ledger
 *   data/issues/outbox.json                     the Work on this outbox (issue -> team task, recoverable)
 *   data/issues/checks.json                     observed checks, bound to the source they ran on (collector only)
 *   data/issues/evidence.json                   evidence blobs and who holds each (evidence.ts)
 *   data/issues/projects/<projectId>/meta.json  key prefix, aliases, next issue and build numbers
 *     issues/<issueId>.json                     one issue with its attempts, verifications, links and evidence records
 *     index.json                                the list's index, rebuilt when missing, corrupt or not matching the files
 *     versions.json, releases.json              planned versions; releases
 *     builds/<id>.json                          one build each, immutable but for appended corrections
 *     runtime.json                              install receipts and runtime observations
 *     activity.jsonl                            the append-only activity log
 *
 * Unknown and newer fields in any record are kept when it is rewritten: a record is read as it is on disk and only the
 * fields this build changes are replaced.
 */

export interface IndexEntry {
  id: string; number: number; title: string; status: IssueStatus; type: Issue['type']; priority: Issue['priority']; labels: string[];
  targetVersionId?: string; teamIds: string[]; owners: string[]; archived: boolean; createdAt: string; updatedAt: string; revision: number;
  attempt?: string; evidence: number; search: string;
}
export interface LedgerEntry { scope: string; hash: string; state: 'pending' | 'done'; result: Record<string, string>; at: string }
export interface OutboxEntry {
  id: string; key: string; state: 'pending' | 'task-created' | 'done' | 'abandoned';
  projectId: string; issueId: string; teamId: string; taskKey: string; taskId?: string; attemptId?: string;
  input: { title: string; detail: string; acceptance: string[]; kind: 'implement' | 'review' | 'verify' | 'general'; paused: boolean };
  by: Issue['createdBy']; createdAt: string; updatedAt: string; note?: string;
}
interface Runtime { receipts: InstallReceipt[]; observations: RuntimeObservation[] }

const ID = /^[A-Za-z0-9_-]{1,160}$/;
const DAY = 86_400_000;
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function readJson<T>(file: string): T | undefined {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) as T; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    // a damaged file is kept aside, never overwritten, and read as missing
    try { fs.renameSync(file, `${file}.unreadable-${new Date().toISOString().replace(/[:.]/g, '-')}`); } catch { /* left where it is */ }
    return undefined;
  }
}

/** The search text the index keeps for an issue: its key, title, labels and the start of its description. */
export function searchText(issue: Pick<Issue, 'title' | 'labels' | 'description'>, key: string): string {
  return `${key} ${issue.title} ${issue.labels.join(' ')} ${issue.description.slice(0, 2000)}`.toLowerCase().replace(/\s+/g, ' ');
}
export function indexEntry(issue: Issue, key: string): IndexEntry {
  const live = issue.links.filter((l) => !l.removedAt && l.kind === 'task');
  const attempt = issue.attempts.find((a) => a.id === issue.currentAttemptId);
  return {
    id: issue.id, number: issue.number, title: issue.title, status: issue.status, type: issue.type, priority: issue.priority, labels: issue.labels,
    ...(issue.targetVersionId ? { targetVersionId: issue.targetVersionId } : {}),
    teamIds: [...new Set(live.map((l) => l.ref.teamId!).filter(Boolean))], owners: [...new Set(live.map((l) => l.summary.owner!).filter(Boolean))],
    archived: !!issue.archived, createdAt: issue.createdAt, updatedAt: issue.updatedAt, revision: issue.revision,
    ...(attempt ? { attempt: attempt.state } : {}), evidence: issue.evidence.filter((e) => !e.removed).length, search: searchText(issue, key),
  };
}

export class IssuesStore {
  readonly dir: string;
  private readonly cache = new Map<string, Issue>();
  private readonly indexes = new Map<string, Map<string, IndexEntry>>();
  private readonly metas = new Map<string, IssueProjectMeta>();
  private readonly buildLists = new Map<string, BuildRecord[]>();
  private ledgerCache?: LedgerEntry[];
  private activityCounts = new Map<string, number>();
  /** Set when data/issues/schema.json is from a newer build whose minimum reader is above this one. */
  readonly tooNew?: string;

  constructor(dataDir: string) {
    this.dir = path.join(dataDir, 'issues');
    fs.mkdirSync(path.join(this.dir, 'projects'), { recursive: true });
    const file = path.join(this.dir, 'schema.json');
    const found = readJson<{ store?: string; version?: number; minReader?: number }>(file);
    if (found && typeof found.minReader === 'number' && found.minReader > ISSUES_SCHEMA_VERSION) this.tooNew = `The issues data was written by a newer Lattice Aspect (schema ${found.version}, readable from ${found.minReader}).`;
    // written once, and raised, never lowered: an older build leaves a newer build's contract as it is
    if (!found || typeof found.version !== 'number' || found.version < ISSUES_SCHEMA_VERSION) writeJsonAtomic(file, { store: 'issues', version: ISSUES_SCHEMA_VERSION, minReader: ISSUES_MIN_READER, ignoredByOlder: true, writtenAt: new Date().toISOString() });
  }

  private projectDir(projectId: string): string {
    if (!ID.test(projectId)) throw coded('Not a project id.', 'BAD_REQUEST');
    return path.join(this.dir, 'projects', projectId);
  }
  projectIds(): string[] {
    try { return fs.readdirSync(path.join(this.dir, 'projects')).filter((n) => ID.test(n) && fs.existsSync(path.join(this.dir, 'projects', n, 'meta.json'))); } catch { return []; }
  }

  // ------------------------------------------------------------ project meta

  meta(projectId: string): IssueProjectMeta | undefined {
    const hit = this.metas.get(projectId);
    if (hit) return hit;
    const m = readJson<IssueProjectMeta>(path.join(this.projectDir(projectId), 'meta.json'));
    if (m && typeof m.prefix === 'string') { const fixed = { ...m, aliases: Array.isArray(m.aliases) ? m.aliases : [], nextNumber: m.nextNumber ?? 1, nextBuildNumber: m.nextBuildNumber ?? 1, revision: m.revision ?? 1 }; this.metas.set(projectId, fixed); return fixed; }
    return undefined;
  }
  writeMeta(meta: IssueProjectMeta): void {
    const file = path.join(this.projectDir(meta.projectId), 'meta.json');
    const raw = readJson<Record<string, unknown>>(file) ?? {};
    writeJsonAtomic(file, { ...raw, ...meta });
    this.metas.set(meta.projectId, meta);
  }

  // ------------------------------------------------------------ issues

  private issueFile(projectId: string, id: string): string {
    if (!ID.test(id)) throw coded('Issue not found.', 'NOT_FOUND');
    return path.join(this.projectDir(projectId), 'issues', `${id}.json`);
  }
  hasIssue(projectId: string, id: string): boolean { return this.cache.has(`${projectId}/${id}`) || fs.existsSync(this.issueFile(projectId, id)); }
  issue(projectId: string, id: string): Issue | undefined {
    const key = `${projectId}/${id}`, hit = this.cache.get(key);
    if (hit) return hit;
    const raw = readJson<Issue>(this.issueFile(projectId, id));
    if (!raw || raw.id !== id || raw.projectId !== projectId) return undefined;
    const issue = migrateIssue(raw);
    this.remember(key, issue);
    return issue;
  }
  private remember(key: string, issue: Issue) {
    this.cache.delete(key); this.cache.set(key, issue);
    // a bounded cache: the oldest read issue leaves memory (its file stays)
    if (this.cache.size > 500) this.cache.delete(this.cache.keys().next().value!);
  }
  /** Writes an issue whole, keeping any field this build does not know, and updates its index line. */
  writeIssue(issue: Issue, key: string): void {
    const file = this.issueFile(issue.projectId, issue.id);
    const raw = readJson<Record<string, unknown>>(file) ?? {};
    writeJsonAtomic(file, { ...raw, ...issue });
    this.remember(`${issue.projectId}/${issue.id}`, issue);
    const index = this.index(issue.projectId);
    index.set(issue.id, indexEntry(issue, key));
    this.saveIndex(issue.projectId, index);
  }

  /** The project's index; rebuilt from the issue files when it is missing, unreadable or does not match them. */
  index(projectId: string, keyOf?: (number: number) => string): Map<string, IndexEntry> {
    const hit = this.indexes.get(projectId);
    if (hit) return hit;
    const dir = path.join(this.projectDir(projectId), 'issues');
    let files: string[] = [];
    try { files = fs.readdirSync(dir).filter((n) => /^[A-Za-z0-9_-]{1,160}\.json$/.test(n)); } catch { files = []; }
    const saved = readJson<{ version: number; count: number; entries: IndexEntry[] }>(path.join(this.projectDir(projectId), 'index.json'));
    let index: Map<string, IndexEntry>;
    if (saved && Array.isArray(saved.entries) && saved.entries.length === files.length && saved.entries.every((e) => files.includes(`${e.id}.json`))) index = new Map(saved.entries.map((e) => [e.id, e]));
    else {
      const meta = this.meta(projectId);
      const key = keyOf ?? ((n: number) => `${meta?.prefix ?? 'ISSUE'}-${n}`);
      index = new Map();
      for (const f of files) { const issue = this.issue(projectId, f.slice(0, -5)); if (issue) index.set(issue.id, indexEntry(issue, key(issue.number))); }
      this.saveIndex(projectId, index);
    }
    this.indexes.set(projectId, index);
    return index;
  }
  private saveIndex(projectId: string, index: Map<string, IndexEntry>) {
    writeJsonAtomic(path.join(this.projectDir(projectId), 'index.json'), { version: 1, count: index.size, entries: [...index.values()] });
  }
  /** Rewrites every index line's key text (after a prefix change). */
  reindex(projectId: string, keyOf: (n: number) => string): void {
    const index = this.index(projectId);
    for (const [id, e] of index) { const issue = this.issue(projectId, id); if (issue) index.set(id, { ...e, search: searchText(issue, keyOf(e.number)) }); }
    this.saveIndex(projectId, index);
  }

  // ------------------------------------------------------------ versions, releases, builds, runtime

  versions(projectId: string): PlannedVersion[] { return readJson<{ versions: PlannedVersion[] }>(path.join(this.projectDir(projectId), 'versions.json'))?.versions ?? []; }
  writeVersions(projectId: string, versions: PlannedVersion[]): void { writeJsonAtomic(path.join(this.projectDir(projectId), 'versions.json'), { version: 1, versions }); }
  releases(projectId: string): ReleaseRecord[] { return readJson<{ releases: ReleaseRecord[] }>(path.join(this.projectDir(projectId), 'releases.json'))?.releases ?? []; }
  writeReleases(projectId: string, releases: ReleaseRecord[]): void { writeJsonAtomic(path.join(this.projectDir(projectId), 'releases.json'), { version: 1, releases }); }

  private buildsDir(projectId: string) { return path.join(this.projectDir(projectId), 'builds'); }
  /**
   * A project's builds, oldest first. The list is cached here, beside the files, and every write through writeBuild drops
   * it (G1, 2026-11-20): the cache was the service's before, so a build written through the store after any read left the
   * service answering from the stale list ("Build not found"). Callers treat the array as read-only.
   */
  builds(projectId: string): BuildRecord[] {
    const hit = this.buildLists.get(projectId);
    if (hit) return hit;
    let names: string[] = [];
    try { names = fs.readdirSync(this.buildsDir(projectId)).filter((n) => /^[A-Za-z0-9_-]{1,160}\.json$/.test(n)); } catch { return []; }
    const list = names.map((n) => readJson<BuildRecord>(path.join(this.buildsDir(projectId), n))).filter((b): b is BuildRecord => !!b && typeof b.buildId === 'string').map((b) => ({ ...b, corrections: b.corrections ?? [], membership: b.membership ?? [], verification: b.verification ?? [] })).sort((a, b) => a.number - b.number);
    // bounded like the issue cache: a request cannot grow memory with made-up project ids (an unknown one has no folder)
    this.buildLists.set(projectId, list);
    if (this.buildLists.size > 100) this.buildLists.delete(this.buildLists.keys().next().value!);
    return list;
  }
  build(projectId: string, id: string): BuildRecord | undefined { return ID.test(id) ? readJson<BuildRecord>(path.join(this.buildsDir(projectId), `${id}.json`)) : undefined; }
  writeBuild(build: BuildRecord): void {
    const file = path.join(this.buildsDir(build.projectId), `${build.id}.json`);
    const raw = readJson<Record<string, unknown>>(file) ?? {};
    writeJsonAtomic(file, { ...raw, ...build });
    this.buildLists.delete(build.projectId);
  }

  runtime(projectId: string): Runtime {
    const r = readJson<Runtime>(path.join(this.projectDir(projectId), 'runtime.json'));
    return { receipts: Array.isArray(r?.receipts) ? r!.receipts : [], observations: Array.isArray(r?.observations) ? r!.observations : [] };
  }
  writeRuntime(projectId: string, runtime: Runtime): void { writeJsonAtomic(path.join(this.projectDir(projectId), 'runtime.json'), { version: 1, ...runtime }); }

  checks(): ObservedCheck[] { return readJson<{ checks: ObservedCheck[] }>(path.join(this.dir, 'checks.json'))?.checks ?? []; }
  writeChecks(checks: ObservedCheck[]): void { writeJsonAtomic(path.join(this.dir, 'checks.json'), { version: 1, checks }); }

  // ------------------------------------------------------------ the outbox

  outbox(): OutboxEntry[] { return readJson<{ entries: OutboxEntry[] }>(path.join(this.dir, 'outbox.json'))?.entries ?? []; }
  writeOutbox(entries: OutboxEntry[]): void {
    // finished entries beyond the bound leave first; an unfinished one is never dropped
    const open = entries.filter((e) => e.state === 'pending' || e.state === 'task-created'), done = entries.filter((e) => e.state === 'done' || e.state === 'abandoned');
    writeJsonAtomic(path.join(this.dir, 'outbox.json'), { version: 1, entries: [...done.slice(Math.max(0, done.length - (ISSUE_LIMITS.outbox - open.length))), ...open] });
  }

  // ------------------------------------------------------------ the idempotency ledger

  /**
   * The ledger: one line per idempotency key and scope, with the payload's hash and the first result. Bounded to
   * ISSUE_LIMITS.idempotencyEntries keys, none older than idempotencyDays days; a pending line (the effect may have been
   * written, the ledger not yet marked) is never dropped by the bound.
   */
  private ledger(): LedgerEntry[] {
    if (!this.ledgerCache) this.ledgerCache = readJson<{ entries: LedgerEntry[] }>(path.join(this.dir, 'idempotency.json'))?.entries ?? [];
    return this.ledgerCache;
  }
  ledgerGet(scope: string): LedgerEntry | undefined { return this.ledger().find((e) => e.scope === scope); }
  ledgerPut(entry: Omit<LedgerEntry, 'at'>): void {
    const now = Date.now(), cutoff = now - ISSUE_LIMITS.idempotencyDays * DAY;
    let list = this.ledger().filter((e) => e.scope !== entry.scope && (e.state === 'pending' || Date.parse(e.at) >= cutoff));
    list.push({ ...entry, at: new Date(now).toISOString() });
    const done = list.filter((e) => e.state === 'done');
    if (done.length > ISSUE_LIMITS.idempotencyEntries) { const drop = new Set(done.slice(0, done.length - ISSUE_LIMITS.idempotencyEntries)); list = list.filter((e) => !drop.has(e)); }
    writeJsonAtomic(path.join(this.dir, 'idempotency.json'), { version: 1, entries: list });
    this.ledgerCache = list;
  }
  ledgerDrop(scope: string): void {
    const list = this.ledger().filter((e) => e.scope !== scope);
    writeJsonAtomic(path.join(this.dir, 'idempotency.json'), { version: 1, entries: list });
    this.ledgerCache = list;
  }
  static payloadHash(value: unknown): string { return hash(value); }

  // ------------------------------------------------------------ activity

  private activityFile(projectId: string) { return path.join(this.projectDir(projectId), 'activity.jsonl'); }
  /** Appends one event (one line); past ISSUE_LIMITS.activityPerProject lines the oldest are compacted away. */
  appendActivity(event: ActivityEvent): void {
    const file = this.activityFile(event.projectId);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify(event)}\n`, 'utf8');
    let count = this.activityCounts.get(event.projectId);
    if (count === undefined) count = this.readActivity(event.projectId).length; else count++;
    this.activityCounts.set(event.projectId, count);
    if (count > ISSUE_LIMITS.activityPerProject + 500) {
      const keep = this.readActivity(event.projectId).slice(-ISSUE_LIMITS.activityPerProject);
      const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
      fs.writeFileSync(tmp, keep.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
      fs.renameSync(tmp, file);
      this.activityCounts.set(event.projectId, keep.length);
    }
  }
  /** Every event of a project, oldest first (a torn last line, from a crash mid-append, is skipped). */
  readActivity(projectId: string): ActivityEvent[] {
    let text = '';
    try { text = fs.readFileSync(this.activityFile(projectId), 'utf8'); } catch { return []; }
    const out: ActivityEvent[] = [];
    for (const line of text.split('\n')) { if (!line.trim()) continue; try { out.push(JSON.parse(line) as ActivityEvent); } catch { /* a torn line */ } }
    return out;
  }
}

/** Additive migrations of an issue read from disk: missing collections are filled; nothing known is removed. */
export function migrateIssue(raw: Issue): Issue {
  return {
    ...raw,
    schema: raw.schema ?? 1,
    labels: Array.isArray(raw.labels) ? raw.labels : [],
    details: { ...(raw.details ?? {}), acceptance: Array.isArray(raw.details?.acceptance) ? raw.details.acceptance : [] },
    links: Array.isArray(raw.links) ? raw.links : [],
    attempts: (Array.isArray(raw.attempts) ? raw.attempts : []).map((a) => ({ ...a, changes: Array.isArray(a.changes) ? a.changes : [], sourceHistory: Array.isArray(a.sourceHistory) ? a.sourceHistory : [] })),
    verifications: Array.isArray(raw.verifications) ? raw.verifications : [],
    evidence: Array.isArray(raw.evidence) ? raw.evidence : [],
    history: Array.isArray(raw.history) ? raw.history : [],
    revision: raw.revision ?? 1,
  };
}
