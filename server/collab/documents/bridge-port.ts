import fs from 'node:fs';
import path from 'node:path';
import type { ConflictProposal, DocActor, DocumentId } from '../../../shared/collab/documents.js';
import type { BridgeSnapshot } from '../../../shared/collab/bridge.js';
import { DiskBridge, type BridgeTiming } from '../bridge/bridge.js';
import type { ArtifactReport, DocumentPort, DocumentView, ExternalChange, ProjectChange, SubmitResult } from '../bridge/ports.js';
import type { ProjectDocuments } from './project-docs.js';

/**
 * Where a project's documents meet a checkout folder (package 4C). The disk bridge (package 4B, server/collab/bridge/)
 * runs here, in the engine, beside the documents it projects: it needs the files and no network, and the engine is the
 * process that holds the documents, so a save becomes a document change without a 4 MiB text crossing the IPC channel
 * twice, and the bridge's file work (all of it asynchronous, at most four reads at once) never stalls the app's window,
 * which the service shares a process with. docs/collab/progress/4C.md, "Where the bridge runs", says why in full.
 *
 * This file supplies the bridge's document port from the documents and keeps the mapping of paths to documents current.
 * The bridge itself keeps its one rule (content leaves the disk for the project only when it last projected that file or
 * the person chose to contribute it): this port never reads a file, and takes content only from the bridge's own calls.
 */

export interface RootCheck { ok: true; real: string }
export type RootRefusal = { ok: false; code: 'bad-root' | 'root-taken'; message: string };

/**
 * The engine's own check of a checkout root the service already validated against the app's project roots: an absolute
 * path to a folder that exists, not a drive root, not a device or network path, not inside the engine's data folder (nor
 * holding it), and not overlapping another bridged folder (one inside the other). Read with the real path, so a junction
 * or another spelling cannot pass as a different folder.
 */
export function checkRoot(root: string, dataRoot: string | null, others: readonly string[]): RootCheck | RootRefusal {
  const bad = (message: string): RootRefusal => ({ ok: false, code: 'bad-root', message });
  if (typeof root !== 'string' || !path.isAbsolute(root)) return bad('The folder must be given as an absolute path.');
  if (/^\\\\[?.]\\/.test(root) || root.startsWith('\\\\') || root.startsWith('//')) return bad('A device or network path cannot be bridged.');
  let real: string;
  try { real = fs.realpathSync.native(root); } catch { return bad('The folder does not exist.'); }
  let st: fs.Stats;
  try { st = fs.statSync(real); } catch { return bad('The folder cannot be read.'); }
  if (!st.isDirectory()) return bad('That is not a folder.');
  if (path.parse(real).root === real) return bad('A whole drive cannot be bridged; choose the project folder.');
  const inside = (a: string, b: string) => { const rel = path.relative(b, a); return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel)); };
  const key = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
  if (dataRoot) {
    let data = dataRoot;
    try { data = fs.realpathSync.native(dataRoot); } catch { /* not made yet: compared as given */ }
    if (inside(key(real), key(data)) || inside(key(data), key(real))) return bad('The engine\'s own data folder cannot be bridged.');
  }
  for (const other of others) if (inside(key(real), key(other)) || inside(key(other), key(real))) return { ok: false, code: 'root-taken', message: 'That folder overlaps one already bridged to a shared project.' };
  return { ok: true, real };
}

export interface BridgeAttachmentOptions {
  docs: ProjectDocuments & { fresh(docId: DocumentId): Promise<void> };
  root: string;
  stateDir: string;
  actor: DocActor;
  timing?: Partial<BridgeTiming>;
  onSnapshot(s: BridgeSnapshot): void;
  say(line: string): void;
}

/** One bridged folder of one project, with its document port and a mapping kept in step with the project. */
export class BridgeAttachment {
  private readonly o: BridgeAttachmentOptions;
  private bridge: DiskBridge | null = null;
  private stopped = false;
  private restarting: Promise<void> | null = null;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private unsub: (() => void) | null = null;
  private readonly portListeners = new Set<(c: ProjectChange) => void>();
  private mapped = new Map<string, DocumentId>();
  readonly proposals: Array<{ path: string; proposal: ConflictProposal; at: number }> = [];
  readonly artifacts: Array<ArtifactReport & { at: number }> = [];

  constructor(o: BridgeAttachmentOptions) {
    this.o = o;
  }

  get root(): string { return this.o.root; }

  /** Paths to the documents this person may see that the bridge projects: live and versioned-only, not deleted. */
  private mapping(): Map<string, DocumentId> {
    const out = new Map<string, DocumentId>();
    for (const item of this.o.docs.list()) if (item.state !== 'deleted') out.set(item.path, item.docId);
    return out;
  }

  async start(): Promise<BridgeSnapshot> {
    this.unsub = this.o.docs.subscribe((change) => {
      if (this.stopped) return;
      if (change.kind === 'text') { this.notify({ kind: 'change', docId: change.docId }); return; }
      if (change.kind === 'gone') { this.notify({ kind: 'delete', docId: change.docId, path: change.path }); return; }
      const { before, after } = change;
      if (after.state === 'deleted' && before && before.state !== 'deleted') this.notify({ kind: 'delete', docId: after.docId, path: before.path });
      else if (before && before.path !== after.path) this.notify({ kind: 'rename', docId: after.docId, from: before.path, to: after.path });
      else if (before) this.notify({ kind: 'change', docId: after.docId });
      // a document the running bridge does not map (new, restored, newly visible): the bridge has no way to add one, so it
      // is started again with the project's mapping; its record keeps what it projected, so nothing is attached twice
      const want = this.mapping();
      if ([...want].some(([p, d]) => this.mapped.get(p) !== d && ![...this.mapped.values()].includes(d))) this.scheduleRestart();
    });
    return this.open();
  }

  private async open(): Promise<BridgeSnapshot> {
    this.mapped = this.mapping();
    const bridge = new DiskBridge({
      root: this.o.root, mapping: this.mapped, documents: this.port(), stateDir: this.o.stateDir, actor: this.o.actor,
      ...(this.o.timing ? { timing: this.o.timing } : {}),
    });
    this.bridge = bridge;
    bridge.onChange((s) => { if (this.bridge === bridge) this.o.onSnapshot(s); });
    const snap = await bridge.start();
    this.o.onSnapshot(snap);
    return snap;
  }

  private scheduleRestart(): void {
    if (this.restartTimer || this.stopped) return;
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (this.stopped || this.restarting) return;
      this.restarting = (async () => {
        try {
          const old = this.bridge;
          this.bridge = null;
          if (old) await old.stop();
          if (!this.stopped) await this.open();
        } catch (error) {
          this.o.say(`A bridge could not start again with the project's new mapping: ${(error as Error)?.name ?? 'error'}`);
        } finally { this.restarting = null; }
      })();
    }, 300);
    this.restartTimer.unref?.();
  }

  private notify(change: ProjectChange): void {
    for (const l of [...this.portListeners]) { try { l(change); } catch { /* the bridge's own */ } }
  }

  snapshot(): BridgeSnapshot | null { return this.bridge?.snapshot() ?? null; }
  settled(): Promise<void> { return this.bridge?.settled() ?? Promise.resolve(); }

  /** Nothing is read, written or submitted until `resume` (a reconcile by hash). */
  pause(): void { this.bridge?.pause('requested'); }

  async resume(acceptRoot: boolean): Promise<BridgeSnapshot | null> {
    return this.bridge ? this.bridge.resume({ acceptRoot }) : null;
  }

  async resolve(p: string, choice: 'keep-mine-as-proposal' | 'take-project-keep-side-file' | 'decide-later'): Promise<string | null> {
    const view = await this.bridge?.resolveLocal(p, choice);
    return view?.state ?? null;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.restartTimer) { clearTimeout(this.restartTimer); this.restartTimer = null; }
    this.unsub?.();
    this.unsub = null;
    await this.restarting?.catch(() => undefined);
    const b = this.bridge;
    this.bridge = null;
    if (b) await b.stop();
    this.portListeners.clear();
  }

  /** The document port the bridge calls (package 4B's `DocumentPort`), over this project's documents. */
  private port(): DocumentPort {
    const docs = this.o.docs;
    return {
      current: async (docId): Promise<DocumentView | null> => {
        if (this.stopped || docs.isClosed) return null;
        await docs.fresh(docId).catch(() => undefined);
        const rec = docs.record(docId);
        if (!rec) return null;
        if (rec.state === 'versioned-only' || (rec.versionedOnly && rec.state === 'deleted')) return { docId, epoch: rec.epoch, revision: rec.revision, state: rec.state, text: null, hash: null, format: null, contentHash: rec.contentHash };
        const s = docs.session(docId);
        if (!s) return null;
        return { docId, epoch: rec.epoch, revision: rec.revision, state: rec.state, text: s.text(), hash: s.hash(), format: rec.format, contentHash: rec.contentHash };
      },
      submitExternalChange: async (change: ExternalChange): Promise<SubmitResult> => {
        if (this.stopped || docs.isClosed) return { status: 'refused', reason: 'The project is not open.' };
        const s = docs.session(change.docId);
        if (!s) return { status: 'refused', reason: 'The document is not live on this device.' };
        if (s.hash() !== change.expectHash) return { status: 'moved' };
        const r = await docs.localEdit(change.actor, change.docId, change.edits, change.expectHash);
        if (r.status === 'moved') return { status: 'moved' };
        if (r.status === 'refused') return { status: 'refused', reason: r.detail };
        // the save's own format (a newline or encoding change) becomes the document's, as a recorded change
        if (change.format && JSON.stringify(change.format) !== JSON.stringify(docs.record(change.docId)?.format ?? null)) {
          try { docs.submit('doc.format', { docId: change.docId, format: change.format }); } catch { /* the text is in; the format follows at the next save */ }
        }
        const now = docs.session(change.docId);
        return { status: 'accepted', revision: docs.record(change.docId)?.revision ?? 0, text: now?.text() ?? change.text, hash: now?.hash() ?? change.hash };
      },
      submitProposal: async (input: { path: string; actor: DocActor; proposal: ConflictProposal }) => {
        if (this.stopped) return { status: 'refused' as const, reason: 'The bridge stopped.' };
        // kept for the person and the page (bounded); recording a proposal in the project log is a later package's
        this.proposals.push({ path: input.path, proposal: input.proposal, at: Date.now() });
        if (this.proposals.length > 200) this.proposals.splice(0, this.proposals.length - 200);
        return { status: 'recorded' as const };
      },
      reportArtifact: async (report: ArtifactReport) => {
        // recorded for the artifact path; transferring the bytes is the artifacts package's
        this.artifacts.push({ ...report, at: Date.now() });
        if (this.artifacts.length > 200) this.artifacts.splice(0, this.artifacts.length - 200);
      },
      subscribe: (listener) => {
        this.portListeners.add(listener);
        return () => { this.portListeners.delete(listener); };
      },
    };
  }
}
