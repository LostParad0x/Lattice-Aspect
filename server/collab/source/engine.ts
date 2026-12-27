import fs from 'node:fs';
import type { z } from 'zod/v3';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import type { CollabBody, CollabResult } from '../../../shared/collab/ipc.js';
import type { DeviceId, PersonId } from '../../../shared/collab/ids.js';
import type { DurabilityState } from '../../../shared/collab/protocol.js';
import { recordIdOf } from '../../../shared/collab/room.js';
import {
  SOURCE_COMMAND_TYPES, SOURCE_LIMITS, caseCollision, isSourceType, type checkoutStateSchema,
  type CollabSourceCode, type CommitMeta, type SourceConflict, type SourceFile, type SourceOp, type SourceProposalSummary, type SourceProposalView,
} from '../../../shared/collab/source.js';
import { EventQueue } from '../binding/events.js';
import { coreRegistry } from '../core/commands.js';
import { own } from '../core/maps.js';
import { projectEvents } from '../core/projection.js';
import { mayRead } from '../documents/access.js';
import { bindingLinkOf, type BindingLink } from '../engine/binding-service.js';
import type { EngineRegistrar, EngineService, OpCall } from '../engine/host.js';
import { roomPortOf, type RoomBindingPort, type RoomProject } from '../room/port.js';
import type { CopyItem } from '../session/replica.js';
import { LOCAL_CALLER } from '../store/blobs.js';
import { readEventsOfTypes } from '../store/event-reads.js';
import type { ProjectStore } from '../store/project-store.js';
import { SourceRows } from '../store/source-rows.js';
import {
  GitError, applyToTree, blobBytes, checkoutTop, commitTree, currentBranch, diffTrees, dirtyCount, git, hasCommit, isShallow, lfsPaths, objectFormat,
  patchBetween, readRef, resolveCommit, treeOf, treePaths, treeWithTexts, updateRef, validBranch, workingTree, addWorktree,
} from './git.js';
import { SourceModel, reviewState, type ModelEvent, type AcceptedRow, type HistoryEntry, type ProposalRow, type RevisionMeta, type SourceChange } from './model.js';
import { TransferError, fetchContent, serveContent } from './transfer.js';

/**
 * Source proposals' engine service (Shared projects package 4D; docs/collab/progress/4D.md). For every open project it
 * keeps this device's copy of the proposals (model.ts, on the project's own store), follows it as events arrive, serves and
 * fetches proposals' content on the project's `blobs` channel (transfer.ts), and answers the `source.*` ops: proposing from
 * a local branch, the working tree or given texts; revising and rebasing; reviews and line comments; integration on the
 * host; fetching a proposal or the accepted revision into the local checkout. Git work runs in the folder the service names
 * for the project, checked here again, through git.ts's bounded runner.
 *
 * Integration, on the host only, one at a time per project (a chain): the expected base is checked, the commit is built in
 * a temporary index, the base is checked again immediately before applying, then a journal row is written in the project's
 * own database, the accepted ref moves from the old commit to the new (compare-and-swap), and the integration is submitted
 * to the log. The log is the authority: on recovery (before any op, and on every tick), a journal whose integration the log
 * holds keeps the new ref; one the log does not hold puts the ref back to the old commit. So after an interruption the
 * accepted state is the complete old one or the complete new one, never a half. The working tree is never written: the
 * accepted revision is a ref (`refs/lattice/<projectId>/accepted`) a person checks out or merges when they choose.
 */

export interface SourceServiceOptions {
  tickMs?: number;
  eventFlushMs?: number;
  now?: () => number;
  port?: () => RoomBindingPort | null;
  link?: () => BindingLink | null;
  log?: (line: string) => void;
  /** Test seam: called at each step of an integration; a throw cuts it there, as a crash would. */
  faults?: (step: 'journal' | 'ref' | 'logged') => void;
}

class SourceRefusal extends Error {
  readonly code: CollabSourceCode;
  readonly conflicts?: SourceConflict[];
  constructor(code: CollabSourceCode, message: string, conflicts?: SourceConflict[]) { super(message); this.code = code; if (conflicts) this.conflicts = conflicts; }
}

interface Held {
  projectId: string;
  store: ProjectStore;
  model: SourceModel;
  items: readonly CopyItem[] | null;
  read: number;
  cursor: string | null;
  /** Every proposal revision's patch hash, with the device that authored it, for the content rule. */
  patches: Map<string, DeviceId>;
  pulling: boolean;
}

interface Journal { proposalId: string; rev: number; from: string; to: string; tree: string; root: string; ref: string; at: number }

type CheckoutState = z.infer<typeof checkoutStateSchema>;

const PER_TICK = 2000;
const PAGE = 500;
const VIEW_BYTES = 180 * 1024;
const BINDING_TO_SOURCE: Record<string, CollabSourceCode> = {
  'no-identity': 'no-identity', 'not-open': 'not-open', 'not-found': 'not-open', 'wrong-role': 'not-open', 'not-joined': 'not-joined', 'access-removed': 'access-removed',
  'invalid-command': 'invalid', limit: 'limit', 'read-only': 'read-only', 'key-reused': 'key-reused', 'in-doubt': 'in-doubt',
};

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
export const acceptedRef = (projectId: string) => `refs/lattice/${projectId}/accepted`;
const contentRef = (hash: string) => `source:${hash}`;
const signatureName = (label: string) => (label.split('\u0000').join(' ').replace(/[<>\r\n]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120) || 'Member');
const signatureEmail = (personId: string) => `${personId}@members.lattice.invalid`;
const opaque = (prefix: string, seed: string | undefined) => `${prefix}_${seed ? createHash('sha256').update(seed).digest('hex').slice(0, 32) : randomBytes(16).toString('hex')}`;

/** A patch's text with Git's binary sections replaced by a line saying a binary file changed, and how many there were. */
export function displayPatch(bytes: Buffer): { text: string; binary: number } {
  const lines = bytes.toString('utf8').split('\n');
  const out: string[] = [];
  let binary = 0, skipping = false;
  for (const line of lines) {
    if (line.startsWith('diff --git ')) skipping = false;
    if (skipping) continue;
    if (line === 'GIT binary patch') { binary += 1; skipping = true; out.push('Binary file changed (not shown).'); continue; }
    out.push(line);
  }
  return { text: out.join('\n'), binary };
}

class SourceEngine {
  private readonly o: SourceServiceOptions;
  private readonly now: () => number;
  private readonly registry = coreRegistry();
  private registrar: EngineRegistrar | null = null;
  private events: EventQueue | null = null;
  private readonly held = new Map<string, Held>();
  private readonly chains = new Map<string, Promise<unknown>>();
  private readonly display = new Map<string, { text: string; binary: number }>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private stopping = false;
  private unRuntime: (() => void) | null = null;

  constructor(o: SourceServiceOptions) {
    this.o = o;
    this.now = o.now ?? Date.now;
  }

  // ---------------------------------------------------------------- engine service hooks

  register(engine: EngineRegistrar): void {
    this.registrar = engine;
    this.events = new EventQueue(engine, this.o.eventFlushMs ?? 50);
    const on = <O extends SourceOp>(op: O, fn: (body: CollabBody<O>, call: OpCall) => Promise<CollabResult<O>> | CollabResult<O>) => {
      engine.handle(op, async (body, call) => {
        try { return await fn(body, call); } catch (error) { return this.refusalOf(error) as CollabResult<O>; }
      });
    };
    on('source.status', (b) => this.status(b));
    on('source.init', (b, call) => this.init(b, call));
    on('source.proposals', (b) => this.proposals(b));
    on('source.proposal', async (b) => {
      const { model, h, project } = await this.open(b.projectId);
      const row = model.proposal(b.proposalId);
      if (!row) throw new SourceRefusal('not-found', 'There is no such proposal on this device.');
      return { ok: true as const, proposal: await this.fullView(project, h, row) };
    });
    on('source.diff', (b, call) => this.diff(b, call));
    on('source.propose', (b, call) => this.propose(b, call));
    on('source.propose.text', (b, call) => this.proposeText(b, call));
    on('source.revise', (b, call) => this.revise(b, call));
    on('source.rebase', (b, call) => this.rebase(b, call));
    on('source.withdraw', (b, call) => this.write(b.projectId, 'source.withdraw', { proposalId: b.proposalId }, call, b.requestKey));
    on('source.review', (b, call) => this.write(b.projectId, 'source.review', { proposalId: b.proposalId, rev: b.rev, verdict: b.verdict, body: b.body }, call, b.requestKey));
    on('source.comment', (b, call) => this.comment(b, call));
    on('source.comment.resolve', (b, call) => this.write(b.projectId, 'source.comment.resolve', { proposalId: b.proposalId, threadId: b.threadId, resolved: b.resolved }, call, b.requestKey));
    on('source.integrate', (b, call) => this.serial(b.projectId, () => this.integrate(b, call)));
    on('source.reject', (b, call) => this.write(b.projectId, 'source.reject', { proposalId: b.proposalId, reason: b.reason }, call, b.requestKey));
    on('source.settings.set', (b, call) => this.write(b.projectId, 'source.settings.set', { requiredApprovals: b.requiredApprovals }, call, b.requestKey));
    on('source.fetch', (b, call) => this.fetchInto(b, call));
  }

  start(): void {
    const link = this.link();
    if (link) {
      this.unRuntime = link.onRuntime((projectId, change) => { if (change === 'opened') this.attachLane(projectId); });
      for (const rt of link.runtimes()) this.attachLane(rt.projectId);
    }
    this.timer = setInterval(() => this.tick(), Math.max(20, this.o.tickMs ?? 250));
    this.timer.unref?.();
  }

  stop(): void {
    this.stopping = true;
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    this.unRuntime?.();
    this.held.clear();
    this.events?.close();
  }

  // ---------------------------------------------------------------- helpers

  private port(): RoomBindingPort | null { return this.o.port?.() ?? (this.registrar ? roomPortOf(this.registrar) : null); }
  private link(): BindingLink | null { return this.o.link?.() ?? (this.registrar ? bindingLinkOf(this.registrar) : null); }

  private refusalOf(error: unknown): { ok: false; code: CollabSourceCode; message: string; conflicts?: SourceConflict[] } {
    if (error instanceof SourceRefusal) return { ok: false, code: error.code, message: cut(error.message, 500), ...(error.conflicts ? { conflicts: error.conflicts.slice(0, SOURCE_LIMITS.conflicts) } : {}) };
    if (error instanceof GitError) {
      const code: CollabSourceCode = error.code === 'busy' ? 'busy' : error.code === 'too-large' ? 'too-large' : error.code === 'not-a-repo' ? 'not-a-repo' : 'git-failed';
      // Git's own first line helps the person; it is about their own checkout and stays on their device
      const first = error.stderr.split('\n').find((l) => l.trim()) ?? '';
      return { ok: false, code, message: cut(`${error.message}${first ? ` ${first.trim()}` : ''}`, 500) };
    }
    if (error instanceof TransferError) {
      return { ok: false, code: error.code === 'mismatch' ? 'mismatch' : 'content-missing', message: cut(error.message, 500) };
    }
    const code = (error as { code?: string })?.code;
    if (code === 'read-only') return { ok: false, code: 'read-only', message: 'This project is only read on this device.' };
    this.say(`A source op failed (${(error as Error)?.name ?? 'Error'}${code ? `, ${String(code).slice(0, 40)}` : ''}).`);
    return { ok: false, code: 'failed', message: 'The engine could not do that.' };
  }

  private say(line: string): void {
    try { (this.o.log ?? ((l: string) => process.stderr.write(`${l}\n`)))(`[collab-source] ${cut(line, 300)}`); } catch { /* nowhere to say it */ }
  }

  /** One at a time per project: integrations queue behind each other (the host serialises). */
  private serial<T>(projectId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(projectId) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    this.chains.set(projectId, next.catch(() => undefined));
    return next;
  }

  private project(projectId: string): RoomProject {
    if (this.stopping) throw new SourceRefusal('failed', 'The engine is stopping.');
    const port = this.port();
    if (!port) throw new SourceRefusal('failed', 'The engine binding is not running, so no shared project is open.');
    const project = port.projects().find((p) => p.projectId === projectId);
    if (!project) throw new SourceRefusal('not-open', 'That shared project is not open in this engine.');
    if (project.replica && !project.replica.copy) throw new SourceRefusal('not-joined', 'This device has not received the project yet.');
    return project;
  }

  /** The project as the binding holds it now, followed up to now, with any interrupted integration finished or undone. */
  private async open(projectId: string): Promise<{ project: RoomProject; model: SourceModel; h: Held }> {
    const project = this.project(projectId);
    const h = this.heldFor(project);
    this.catchUp(project, h);
    await this.recover(project, h);
    return { project, model: h.model, h };
  }

  private heldFor(project: RoomProject): Held {
    let h = this.held.get(project.projectId);
    if (!h || h.store !== project.store) {
      const model = new SourceModel(new SourceRows(project.store.database));
      h = { projectId: project.projectId, store: project.store, model, items: null, read: 0, cursor: model.rows.state('cursor'), patches: new Map(), pulling: false };
      for (const { row } of model.list(0, SOURCE_LIMITS.proposals)) this.notePatches(h, row);
      this.held.set(project.projectId, h);
    }
    return h;
  }

  private notePatches(h: Held, row: ProposalRow): void {
    for (const r of row.revisions) h.patches.set(r.patch.hash, r.by.deviceId);
  }

  private tick(): void {
    if (this.stopping) return;
    const port = this.port();
    if (!port) return;
    const open = new Set<string>();
    for (const project of port.projects()) {
      open.add(project.projectId);
      if (project.replica && !project.replica.copy) continue;
      try {
        const h = this.heldFor(project);
        this.catchUp(project, h);
        if (h.model.rows.state('journal')) void this.serial(project.projectId, () => this.recover(project, h)).catch((e: unknown) => this.say(`Recovering an integration failed (${(e as Error)?.name ?? 'Error'}).`));
        if (project.host && !h.pulling) void this.pull(project, h);
      } catch (error) { this.say(`Following a project's source failed (${(error as Error)?.name ?? 'Error'}).`); }
    }
    for (const id of [...this.held.keys()]) if (!open.has(id)) this.held.delete(id);
  }

  private catchUp(project: RoomProject, h: Held): void {
    if (project.store.readOnly || project.store.database.isClosed) return;
    const changes: SourceChange[] = [];
    h.model.rows.transaction(() => {
      if (project.host) this.followLog(project, h, changes);
      else this.followCopy(project, h, changes);
    });
    for (const c of changes) {
      if (c.change === 'proposal' && c.id) { const row = h.model.proposal(c.id); if (row) this.notePatches(h, row); }
      this.events?.push(`source:${project.projectId}:${c.change}:${c.id ?? ''}`, { event: 'source-change', projectId: project.projectId as never, change: c.change, id: c.id as never });
    }
  }

  private followLog(project: RoomProject, h: Held, out: SourceChange[]): void {
    const rows = h.model.rows, state = project.host!.state;
    let after = Number(rows.state('seq') ?? '0'), applied = 0;
    while (applied < PER_TICK) {
      const events = readEventsOfTypes(project.store.database, SOURCE_COMMAND_TYPES, after, PAGE);
      for (const item of projectEvents(state, project.personId, events, this.registry)) if (item.kind === 'event') out.push(...h.model.apply(item.event));
      applied += events.length;
      if (events.length) after = events.at(-1)!.seq;
      if (events.length < PAGE) break;
    }
    rows.setState('seq', String(after));
  }

  /** As the room's: the old copy array is read to its end before the new one after a fresh snapshot or a fold. */
  private followCopy(project: RoomProject, h: Held, out: SourceChange[]): void {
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
        if (item.k === 'event' && isSourceType(item.event.type)) out.push(...h.model.apply(item.event as ModelEvent));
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

  // ---------------------------------------------------------------- content on the blobs channel

  private attachLane(projectId: string): void {
    const lane = this.link()?.blobsLane(projectId, 'source');
    if (!lane) return;
    lane.onRequest(async (peer, _id, body) => {
      const project = this.port()?.projects().find((p) => p.projectId === projectId);
      if (!project) return serveContentRefused();
      const h = this.heldFor(project);
      return serveContent(project.store.blobs, peer, body, (from, hash) => this.mayHave(project, h, from, hash));
    });
  }

  /**
   * Who may have a proposal's content. The host: a connected member who may read the project now (their device not
   * revoked), and only content a proposal in the log names. A member: only its host, and only its own proposals' content.
   */
  private mayHave(project: RoomProject, h: Held, peer: string, hash: string): boolean {
    const author = h.patches.get(hash);
    if (!author) return false;
    if (project.host) {
      const p = project.host.status().peers.find((x) => x.peer === peer);
      const personId = p && p.personId && (p.phase === 'live' || p.phase === 'synchronising') ? p.personId as PersonId : null;
      return !!personId && mayRead(project.host.state, personId, peer as DeviceId, 'project', this.now());
    }
    return peer === project.replica?.copy?.authority.hostDeviceId && author === project.deviceId;
  }

  /** The host takes in each open proposal's current content from its author's device, one fetch at a time per project. */
  private async pull(project: RoomProject, h: Held): Promise<void> {
    const lane = this.link()?.blobsLane(project.projectId, 'source');
    if (!lane) return;
    h.pulling = true;
    try {
      for (const { row } of h.model.list(0, SOURCE_LIMITS.proposals)) {
        if (row.status !== 'open') continue;
        const rev = row.revisions.at(-1)!;
        if (rev.by.deviceId === project.deviceId || !lane.peers().includes(rev.by.deviceId as never)) continue;
        if ((await project.store.blobs.status(rev.patch.hash, { local: LOCAL_CALLER })) === 'available') continue;
        try { await fetchContent(project.store.blobs, lane, rev.by.deviceId, rev.patch, contentRef(rev.patch.hash)); }
        catch { /* the author may be gone; tried again on a later tick */ }
      }
    } finally { h.pulling = false; }
  }

  /** A revision's patch here: fetched (a member from its host; the host from the author's device) when it is not. */
  private async ensureContent(project: RoomProject, rev: RevisionMeta, call?: OpCall): Promise<string> {
    const blobs = project.store.blobs;
    if ((await blobs.status(rev.patch.hash, { local: LOCAL_CALLER })) !== 'available') {
      const lane = this.link()?.blobsLane(project.projectId, 'source');
      const from = project.replica ? project.replica.copy?.authority.hostDeviceId : rev.by.deviceId;
      if (!lane || !from || from === project.deviceId) throw new SourceRefusal('content-missing', 'This proposal\'s content is not on this device and no connected device offers it.');
      try { await fetchContent(blobs, lane, from, rev.patch, contentRef(rev.patch.hash), call?.signal); }
      catch (error) {
        if (error instanceof TransferError && error.code === 'mismatch') throw new SourceRefusal('mismatch', 'The content received does not match the proposal\'s hash, so it was not kept.');
        throw new SourceRefusal('content-missing', project.replica ? 'The host does not have this proposal\'s content yet, or is not connected; try again in a moment.' : 'The proposal\'s author is not connected, so its content cannot be fetched now.');
      }
    }
    return blobs.availablePath(rev.patch.hash, { local: LOCAL_CALLER });
  }

  // ---------------------------------------------------------------- the checkout

  /** The folder the service named, checked again: absolute, a folder, a Git checkout's top, not inside the engine's data. */
  private async checkout(root: string): Promise<string> {
    if (!path.isAbsolute(root)) throw new SourceRefusal('bad-root', 'The project\'s folder must be an absolute path.');
    let real: string;
    try { real = fs.realpathSync.native(root); if (!fs.statSync(real).isDirectory()) throw new Error('not a folder'); }
    catch { throw new SourceRefusal('bad-root', 'The project\'s folder is not there.'); }
    const data = this.link()?.root;
    if (data) {
      let dataReal = data;
      try { dataReal = fs.realpathSync.native(data); } catch { /* not made yet */ }
      const a = real.toLowerCase(), d = dataReal.toLowerCase();
      if (a === d || a.startsWith(d + path.sep) || d.startsWith(a + path.sep)) throw new SourceRefusal('bad-root', 'The project\'s folder cannot be, hold or be inside Lattice Aspect\'s own data.');
    }
    const top = await checkoutTop(real);
    if (!top) throw new SourceRefusal('not-a-repo', 'The project\'s folder is not the top of a Git checkout.');
    return top;
  }

  private tmp(project: RoomProject): string { return path.join(project.store.database.paths.dir, 'source', 'tmp'); }

  /** Changed paths that a case-insensitive checkout would hold as one with another path of the proposed tree. */
  private async caseProblem(root: string, tree: string, changed: readonly string[]): Promise<string | null> {
    const all = await treePaths(root, tree);
    const changedKeys = new Set<string>();
    for (const p of changed) { const segs = p.split('/'); for (let i = 1; i <= segs.length; i++) changedKeys.add(segs.slice(0, i).join('/').normalize('NFC').toLowerCase()); }
    const seen = new Map<string, string>();
    for (const p of all) {
      const segs = p.split('/');
      for (let i = 1; i <= segs.length; i++) {
        const prefix = segs.slice(0, i).join('/'), key = prefix.normalize('NFC').toLowerCase();
        const other = seen.get(key);
        if (other === undefined) seen.set(key, prefix);
        else if (other !== prefix && changedKeys.has(key)) return `${cut(other, 200)} and ${cut(prefix, 200)} differ only in letter case.`;
      }
    }
    return null;
  }

  /**
   * The accepted revision a local commit is built on: the accepted revision now when the commit contains it, otherwise the
   * newest earlier accepted revision it contains (the proposal is then stale and needs a rebase before integration).
   */
  private async baseFor(root: string, acc: AcceptedRow, tip: string): Promise<HistoryEntry> {
    for (let i = acc.history.length - 1; i >= 0; i--) {
      const e = acc.history[i]!;
      if (!(await hasCommit(root, e.commit))) continue;
      const r = await git(root, ['merge-base', '--is-ancestor', e.commit, tip], { okCodes: [0, 1] });
      if (r.code === 0) return e;
    }
    throw new SourceRefusal('missing-history', 'This checkout\'s commit does not contain any accepted revision of the project. Fetch the accepted revision first.');
  }

  private async build(project: RoomProject, root: string, from: CollabBody<'source.propose'>['from']): Promise<{ tree: string; tip: string; notes: string[] }> {
    const notes: string[] = [];
    if (from.kind === 'working') {
      const head = await resolveCommit(root, 'HEAD');
      if (!head) throw new SourceRefusal('missing-history', 'This checkout has no commit yet.');
      return { tree: await workingTree(root, this.tmp(project)), tip: head, notes };
    }
    if (!(await validBranch(root, from.branch))) throw new SourceRefusal('invalid', 'That is not a branch name Git takes.');
    const tip = await resolveCommit(root, `refs/heads/${from.branch}`);
    if (!tip) throw new SourceRefusal('not-found', 'There is no such branch in this checkout.');
    const dirty = await dirtyCount(root);
    if (dirty > 0) notes.push(`The working tree has ${dirty} uncommitted change${dirty === 1 ? '' : 's'}; they are not part of this proposal.`);
    return { tree: await treeOf(root, tip), tip, notes };
  }

  /** The patch and file list from a base tree to a tree, with every refusal named (links, submodules, LFS, paths, size). */
  private async describe(project: RoomProject, root: string, baseTree: string, tree: string): Promise<{ patch: Buffer; hash: string; files: SourceFile[] }> {
    if (baseTree === tree) throw new SourceRefusal('empty', 'Nothing differs from the accepted revision.');
    const d = await diffTrees(root, baseTree, tree, SOURCE_LIMITS.files);
    if (d.refused) throw new SourceRefusal(d.refused.code, d.refused.detail);
    if (d.files.length === 0) throw new SourceRefusal('empty', 'Nothing differs from the accepted revision.');
    const lfs = await lfsPaths(root, d.files.flatMap((f) => (f.from ? [f.path, f.from] : [f.path])));
    if (lfs.length) throw new SourceRefusal('lfs', `${cut(lfs[0]!, 200)} is stored with Git LFS; LFS objects are not exchanged between computers in this version.`);
    const collision = await this.caseProblem(root, tree, d.files.map((f) => f.path));
    if (collision) throw new SourceRefusal('case-collision', collision);
    let patch: Buffer;
    try { patch = await patchBetween(root, baseTree, tree, SOURCE_LIMITS.patchBytes); }
    catch (e) { if (e instanceof GitError && e.code === 'too-large') throw new SourceRefusal('too-large', `A proposal's patch is at most ${SOURCE_LIMITS.patchBytes / 1024 / 1024} MiB.`); throw e; }
    if (patch.length === 0) throw new SourceRefusal('empty', 'Nothing differs from the accepted revision.');
    const hash = sha256(patch);
    await project.store.blobs.put(patch, { length: patch.length, hash }, { local: LOCAL_CALLER, ref: contentRef(hash) });
    return { patch, hash, files: d.files };
  }

  // ---------------------------------------------------------------- changes

  private async submit(projectId: string, type: string, payload: unknown, call: OpCall, requestKey?: string): Promise<{ commandKey: string; durability: DurabilityState; code: string | null }> {
    const port = this.port();
    if (!port) throw new SourceRefusal('failed', 'The engine binding is not running.');
    const r = await port.submit({ projectId: projectId as never, type, payload: JSON.parse(JSON.stringify(payload)) as never, ...(requestKey ? { requestKey } : {}) }, call);
    if (!r.ok) throw new SourceRefusal(BINDING_TO_SOURCE[r.code] ?? 'failed', r.message);
    return { commandKey: r.commandKey, durability: r.durability, code: r.code };
  }

  private async write(projectId: string, type: string, payload: unknown, call: OpCall, requestKey?: string) {
    const { project, h } = await this.open(projectId);
    const r = await this.submit(projectId, type, payload, call, requestKey);
    this.catchUp(project, h);
    return { ok: true as const, ...r };
  }

  private acceptedOf(model: SourceModel): AcceptedRow {
    const acc = model.accepted();
    if (!acc) throw new SourceRefusal('no-accepted', 'This project has no accepted source revision yet; its host names one first.');
    return acc;
  }

  private async init(b: CollabBody<'source.init'>, call: OpCall): Promise<CollabResult<'source.init'>> {
    const { project, model, h } = await this.open(b.projectId);
    if (!project.host) throw new SourceRefusal('host-only', 'The project\'s host names its first accepted revision.');
    if (model.accepted()) throw new SourceRefusal('already-initialised', 'This project already has an accepted source revision.');
    const root = await this.checkout(b.root);
    const commit = await resolveCommit(root, b.rev ?? 'HEAD');
    if (!commit) throw new SourceRefusal('missing-history', 'That commit is not in this checkout.');
    const tree = await treeOf(root, commit);
    const notes: string[] = [];
    if (await isShallow(root)) notes.push('This checkout is shallow: members need the accepted commit in their own checkouts to propose against it.');
    const dirty = await dirtyCount(root);
    if (dirty > 0) notes.push(`The working tree has ${dirty} uncommitted change${dirty === 1 ? '' : 's'}; they are not part of the accepted revision.`);
    const r = await this.submit(b.projectId, 'source.init', { commit, tree }, call, b.requestKey);
    if (r.durability === 'accepted') {
      const ref = acceptedRef(b.projectId), current = await readRef(root, ref);
      if (current !== commit) await updateRef(root, ref, commit, current, 'Lattice Aspect: the accepted revision');
    }
    this.catchUp(project, h);
    return { ok: true, commit, tree, notes, ...r };
  }

  private async propose(b: CollabBody<'source.propose'>, call: OpCall): Promise<CollabResult<'source.propose'>> {
    const { project, model, h } = await this.open(b.projectId);
    const acc = this.acceptedOf(model);
    const root = await this.checkout(b.root);
    const built = await this.build(project, root, b.from);
    const base = await this.baseFor(root, acc, built.tip);
    const d = await this.describe(project, root, base.tree, built.tree);
    const payload = {
      title: b.title, body: b.body, base: { commit: base.commit, tree: base.tree }, tree: built.tree, patch: { hash: d.hash, length: d.patch.length },
      files: d.files, links: b.links ?? { task: null, issue: null }, evidence: b.evidence ?? [], document: null,
    };
    const r = await this.submit(b.projectId, 'source.propose', payload, call, b.requestKey);
    this.catchUp(project, h);
    const stale = base.commit !== acc.commit;
    if (stale) built.notes.push('This is based on an earlier accepted revision: it needs a rebase before it can be integrated.');
    return { ok: true, proposalId: recordIdOf(r.commandKey), stale, notes: built.notes, ...r };
  }

  private async proposeText(b: CollabBody<'source.propose.text'>, call: OpCall): Promise<CollabResult<'source.propose.text'>> {
    const { project, model, h } = await this.open(b.projectId);
    const acc = this.acceptedOf(model);
    const pair = caseCollision(b.files.map((f) => f.path));
    if (pair) throw new SourceRefusal('case-collision', `${cut(pair[0], 200)} and ${cut(pair[1], 200)} differ only in letter case.`);
    const root = await this.checkout(b.root);
    if (!(await hasCommit(root, acc.commit))) throw new SourceRefusal('missing-history', 'This checkout does not have the accepted revision. Fetch it first.');
    const tree = await treeWithTexts(root, this.tmp(project), acc.tree, b.files);
    const d = await this.describe(project, root, acc.tree, tree);
    const payload = {
      title: b.title, body: b.body, base: { commit: acc.commit, tree: acc.tree }, tree, patch: { hash: d.hash, length: d.patch.length },
      files: d.files, links: { task: null, issue: null }, evidence: [], document: b.document,
    };
    const r = await this.submit(b.projectId, 'source.propose', payload, call, b.requestKey);
    this.catchUp(project, h);
    return { ok: true, proposalId: recordIdOf(r.commandKey), notes: [], ...r };
  }

  private openRow(model: SourceModel, proposalId: string): ProposalRow {
    const row = model.proposal(proposalId);
    if (!row) throw new SourceRefusal('not-found', 'There is no such proposal on this device.');
    if (row.status !== 'open') throw new SourceRefusal('not-open-proposal', 'This proposal is not open any more.');
    return row;
  }

  private async revise(b: CollabBody<'source.revise'>, call: OpCall): Promise<CollabResult<'source.revise'>> {
    const { project, model, h } = await this.open(b.projectId);
    const row = this.openRow(model, b.proposalId), acc = this.acceptedOf(model);
    const root = await this.checkout(b.root);
    const built = await this.build(project, root, b.from);
    const base = await this.baseFor(root, acc, built.tip);
    const d = await this.describe(project, root, base.tree, built.tree);
    const payload = {
      proposalId: b.proposalId, rev: row.rev, base: { commit: base.commit, tree: base.tree }, tree: built.tree, patch: { hash: d.hash, length: d.patch.length }, files: d.files,
      ...(b.title !== undefined ? { title: b.title } : {}), ...(b.body !== undefined ? { body: b.body } : {}),
    };
    const r = await this.submit(b.projectId, 'source.revise', payload, call, b.requestKey);
    this.catchUp(project, h);
    return { ok: true, rev: row.rev + 1, stale: base.commit !== acc.commit, notes: built.notes, ...r };
  }

  /**
   * A stale proposal moved onto the accepted revision: its patch applied with Git's three-way merge in a temporary index.
   * Clean, it becomes the proposal's next revision (a material update: reviews start again). Not clean, nothing is
   * submitted and the conflicting files' base, current and proposed versions are kept in this device's store and named in
   * the refusal, for the page's conflict view.
   */
  private async rebase(b: CollabBody<'source.rebase'>, call: OpCall): Promise<CollabResult<'source.rebase'>> {
    const { project, model, h } = await this.open(b.projectId);
    const row = this.openRow(model, b.proposalId), acc = this.acceptedOf(model);
    const rev = row.revisions.at(-1)!;
    if (rev.base.commit === acc.commit) throw new SourceRefusal('invalid', 'This proposal is already on the accepted revision.');
    const root = await this.checkout(b.root);
    for (const c of [acc.commit, rev.base.commit]) if (!(await hasCommit(root, c))) throw new SourceRefusal('missing-history', 'This checkout does not have the accepted revision or the proposal\'s base. Fetch the accepted revision first.');
    const file = await this.ensureContent(project, rev, call);
    const applied = await applyToTree(root, this.tmp(project), acc.tree, file, true);
    if (!applied.tree) {
      const conflicts = await this.keepConflicts(project, root, row, applied.conflicts);
      throw new SourceRefusal('conflict', conflicts.length ? `${conflicts.length} file${conflicts.length === 1 ? '' : 's'} conflict with the accepted revision; resolve them in a branch and revise the proposal.` : 'The proposal does not apply to the accepted revision.', conflicts);
    }
    const d = await this.describe(project, root, acc.tree, applied.tree);
    const payload = { proposalId: b.proposalId, rev: row.rev, base: { commit: acc.commit, tree: acc.tree }, tree: applied.tree, patch: { hash: d.hash, length: d.patch.length }, files: d.files };
    const r = await this.submit(b.projectId, 'source.revise', payload, call, b.requestKey);
    this.catchUp(project, h);
    return { ok: true, rev: row.rev + 1, ...r };
  }

  private async keepConflicts(project: RoomProject, root: string, row: ProposalRow, list: Array<{ path: string; base: string | null; current: string | null; proposed: string | null }>): Promise<SourceConflict[]> {
    const ref = `source-conflict:${row.proposalId}#${row.rev}`;
    const keep = async (blob: string | null) => {
      if (!blob) return null;
      const bytes = await blobBytes(root, blob, SOURCE_LIMITS.conflictFileBytes);
      if (!bytes) return { blob, kept: null };
      const hash = sha256(bytes);
      if (bytes.length > 0) await project.store.blobs.put(bytes, { length: bytes.length, hash }, { local: LOCAL_CALLER, ref });
      return { blob, kept: bytes.length > 0 ? hash : null };
    };
    const out: SourceConflict[] = [];
    for (const c of list.slice(0, SOURCE_LIMITS.conflicts)) out.push({ path: c.path, base: await keep(c.base), current: await keep(c.current), proposed: await keep(c.proposed) });
    this.heldFor(project).model.rows.setState(`conflicts:${row.proposalId}#${row.rev}`.slice(0, 100), JSON.stringify(out), true);
    return out;
  }

  private async comment(b: CollabBody<'source.comment'>, call: OpCall): Promise<CollabResult<'source.comment'>> {
    const seed = b.requestKey ? `lattice-source-comment\0${b.projectId}\0${b.requestKey}` : undefined;
    if (b.at) {
      const threadId = opaque('th', seed);
      const r = await this.write(b.projectId, 'source.comment', { kind: 'thread', proposalId: b.proposalId, rev: b.at.rev, threadId, anchor: b.at.anchor, body: b.body }, call, b.requestKey);
      return { ...r, threadId };
    }
    const r = await this.write(b.projectId, 'source.comment', { kind: 'reply', proposalId: b.proposalId, threadId: b.replyTo!, replyId: opaque('re', seed), body: b.body }, call, b.requestKey);
    return { ...r, threadId: b.replyTo! };
  }

  // ---------------------------------------------------------------- integration (the host)

  private labelOf(project: RoomProject, personId: string): string {
    return project.host ? own(project.host.state.members, personId as PersonId)?.label ?? 'Member' : 'Member';
  }

  private async integrate(b: CollabBody<'source.integrate'>, call: OpCall): Promise<CollabResult<'source.integrate'>> {
    const { project, model, h } = await this.open(b.projectId);
    if (!project.host) throw new SourceRefusal('host-only', 'Integration is done on the project\'s host.');
    const row = this.openRow(model, b.proposalId);
    if (row.rev !== b.rev) throw new SourceRefusal('conflict', `This proposal is at revision ${row.rev}; review that revision.`);
    const acc = this.acceptedOf(model), rev = row.revisions.at(-1)!;
    if (rev.base.commit !== acc.commit) throw new SourceRefusal('stale', 'The accepted revision moved since this revision was made: rebase it, and review it again.');
    const { approvedBy, changesBy } = reviewState(row);
    if (approvedBy.length < model.settings().requiredApprovals || changesBy.length > 0) throw new SourceRefusal('not-ready', 'This revision does not meet the project\'s review policy yet.');
    const root = await this.checkout(b.root);
    const ref = acceptedRef(b.projectId);
    let current = await readRef(root, ref);
    if (current === null && (await hasCommit(root, acc.commit))) { await updateRef(root, ref, acc.commit, null, 'Lattice Aspect: the accepted revision'); current = acc.commit; }
    if (current !== acc.commit) throw new SourceRefusal('mismatch', 'This checkout\'s accepted ref does not name the accepted revision; it was moved outside Lattice Aspect.');
    const file = await this.ensureContent(project, rev, call);
    const applied = await applyToTree(root, this.tmp(project), acc.tree, file);
    if (!applied.tree) throw new SourceRefusal('conflict', 'The proposal does not apply to the accepted revision.');
    if (applied.tree !== rev.tree) throw new SourceRefusal('mismatch', 'Applying the proposal does not give the tree it names, so it was not integrated.');
    const collision = await this.caseProblem(root, applied.tree, model.files(row.proposalId, row.rev).map((f) => f.path));
    if (collision) throw new SourceRefusal('case-collision', collision);
    const meta: CommitMeta = {
      author: { name: signatureName(this.labelOf(project, row.author.personId)), email: signatureEmail(row.author.personId) },
      committer: { name: signatureName(this.labelOf(project, project.personId)), email: signatureEmail(project.personId) },
      time: Math.floor(this.now() / 1000),
      message: `${row.title}\n\n${row.body ? `${row.body}\n\n` : ''}Lattice-Proposal: ${row.proposalId} revision ${row.rev}\n`,
    };
    const commit = await commitTree(root, applied.tree, acc.commit, meta);
    // the expected base, checked again immediately before anything is applied
    this.catchUp(project, h);
    const now = model.accepted();
    if (!now || now.commit !== acc.commit || (await readRef(root, ref)) !== acc.commit) throw new SourceRefusal('stale', 'The accepted revision moved while this was being prepared; nothing was changed.');
    const journal: Journal = { proposalId: row.proposalId, rev: row.rev, from: acc.commit, to: commit, tree: applied.tree, root, ref, at: this.now() };
    h.model.rows.setState('journal', JSON.stringify(journal), true);
    this.o.faults?.('journal');
    await updateRef(root, ref, commit, acc.commit, `Lattice Aspect: integrate ${row.proposalId.slice(-12)} revision ${row.rev}`);
    this.o.faults?.('ref');
    let r: { commandKey: string; durability: DurabilityState; code: string | null };
    try { r = await this.submit(b.projectId, 'source.integrate', { proposalId: row.proposalId, rev: row.rev, from: acc.commit, to: commit, tree: applied.tree, meta }, call, b.requestKey); }
    catch (error) { await this.recover(project, h); throw error; }
    this.o.faults?.('logged');
    await this.recover(project, h);
    if (r.durability !== 'accepted') throw new SourceRefusal(r.code === 'revision-conflict' ? 'stale' : 'not-allowed', 'The host\'s log did not accept the integration; the accepted revision is as it was.');
    return { ok: true, commit, ...r };
  }

  /**
   * Finishes or undoes an interrupted integration. The log decides: when it holds the integration, the ref is the new
   * commit; when it does not, the ref is the old one. The journal goes once the ref agrees with the log.
   */
  private async recover(project: RoomProject, h: Held): Promise<void> {
    const raw = h.model.rows.state('journal');
    if (!raw) return;
    if (!project.host) { h.model.rows.setState('journal', null, true); return; }
    let j: Journal;
    try { j = JSON.parse(raw) as Journal; } catch { h.model.rows.setState('journal', null, true); return; }
    this.catchUp(project, h);
    const logged = !!h.model.accepted()?.history.some((e) => e.proposalId === j.proposalId && e.rev === j.rev && e.commit === j.to);
    let current: string | null;
    try { current = await readRef(j.root, j.ref); } catch { return; /* the folder is not reachable now: tried again later */ }
    const want = logged ? j.to : j.from;
    if (current !== want) {
      try { await updateRef(j.root, j.ref, want, current, logged ? 'Lattice Aspect: integration finished after an interruption' : 'Lattice Aspect: integration undone after an interruption'); }
      catch { return; /* tried again on the next tick */ }
    }
    h.model.rows.setState('journal', null, true);
    this.say(logged ? 'An interrupted integration was finished.' : 'An interrupted integration was undone; the accepted revision is as it was.');
  }

  // ---------------------------------------------------------------- fetching into the local checkout

  private async fetchInto(b: CollabBody<'source.fetch'>, call: OpCall): Promise<CollabResult<'source.fetch'>> {
    const { project, model } = await this.open(b.projectId);
    const root = await this.checkout(b.root);
    const notes: string[] = [];
    if (b.target.kind === 'proposal') {
      const t = b.target;
      const row = model.proposal(t.proposalId);
      if (!row) throw new SourceRefusal('not-found', 'There is no such proposal on this device.');
      const rev = row.revisions.find((r) => r.rev === (t.rev ?? row.rev));
      if (!rev) throw new SourceRefusal('not-found', 'That revision does not exist.');
      if (!(await validBranch(root, t.branch))) throw new SourceRefusal('invalid', 'That is not a branch name Git takes.');
      if (!(await hasCommit(root, rev.base.commit))) throw new SourceRefusal('missing-history', 'This checkout does not have the proposal\'s base commit. Fetch the accepted revision first.');
      const file = await this.ensureContent(project, rev, call);
      const applied = await applyToTree(root, this.tmp(project), rev.base.tree, file);
      if (!applied.tree || applied.tree !== rev.tree) throw new SourceRefusal('mismatch', 'The proposal\'s content does not give the tree it names here.');
      const meta: CommitMeta = {
        author: { name: signatureName(row.author.personId.slice(0, 16)), email: signatureEmail(row.author.personId) },
        committer: { name: signatureName(row.author.personId.slice(0, 16)), email: signatureEmail(row.author.personId) },
        time: Math.floor(rev.at / 1000), message: `${row.title}\n\nLattice-Proposal: ${row.proposalId} revision ${rev.rev}\n`,
      };
      const commit = await commitTree(root, applied.tree, rev.base.commit, meta);
      const branchRef = `refs/heads/${t.branch}`, existing = await readRef(root, branchRef);
      if (existing && existing !== commit) throw new SourceRefusal('exists', 'A branch with that name already exists here; name another.');
      if (!existing) await updateRef(root, branchRef, commit, null, `Lattice Aspect: proposal ${row.proposalId.slice(-12)} revision ${rev.rev}`);
      let worktree: string | null = null;
      if (t.worktree) {
        if (!path.isAbsolute(t.worktree) || fs.existsSync(t.worktree) || !fs.existsSync(path.dirname(t.worktree))) throw new SourceRefusal('bad-root', 'A new worktree needs an absolute folder that is not there yet, in a folder that is.');
        await addWorktree(root, t.worktree, t.branch);
        worktree = t.worktree;
      }
      return { ok: true, commit, branch: t.branch, worktree, notes };
    }
    // the accepted revision, rebuilt here from the newest accepted commit this checkout has
    const acc = this.acceptedOf(model);
    let at = -1;
    for (let i = acc.history.length - 1; i >= 0; i--) if (await hasCommit(root, acc.history[i]!.commit)) { at = i; break; }
    if (at < 0) throw new SourceRefusal('missing-history', 'This checkout has none of the project\'s accepted revisions; it needs the project\'s history first (a clone of the same repository).');
    for (let i = at + 1; i < acc.history.length; i++) {
      const prev = acc.history[i - 1]!, e = acc.history[i]!;
      if (!e.patch || !e.meta || !e.proposalId || e.rev === null) throw new SourceRefusal('missing-history', 'This device does not hold how an accepted revision was made (its history here is partial).');
      const row = model.proposal(e.proposalId), rev = row?.revisions.find((r) => r.rev === e.rev);
      if (!rev) throw new SourceRefusal('missing-history', 'This device does not hold the proposal an accepted revision came from.');
      const file = await this.ensureContent(project, rev, call);
      const applied = await applyToTree(root, this.tmp(project), prev.tree, file);
      if (!applied.tree || applied.tree !== e.tree) throw new SourceRefusal('mismatch', 'Rebuilding an accepted revision here did not give the tree the log names.');
      const commit = await commitTree(root, applied.tree, prev.commit, e.meta);
      if (commit !== e.commit) throw new SourceRefusal('mismatch', 'Rebuilding an accepted revision here did not give the commit the log names.');
    }
    const ref = acceptedRef(b.projectId), current = await readRef(root, ref);
    if (current !== acc.commit) await updateRef(root, ref, acc.commit, current, 'Lattice Aspect: the accepted revision');
    let branch: string | null = null;
    if (b.target.branch) {
      const name = b.target.branch;
      if (!(await validBranch(root, name))) throw new SourceRefusal('invalid', 'That is not a branch name Git takes.');
      if ((await currentBranch(root)) === name) throw new SourceRefusal('exists', 'That branch is checked out here; switch away from it or name another branch.');
      const branchRef = `refs/heads/${name}`, existing = await readRef(root, branchRef);
      if (existing && existing !== acc.commit) {
        const ff = await git(root, ['merge-base', '--is-ancestor', existing, acc.commit], { okCodes: [0, 1] });
        if (ff.code !== 0) throw new SourceRefusal('exists', 'That branch has commits the accepted revision does not; name another branch.');
        await updateRef(root, branchRef, acc.commit, existing, 'Lattice Aspect: the accepted revision');
      } else if (!existing) await updateRef(root, branchRef, acc.commit, null, 'Lattice Aspect: the accepted revision');
      branch = name;
    }
    return { ok: true, commit: acc.commit, branch, worktree: null, notes };
  }

  // ---------------------------------------------------------------- reads

  private async status(b: CollabBody<'source.status'>): Promise<CollabResult<'source.status'>> {
    const { model } = await this.open(b.projectId);
    const acc = model.accepted();
    const accepted = acc ? { commit: acc.commit, tree: acc.tree, seq: acc.seq, proposalId: acc.proposalId, revisions: acc.history.length } : null;
    let checkout: CheckoutState | null = null;
    if (b.root) {
      const root = await this.checkout(b.root).catch(() => null);
      if (!root) checkout = { repo: false, objectFormat: null, head: null, branch: null, dirty: 0, shallow: false, hasAccepted: false, acceptedRef: null, lfs: false, submodules: false };
      else {
        const read = (f: string) => { try { return fs.readFileSync(path.join(root, f), 'utf8').slice(0, 256 * 1024); } catch { return ''; } };
        checkout = {
          repo: true, objectFormat: await objectFormat(root), head: await resolveCommit(root, 'HEAD'), branch: await currentBranch(root), dirty: await dirtyCount(root),
          shallow: await isShallow(root), hasAccepted: acc ? await hasCommit(root, acc.commit) : false, acceptedRef: await readRef(root, acceptedRef(b.projectId)),
          lfs: /filter\s*=\s*lfs/.test(read('.gitattributes')), submodules: read('.gitmodules').trim().length > 0,
        };
      }
    }
    return { ok: true, accepted, settings: model.settings(), checkout, journal: !!model.rows.state('journal') };
  }

  private async summary(project: RoomProject, h: Held, row: ProposalRow): Promise<SourceProposalSummary> {
    const acc = h.model.accepted(), rev = row.revisions.at(-1)!;
    const { approvedBy, changesBy } = reviewState(row);
    const content = (await project.store.blobs.status(rev.patch.hash, { local: LOCAL_CALLER }).catch(() => 'unknown')) === 'available' ? 'here' : 'missing';
    return {
      proposalId: row.proposalId, title: row.title, status: row.status, author: row.author, rev: row.rev, base: rev.base, tree: rev.tree, files: rev.files,
      approvals: approvedBy.length, changesRequested: changesBy.length, threads: row.threads.length,
      stale: !!acc && rev.base.commit !== acc.commit, ready: approvedBy.length >= h.model.settings().requiredApprovals && changesBy.length === 0,
      content, createdAt: row.createdAt, updatedAt: row.updatedAt,
    };
  }

  private async fullView(project: RoomProject, h: Held, row: ProposalRow): Promise<SourceProposalView> {
    const s = await this.summary(project, h, row), rev = row.revisions.at(-1)!;
    const { approvedBy, changesBy } = reviewState(row);
    const view: SourceProposalView = {
      ...s, body: row.body, patch: rev.patch, fileList: h.model.files(row.proposalId, row.rev), links: row.links, evidence: row.evidence, document: row.document,
      approvedBy, changesBy,
      revisions: row.revisions.map((r) => ({ rev: r.rev, base: r.base, tree: r.tree, patch: r.patch, files: r.files, by: r.by, at: r.at })),
      reviews: row.reviews.map((r) => ({ rev: r.rev, verdict: r.verdict, body: r.body, by: r.by, at: r.at, current: r.rev === row.rev })),
      threadList: row.threads, trimmed: false, integrated: row.integrated, rejected: row.rejected,
    };
    // inside the IPC's bound: the oldest reviews and threads go first, and the answer says so
    while (Buffer.byteLength(JSON.stringify(view), 'utf8') > VIEW_BYTES && (view.reviews.length || view.threadList.length)) {
      if (view.reviews.length >= view.threadList.length) view.reviews = view.reviews.slice(1); else view.threadList = view.threadList.slice(1);
      view.trimmed = true;
    }
    return view;
  }

  private async proposals(b: CollabBody<'source.proposals'>): Promise<CollabResult<'source.proposals'>> {
    const { project, model, h } = await this.open(b.projectId);
    const limit = b.limit ?? SOURCE_LIMITS.pageItems;
    let after = b.after ? Number(b.after.slice(1)) : 0;
    const out: SourceProposalSummary[] = [];
    let next: string | null = null;
    for (;;) {
      const page = model.list(after, 200);
      for (const { pos, row } of page) {
        after = pos;
        if (b.status && row.status !== b.status) continue;
        if (out.length >= limit) { next = `p${out.length ? pos - 1 : pos}`; break; }
        out.push(await this.summary(project, h, row));
      }
      if (next || page.length < 200) break;
    }
    return { ok: true, proposals: out, next };
  }

  private async diff(b: CollabBody<'source.diff'>, call: OpCall): Promise<CollabResult<'source.diff'>> {
    const { project, model } = await this.open(b.projectId);
    const row = model.proposal(b.proposalId);
    if (!row) throw new SourceRefusal('not-found', 'There is no such proposal on this device.');
    const rev = row.revisions.find((r) => r.rev === (b.rev ?? row.rev));
    if (!rev) throw new SourceRefusal('not-found', 'That revision does not exist.');
    let shown = this.display.get(rev.patch.hash);
    if (!shown) {
      const file = await this.ensureContent(project, rev, call);
      shown = displayPatch(fs.readFileSync(file));
      this.display.set(rev.patch.hash, shown);
      while (this.display.size > 8) this.display.delete(this.display.keys().next().value!);
    }
    const offset = Math.min(b.offset ?? 0, shown.text.length);
    const end = Math.min(shown.text.length, offset + SOURCE_LIMITS.diffPageChars);
    return { ok: true, rev: rev.rev, text: shown.text.slice(offset, end), next: end < shown.text.length ? end : null, binary: shown.binary };
  }
}

const enc = new TextEncoder();
/** An answer for a project that closed while a request was on its way: the same as for content that is not here. */
function serveContentRefused(): Uint8Array {
  const h = enc.encode(JSON.stringify({ ok: false, code: 'unavailable' }));
  const out = new Uint8Array(4 + h.length);
  new DataView(out.buffer).setUint32(0, h.length);
  out.set(h, 4);
  return out;
}

/** Source proposals as an engine service (package 1B's pattern): one per engine process, after the binding and the room. */
export const sourceService = (o: SourceServiceOptions = {}): EngineService & { readonly engine: unknown } => {
  const engine = new SourceEngine(o);
  return {
    name: 'source',
    engine,
    register: (registrar) => engine.register(registrar),
    start: () => engine.start(),
    stop: () => engine.stop(),
  };
};
