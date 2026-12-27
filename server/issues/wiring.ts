import fs from 'node:fs';
import path from 'node:path';
import { writeJsonAtomic } from '../store.js';
import { newId } from '../lib/ids.js';
import { identifyRepo } from '../lib/git.js';
import { listBuildManifests, listCheckReceipts, listInstallReceipts, loadedIdentity, readBuildSources, readInstance, recordsFolder, type RecordList, type RecordReadOptions } from '../system/build-records.js';
import type { BuildManifest, BuildReceipt, BuildSources, CheckReceipt, InstanceIdentity, LoadedIdentity } from '../../shared/build-identity.js';
import { ISSUE_LIMITS, type BuildFact, type IssueActor, type ObservationFact, type ObservedCheckFact, type ReceiptFact } from '../../shared/issues.js';
import { INGEST_CAPS, INGEST_FOLLOW_UP_MS, INGEST_PAGE, SELF_OBSERVE_MS, type IngestKindResult, type IngestPass, type IngestStatus, type SelfObservationResult } from '../../shared/issues-ingest.js';
import { mintCollector } from './collector.js';
import type { IssueService } from './service.js';

/**
 * The wiring between the release controller's records and the issues domain service (Issues and Releases, package A3,
 * 2026-11-19; docs/issues/notes/A3.md). It exists only while the `issues` module is on (made by issues/module.ts); off,
 * nothing here is made, read or recorded, and the controller's records wait in its folder.
 *
 * A pass reads the controller's own folder (<backups>/records, server/system/build-records.ts) and hands each record to
 * the domain service's restricted ingestion with a collector minted here, in the service's process: check receipts as
 * observed checks, build manifests (with their frozen files' content ids) as builds, install, rollback and restore
 * receipts as receipts. Nothing in a pass comes from a request: POST /api/issues/release-records only asks for one. A
 * pass runs at the module's start, once more INGEST_FOLLOW_UP_MS later (install --restart confirms a start only once it
 * answers, after the start pass), every SELF_OBSERVE_MS after that, and on that request, and is
 *  - bounded: pages of INGEST_PAGE records, at most INGEST_CAPS of each kind per pass; a record the domain already holds
 *    (its id is the file's name) is not read again, so a backlog is worked through over passes and a pass after a quiet
 *    spell reads nothing;
 *  - tolerant: a file the reader cannot read or validate, or of a newer format, is skipped and counted; one that cannot be
 *    mapped or that the domain refuses is counted with the reason; nothing stops the pass;
 *  - idempotent: the domain dedupes each record by its stable id in the same atomic write that records it, so a pass
 *    interrupted anywhere (after a domain write, before anything else is written) and run again records each one once.
 *    The wiring keeps no cursor of its own: what the domain holds is the only acknowledgement.
 *
 * Which registered project a record belongs to comes from the build manifest's repository (host/owner/name of its origin)
 * matched against each registered project's origin (its recorded repository identity, else read from its checkout, exact
 * top only): exactly one match is the project; several are narrowed to the ones not archived, then to the checkout this
 * app runs from; none, or still several, leaves the record unassigned (not recorded, reported, retried next pass), never
 * guessed. A receipt belongs to the project of the build it expects, else of the build it observed, else of its attempt's
 * other receipts. A check receipt names no project: it is bound to the exact source it ran on, and the domain applies it
 * only to attempts whose source is that one, in whichever project.
 *
 * Self-observation: the service records what it loaded (loadedIdentity(): build id, stamp, boot id; the data folder's
 * instance) as the `service` component's runtime observation, at the end of each pass, timed ones included (every
 * SELF_OBSERVE_MS), which keeps it inside the domain's freshness window; one observation per boot, refreshed in place, so an unchanged
 * identity does not grow history. A run with no manifest (from source, tests) is recorded as an unverified identity with
 * no build. The page bundle, the shell and the gateway are not recorded here: the service cannot observe them itself
 * (their identities are A2's live Health row).
 */

export interface WiringProject { id: string; name: string; archived?: boolean; rootPath?: string; repo?: { rootPath?: string; remoteUrl?: string } }

export interface IssuesWiringDeps {
  issues: IssueService;
  /** This service's data folder (its instance identity, and where the last pass is kept). */
  dataDir: string;
  /** The release controller's folder (backupsFolder(config)). */
  backups: () => string;
  projects: () => ReadonlyArray<WiringProject>;
  /** The checkout this service runs from (config.appRoot): the tie-break between projects of one repository. */
  appRoot: string;
  /** What this process loaded (default: loadedIdentity(), fixed at its start). */
  identity?: () => LoadedIdentity;
  /** The origin remote of a checkout, when a project's record carries none (default: identifyRepo, its exact top only). */
  originOf?: (dir: string) => string | undefined;
  now?: () => number;
  /** Tests: false reads every record again each pass, so the domain's own dedupe is what answers (proved end to end). */
  skipKnown?: boolean;
  /** Tests: called right after each domain write, to stand for a crash there (before the pass is kept anywhere). */
  faults?: { afterRecord?: (kind: 'build' | 'receipt' | 'check', id: string) => void };
  /** Tests: smaller caps and pages than INGEST_CAPS and INGEST_PAGE, to show a pass stops at its cap. */
  limits?: { caps?: Partial<Record<Kind, number>>; page?: number };
}

type Kind = 'builds' | 'receipts' | 'checks';
const emptyKind = (): IngestKindResult => ({ read: 0, recorded: 0, already: 0, unassigned: 0, skipped: 0, newer: 0, refused: 0, truncated: false });
const iso = (s: string) => new Date(Date.parse(s)).toISOString();
const yieldNow = () => new Promise<void>((resolve) => setImmediate(resolve));
const idOf = (name: string) => name.replace(/\.json$/, '');
const short = (id: string) => id.slice(0, 12);
const STATUS_FILE = 'ingest.json';
const LIST_MAX = 50;

/** A repository as host/owner/name (lower case), from a remote URL or a manifest's repository; undefined for anything else. */
export function repositoryKey(url: string | undefined): string | undefined {
  if (!url) return undefined;
  const m = /^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:[^@/\s]+@)?([^/:\s]+)(?::\d+)?[:/]+([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(url.trim());
  return m ? `${m[1]}/${m[2]}/${m[3]}`.toLowerCase() : undefined;
}

// ---------------------------------------------------------------- the mapping (controller format -> domain fact)

/** A build manifest as the domain's build fact (docs/issues/notes/A3.md, "The mapping"). */
export function buildFactOf(m: BuildManifest, projectId: string, sources?: BuildSources): BuildFact {
  return {
    buildId: m.buildId, builtAt: iso(m.builtAt), projectId,
    ...(m.repository ? { repository: m.repository.slice(0, 300) } : {}),
    source: { ...(m.source.commit ? { commit: m.source.commit } : {}), dirty: !m.source.clean, fingerprint: m.source.fingerprint },
    components: [
      { name: 'service', identity: m.components.service.hash, verified: true },
      { name: 'page', identity: m.components.page.hash, verified: true },
      ...(m.components.shell ? [{ name: 'shell', identity: m.components.shell.hash, verified: true }] : []),
      { name: 'gateway', ...(m.components.gateway.codeStamp ? { identity: m.components.gateway.codeStamp } : {}), verified: false },
    ],
    artifacts: m.artifacts.slice(0, ISSUE_LIMITS.artifacts).map((a) => ({ name: a.name, sha256: a.sha256, bytes: a.bytes })),
    ancestry: m.commits.list.slice(0, ISSUE_LIMITS.ancestry).map((c) => ({ sha: c.sha, ...(c.reverts ? { reverts: [c.reverts] } : {}), issueKeys: c.issues.slice(0, ISSUE_LIMITS.issueKeysPerCommit) })),
    ...(m.previousBuild?.commit ? { previousBuildCommit: m.previousBuild.commit } : {}),
    ...(sources ? { sourceBlobs: sources.files, ...(sources.eol && Object.keys(sources.eol).length ? { sourceBlobsEol: sources.eol } : {}) } : {}),
  };
}

/** An install, rollback or restore receipt as the domain's receipt fact, or why it cannot be one. */
export function receiptFactOf(r: BuildReceipt, projectId: string): ReceiptFact | { problem: string } {
  if (!r.instance) return { problem: `receipt ${r.id} names no instance (the data folder had none when it was written), so it is not recorded` };
  const b = r.observed?.build;
  // only what the running service answered is an observed identity; an artifact hash or "no answer" is not
  const observed: ReceiptFact['observed'] = b?.known && b.buildId ? { buildId: b.buildId, ...(b.stamp ? { stamp: b.stamp } : {}), ...(b.bootId ? { bootId: b.bootId } : {}) }
    : b && !b.known ? { buildId: null, legacy: true, ...(b.bootId ? { bootId: b.bootId } : {}) }
      : r.observed?.health === 'answered' && r.observed.identity === 'unknown' ? { buildId: null, legacy: true } : undefined;
  const o = r.observed, unknownExpected = r.expected && 'unknown' in r.expected ? r.expected.reason : !r.expected ? 'the receipt names no expected build' : undefined;
  const detail = [`${r.via}${r.phase ? ` (${r.phase})` : ''}`, o?.identity ? `identity ${o.identity}` : '', o?.proven === true ? 'the service proved this data folder\'s key' : o?.proven === false ? 'the service did not prove this data folder\'s key' : '', o?.health ? `health ${o.health}${o.ms !== undefined ? ` after ${o.ms} ms` : ''}` : '', o?.version ? `version ${o.version}` : '', r.reason ?? '', unknownExpected ? `expected build not known: ${unknownExpected}` : '', r.snapshot ? `snapshot ${r.snapshot}` : '', r.restorePoint ? `restore point ${r.restorePoint}` : '', r.shell ? 'with the desktop shell' : ''].filter(Boolean).join('; ');
  return {
    receiptId: r.id, projectId, attemptId: r.attemptId, stage: r.stage, instance: { id: r.instance.id, label: r.instance.label },
    expectedBuildId: r.expected && 'buildId' in r.expected ? r.expected.buildId : 'unknown',
    ...(observed ? { observed } : {}), at: iso(r.at), ...(detail ? { detail: detail.slice(0, ISSUE_LIMITS.receiptDetail) } : {}),
  };
}

/** A check receipt as the domain's observed check, bound to exactly the source it ran on. */
export function checkFactOf(c: CheckReceipt): ObservedCheckFact {
  const head = [c.label ? `${c.label}` : '', c.tests ? `${c.tests.passed} of ${c.tests.tests} tests passed, ${c.tests.failed} failed, ${c.tests.skipped} skipped (${c.tests.files} files)` : '', c.source.problem ? `source: ${c.source.problem}` : ''].filter(Boolean);
  const text = [...head, ...c.summary].join('\n');
  return {
    checkId: c.id, command: (c.command || c.collector).slice(0, ISSUE_LIMITS.command), exitCode: c.exitCode, result: c.result, startedAt: iso(c.startedAt), endedAt: iso(c.endedAt),
    source: { ...(c.source.commit ? { commit: c.source.commit } : {}), dirty: !c.source.clean, ...(c.source.fingerprint ? { fingerprint: c.source.fingerprint } : {}) },
    ...(text ? { summary: text.length > ISSUE_LIMITS.summary ? `…${text.slice(-(ISSUE_LIMITS.summary - 1))}` : text } : {}),
    collector: c.collector,
  };
}

/** The service's own loaded identity as the `service` component's observation: one id per boot. */
export function selfObservationOf(identity: LoadedIdentity, instance: InstanceIdentity, projectId: string, at: string): ObservationFact {
  return {
    observationId: `self-${identity.bootId}`.replace(/[^A-Za-z0-9:_-]/g, '-').slice(0, 160), projectId, instanceId: instance.id, instanceLabel: instance.label, component: 'service',
    // a run with no manifest is an unverified identity with no build, never a build (a dist with none is one from before identity reporting)
    identity: identity.known && identity.buildId ? { buildId: identity.buildId, ...(identity.stamp ? { stamp: identity.stamp } : {}), verified: true } : { verified: false, ...(identity.reason === 'missing' ? { legacy: true } : {}) },
    bootId: identity.bootId, source: 'self', at,
  };
}

// ---------------------------------------------------------------- the wiring

export class IssuesWiring {
  // minted here, in the service's process: no request, tool or import can hand the domain one of these
  private readonly controller: IssueActor = mintCollector('release-controller', 'the release controller (scripts/release.mjs)');
  private readonly selfCollector: IssueActor = mintCollector('self-observation', 'Lattice Aspect, observing its own loaded build');
  private readonly checkers = new Map<string, IssueActor>();
  private running?: Promise<IngestPass>;
  private timer?: NodeJS.Timeout;
  private lastPass?: IngestPass;
  private lastSelf?: SelfObservationResult;
  private readonly origins = new Map<string, { at: number; url?: string }>();
  /** Records past the domain's keep limits (older than the oldest it keeps): not read again by this process. */
  private readonly ignored = new Set<string>();

  constructor(private readonly deps: IssuesWiringDeps) {
    try {
      const kept = JSON.parse(fs.readFileSync(path.join(deps.dataDir, 'issues', STATUS_FILE), 'utf8')) as { lastPass?: IngestPass };
      if (kept?.lastPass && typeof kept.lastPass.id === 'string') { this.lastPass = kept.lastPass; this.lastSelf = kept.lastPass.self; }
    } catch { /* no pass yet, or an unreadable record of one: the next pass writes it again */ }
  }

  private now(): number { return this.deps.now?.() ?? Date.now(); }
  private cap(kind: Kind): number { return this.deps.limits?.caps?.[kind] ?? INGEST_CAPS[kind]; }
  private identity(): LoadedIdentity { return (this.deps.identity ?? loadedIdentity)(); }
  private checker(name: string): IssueActor {
    let a = this.checkers.get(name);
    if (!a) { a = mintCollector(name, `the check script ${name}`); this.checkers.set(name, a); }
    return a;
  }
  private originOf(dir: string): string | undefined {
    const hit = this.origins.get(dir);
    if (hit && this.now() - hit.at < 30 * 60_000) return hit.url;
    let url: string | undefined;
    try { url = this.deps.originOf ? this.deps.originOf(dir) : identifyRepo(dir, true)?.remoteUrl; } catch { url = undefined; }
    this.origins.set(dir, { at: this.now(), ...(url ? { url } : {}) });
    return url;
  }

  /** The last pass, whether one is running, and the newest self-observation. */
  status(): IngestStatus {
    return { ...(this.lastPass ? { lastPass: this.lastPass } : {}), running: !!this.running, ...(this.lastSelf ? { self: this.lastSelf } : {}), selfEveryMs: this.timer ? SELF_OBSERVE_MS : null };
  }

  /**
   * At the module's start (the real service only): one pass, one more INGEST_FOLLOW_UP_MS later, then a pass every
   * SELF_OBSERVE_MS (each ends with the self-observation). install --restart writes the receipts that confirm this very
   * start (health-observed, identity-confirmed) only once the service answers, after the start pass has run; before the
   * follow-up those stayed unread until the next start or a "Read release records now", and the attempt read "in
   * progress" (package G's rehearsal, 2026-11-20). A pass with nothing new lists the three folders and reads no file.
   */
  start(): void {
    const pass = (trigger: IngestPass['trigger']) => { void this.run(trigger).catch((error) => { if (!this.stopped) console.warn(`[issues] reading the release controller's records failed: ${(error as Error).message}`); }); };
    pass('start');
    this.followUp = setTimeout(() => pass('timer'), INGEST_FOLLOW_UP_MS);
    this.followUp.unref?.();
    this.timer = setInterval(() => pass('timer'), SELF_OBSERVE_MS);
    this.timer.unref?.();
  }
  private followUp?: NodeJS.Timeout;
  /** The service stops: no more timers, and a pass in flight ends after the record it is on (nothing half-written). */
  stop(): void { if (this.timer) clearInterval(this.timer); if (this.followUp) clearTimeout(this.followUp); this.timer = undefined; this.followUp = undefined; this.stopped = true; }
  private stopped = false;

  /** One pass (a second request while one runs gets that one). */
  run(trigger: IngestPass['trigger'] = 'request'): Promise<IngestPass> {
    if (this.stopped) return Promise.reject(new Error('Lattice Aspect is stopping; nothing was read.'));
    if (!this.running) this.running = this.pass(trigger).finally(() => { this.running = undefined; });
    return this.running;
  }

  // ------------------------------------------------------------ projects

  /** Which registered project a repository is, by the rule in this file's header. */
  private matcher(): (repository: string | undefined) => { projectId?: string; why: string } {
    const projects = this.deps.projects().slice(0, 500);
    let keys: Map<string, string | undefined> | undefined;
    const norm = (p: string) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
    const own = norm(this.deps.appRoot);
    return (repository) => {
      const key = repositoryKey(repository);
      if (!key) return { why: 'it names no repository (its checkout had no origin remote), so no registered project can be matched to it' };
      if (!keys) {
        keys = new Map();
        let live = 0;
        for (const p of projects) keys.set(p.id, repositoryKey(p.repo?.remoteUrl) ?? (p.rootPath && live++ < 50 ? repositoryKey(this.originOf(p.rootPath)) : undefined));
      }
      const all = projects.filter((p) => keys!.get(p.id) === key);
      let hits = all;
      if (hits.length > 1 && hits.some((p) => !p.archived)) hits = hits.filter((p) => !p.archived);
      if (hits.length > 1) hits = hits.filter((p) => !!p.rootPath && norm(p.rootPath) === own);
      if (hits.length === 1) return { projectId: hits[0]!.id, why: '' };
      return { why: all.length ? `several registered projects have the repository ${key}, and none of them alone is the checkout this app runs from` : `no registered project's checkout has the repository ${key}` };
    };
  }

  /** The project this service's own observation belongs to: its build's, else the project of the checkout it runs from. */
  private selfProject(identity: LoadedIdentity, match = this.matcher()): { projectId?: string; why: string } {
    const svc = this.deps.issues;
    if (identity.known && identity.buildId) for (const pid of svc.store.projectIds()) if (svc.listBuilds(pid).some((b) => b.buildId === identity.buildId)) return { projectId: pid, why: '' };
    const byOrigin = match(this.originOf(this.deps.appRoot));
    if (byOrigin.projectId) return byOrigin;
    const norm = (p: string) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
    const own = this.deps.projects().filter((p) => !p.archived && !!p.rootPath && norm(p.rootPath) === norm(this.deps.appRoot));
    if (own.length === 1) return { projectId: own[0]!.id, why: '' };
    return { why: `no registered project is the checkout this service runs from${identity.known ? ', and the build it loaded is not recorded in any project' : ''} (${byOrigin.why})` };
  }

  // ------------------------------------------------------------ self-observation

  /** Records (or refreshes) this service's own loaded identity as an observed runtime observation. */
  observeSelf(match?: ReturnType<IssuesWiring['matcher']>): SelfObservationResult {
    const identity = this.identity(), at = new Date(this.now()).toISOString();
    const base = { at, known: identity.known, ...(identity.buildId ? { buildId: identity.buildId } : {}), bootId: identity.bootId };
    const instance = identity.instance ?? readInstance(this.deps.dataDir);
    if (!instance) return (this.lastSelf = { ...base, recorded: false, why: 'this data folder has no instance identity (data/instance.json), so there is no instance to record it for' });
    const where = this.selfProject(identity, match);
    if (!where.projectId) return (this.lastSelf = { ...base, recorded: false, instanceId: instance.id, instanceLabel: instance.label, why: where.why });
    const r = this.deps.issues.ingestObservation(selfObservationOf(identity, instance, where.projectId, at), this.selfCollector, { refresh: true });
    return (this.lastSelf = { ...base, recorded: true, ...(r.replayed ? { refreshed: true } : {}), projectId: where.projectId, instanceId: instance.id, instanceLabel: instance.label });
  }

  // ------------------------------------------------------------ the pass

  /** What the domain already holds, by id: what a pass need not read again. */
  private known() {
    const svc = this.deps.issues, builds = new Map<string, string>(), receipts = new Map<string, string>(), attempts = new Map<string, string>();
    const receiptFloor = new Map<string, string>();
    for (const pid of svc.store.projectIds()) {
      for (const b of svc.listBuilds(pid)) builds.set(b.buildId, pid);
      const rt = svc.store.runtime(pid).receipts;
      for (const r of rt) { receipts.set(r.receiptId, pid); attempts.set(r.attemptId, pid); }
      // a project at its receipt limit keeps the newest: an older one would be dropped as soon as it was taken in
      if (rt.length >= ISSUE_LIMITS.receiptsPerProject) receiptFloor.set(pid, rt[0]!.at);
    }
    const checks = svc.store.checks();
    const checkFloor = checks.length >= ISSUE_LIMITS.observedChecks ? checks.reduce((m, c) => (c.endedAt < m ? c.endedAt : m), checks[0]!.endedAt) : undefined;
    return { builds, receipts, attempts, receiptFloor, checks: new Set(checks.map((c) => c.checkId)), checkFloor };
  }

  /** Reads new records of one kind, newest first, in pages, at most cap; counts what was read and skipped. */
  private async readPaged<T>(list: (o: RecordReadOptions) => RecordList<T>, backups: string, cap: number, held: (id: string) => boolean, tally: IngestKindResult): Promise<T[]> {
    const seen = new Set<string>(), out: T[] = [];
    const skipKnown = this.deps.skipKnown !== false;
    for (;;) {
      const page = list({ backups, limit: Math.min(this.deps.limits?.page ?? INGEST_PAGE, cap - seen.size), exclude: (n) => seen.has(n) || this.ignored.has(n) || (skipKnown && held(idOf(n))) });
      for (const n of page.read) seen.add(n);
      tally.read += page.read.length; tally.skipped += page.skipped; tally.newer += page.newer;
      out.push(...page.items);
      if (!page.truncated) break;
      // more files than this page: read on, until the cap; past it, the rest wait for the next pass
      if (seen.size >= cap) { tally.truncated = true; break; }
      await yieldNow();
    }
    return out;
  }

  private async pass(trigger: IngestPass['trigger']): Promise<IngestPass> {
    const svc = this.deps.issues, backups = this.deps.backups(), startedAt = new Date(this.now()).toISOString();
    const tallies: Record<Kind, IngestKindResult> = { builds: emptyKind(), receipts: emptyKind(), checks: emptyKind() };
    const unassigned: IngestPass['unassigned'] = [], problems: string[] = [];
    const problem = (text: string) => { if (problems.length < LIST_MAX) problems.push(text.slice(0, 400)); };
    const leave = (kind: 'build' | 'receipt', id: string, why: string) => { tallies[kind === 'build' ? 'builds' : 'receipts'].unassigned++; if (unassigned.length < LIST_MAX) unassigned.push({ kind, id, why: why.slice(0, 300) }); };
    const known = this.known(), match = this.matcher();
    let n = 0;
    const breathe = async () => { if (++n % 25 === 0) await yieldNow(); if (this.stopped) throw new Error('Lattice Aspect is stopping; the rest is read on its next start.'); };

    // 1. check receipts first: a build taken in afterwards snapshots the verification they give
    const checks = await this.readPaged(listCheckReceipts, backups, this.cap('checks'), (id) => known.checks.has(id), tallies.checks);
    checks.sort((a, b) => a.endedAt.localeCompare(b.endedAt));
    for (const c of checks) {
      const fact = checkFactOf(c);
      if (known.checkFloor && fact.endedAt < known.checkFloor) { tallies.checks.skipped++; this.ignored.add(`${c.id}.json`); continue; }
      let replayed: boolean;
      try { replayed = svc.ingestObservedCheck(fact, this.checker(c.collector)).replayed; }
      catch (error) { tallies.checks.refused++; problem(`check ${c.id}: ${(error as Error).message}`); continue; }
      if (replayed) tallies.checks.already++; else tallies.checks.recorded++;
      this.deps.faults?.afterRecord?.('check', c.id);
      await breathe();
    }

    // 2. builds, oldest first: their numbers (B104, B105) follow their build times, and each one's previous build is in
    const manifests = await this.readPaged(listBuildManifests, backups, this.cap('builds'), (id) => known.builds.has(id), tallies.builds);
    manifests.sort((a, b) => a.builtAt.localeCompare(b.builtAt) || a.buildId.localeCompare(b.buildId));
    const buildProject = new Map(known.builds);
    for (const m of manifests) {
      const where = match(m.repository);
      if (!where.projectId) { leave('build', m.buildId, `build ${short(m.buildId)}: ${where.why}`); continue; }
      buildProject.set(m.buildId, where.projectId);
      const src = readBuildSources({ backups, manifest: m });
      if (src.problem && src.problem !== 'missing') problem(`build ${short(m.buildId)}: its source content ids were not used (${src.problem}), so an integration in it is not confirmed by its files`);
      let replayed: boolean;
      try { replayed = svc.ingestBuild(buildFactOf(m, where.projectId, src.sources), this.controller).replayed; }
      catch (error) { tallies.builds.refused++; problem(`build ${short(m.buildId)}: ${(error as Error).message}`); continue; }
      if (replayed) tallies.builds.already++; else tallies.builds.recorded++;
      this.deps.faults?.afterRecord?.('build', m.buildId);
      await breathe();
    }

    // 3. receipts, attempt by attempt in order, each attempt's stages in order
    const receipts = await this.readPaged(listInstallReceipts, backups, this.cap('receipts'), (id) => known.receipts.has(id), tallies.receipts);
    receipts.sort((a, b) => (a.attemptId === b.attemptId ? a.seq - b.seq : a.attemptId.localeCompare(b.attemptId)));
    const buildOf = (r: BuildReceipt) => (r.expected && 'buildId' in r.expected ? buildProject.get(r.expected.buildId) : undefined) ?? (r.observed?.build?.buildId ? buildProject.get(r.observed.build.buildId) : undefined);
    const attemptProject = new Map(known.attempts);
    for (const r of receipts) { const pid = buildOf(r); if (pid && !attemptProject.has(r.attemptId)) attemptProject.set(r.attemptId, pid); }
    for (const r of receipts) {
      const projectId = buildOf(r) ?? attemptProject.get(r.attemptId);
      if (!projectId) { leave('receipt', r.id, `receipt ${r.id}: neither the build it expects nor the build it observed is a recorded build of a registered project, nor is any other receipt of its attempt`); continue; }
      const fact = receiptFactOf(r, projectId);
      if ('problem' in fact) { tallies.receipts.skipped++; problem(fact.problem); continue; }
      const floor = known.receiptFloor.get(projectId);
      if (floor && fact.at < floor) { tallies.receipts.skipped++; this.ignored.add(`${r.id}.json`); continue; }
      let replayed: boolean;
      try { replayed = svc.ingestReceipt(fact, this.controller).replayed; }
      catch (error) { tallies.receipts.refused++; problem(`receipt ${r.id}: ${(error as Error).message}`); continue; }
      if (replayed) tallies.receipts.already++; else tallies.receipts.recorded++;
      this.deps.faults?.afterRecord?.('receipt', r.id);
      await breathe();
    }

    // 4. what this service itself loaded
    let self: SelfObservationResult;
    try { self = this.observeSelf(match); }
    catch (error) { self = { at: new Date(this.now()).toISOString(), recorded: false, known: false, why: (error as Error).message.slice(0, 300) }; }

    const pass: IngestPass = { id: newId('ing'), trigger, startedAt, endedAt: new Date(this.now()).toISOString(), recordsFound: fs.existsSync(recordsFolder(backups)), ...tallies, unassigned, problems, self };
    this.lastPass = pass;
    try { writeJsonAtomic(path.join(this.deps.dataDir, 'issues', STATUS_FILE), { version: 1, lastPass: pass }); } catch { /* the pass is in memory; the next one writes it again */ }
    return pass;
  }
}
