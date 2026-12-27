import fs from 'node:fs';
import path from 'node:path';
import type { CollabBody, CollabResult } from '../../../shared/collab/ipc.js';
import type { DeviceId, ScopeId } from '../../../shared/collab/ids.js';
import type { DurabilityState } from '../../../shared/collab/protocol.js';
import { recordIdOf } from '../../../shared/collab/room.js';
import { ARTIFACT_COMMAND_TYPES, ARTIFACT_LIMITS, type ArtifactOp, type Availability, type CollabWorkCode, type TransferView } from '../../../shared/collab/artifacts.js';
import { SHARED_ISSUE_COMMAND_TYPES, type SharedIssueOp } from '../../../shared/collab/issues.js';
import { EventQueue } from '../binding/events.js';
import { coreRegistry } from '../core/commands.js';
import { projectEvents, recipientView } from '../core/projection.js';
import { bindingLinkOf } from '../engine/binding-service.js';
import type { EngineRegistrar, EngineService, OpCall } from '../engine/host.js';
import { roomPortOf, type RoomBindingPort, type RoomProject } from '../room/port.js';
import type { CopyItem } from '../session/replica.js';
import { hashFile, LOCAL_CALLER } from '../store/blobs.js';
import { readEventsOfTypes } from '../store/event-reads.js';
import { CollabStoreError } from '../store/paths.js';
import type { ProjectStore } from '../store/project-store.js';
import { WorkRows } from '../store/work-rows.js';
import type { DocsLane } from '../binding/mux.js';
import { WorkModel, type ArtifactRecord, type StoredVersion, type WorkOutput } from './model.js';
import { ChunkHashes, TransferRefusal, cancelFetch, fetchVersion, sendVersion, serveBlobRequest } from './transfer.js';

/**
 * The work engine service (Shared projects package 3C; docs/collab/progress/3C.md): artifacts, shared issues and
 * evidence for every open project. Like the room's service (3B), it keeps this device's copy of what its person may see
 * (model.ts, on the project's own store), follows it as events arrive (the host's log projected by the core, or a
 * replica's copy), and answers its ops over IPC; changes go through the binding's own keyed submit.
 *
 * It also moves artifact bytes. On the host it serves the project's `blobs` channel (transfer.ts) and references each
 * version's content once it is here and verified. On a replica it sends the host the bytes of versions this device made,
 * fetches the bytes of every ordinary artifact version its person may see, and fetches a generated output's only when
 * asked (on demand), a few at a time, resuming after a cut and never presenting damaged bytes as available.
 */

export interface WorkServiceOptions {
  tickMs?: number;
  eventFlushMs?: number;
  waitMs?: number;
  /** The chunk size this device serves and sends (1 MiB; at least the 64 KiB floor; fitted to the channel). */
  chunkBytes?: number;
  /** How often transfers are looked at and scheduled (1 s). */
  scheduleMs?: number;
  /** A failed transfer waits this long before it is tried again (5 s). */
  retryMs?: number;
  /** Fetches and sends at once per project. */
  downloads?: number;
  uploads?: number;
  now?: () => number;
  port?: () => RoomBindingPort | null;
  /** Tests: the blobs channel when the service is not on the binding's engine host. */
  lane?: (projectId: string) => DocsLane | null;
  /** Tests: seams on the transfer path (a cut before a chunk; a chunk changed as the host sends it). */
  faults?: { beforeChunk?(projectId: string, index: number): void; outgoing?(projectId: string, index: number, bytes: Uint8Array): Uint8Array };
  log?: (line: string) => void;
}

class WorkRefusal extends Error {
  readonly code: CollabWorkCode;
  constructor(code: CollabWorkCode, message: string) { super(message); this.code = code; }
}

interface Transfer { direction: 'download' | 'upload'; ctrl: AbortController; received: number; total: number; state: TransferView['state']; code: string | null; hash: string }

interface Held {
  projectId: string;
  store: ProjectStore;
  model: WorkModel;
  items: readonly CopyItem[] | null;
  read: number;
  cursor: string | null;
  /** Host: content references made (`hash|ref`). */
  reffed: Set<string>;
  /** Replica: versions asked for on demand (`artifactId/versionId`). */
  wanted: Set<string>;
  /** Running and recent transfers by version key (downloads) or `up:<hash>` (uploads). */
  transfers: Map<string, Transfer>;
  /** Not before this time again, with why (a version key or `up:<hash>`): the host lacked it, a cut, a refusal. */
  backoff: Map<string, { until: number; code: string }>;
  scheduling: boolean;
  lastSchedule: number;
  dirty: boolean;
}

const PER_TICK = 2000;
const PAGE = 500;
const FINAL: ReadonlySet<string> = new Set(['accepted', 'rejected', 'reconcile']);
const WORK_TYPES: readonly string[] = [...ARTIFACT_COMMAND_TYPES, ...SHARED_ISSUE_COMMAND_TYPES];
const isWorkType = (t: string) => WORK_TYPES.includes(t);
const BINDING_TO_WORK: Record<string, CollabWorkCode> = {
  'no-identity': 'no-identity', 'not-open': 'not-open', 'not-found': 'not-open', 'wrong-role': 'not-open', 'not-joined': 'not-joined', 'access-removed': 'access-removed',
  'invalid-command': 'invalid', limit: 'limit', 'read-only': 'read-only', 'key-reused': 'key-reused', 'in-doubt': 'in-doubt',
};
const STORE_TO_WORK: Record<string, CollabWorkCode> = {
  'hash-mismatch': 'changed', 'length-mismatch': 'changed', quota: 'quota', 'disk-space': 'disk-space', 'disk-full': 'disk-space', oversize: 'limit', 'read-only': 'read-only',
  'not-committed': 'unavailable', 'too-many-transfers': 'limit',
};
/**
 * Media types by extension: the Media panel's (server/files/service.ts MEDIA_TYPES, which the engine cannot load: it runs
 * on Node's type stripping and loads nothing of the service) and a few common binary kinds. A type is a label only.
 */
const MEDIA: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp', '.ico': 'image/x-icon', '.avif': 'image/avif',
  '.svg': 'image/svg+xml', '.mp4': 'video/mp4', '.webm': 'video/webm', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.stl': 'model/stl', '.3mf': 'model/3mf', '.pdf': 'application/pdf',
  '.zip': 'application/zip', '.json': 'application/json', '.txt': 'text/plain', '.csv': 'text/csv', '.glb': 'model/gltf-binary', '.gltf': 'model/gltf+json', '.blend': 'application/x-blender',
  '.psd': 'image/vnd.adobe.photoshop', '.exe': 'application/vnd.microsoft.portable-executable', '.msi': 'application/x-msi',
};

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const sleep = (ms: number) => new Promise<void>((resolve) => { const t = setTimeout(resolve, ms); t.unref?.(); });
const pageCursor = (pos: number | null): string | null => (pos === null ? null : `p${pos}`);
const fromCursor = (c: string | undefined): number => (c ? Number(c.slice(1)) : 0);
const vkey = (artifactId: string, versionId: string) => `${artifactId}/${versionId}`;
const refOf = (artifactId: string, versionId: string) => `artifact:${artifactId}:${versionId}`;
const mediaTypeOf = (p: string) => MEDIA[path.extname(p).toLowerCase()] ?? 'application/octet-stream';

class WorkEngine {
  private readonly o: WorkServiceOptions;
  private readonly now: () => number;
  private readonly registry = coreRegistry();
  private readonly hashes = new ChunkHashes();
  private registrar: EngineRegistrar | null = null;
  private events: EventQueue | null = null;
  private readonly held = new Map<string, Held>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastExpire = 0;
  private stopping = false;

  constructor(o: WorkServiceOptions) {
    this.o = o;
    this.now = o.now ?? Date.now;
  }

  // ---------------------------------------------------------------- engine service hooks

  register(engine: EngineRegistrar): void {
    this.registrar = engine;
    this.events = new EventQueue(engine, this.o.eventFlushMs ?? 50);
    const on = <O extends ArtifactOp | SharedIssueOp>(op: O, fn: (body: CollabBody<O>, call: OpCall) => Promise<CollabResult<O>> | CollabResult<O>) => {
      engine.handle(op, async (body, call) => {
        try { return await fn(body, call); } catch (error) { return this.refusalOf(error) as CollabResult<O>; }
      });
    };
    on('artifact.list', (b) => this.listArtifacts(b));
    on('artifact.get', async (b) => { const { project, h } = this.open(b.projectId); return { ok: true as const, artifact: await this.artifactView(project, h, this.artifactOf(h, b.artifactId)) }; });
    on('artifact.comments', (b) => {
      const { h } = this.open(b.projectId);
      this.artifactOf(h, b.artifactId);
      const page = h.model.commentsPage(b.artifactId, fromCursor(b.after), b.limit ?? 50);
      return { ok: true as const, comments: page.items, next: pageCursor(page.next) };
    });
    on('artifact.create', (b, call) => this.createArtifact(b, call));
    on('artifact.propose', (b, call) => this.proposeVersion(b, call));
    on('artifact.accept', (b, call) => this.artifactChange(b.projectId, b.artifactId, 'artifact.accept', { artifactId: b.artifactId, versionId: b.versionId }, call, b.requestKey, b.expectedRevision));
    on('artifact.reserve', (b, call) => this.artifactChange(b.projectId, b.artifactId, 'artifact.reserve', { artifactId: b.artifactId, ttlMs: b.ttlMs ?? ARTIFACT_LIMITS.reservationMs.default }, call, b.requestKey, b.expectedRevision));
    on('artifact.release', (b, call) => this.artifactChange(b.projectId, b.artifactId, 'artifact.release', { artifactId: b.artifactId }, call, b.requestKey));
    on('artifact.comment', async (b, call) => {
      const r = await this.write(b.projectId, 'artifact.comment', { artifactId: b.artifactId, versionId: b.versionId, body: b.body }, call, b.requestKey);
      return { ...r, commentId: recordIdOf(r.commandKey) };
    });
    on('artifact.fetch', (b) => this.askBytes(b));
    on('artifact.cancel', (b) => this.cancel(b));
    on('artifact.local', (b) => this.local(b));

    on('issue.list', (b) => {
      const { h } = this.open(b.projectId);
      const page = h.model.issuesPage(fromCursor(b.after), b.limit ?? 50, b.status);
      return { ok: true as const, issues: page.items.map((r) => h.model.issueSummary(h.model.issueView(r, this.linkOf(h, r.issueId)))), total: page.total, next: pageCursor(page.next) };
    });
    on('issue.get', (b) => { const { h } = this.open(b.projectId); return { ok: true as const, issue: this.issueView(h, b.issueId) }; });
    on('issue.create', async (b, call) => {
      const { projectId, requestKey, local, ...payload } = b;
      const r = await this.write(projectId, 'issue.create', payload, call, requestKey);
      const issueId = recordIdOf(r.commandKey);
      // the link to the local Issues board is this device's own fact: kept beside its copy, never sent anywhere
      if (local) { const { h } = this.open(projectId); h.model.rows.setState(`link:${issueId}`, JSON.stringify(local)); }
      return { ...r, issueId };
    });
    on('issue.update', (b, call) => this.issueChange(b.projectId, b.issueId, 'issue.update', { issueId: b.issueId, set: b.set }, call, b.requestKey, b.expectedRevision));
    on('issue.transition', (b, call) => this.issueChange(b.projectId, b.issueId, 'issue.transition', { issueId: b.issueId, to: b.to, reason: b.reason, resolution: b.resolution, duplicateOf: b.duplicateOf }, call, b.requestKey, b.expectedRevision));
    on('issue.attempt', async (b, call) => {
      const r = await this.issueChange(b.projectId, b.issueId, 'issue.attempt', { issueId: b.issueId, taskId: b.taskId, reason: b.reason }, call, b.requestKey, b.expectedRevision);
      return { ...r, attemptId: recordIdOf(r.commandKey) };
    });
    on('issue.fix', (b, call) => this.issueChange(b.projectId, b.issueId, 'issue.fix', { issueId: b.issueId, attemptId: b.attemptId, changes: b.changes, source: b.source, summary: b.summary }, call, b.requestKey, b.expectedRevision));
    on('issue.verify', (b, call) => this.issueChange(b.projectId, b.issueId, 'issue.verify', { issueId: b.issueId, attemptId: b.attemptId, evidenceIds: b.evidenceIds, result: b.result, note: b.note }, call, b.requestKey, b.expectedRevision));
    on('evidence.list', (b) => {
      const { h } = this.open(b.projectId);
      const page = h.model.evidencePage(fromCursor(b.after), b.limit ?? 50, b.issueId);
      return { ok: true as const, evidence: page.items, total: page.total, next: pageCursor(page.next) };
    });
    on('evidence.get', (b) => {
      const { h } = this.open(b.projectId);
      const row = h.model.evidenceRow(b.evidenceId);
      if (!row) throw new WorkRefusal('not-found', 'There is no such evidence on this device.');
      return { ok: true as const, evidence: h.model.evidenceView(row) };
    });
    on('evidence.record', (b, call) => this.recordEvidence(b, call));
  }

  start(): void {
    this.timer = setInterval(() => this.tick(), Math.max(20, this.o.tickMs ?? 200));
    this.timer.unref?.();
  }

  stop(): void {
    this.stopping = true;
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    for (const h of this.held.values()) for (const t of h.transfers.values()) t.ctrl.abort();
    this.held.clear();
    this.events?.close();
  }

  // ---------------------------------------------------------------- helpers

  private port(): RoomBindingPort | null {
    return this.o.port?.() ?? (this.registrar ? roomPortOf(this.registrar) : null);
  }

  private lane(projectId: string): DocsLane | null {
    if (this.o.lane) return this.o.lane(projectId);
    return this.registrar ? bindingLinkOf(this.registrar)?.blobsLane(projectId, 'work') ?? null : null;
  }

  private refusalOf(error: unknown): { ok: false; code: CollabWorkCode; message: string } {
    if (error instanceof WorkRefusal) return { ok: false, code: error.code, message: cut(error.message, 500) };
    if (error instanceof TransferRefusal) return { ok: false, code: error.code === 'corrupt' ? 'corrupt' : error.code === 'not-found' ? 'not-found' : 'unavailable', message: cut(error.message, 500) };
    if (error instanceof CollabStoreError) {
      const code = STORE_TO_WORK[error.code];
      if (code) return { ok: false, code, message: cut(error.message, 500) };
    }
    const code = (error as { code?: string })?.code;
    this.say(`A work op failed (${(error as Error)?.name ?? 'Error'}${code ? `, ${String(code).slice(0, 40)}` : ''}).`);
    return { ok: false, code: 'failed', message: 'The engine could not do that.' };
  }

  private say(line: string): void {
    try { (this.o.log ?? ((l: string) => process.stderr.write(`${l}\n`)))(`[collab-work] ${cut(line, 300)}`); } catch { /* nowhere to say it */ }
  }

  private open(projectId: string): { project: RoomProject; h: Held } {
    if (this.stopping) throw new WorkRefusal('failed', 'The engine is stopping.');
    const port = this.port();
    if (!port) throw new WorkRefusal('failed', 'The engine binding is not running, so no shared project is open.');
    const project = port.projects().find((p) => p.projectId === projectId);
    if (!project) throw new WorkRefusal('not-open', 'That shared project is not open in this engine.');
    if (project.replica && !project.replica.copy) throw new WorkRefusal('not-joined', 'This device has not received the project yet.');
    const h = this.heldFor(project);
    this.catchUp(project, h);
    return { project, h };
  }

  private heldFor(project: RoomProject): Held {
    let h = this.held.get(project.projectId);
    if (!h || h.store !== project.store || h.model.personId !== project.personId) {
      if (h) for (const t of h.transfers.values()) t.ctrl.abort();
      const rows = new WorkRows(project.store.database);
      h = {
        projectId: project.projectId, store: project.store, model: new WorkModel(rows, project.personId), items: null, read: 0, cursor: rows.state('cursor'),
        reffed: new Set(), wanted: new Set(JSON.parse(rows.state('wanted') ?? '[]') as string[]), transfers: new Map(), backoff: new Map(), scheduling: false, lastSchedule: 0, dirty: true,
      };
      this.held.set(project.projectId, h);
    }
    return h;
  }

  private tick(): void {
    if (this.stopping) return;
    const port = this.port();
    if (!port) return;
    const open = new Set<string>();
    const expire = this.now() - this.lastExpire > 60_000;
    if (expire) this.lastExpire = this.now();
    for (const project of port.projects()) {
      open.add(project.projectId);
      if (project.replica && !project.replica.copy) continue;
      try {
        const h = this.heldFor(project);
        this.catchUp(project, h);
        if (project.host) this.serve(project, h);
        if (expire && !project.store.readOnly) project.store.blobs.expireTransfers();
        if (!h.scheduling && (h.dirty || this.now() - h.lastSchedule >= (this.o.scheduleMs ?? 1000))) {
          h.scheduling = true;
          h.dirty = false;
          h.lastSchedule = this.now();
          this.schedule(project, h).catch((error: unknown) => this.say(`Looking at a project's artifact bytes failed (${(error as Error)?.name ?? 'Error'}).`)).finally(() => { h.scheduling = false; });
        }
      } catch (error) { this.say(`Following a project's work records failed (${(error as Error)?.name ?? 'Error'}).`); }
    }
    for (const [id, h] of [...this.held]) if (!open.has(id)) { for (const t of h.transfers.values()) t.ctrl.abort(); this.held.delete(id); }
  }

  private heldScopes(project: RoomProject): Set<ScopeId> | null {
    if (project.host) return new Set(recipientView(project.host.state, project.personId).held);
    const copy = project.replica?.copy;
    return copy ? new Set(copy.scopes.map((s) => s.id)) : null;
  }

  private catchUp(project: RoomProject, h: Held): void {
    const held = this.heldScopes(project);
    if (!held || project.store.readOnly || project.store.database.isClosed) return;
    const outputs: WorkOutput[] = [];
    h.model.rows.transaction(() => {
      if (h.model.reconcileScopes(held) > 0) outputs.push({ kind: 'change', change: 'history', id: null });
      if (project.host) this.followLog(project, h, outputs);
      else this.followCopy(project, h, outputs);
    });
    this.emit(project.projectId, h, outputs);
  }

  private followLog(project: RoomProject, h: Held, outputs: WorkOutput[]): void {
    const rows = h.model.rows, state = project.host!.state;
    let after = Number(rows.state('seq') ?? '0'), applied = 0;
    while (applied < PER_TICK) {
      const events = readEventsOfTypes(project.store.database, WORK_TYPES, after, PAGE);
      for (const item of projectEvents(state, project.personId, events, this.registry)) if (item.kind === 'event') outputs.push(...h.model.apply(item.event));
      applied += events.length;
      if (events.length) after = events.at(-1)!.seq;
      if (events.length < PAGE) break;
    }
    rows.setState('seq', String(after));
  }

  /** As the room's (3B): the old copy array first after a fold or a fresh snapshot, then the new one; the place persisted. */
  private followCopy(project: RoomProject, h: Held, outputs: WorkOutput[]): void {
    const current = project.replica!.copyItems;
    if (h.items === null) {
      h.items = current;
      h.read = 0;
      if (h.cursor) for (let i = current.length - 1; i >= 0; i--) if (current[i]!.cursor === h.cursor) { h.read = i + 1; break; }
    }
    let budget = PER_TICK;
    for (;;) {
      const items: readonly CopyItem[] = h.items!;
      const end = Math.min(items.length, h.read + budget);
      for (let i = h.read; i < end; i++) {
        const item = items[i]!;
        if (item.k === 'event' && isWorkType(item.event.type)) outputs.push(...h.model.apply(item.event));
      }
      if (end > h.read) {
        budget -= end - h.read;
        h.read = end;
        h.cursor = items[end - 1]!.cursor;
        h.model.rows.setState('cursor', h.cursor);
      }
      if (h.read >= items.length && items !== current && budget > 0) { h.items = current; h.read = 0; continue; }
      break;
    }
  }

  private emit(projectId: string, h: Held, outputs: WorkOutput[]): void {
    for (const out of outputs) {
      if (out.kind === 'version') { h.dirty = true; continue; }
      this.events?.push(`work:${projectId}:${out.change}:${out.id ?? ''}`, { event: 'work-change', projectId, change: out.change, id: out.id });
    }
  }

  private changed(projectId: string, change: 'artifact' | 'transfer', id: string | null): void {
    this.events?.push(`work:${projectId}:${change}:${id ?? ''}`, { event: 'work-change', projectId, change, id });
  }

  // ---------------------------------------------------------------- bytes: serving, references, fetching, sending

  /** The host answers its `blobs` channel; the handler is set again each tick, so a project opened again is served too. */
  private serve(project: RoomProject, h: Held): void {
    const lane = this.lane(project.projectId);
    if (!lane) return;
    const projectId = project.projectId, chunkSize = this.chunkSize(lane);
    lane.onRequest((peer, _id, body) => {
      const now = this.port()?.projects().find((p) => p.projectId === projectId);
      if (!now?.host) return new Uint8Array(0);
      const outgoing = this.o.faults?.outgoing;
      return serveBlobRequest({ state: () => now.host!.state, blobs: now.store.blobs, chunkSize, hashes: this.hashes, ...(outgoing ? { outgoing: (i, b) => outgoing(projectId, i, b) } : {}) }, peer as DeviceId, body)
        .finally(() => { h.dirty = true; });
    });
  }

  private chunkSize(lane: DocsLane): number {
    const want = this.o.chunkBytes ?? 1024 * 1024;
    const fits = Math.floor((lane.maxBody - 1024) / 1024) * 1024;
    return Math.max(64 * 1024, Math.min(want, fits));
  }

  private async statusOf(store: ProjectStore, hash: string): Promise<string> {
    try { return await store.blobs.status(hash, { local: LOCAL_CALLER }); } catch { return 'unknown'; }
  }

  /**
   * Host: references each version's content once it is here and verified. Replica: sends the host what this device made
   * and fetches what its person may see (ordinary files always, generated outputs on demand), a few at a time.
   */
  private async schedule(project: RoomProject, h: Held): Promise<void> {
    if (project.store.readOnly || project.store.database.isClosed) return;
    const records = h.model.allArtifacts();
    if (project.host) {
      for (const a of records) for (const v of a.versions) {
        const key = `${v.hash}|${refOf(a.artifactId, v.versionId)}`;
        if (h.reffed.has(key)) continue;
        if ((await this.statusOf(project.store, v.hash)) !== 'available') continue;
        try { project.store.blobs.addRef(v.hash, refOf(a.artifactId, v.versionId)); h.reffed.add(key); this.changed(project.projectId, 'artifact', a.artifactId); } catch { /* the next look */ }
      }
      return;
    }
    const lane = this.lane(project.projectId);
    const host = this.hostOf(project, lane);
    if (!lane || !host) return;
    const now = this.now();
    const running = (dir: 'download' | 'upload') => [...h.transfers.values()].filter((t) => t.direction === dir && t.state === 'running').length;
    for (const a of records) for (const v of a.versions) {
      const own = v.author.deviceId === project.deviceId;
      if (own) {
        const key = `up:${v.hash}`;
        if (h.model.rows.state(key) || h.transfers.get(key)?.state === 'running' || (h.backoff.get(key)?.until ?? 0) > now) continue;
        if (running('upload') >= (this.o.uploads ?? 1)) continue;
        if ((await this.statusOf(project.store, v.hash)) !== 'available') continue;
        this.startUpload(project, h, lane, host, v);
        continue;
      }
      const key = vkey(a.artifactId, v.versionId);
      if (a.kind === 'generated' && !h.wanted.has(key)) continue;
      if (h.transfers.get(key)?.state === 'running' || (h.backoff.get(key)?.until ?? 0) > now) continue;
      if (running('download') >= (this.o.downloads ?? 2)) continue;
      if ((await this.statusOf(project.store, v.hash)) === 'available') {
        try { project.store.blobs.addRef(v.hash, refOf(a.artifactId, v.versionId)); } catch { /* the next look */ }
        if (h.wanted.delete(key)) h.model.rows.setState('wanted', JSON.stringify([...h.wanted]));
        continue;
      }
      this.startDownload(project, h, lane, host, a, v);
    }
  }

  private hostOf(project: RoomProject, lane: DocsLane | null): DeviceId | null {
    const named = (project.replica?.copy as { authority?: { hostDeviceId?: string } } | null)?.authority?.hostDeviceId;
    const peers = lane?.peers() ?? [];
    if (named && peers.includes(named)) return named as DeviceId;
    return (peers[0] as DeviceId | undefined) ?? null;
  }

  private startDownload(project: RoomProject, h: Held, lane: DocsLane, host: DeviceId, a: ArtifactRecord, v: StoredVersion): void {
    const key = vkey(a.artifactId, v.versionId);
    const t: Transfer = { direction: 'download', ctrl: new AbortController(), received: 0, total: v.length, state: 'running', code: null, hash: v.hash };
    h.transfers.set(key, t);
    const projectId = project.projectId, before = this.o.faults?.beforeChunk;
    fetchVersion({
      lane, host, blobs: project.store.blobs, hashes: this.hashes, chunkSize: this.chunkSize(lane), signal: t.ctrl.signal,
      progress: (done, total) => { t.received = Math.min(done, total); t.total = total; },
      ...(before ? { beforeChunk: (i: number) => before(projectId, i) } : {}),
    }, { artifactId: a.artifactId, versionId: v.versionId, hash: v.hash, length: v.length }, refOf(a.artifactId, v.versionId))
      .then(() => {
        t.state = 'done';
        h.backoff.delete(key);
        if (h.wanted.delete(key)) h.model.rows.setState('wanted', JSON.stringify([...h.wanted]));
      })
      .catch((error: unknown) => {
        if (t.ctrl.signal.aborted && t.state === 'cancelled') return;
        t.state = 'failed';
        t.code = error instanceof TransferRefusal ? error.code : error instanceof CollabStoreError ? error.code : 'cut';
        h.backoff.set(key, { until: this.now() + (this.o.retryMs ?? 5000), code: t.code });
      })
      .finally(() => { h.dirty = true; this.changed(projectId, 'transfer', a.artifactId); });
  }

  private startUpload(project: RoomProject, h: Held, lane: DocsLane, host: DeviceId, v: StoredVersion): void {
    const key = `up:${v.hash}`;
    const t: Transfer = { direction: 'upload', ctrl: new AbortController(), received: 0, total: v.length, state: 'running', code: null, hash: v.hash };
    h.transfers.set(key, t);
    const projectId = project.projectId, before = this.o.faults?.beforeChunk;
    sendVersion({
      lane, host, blobs: project.store.blobs, hashes: this.hashes, chunkSize: this.chunkSize(lane), signal: t.ctrl.signal,
      progress: (done, total) => { t.received = Math.min(done, total); t.total = total; },
      ...(before ? { beforeChunk: (i: number) => before(projectId, i) } : {}),
    }, { hash: v.hash, length: v.length })
      .then(() => { t.state = 'done'; h.backoff.delete(key); if (!project.store.database.isClosed) h.model.rows.setState(key, String(this.now())); })
      .catch((error: unknown) => {
        t.state = 'failed';
        t.code = error instanceof TransferRefusal ? error.code : error instanceof CollabStoreError ? error.code : 'cut';
        h.backoff.set(key, { until: this.now() + (this.o.retryMs ?? 5000), code: t.code });
      })
      .finally(() => { h.dirty = true; this.changed(projectId, 'transfer', null); });
  }

  /** Where a version's bytes stand on this device (shared/collab/artifacts.ts, AVAILABILITY). */
  private async availability(project: RoomProject, h: Held, a: ArtifactRecord, v: StoredVersion): Promise<Availability> {
    const status = await this.statusOf(project.store, v.hash);
    const key = vkey(a.artifactId, v.versionId), up = h.transfers.get(`up:${v.hash}`), down = h.transfers.get(key);
    if (status === 'available') return up?.state === 'running' ? 'uploading' : 'available';
    if (status === 'corrupt') return 'corrupt';
    if (down?.state === 'running') return 'fetching';
    if (status === 'missing') return 'missing';
    if (project.host) return 'missing';
    const back = h.backoff.get(key);
    if (back?.code === 'missing') return 'missing';
    if (back?.code === 'corrupt') return 'corrupt';
    if (a.kind === 'generated' && !h.wanted.has(key)) return 'on-demand';
    return 'queued';
  }

  private async artifactView(project: RoomProject, h: Held, rec: ArtifactRecord) {
    const avail = new Map<string, Availability>();
    for (const v of rec.versions) avail.set(v.versionId, await this.availability(project, h, rec, v));
    return h.model.artifactView(rec, (_r, v) => avail.get(v.versionId) ?? 'queued');
  }

  private artifactOf(h: Held, artifactId: string): ArtifactRecord {
    const rec = h.model.artifactRecord(artifactId);
    if (!rec) throw new WorkRefusal('not-found', 'There is no such artifact on this device.');
    return rec;
  }

  private versionOf(h: Held, artifactId: string, versionId: string): { artifact: ArtifactRecord; version: StoredVersion } {
    const found = h.model.versionOf(artifactId, versionId);
    if (!found) throw new WorkRefusal('not-found', 'There is no such version on this device.');
    return found;
  }

  private async listArtifacts(b: CollabBody<'artifact.list'>): Promise<CollabResult<'artifact.list'>> {
    const { project, h } = this.open(b.projectId);
    const page = h.model.artifactsPage(fromCursor(b.after), b.limit ?? 50);
    const artifacts = [];
    for (const rec of page.items) {
      const head = rec.versions.find((v) => v.versionId === rec.headId)!;
      const headAvail = await this.availability(project, h, rec, head);
      artifacts.push(h.model.artifactSummary(h.model.artifactView(rec, (_r, v) => (v.versionId === rec.headId ? headAvail : 'queued'))));
    }
    return { ok: true, artifacts, total: page.total, next: pageCursor(page.next) };
  }

  private transferView(t: Transfer | undefined): TransferView | null {
    return t ? { direction: t.direction, received: t.received, total: t.total, state: t.state, code: t.code } : null;
  }

  private async askBytes(b: CollabBody<'artifact.fetch'>): Promise<CollabResult<'artifact.fetch'>> {
    const { project, h } = this.open(b.projectId);
    const { artifact, version } = this.versionOf(h, b.artifactId, b.versionId);
    const key = vkey(b.artifactId, b.versionId);
    if (!project.host && (await this.statusOf(project.store, version.hash)) !== 'available') {
      if (!h.wanted.has(key)) { h.wanted.add(key); h.model.rows.setState('wanted', JSON.stringify([...h.wanted])); }
      // asked for now: an earlier refusal's wait is not kept against the person
      h.backoff.delete(key);
      h.dirty = true;
    }
    return { ok: true, availability: await this.availability(project, h, artifact, version), transfer: this.transferView(h.transfers.get(key)) };
  }

  private async cancel(b: CollabBody<'artifact.cancel'>): Promise<CollabResult<'artifact.cancel'>> {
    const { project, h } = this.open(b.projectId);
    const { version } = this.versionOf(h, b.artifactId, b.versionId);
    const key = vkey(b.artifactId, b.versionId);
    if (h.wanted.delete(key)) h.model.rows.setState('wanted', JSON.stringify([...h.wanted]));
    const t = h.transfers.get(key);
    let cancelled = false;
    if (t?.state === 'running') { t.state = 'cancelled'; t.ctrl.abort(); cancelled = true; }
    // an ordinary file is fetched again on the next look unless it waits; a cancelled one waits a while
    h.backoff.set(key, { until: this.now() + 10 * 60_000, code: 'cancelled' });
    if (cancelFetch(project.store.blobs, version.hash)) cancelled = true;
    return { ok: true, cancelled };
  }

  private async local(b: CollabBody<'artifact.local'>): Promise<CollabResult<'artifact.local'>> {
    const { project, h } = this.open(b.projectId);
    const { artifact, version } = this.versionOf(h, b.artifactId, b.versionId);
    // with `deep`, the final verification: the bytes are hashed again before the service copies a byte of them
    const status = b.deep ? await project.store.blobs.status(version.hash, { local: LOCAL_CALLER, deep: true }) : await this.statusOf(project.store, version.hash);
    if (status === 'corrupt') { h.dirty = true; throw new WorkRefusal('corrupt', 'This device\'s copy of that version is damaged; it is fetched again.'); }
    if (status !== 'available') throw new WorkRefusal('unavailable', 'That version\'s bytes are not on this device yet; fetch them first.');
    const file = await project.store.blobs.availablePath(version.hash, { local: LOCAL_CALLER });
    return { ok: true, file, name: artifact.name, path: artifact.path, hash: version.hash, length: version.length, mediaType: version.mediaType, known: [...new Set(artifact.versions.map((v) => v.hash))] };
  }

  // ---------------------------------------------------------------- changes

  private async submit(projectId: string, type: string, payload: unknown, call: OpCall, requestKey?: string, expectedRevision?: number): Promise<{ commandKey: string; durability: DurabilityState; code: string | null }> {
    const port = this.port();
    if (!port) throw new WorkRefusal('failed', 'The engine binding is not running.');
    const r = await port.submit({ projectId: projectId as never, type, payload: payload as never, ...(expectedRevision !== undefined ? { expectedRevision } : {}), ...(requestKey ? { requestKey } : {}) }, call);
    if (!r.ok) throw new WorkRefusal(BINDING_TO_WORK[r.code] ?? 'failed', r.message);
    return { commandKey: r.commandKey, durability: r.durability, code: r.code };
  }

  private async write(projectId: string, type: string, payload: unknown, call: OpCall, requestKey?: string, expectedRevision?: number) {
    const { project, h } = this.open(projectId);
    const r = await this.submit(projectId, type, payload, call, requestKey, expectedRevision);
    this.catchUp(project, h);
    return { ok: true as const, ...r };
  }

  /** A change whose outcome is waited for a moment on a replica, so a stale revision answers with the record as it is now. */
  private async settled(projectId: string, type: string, payload: unknown, call: OpCall, requestKey?: string, expectedRevision?: number) {
    let r = await this.write(projectId, type, payload, call, requestKey, expectedRevision);
    const until = Math.min(this.now() + (this.o.waitMs ?? 3000), call.deadline - 500);
    while (!FINAL.has(r.durability) && this.now() < until && !call.signal.aborted) {
      await sleep(25);
      const project = this.port()?.projects().find((p) => p.projectId === projectId);
      const entry = project?.replica?.commands.find((e) => e.key === r.commandKey);
      if (!entry) break;
      r = { ...r, durability: entry.durability, code: entry.reason?.code ? entry.reason.code.toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 48) : null };
    }
    if (r.durability === 'accepted') {
      // accepted: wait the moment it takes the event to come back to this device's copy, so `current` shows the change
      const end = Math.min(this.now() + 1500, call.deadline - 300), mark = `${r.commandKey}#`;
      while (this.now() < end && !call.signal.aborted) {
        const project = this.port()?.projects().find((p) => p.projectId === projectId);
        if (!project?.replica) break;
        const items = project.replica.copyItems;
        let back = false;
        for (let i = items.length - 1; i >= Math.max(0, items.length - 500); i--) { const it = items[i]!; if (it.k === 'event' && it.event.commandKey?.startsWith(mark)) { back = true; break; } }
        if (back) { this.open(projectId); break; }
        await sleep(25);
      }
    }
    return r;
  }

  private async artifactChange(projectId: string, artifactId: string, type: string, payload: unknown, call: OpCall, requestKey?: string, expectedRevision?: number) {
    const r = await this.settled(projectId, type, payload, call, requestKey, expectedRevision);
    const { project, h } = this.open(projectId);
    const rec = h.model.artifactRecord(artifactId);
    return { ...r, current: rec ? await this.artifactView(project, h, rec) : null };
  }

  private async createArtifact(b: CollabBody<'artifact.create'>, call: OpCall): Promise<CollabResult<'artifact.create'>> {
    const { project, h } = this.open(b.projectId);
    const content = await this.storeLocalFile(project, b.file, b.path, b.mediaType);
    const r = await this.write(b.projectId, 'artifact.create', { scopeId: b.scopeId, path: b.path, name: b.name ?? path.posix.basename(b.path), kind: b.kind, content, note: b.note }, call, b.requestKey);
    const artifactId = recordIdOf(r.commandKey);
    try { project.store.blobs.addRef(content.hash, refOf(artifactId, artifactId)); } catch { /* referenced on the next look */ }
    h.dirty = true;
    return { ...r, artifactId, versionId: artifactId };
  }

  private async proposeVersion(b: CollabBody<'artifact.propose'>, call: OpCall): Promise<CollabResult<'artifact.propose'>> {
    const { project, h } = this.open(b.projectId);
    const rec = this.artifactOf(h, b.artifactId);
    const content = await this.storeLocalFile(project, b.file, rec.path, b.mediaType);
    const r = await this.settled(b.projectId, 'artifact.propose', { artifactId: b.artifactId, base: b.base, content, note: b.note, accept: b.accept }, call, b.requestKey);
    const versionId = recordIdOf(r.commandKey);
    try { project.store.blobs.addRef(content.hash, refOf(b.artifactId, versionId)); } catch { /* referenced on the next look */ }
    h.dirty = true;
    const now = h.model.artifactRecord(b.artifactId);
    const mine = now?.versions.find((v) => v.versionId === versionId);
    return { ...r, versionId, accepted: mine ? now!.headId === versionId || mine.accepted : null, current: now ? await this.artifactView(project, h, now) : null };
  }

  /**
   * Stores a file into the project's content store: one the service checked at the boundary (inside this device's folder
   * for the project, by the disk bridge's path rules, server/collab/work/install.ts), given by its real path. A link or
   * anything but a plain file is refused here too.
   */
  private async storeLocalFile(project: RoomProject, file: string, rel: string, mediaType: string | undefined): Promise<{ hash: string; length: number; mediaType: string }> {
    let st: fs.Stats;
    try { st = await fs.promises.lstat(file); } catch { throw new WorkRefusal('not-found', 'There is no file at that path in this project\'s folder.'); }
    if (!st.isFile()) throw new WorkRefusal('path', 'That path is not a plain file in this project\'s folder.');
    if (st.size > ARTIFACT_LIMITS.maxBytes) throw new WorkRefusal('limit', 'That file is larger than a shared project takes in one piece.');
    const { hash, length } = await hashFile(file);
    // the file is read again as it is stored and must hash the same: a file changing while it is read is refused
    await project.store.blobs.put(fs.createReadStream(file), { hash, length }, { local: LOCAL_CALLER });
    return { hash, length, mediaType: mediaType ?? mediaTypeOf(rel) };
  }

  private linkOf(h: Held, issueId: string): { projectId: string; issueId: string } | null {
    const raw = h.model.rows.state(`link:${issueId}`);
    try { return raw ? JSON.parse(raw) as { projectId: string; issueId: string } : null; } catch { return null; }
  }

  private issueView(h: Held, issueId: string) {
    const rec = h.model.issueRecord(issueId);
    if (!rec) throw new WorkRefusal('not-found', 'There is no such issue on this device.');
    return h.model.issueView(rec, this.linkOf(h, issueId));
  }

  private async issueChange(projectId: string, issueId: string, type: string, payload: unknown, call: OpCall, requestKey?: string, expectedRevision?: number) {
    const r = await this.settled(projectId, type, payload, call, requestKey, expectedRevision);
    const { h } = this.open(projectId);
    const rec = h.model.issueRecord(issueId);
    return { ...r, current: rec ? h.model.issueView(rec, this.linkOf(h, issueId)) : null };
  }

  /**
   * Evidence. A receipt this device already recorded under the same key is the record it already is (`replayed`), found on
   * this device first and, when the host refuses it as existing, found again once the original is here: never a second
   * successful run.
   */
  private async recordEvidence(b: CollabBody<'evidence.record'>, call: OpCall): Promise<CollabResult<'evidence.record'>> {
    const { project, h } = this.open(b.projectId);
    const key = b.record.receiptKey;
    if (key) {
      const original = h.model.evidenceByReceipt(project.deviceId, key);
      if (original) return { ok: true, evidenceId: original, replayed: true, commandKey: '', durability: 'accepted', code: null };
    }
    const r = await this.settled(b.projectId, 'evidence.record', b.record, call, b.requestKey);
    if (key && r.durability === 'rejected' && r.code === 'exists') {
      const original = this.open(b.projectId).h.model.evidenceByReceipt(project.deviceId, key);
      if (original) return { ...r, evidenceId: original, replayed: true };
    }
    return { ...r, evidenceId: recordIdOf(r.commandKey), replayed: false };
  }
}

/** The work service as an engine service (package 1B's pattern): one per engine process, after the binding. */
export const workService = (o: WorkServiceOptions = {}): EngineService & { readonly engine: unknown } => {
  const engine = new WorkEngine(o);
  return {
    name: 'work',
    engine,
    register: (registrar) => engine.register(registrar),
    start: () => engine.start(),
    stop: () => engine.stop(),
  };
};
