import fs from 'node:fs';
import type { CollabBody, CollabResult } from '../../../shared/collab/ipc.js';
import type { SharedProjectId } from '../../../shared/collab/ids.js';
import {
  LIFECYCLE_FILE_MAX, LIFECYCLE_UPLOAD_MAX, type BackupInfo, type CollabLifecycleCode, type ExportFile, type ExportInfo, type ImportInfo, type LifecycleOp,
} from '../../../shared/collab/lifecycle.js';
import type { DurabilityState } from '../../../shared/collab/protocol.js';
import type { ProjectState } from '../../../shared/collab/records.js';
import { coreRegistry } from '../core/commands.js';
import { documentCall } from '../documents/entry.js';
import type { EngineRegistrar, EngineService, OpCall } from '../engine/host.js';
import { CollabStoreError, projectPaths } from '../store/paths.js';
import { ProjectStore } from '../store/project-store.js';
import { RoomRows } from '../store/room-rows.js';
import { adminCore, auditPage, ownershipHistory, readProject, retentionOf, whoCanAccess, ReadRefusal, type ProjectRead } from './admin.js';
import { BackupError, PROJECT_BACKUP_COST, backupInfoOf, buildBackupPackage, checkBackup, restoreBackup, sealBackup, type Cost } from './backup.js';
import { ImportError, buildExportFile, checkImport, textHash } from './export.js';
import { backupFile, backupsDir, exportFile, importFile, incomingFile, keptFile, newId, readBounded, readJson, retentionFile, writeWhole } from './files.js';
import { lifecyclePortOf, type LifecycleBindingPort, type LifecycleProject } from './port.js';
import { OFFLINE_SUPPORTED, applyRetention, type RetentionReport } from './retention.js';

/**
 * The lifecycle's engine service (Shared projects package 7B; docs/collab/progress/7B.md). It answers the lifecycle ops:
 * the seven actions of BRIEF.md 14, each distinct, the administration view and "who can access this?", backups, exports
 * and imports, and retention. It holds nothing of its own beyond the files under `<data folder>/collab/lifecycle/`; it
 * reads the binding's open projects through its port and asks the binding to submit, leave and forget through the
 * binding's own paths, so a lifecycle op never changes a session, a store's tables or the binding's state behind its back.
 *
 * What changes the project for everyone is a signed command, checked by the host like any other: archive, restore,
 * delete, ownership, the host's availability, retention, and leaving (`member.leave`). What changes this device only
 * (leaving a live session, removing a copy, backups, exports, imports, a retention run) never touches the log.
 */

export interface LifecycleServiceOptions {
  now?: () => number;
  /** Tests: the binding's port, when this service is not booted on the binding's engine host. */
  port?: () => LifecycleBindingPort | null;
  /** Tests: a cheaper key derivation (inside the backup's bounds). */
  backupCost?: Cost;
  /** How long a change on a member's device waits for the host's answer before replying (3 s, within the deadline). */
  waitMs?: number;
  log?: (line: string) => void;
}

class LifecycleRefusal extends Error {
  readonly code: CollabLifecycleCode;
  readonly extra: Record<string, unknown> | null;
  constructor(code: CollabLifecycleCode, message: string, extra: Record<string, unknown> | null = null) { super(message); this.code = code; this.extra = extra; }
}

const BINDING_TO_LIFECYCLE: Record<string, CollabLifecycleCode> = {
  'no-identity': 'no-identity', 'not-open': 'not-open', 'not-found': 'not-found', 'wrong-role': 'wrong-role', 'not-joined': 'not-open', 'access-removed': 'not-allowed',
  'invalid-command': 'invalid', limit: 'limit', 'read-only': 'read-only', 'key-reused': 'key-reused', 'in-doubt': 'in-doubt', 'has-members': 'has-members',
  'devices-stranded': 'devices-stranded', 'confirm-required': 'confirm-required',
};
const FINAL: ReadonlySet<string> = new Set(['accepted', 'rejected', 'reconcile']);
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const sleep = (ms: number) => new Promise<void>((resolve) => { const t = setTimeout(resolve, ms); t.unref?.(); });

interface Written { commandKey: string; durability: DurabilityState; code: string | null }
interface Kept { keptId: string | null; commands: number; documents: number }
const NOTHING_KEPT: Kept = { keptId: null, commands: 0, documents: 0 };

class LifecycleEngine {
  private readonly o: LifecycleServiceOptions;
  private readonly now: () => number;
  private readonly registry = coreRegistry();
  private registrar: EngineRegistrar | null = null;

  constructor(o: LifecycleServiceOptions) {
    this.o = o;
    this.now = o.now ?? Date.now;
  }

  register(engine: EngineRegistrar): void {
    this.registrar = engine;
    const on = <O extends LifecycleOp>(op: O, fn: (body: CollabBody<O>, call: OpCall) => Promise<CollabResult<O>> | CollabResult<O>) => {
      engine.handle(op, async (body, call) => {
        try { return await fn(body, call); } catch (error) { return this.refusalOf(error) as CollabResult<O>; }
      });
    };
    on('lifecycle.admin', (b) => this.admin(b.projectId));
    on('lifecycle.audit', (b) => { const { read } = this.open(b.projectId); return { ok: true as const, ...auditPage(read, this.registry, b.after ?? 0, b.limit ?? 100) }; });
    on('lifecycle.access', (b) => ({ ok: true as const, access: whoCanAccess(this.open(b.projectId).read, { scopeId: b.scopeId, resourceId: b.resourceId }, this.now()) }));
    on('lifecycle.ownership', (b) => { const { read, project } = this.open(b.projectId); return { ok: true as const, ...ownershipHistory(read, project.store) }; });
    on('lifecycle.backup.list', (b) => ({ ok: true as const, backups: this.backups(b.projectId) }));
    on('lifecycle.retention', (b) => this.retention(b.projectId));
    on('lifecycle.session.leave', (b) => this.leaveSession(b.projectId));
    on('lifecycle.copy.remove', (b, call) => this.removeCopy(b, call));
    on('lifecycle.backup.create', (b) => this.backup(b.projectId, b.passphrase));
    on('lifecycle.backup.restore', (b) => this.restore(b));
    on('lifecycle.export', async (b, call) => ({ ok: true as const, export: (await this.exportProject(b.projectId, call)).info }));
    on('lifecycle.import', (b) => this.importFile(b));
    on('lifecycle.retention.run', (b) => this.runRetention(b.projectId));
    on('lifecycle.leave', (b, call) => this.leaveProject(b, call));
    on('lifecycle.hosting.stop', (b, call) => this.stopHosting(b, call));
    on('lifecycle.hosting.resume', async (b, call) => {
      this.hostOnly(this.open(b.projectId).project);
      return { ok: true as const, ...(await this.write(b.projectId, 'hosting.notice', { state: 'available', note: '' }, call, b.requestKey)), notes: ['Members are told the project is available again as they reconnect.'] };
    });
    on('lifecycle.ownership.offer', async (b, call) => ({ ok: true as const, ...(await this.write(b.projectId, 'ownership.offer', { to: b.to }, call, b.requestKey)) }));
    on('lifecycle.ownership.accept', async (b, call) => ({ ok: true as const, ...(await this.write(b.projectId, 'ownership.accept', {}, call, b.requestKey)) }));
    on('lifecycle.ownership.cancel', async (b, call) => ({ ok: true as const, ...(await this.write(b.projectId, 'ownership.cancel', {}, call, b.requestKey)) }));
    on('lifecycle.archive', async (b, call) => ({ ok: true as const, ...(await this.write(b.projectId, 'project.archive', { note: b.note ?? '' }, call, b.requestKey)) }));
    on('lifecycle.restore', async (b, call) => ({ ok: true as const, ...(await this.write(b.projectId, 'project.restore', { note: b.note ?? '' }, call, b.requestKey)) }));
    on('lifecycle.delete', (b, call) => this.deleteProject(b, call));
    on('lifecycle.retention.set', async (b, call) => ({ ok: true as const, ...(await this.write(b.projectId, 'project.retention.set', { policy: b.policy }, call, b.requestKey)) }));
  }

  // ---------------------------------------------------------------- helpers

  private port(): LifecycleBindingPort {
    const port = this.o.port?.() ?? (this.registrar ? lifecyclePortOf(this.registrar) : null);
    if (!port) throw new LifecycleRefusal('failed', 'The engine has no binding to hold shared projects.');
    return port;
  }

  private root(): string {
    const root = this.port().root;
    if (!root) throw new LifecycleRefusal('failed', 'The engine was not given its data folder.');
    return root;
  }

  /** An open project with this device's identity, as this person may see it. */
  private open(projectId: string): { project: LifecycleProject; read: ProjectRead } {
    const port = this.port();
    const local = port.local();
    if (!local) throw new LifecycleRefusal('no-identity', 'This device\'s identity is not handed to the engine yet.');
    const project = port.projects().find((p) => p.projectId === projectId);
    if (!project) throw new LifecycleRefusal('not-open', 'That shared project is not open on this device.');
    return { project, read: readProject({ role: project.role, personId: local.personId, deviceId: local.deviceId, host: project.host, replica: project.replica }) };
  }

  private hostOnly(project: LifecycleProject): void {
    if (project.role !== 'host' || !project.host) throw new LifecycleRefusal('wrong-role', 'Only the device that hosts the project can do this.');
  }

  private refusalOf(error: unknown): { ok: false; code: CollabLifecycleCode; message: string } {
    if (error instanceof LifecycleRefusal) return { ok: false, code: error.code, message: cut(error.message, 500), ...(error.extra ?? {}) };
    if (error instanceof ReadRefusal || error instanceof BackupError || error instanceof ImportError) return { ok: false, code: error.code, message: cut(error.message, 500) };
    if (error instanceof CollabStoreError && (error.code === 'read-only' || error.code === 'too-large')) return { ok: false, code: error.code, message: cut(error.message, 500) };
    const code = (error as { code?: unknown })?.code;
    if (code === 'too-large') return { ok: false, code: 'too-large', message: 'The file is larger than this version reads.' };
    // never the error's own text: it may hold anything
    this.say(`A lifecycle op failed (${(error as Error)?.name ?? 'Error'}${typeof code === 'string' ? `, ${code.slice(0, 40)}` : ''}).`);
    return { ok: false, code: 'failed', message: 'The engine could not do that.' };
  }

  private say(line: string): void {
    try { (this.o.log ?? ((l: string) => process.stderr.write(`${l}\n`)))(`[collab-lifecycle] ${cut(line, 300)}`); } catch { /* nowhere to say it */ }
  }

  /**
   * A command through the binding's keyed submit. On a member's device, waits a moment (within the call's deadline) for
   * the host's answer, so the reply says accepted or refused where it can; otherwise it says where the command stands.
   */
  private async write(projectId: string, type: string, payload: unknown, call: OpCall, requestKey?: string): Promise<Written> {
    const port = this.port();
    // the session object itself: its outbox is still readable after the binding closes the project (a leave ends access)
    const replica = port.projects().find((p) => p.projectId === projectId)?.replica ?? null;
    const r = await port.submit({ projectId: projectId as SharedProjectId, type, payload, ...(requestKey ? { requestKey } : {}) }, call);
    if (!r.ok) throw new LifecycleRefusal(BINDING_TO_LIFECYCLE[r.code] ?? 'failed', r.message);
    let out: Written = { commandKey: r.commandKey, durability: r.durability, code: r.code };
    const until = Math.min(call.deadline - 500, this.now() + (this.o.waitMs ?? 3_000));
    while (replica && !FINAL.has(out.durability) && this.now() < until && !call.signal.aborted) {
      await sleep(40);
      const entry = replica.commands.find((c) => c.key === out.commandKey);
      if (!entry) break;
      out = { commandKey: out.commandKey, durability: entry.durability, code: entry.reason?.code ? cut(entry.reason.code.toLowerCase().replace(/[^a-z0-9-]/g, '-'), 48) : null };
    }
    return out;
  }

  // ---------------------------------------------------------------- reads

  private admin(projectId: string): CollabResult<'lifecycle.admin'> | Promise<CollabResult<'lifecycle.admin'>> {
    const { project, read } = this.open(projectId);
    return (async () => {
      const status = await this.port().status(projectId as SharedProjectId);
      const peers = status.ok ? status.status.peers : [];
      const s = project.store.status();
      return {
        ok: true as const,
        admin: {
          ...adminCore(read, this.now()),
          connection: { state: status.ok ? cut(status.status.state, 48) : 'unknown', peers: peers.length, direct: peers.filter((p) => p.route === 'direct').length, relayed: peers.filter((p) => p.route === 'relay').length },
          storage: { events: s.eventCount, lastSeq: s.lastSeq, blobs: s.blobCount, blobBytes: s.blobBytes, pendingOutbox: s.pendingOutbox, readOnly: s.readOnly, dedupFloorSeq: project.host ? project.host.log.dedupFloorSeq : null },
          backups: this.backups(projectId).slice(0, 64),
        },
      };
    })();
  }

  private backups(projectId: string): BackupInfo[] {
    const index = readJson<BackupInfo[]>(`${backupsDir(this.root(), projectId)}/index.json`, []);
    return Array.isArray(index) ? index.filter((b) => b && b.projectId === projectId).sort((a, b) => b.createdAt - a.createdAt).slice(0, 64) : [];
  }

  private retention(projectId: string): CollabResult<'lifecycle.retention'> {
    const { project, read } = this.open(projectId);
    const lastRun = readJson<RetentionReport | null>(retentionFile(this.root(), projectId), null);
    const reconcile = project.replica ? project.replica.commands.filter((c) => c.durability === 'reconcile').length : 0;
    const drafts = project.replica ? project.replica.commands.filter((c) => c.durability === 'reconcile' || c.durability === 'rejected').length : 0;
    return {
      ok: true, policy: retentionOf(read), from: read.retentionFrom, lastRun: lastRun && typeof lastRun.at === 'number' ? lastRun : null,
      offline: {
        supported: OFFLINE_SUPPORTED, needsSnapshot: reconcile > 0, draftsKept: drafts,
        note: reconcile > 0 ? `This device was away longer than the host keeps its record of commands: its copy needs a fresh snapshot, and ${reconcile === 1 ? 'the change made while away is' : `the ${reconcile} changes made while away are`} kept here as drafts.` : null,
      },
    };
  }

  // ---------------------------------------------------------------- this device only

  private leaveSession(projectId: string): CollabResult<'lifecycle.session.leave'> {
    const { project } = this.open(projectId);
    const notes = ['You are still a member; you can come back to the live session at any time.', 'A shared call you are in is left from its own panel; leaving the live session does not end it.'];
    if (project.role === 'host') {
      notes.push('This device hosts the project, so it stays available to the others while you are away.');
      return { ok: true, presence: 'host', membershipKept: true, hosting: 'this-device', ownedRuns: 0, notes };
    }
    const connected = project.replica!.state === 'connected';
    project.replica!.setPresence('away', null);
    return { ok: true, presence: connected ? 'away' : 'not-connected', membershipKept: true, hosting: 'another-device', ownedRuns: 0, notes };
  }

  /** Keeps this device's unsent and refused work in a file of its own before anything that could lose it. */
  private keepDrafts(projectId: string, store: ProjectStore, project: LifecycleProject | null, reason: string): Kept {
    type Entry = { key: string; type: string; target: unknown; durability: string; reason: unknown; payload: unknown; createdAt: number };
    let commands: Entry[] = [];
    const pick = (e: Record<string, any>): Entry => ({ key: String(e.key), type: String(e.type), target: e.target ?? null, durability: String(e.durability), reason: e.reason ?? null, payload: e.payload ?? null, createdAt: Number(e.createdAt) || 0 });
    if (project?.replica) commands = project.replica.commands.filter((c) => c.durability !== 'accepted').map((c) => pick(c as unknown as Record<string, any>));
    else {
      try {
        commands = store.replica.load().commands.flatMap((text) => { try { const e = JSON.parse(text) as Record<string, any>; return e.durability === 'accepted' ? [] : [pick(e)]; } catch { return []; } });
      } catch { commands = []; }
    }
    let drafts: unknown[] = [];
    const parts: Record<string, string> = {};
    try {
      const raw = JSON.parse(store.keyValue.get('documents.drafts') ?? '[]') as unknown;
      drafts = Array.isArray(raw) ? raw : [];
      for (const d of drafts as Array<{ id?: string; parts?: number }>) {
        if (typeof d?.id !== 'string' || d.id.length < 38) continue;
        let body = '';
        for (let i = 0; i < (d.parts ?? 1); i++) body += store.keyValue.get(`documents.d.${d.id.slice(6, 38)}.${i}`) ?? '';
        parts[d.id] = body;
      }
    } catch { drafts = []; }
    if (!commands.length && !drafts.length) return NOTHING_KEPT;
    const keptId = newId('kd');
    const body = JSON.stringify({ format: 'lattice-kept-drafts', v: 1, projectId, keptAt: this.now(), reason, commands, documents: { drafts, parts } });
    if (Buffer.byteLength(body, 'utf8') > LIFECYCLE_FILE_MAX) throw new LifecycleRefusal('too-large', 'The drafts are larger than one file this version writes; nothing was changed.');
    writeWhole(keptFile(this.root(), projectId, keptId), body);
    return { keptId, commands: commands.length, documents: drafts.length };
  }

  private async removeCopy(b: CollabBody<'lifecycle.copy.remove'>, call: OpCall): Promise<CollabResult<'lifecycle.copy.remove'>> {
    if (b.confirm !== b.projectId) throw new LifecycleRefusal('confirm-required', 'Removing this device\'s copy needs the project\'s id repeated to confirm.');
    const port = this.port(), root = this.root();
    let kept = NOTHING_KEPT;
    if (b.keepDrafts) {
      const open = port.projects().find((p) => p.projectId === b.projectId) ?? null;
      if (open) kept = this.keepDrafts(b.projectId, open.store, open, 'remove-copy');
      else {
        const dir = projectPaths(root, b.projectId).dir;
        if (fs.existsSync(dir)) {
          const store = await ProjectStore.open(root, b.projectId);
          try { kept = this.keepDrafts(b.projectId, store, null, 'remove-copy'); } finally { store.close(); }
        }
      }
    }
    const r = await port.forget({ projectId: b.projectId, confirm: b.confirm, ...(b.strand ? { strand: b.strand } : {}) }, call);
    if (!r.ok) {
      const extra: Record<string, unknown> = {};
      if ('otherMembers' in r && typeof r.otherMembers === 'number') extra.otherMembers = r.otherMembers;
      if ('devices' in r && Array.isArray(r.devices)) extra.devices = r.devices;
      throw new LifecycleRefusal(BINDING_TO_LIFECYCLE[r.code] ?? 'failed', r.message, extra);
    }
    return {
      ok: true, removed: r.forgotten, keptDrafts: kept,
      notes: [
        'This removed the copy on this device only. The project, and every other member\'s copy, are unchanged.',
        ...(r.forgotten ? [] : ['A file was still held by Windows; the rest goes the next time Lattice Aspect starts.']),
        ...(kept.keptId ? ['Your unsent and refused work was kept in a file on this device first.'] : []),
      ],
    };
  }

  private async backup(projectId: string, passphrase: string): Promise<CollabResult<'lifecycle.backup.create'>> {
    const { project, read } = this.open(projectId);
    if (project.role !== 'host' || !project.host) throw new LifecycleRefusal('wrong-role', 'Only the device that hosts the project holds its whole record. On this device, take an export of what you can see.');
    const state = project.host.state as ProjectState;
    const { bytes, manifest } = await buildBackupPackage(project.store, { state, madeBy: { personId: read.me, deviceId: read.device }, now: this.now() });
    const sealed = sealBackup(bytes, passphrase, this.o.backupCost ?? PROJECT_BACKUP_COST);
    const root = this.root(), backupId = newId('bk');
    writeWhole(backupFile(root, projectId, backupId), sealed);
    const info = backupInfoOf(manifest, backupId, sealed.byteLength);
    const index = this.backups(projectId).filter((x) => x.backupId !== backupId);
    writeWhole(`${backupsDir(root, projectId)}/index.json`, JSON.stringify([info, ...index].slice(0, 64)));
    return { ok: true, backup: info };
  }

  private async restore(b: CollabBody<'lifecycle.backup.restore'>): Promise<CollabResult<'lifecycle.backup.restore'>> {
    const root = this.root(), file = incomingFile(root, b.incomingId);
    try {
      if (this.port().projects().some((p) => p.projectId === b.projectId)) throw new LifecycleRefusal('exists', 'This device already holds this project; a backup is restored only where it is not.');
      const bytes = readBounded(file, LIFECYCLE_UPLOAD_MAX);
      if (!bytes) throw new LifecycleRefusal('not-found', 'The uploaded file is not here any more; upload it again.');
      const checked = checkBackup(bytes, b.passphrase, { projectId: b.projectId });
      const head = await restoreBackup(root, checked);
      return {
        ok: true,
        restored: { projectId: b.projectId, headSeq: head.headSeq, headHash: head.headHash, events: checked.log.events.length, blobs: checked.blobs.length, documents: checked.docs.entries.length },
        notes: [
          'Every event, outcome, document update and piece of content was checked against its hash before it was written.',
          'The project is restored as a record on this device. It is not hosted or shared from here; making this device its host again is Recover project, which starts a new lineage if the old host cannot be shown to have stopped.',
        ],
      };
    } finally {
      try { fs.rmSync(file, { force: true }); } catch { /* left for the next run */ }
    }
  }

  private async exportProject(projectId: string, call: OpCall): Promise<{ info: ExportInfo; file: ExportFile }> {
    const { project, read } = this.open(projectId);
    const held = new Set(read.view.scopes.map((s) => s.id));
    const me = read.view.members.find((m) => m.personId === read.me);
    const exclusions = [
      'Identity keys, recovery secrets, device keys and provider sign-ins: never in an export.',
      'Anything in a scope you do not hold, and every scope\'s private listings beyond your own view.',
      'The payloads of history entries: only who did what to which target, and when.',
      'Artifact content: artifacts are listed by name and content hash.',
    ];
    // the room's records as this device holds them (already projected for this person)
    const rows = new RoomRows(project.store.database);
    const parsed = (body: string): unknown => { try { return JSON.parse(body); } catch { return null; } };
    const inScope = <T extends { scope: string }>(list: T[]) => list.filter((r) => held.has(r.scope));
    const conversations = inScope(rows.all('conversation', 4096)).map((r) => ({ id: r.id.slice(0, 200), scope: r.scope, record: parsed(r.body) }));
    const messages = inScope(rows.all('message', 200_000)).map((r) => ({ id: r.id.slice(0, 200), scope: r.scope, conversation: r.conv, parent: r.parent, author: (r.author as never) ?? null, at: r.at, deleted: r.deleted, record: parsed(r.body) }));
    const tasks = inScope(rows.all('task', 4096)).map((r) => ({ id: r.id.slice(0, 200), scope: r.scope, status: r.tag, record: parsed(r.body) }));
    const decisions = inScope(rows.all('decision', 4096)).map((r) => ({ id: r.id.slice(0, 200), scope: r.scope, status: r.tag, record: parsed(r.body) }));
    // documents in scopes this person holds, with their text where the documents service answers
    const documents: ExportFile['documents'] = [];
    let ids: string[] = [];
    try { ids = JSON.parse(project.store.keyValue.get('documents.index') ?? '[]') as string[]; } catch { ids = []; }
    const docCall = this.registrar ? documentCall(this.registrar) : null;
    let textless = false;
    for (const docId of Array.isArray(ids) ? ids.slice(0, 2048) : []) {
      let rec: { docId?: string; path?: string; scopeId?: string; state?: string } | null = null;
      try { rec = JSON.parse(project.store.keyValue.get(`documents.rec.${String(docId).slice(4)}`) ?? 'null'); } catch { rec = null; }
      if (!rec?.docId || !rec.path || !rec.scopeId || !held.has(rec.scopeId) || !/^doc_[0-9a-f]{32}$/.test(rec.docId)) continue;
      let text: string | null = null, excluded: string | null = null;
      if (rec.state === 'live' && docCall) {
        const r = await Promise.resolve(docCall('doc.text', { projectId, docId: rec.docId }, call)).catch(() => null) as { ok?: boolean; text?: string | null } | null;
        if (r?.ok && typeof r.text === 'string') text = r.text; else excluded = r?.ok ? 'Longer than one export entry holds (160 KiB).' : 'The documents service did not give its text.';
      } else if (rec.state === 'live') { excluded = 'The documents service is not running in this engine.'; textless = true; } else excluded = rec.state === 'deleted' ? 'Deleted in the project.' : 'Kept as versions only.';
      documents.push({ docId: rec.docId, path: rec.path.slice(0, 1024), scopeId: rec.scopeId, state: (rec.state as 'live') ?? 'live', text, textHash: text === null ? null : textHash(text), excluded });
    }
    if (textless) exclusions.push('Document text: the documents service was not running when this export was made.');
    const artifacts = read.view.resources.filter((r) => held.has(r.scopeId)).slice(0, 100_000).map((r) => ({ resourceId: r.id, kind: r.kind, name: r.name, scopeId: r.scopeId, hashes: project.store.blobs.hashesFor(r.id).slice(0, 256) }));
    const history: ExportFile['history'] = [];
    for (let after = 0; history.length < 500_000;) {
      const page = auditPage(read, this.registry, after, 200);
      history.push(...page.entries);
      if (page.next === null) break;
      after = page.next;
    }
    const file = buildExportFile({
      manifest: {
        projectId: projectId as SharedProjectId, name: read.view.name, lifecycle: read.lifecycle, exportedAt: this.now(), exportedBy: { personId: read.me, deviceId: read.device },
        revision: { headSeq: read.headSeq, copyItems: read.replica ? read.replica.copyItems.length : null }, scope: { role: me?.role ?? null, scopes: [...held].sort() },
      },
      exclusions,
      members: read.view.members.map((m) => ({ personId: m.personId, label: m.label, role: m.role, status: m.status })),
      conversations, messages, tasks, decisions, documents, artifacts, history,
    });
    const text = JSON.stringify(file);
    if (Buffer.byteLength(text, 'utf8') > LIFECYCLE_FILE_MAX) throw new LifecycleRefusal('too-large', 'The export would be larger than one file this version writes.');
    const exportId = newId('ex');
    writeWhole(exportFile(this.root(), projectId, exportId), text);
    const sections = Object.fromEntries(Object.entries(file.manifest.sections).map(([k, v]) => [k, v.count])) as ExportInfo['sections'];
    return { file, info: { exportId, projectId: projectId as SharedProjectId, createdAt: file.manifest.exportedAt, bytes: Buffer.byteLength(text, 'utf8'), sections, exclusions: file.manifest.exclusions } };
  }

  private importFile(b: CollabBody<'lifecycle.import'>): CollabResult<'lifecycle.import'> {
    const root = this.root(), file = incomingFile(root, b.incomingId);
    try {
      const bytes = readBounded(file, LIFECYCLE_UPLOAD_MAX);
      if (!bytes) throw new LifecycleRefusal('not-found', 'The uploaded file is not here any more; upload it again.');
      const { file: data, checks } = checkImport(bytes, { projectId: b.projectId }, LIFECYCLE_UPLOAD_MAX);
      const importId = newId('im');
      const info: ImportInfo = {
        importId, projectId: data.manifest.projectId, name: data.manifest.name, exportedAt: data.manifest.exportedAt, exportedBy: data.manifest.exportedBy,
        sections: Object.fromEntries(Object.entries(data.manifest.sections).map(([k, v]) => [k, v.count])) as ImportInfo['sections'],
        verification: 'historical', checks, executed: 'nothing', importedAt: this.now(),
      };
      // an inert record: the checked data and what was checked, never unpacked into files or run
      writeWhole(importFile(root, importId), JSON.stringify({ info, data }));
      return { ok: true, import: info };
    } finally {
      try { fs.rmSync(file, { force: true }); } catch { /* left for the next run */ }
    }
  }

  private runRetention(projectId: string): CollabResult<'lifecycle.retention.run'> {
    const { project, read } = this.open(projectId);
    const report = applyRetention(project.store, retentionOf(read), this.now());
    writeWhole(retentionFile(this.root(), projectId), JSON.stringify(report));
    return { ok: true, report };
  }

  // ---------------------------------------------------------------- the project changes for everyone

  private async leaveProject(b: CollabBody<'lifecycle.leave'>, call: OpCall): Promise<CollabResult<'lifecycle.leave'>> {
    const { project, read } = this.open(b.projectId);
    // drafts first: once the host takes the leave, this device's access ends and its copy closes
    const kept = b.keepDrafts ? this.keepDrafts(b.projectId, project.store, project, 'leave') : NOTHING_KEPT;
    let written = await this.write(b.projectId, 'member.leave', b.outcome ? { outcome: b.outcome } : {}, call, b.requestKey);
    // the host ends a leaving member's access as it accepts the leave, and its notice can overtake the answer: the copy
    // then closes and the waiting command reads as refused (`not-member`). Access removed right after a leave is the leave.
    // (the session settles a waiting command with the host's `not-member`, then closes). Not a member after a leave is left.
    const replica = project.replica;
    const notMember = () => written.code === 'not-member' || replica?.state === 'access-removed' || replica?.status().lastError?.code === 'not-member';
    if (replica && written.durability !== 'accepted' && (written.code === 'not-member' || !FINAL.has(written.durability))) {
      const until = Math.min(call.deadline - 500, this.now() + 2_000);
      while (!notMember() && this.now() < until) await sleep(40);
      if (notMember()) written = { ...written, durability: 'accepted', code: null };
    }
    const others = read.view.members.filter((m) => m.status === 'active' && m.personId !== read.me).length;
    const notes: string[] = [];
    if (kept.keptId) notes.push('Your unsent and refused work was kept in a file on this device before you left.');
    if (written.durability !== 'accepted') {
      notes.push(written.durability === 'rejected' ? 'The host did not accept the leave; you are still a member.' : 'The leave is on its way to the host; you are a member until it is accepted.');
      return { ok: true, ...written, left: false, stillHosting: false, keptDrafts: kept, notes };
    }
    notes.push('Agents you offered were withdrawn and the grants you gave or held ended with your membership.');
    if (project.role === 'host' && others > 0) {
      notes.push('This device still hosts the project for the others. Stop hosting or move hosting when you are ready; nothing is abandoned until then.');
      return { ok: true, ...written, left: true, stillHosting: true, keptDrafts: kept, notes };
    }
    // stops syncing; the copy stays on this device until it is removed
    await this.port().leave(b.projectId, call).catch(() => undefined);
    notes.push('This device stopped syncing the project. Its copy stays here until you remove it.');
    return { ok: true, ...written, left: true, stillHosting: false, keptDrafts: kept, notes };
  }

  private async stopHosting(b: CollabBody<'lifecycle.hosting.stop'>, call: OpCall): Promise<CollabResult<'lifecycle.hosting.stop'>> {
    const { project, read } = this.open(b.projectId);
    this.hostOnly(project);
    // package 7C: moving hosting is the hosting layer's planned move; this starts it when a destination is named
    if (b.mode === 'move') {
      const port = this.port();
      if (!b.to || !port.moveHosting) throw new LifecycleRefusal('move-hosting', 'Moving hosting needs the device to move it to; choose one in Hosting. Nothing was changed here.');
      const r = await port.moveHosting(b.projectId, b.to, call);
      const peersNow = project.host?.status().peers.filter((p) => p.phase === 'live').length ?? 0;
      const others = read.view.members.filter((m) => m.status === 'active' && m.personId !== read.me).length;
      return {
        ok: true, commandKey: '', durability: r.ok ? 'accepted' : 'rejected', code: r.ok ? null : (r.code ?? 'refused').slice(0, 48).replace(/[^a-z0-9-]/g, '-'), mode: 'move', stopped: false, peersConnected: peersNow, otherMembers: others,
        ...(r.moveId ? { moveId: r.moveId } : {}),
        notes: r.ok
          ? ['Hosting is moving: changes pause for everyone while the project is copied to the other device, then it hosts. Follow it in Hosting.']
          : [`Hosting did not move: ${(r.detail ?? 'the device could not take it').slice(0, 300)}`],
      };
    }
    const host = project.host!;
    const otherMembers = read.view.members.filter((m) => m.status === 'active' && m.personId !== read.me).length;
    const live = () => host.status().peers.filter((p) => p.phase === 'live');
    const peersConnected = live().length;
    if (b.mode === 'archive') {
      const written = await this.write(b.projectId, 'project.archive', { note: b.note ?? '' }, call, b.requestKey);
      return {
        ok: true, ...written, mode: 'archive', stopped: false, peersConnected, otherMembers,
        notes: written.durability === 'accepted' ? ['The project is archived: read-only for everyone, still hosted here so members can read it. An owner can restore it.'] : ['The host did not archive the project.'],
      };
    }
    // the notice first, in the log every member receives: nobody is left wondering where the project went
    const written = await this.write(b.projectId, 'hosting.notice', { state: 'unavailable', note: b.note ?? '' }, call, b.requestKey);
    if (written.durability !== 'accepted') return { ok: true, ...written, mode: 'unavailable', stopped: false, peersConnected, otherMembers, notes: ['The notice was not accepted, so hosting did not stop.'] };
    // give connected members a moment to receive it (each live member's queue empties), bounded by the call's deadline
    const until = Math.min(call.deadline - 2_000, this.now() + 2_000);
    while (this.now() < until && live().some((p) => p.queued > 0)) await sleep(50);
    await this.port().leave(b.projectId, call);
    return {
      ok: true, ...written, mode: 'unavailable', stopped: true, peersConnected, otherMembers,
      notes: [
        `The ${otherMembers === 1 ? 'other member was' : `${otherMembers} other members were`} told in the project that it is unavailable; their copies stay with them.`,
        'This device no longer hosts the project and does not reopen it at start. Open it again to make it available.',
      ],
    };
  }

  private async deleteProject(b: CollabBody<'lifecycle.delete'>, call: OpCall): Promise<CollabResult<'lifecycle.delete'>> {
    const { read } = this.open(b.projectId);
    if (b.confirmName !== read.view.name) throw new LifecycleRefusal('confirm-required', 'Type the project\'s name exactly to delete it.');
    if (!read.view.members.some((m) => m.personId === read.me && m.status === 'active' && m.role === 'owner')) throw new LifecycleRefusal('not-allowed', 'Only an owner can delete the project.');
    // the export first, so the person keeps what they chose before the project ends
    const exported = b.export ? (await this.exportProject(b.projectId, call)).info.exportId : null;
    const written = await this.write(b.projectId, 'project.delete', { confirmName: b.confirmName, retainDays: b.retainDays, exportTaken: exported !== null, note: '' }, call, b.requestKey);
    const devicesWithCopies = read.view.members.filter((m) => m.personId !== read.me).reduce((n, m) => n + m.devices.length, 0);
    return {
      ok: true, ...written, exportId: exported, devicesWithCopies,
      notes: [
        ...(exported ? ['An export was written on this device first.'] : []),
        written.durability === 'accepted' ? 'The project is deleted for everyone: nothing more is accepted in it.' : 'The host has not accepted the deletion.',
        `Copies already on other members' devices (${devicesWithCopies}) are not reached by this: each stays until its person removes it, and members who were offline learn of the deletion when they reconnect.`,
        b.retainDays > 0 ? `The host keeps the history for ${b.retainDays} day${b.retainDays === 1 ? '' : 's'}, then its copy can be removed.` : 'The host\'s copy can be removed now.',
      ],
    };
  }
}

/** The lifecycle as an engine service (package 1B's pattern). */
export const lifecycleService = (o: LifecycleServiceOptions = {}): EngineService => {
  const engine = new LifecycleEngine(o);
  return { name: 'lifecycle', register: (registrar) => engine.register(registrar) };
};
