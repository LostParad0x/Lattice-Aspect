import { draftWrite, onQuitSave } from '../../workspaces/save-on-quit';
import { Text, type ChangeSet } from '@codemirror/state';
import { wsApi, type Eol, type TextEncodingName } from '../../workspaces/api';

/**
 * One document per file, however many Editor views show it: the views apply each other's changes (CodeMirror change
 * sets), so two views of one file never overwrite each other. An unsaved buffer is kept as a recoverable draft in the
 * service (never in a layout) until it is saved or discarded. Saving is explicit and names the version the buffer was
 * loaded from: when the file changed, moved or disappeared since, nothing is written and the user chooses.
 */

export interface DocBase {
  /** The version the buffer came from; null when the file does not exist (saving creates it). */
  version: string | null;
  encoding: TextEncodingName;
  eol: Eol;
  mixedEol: boolean;
  readOnly: boolean;
  readOnlyReason?: string;
  size: number;
  mtimeMs: number;
  name: string;
}

export type DocStatus = 'loading' | 'ready' | 'error' | 'too-large' | 'binary' | 'missing';

export interface Conflict {
  kind: 'changed' | 'deleted';
  /** What is on disk now (for a changed file), to compare with the buffer. */
  disk?: { version: string; text?: string };
}

export interface DocState {
  status: DocStatus;
  error?: string;
  /** A save or another action failed (the buffer is unchanged). */
  actionError?: string;
  base?: DocBase;
  /** The buffer as it is now (LF line endings; the file's own endings come back on save). */
  doc: Text;
  /** The text as last loaded or saved. */
  saved: Text;
  dirty: boolean;
  saving: boolean;
  conflict?: Conflict;
  /** The buffer was brought back from a draft (when, and whether the file moved on since). */
  recovered?: { at: string; stale: boolean };
  /** The file changed on disk while the buffer was clean, and was reloaded. */
  reloadedAt?: number;
  size?: number;
  media?: boolean;
}

/** A failed or pending read may still have a base from an earlier load. Only a ready document can say Saved. */
export function editorFileStatus(s: DocState): string {
  switch (s.status) {
    case 'loading': return 'Opening…';
    case 'missing': return 'Missing';
    case 'error': return 'Unavailable';
    case 'too-large': return 'Too large';
    case 'binary': return 'Not text';
    case 'ready':
      if (!s.base) return 'Unavailable';
      if (s.saving) return 'Saving…';
      if (s.conflict?.kind === 'deleted' && !s.dirty) return 'Missing';
      if (s.conflict) return 'Not saved';
      if (s.dirty) return 'Unsaved';
      if (s.base.readOnly) return 'Read-only';
      return s.base.version === null ? 'New' : 'Saved';
  }
}

type ViewSink = (changes: ChangeSet | 'reset', doc: Text) => void;

const docs = new Map<string, DocModel>();
const keyOf = (root: string, path: string) => `${root}:${path.replace(/\\/g, '/').toLowerCase()}`;
const textOf = (s: string) => Text.of(s.split('\n'));
const EMPTY = Text.of(['']);

export class DocModel {
  readonly key: string;
  readonly draftKey: string;
  state: DocState = { status: 'loading', doc: EMPTY, saved: EMPTY, dirty: false, saving: false };
  private listeners = new Set<() => void>();
  private sinks = new Map<string, ViewSink>();
  private refs = 0;
  private draftTimer = 0;
  private pollTimer = 0;
  /** How many shown views watch the file (watch). */
  private watchers = 0;
  private loaded?: Promise<void>;

  private constructor(
    readonly root: string,
    readonly path: string,
  ) {
    this.key = keyOf(root, path);
    this.draftKey = `editor:${this.key}`;
  }

  static open(root: string, path: string): DocModel {
    const key = keyOf(root, path);
    let d = docs.get(key);
    if (!d) {
      d = new DocModel(root, path);
      docs.set(key, d);
    }
    d.refs++;
    if (!d.loaded) d.loaded = d.load(false);
    return d;
  }

  /** Documents with unsaved changes (kept while no view shows them, so reopening finds them). */
  static unsaved(): DocModel[] {
    return [...docs.values()].filter((d) => d.state.dirty);
  }

  /** A view lets go. A document with unsaved changes stays (and its draft is kept) so reopening finds it. */
  release(): void {
    this.refs = Math.max(0, this.refs - 1);
    if (this.refs === 0) {
      window.clearInterval(this.pollTimer);
      this.pollTimer = 0;
      this.watchers = 0;
      if (!this.state.dirty) docs.delete(this.key);
    }
  }

  /** How many views show this document now (closing one of several loses nothing). */
  views(): number {
    return this.sinks.size;
  }

  subscribe(l: () => void): () => void {
    this.listeners.add(l);
    return () => void this.listeners.delete(l);
  }

  private set(patch: Partial<DocState>): void {
    this.state = { ...this.state, ...patch };
    for (const l of this.listeners) l();
  }

  attachView(id: string, sink: ViewSink): () => void {
    this.sinks.set(id, sink);
    return () => void this.sinks.delete(id);
  }

  private reset(doc: Text): void {
    for (const sink of this.sinks.values()) sink('reset', doc);
  }

  /**
   * Reads the file. `quiet` keeps the current view while it reads (an external change to a clean buffer); if the user
   * typed while it read, their text stays and the change on disk becomes a conflict instead.
   */
  private async load(quiet: boolean): Promise<void> {
    if (!quiet) this.set({ status: 'loading', error: undefined });
    const before = this.state.doc;
    let read: Awaited<ReturnType<typeof wsApi.read>>;
    try {
      read = await wsApi.read(this.root, this.path);
    } catch (err) {
      const e = err as { status?: number; message?: string };
      if (e.status === 404 && (await this.recoverMissing())) return;
      if (quiet && this.state.status === 'ready') {
        if (e.status === 404) this.set({ conflict: { kind: 'deleted' } });
        return;
      }
      this.set({ status: e.status === 404 ? 'missing' : 'error', error: e.message });
      return;
    }
    if ('tooLarge' in read) return this.set({ status: 'too-large', size: read.size });
    if ('binary' in read) return this.set({ status: 'binary', size: read.size, media: read.media });
    const base: DocBase = { version: read.version, encoding: read.encoding, eol: read.eol, mixedEol: read.mixedEol, readOnly: read.readOnly, readOnlyReason: read.readOnlyReason, size: read.size, mtimeMs: read.mtimeMs, name: read.name };
    const disk = textOf(read.text);
    if (quiet && this.state.doc !== before) {
      // typed while the file was read: keep the buffer, and say the file moved on
      this.set({ conflict: { kind: 'changed', disk: { version: read.version, text: read.text } } });
      return;
    }
    let doc = disk;
    let recovered: DocState['recovered'];
    // an unsaved buffer from before comes back, saying whether the file moved on since it was taken
    const draft = !quiet && !read.readOnly ? await wsApi.draft(this.draftKey).catch(() => undefined) : undefined;
    if (draft && 'text' in draft && draft.text !== read.text) {
      doc = textOf(draft.text);
      recovered = { at: draft.updatedAt, stale: draft.meta?.version !== read.version };
    }
    this.set({
      status: 'ready',
      error: undefined,
      actionError: undefined,
      base,
      doc,
      saved: disk,
      dirty: doc !== disk,
      recovered,
      conflict: recovered?.stale ? { kind: 'changed', disk: { version: read.version, text: read.text } } : undefined,
    });
    this.reset(doc);
  }

  /** The file is gone but a draft of it is kept: the text comes back, and saving recreates the file. */
  private async recoverMissing(): Promise<boolean> {
    const draft = await wsApi.draft(this.draftKey).catch(() => undefined);
    if (!draft || !('text' in draft)) return false;
    const m = draft.meta ?? {};
    const encoding = (['utf-8', 'utf-8-bom', 'utf-16le', 'utf-16be'] as const).find((x) => x === m.encoding) ?? 'utf-8';
    const eol = (['lf', 'crlf', 'cr'] as const).find((x) => x === m.eol) ?? 'lf';
    const doc = textOf(draft.text);
    this.set({ status: 'ready', base: { version: null, encoding, eol, mixedEol: false, readOnly: false, size: 0, mtimeMs: 0, name: this.path.split('/').pop() ?? this.path }, doc, saved: EMPTY, dirty: true, recovered: { at: draft.updatedAt, stale: true }, conflict: { kind: 'deleted' } });
    this.reset(doc);
    return true;
  }

  /** The user keeps recovered text (it stays unsaved until they save). */
  acknowledgeRecovery(): void {
    if (this.state.recovered && !this.state.conflict) this.set({ recovered: undefined });
  }

  /** A change typed in one view: kept, sent to the other views, and saved as a draft shortly after. */
  change(fromView: string, changes: ChangeSet, next: Text): void {
    for (const [id, sink] of this.sinks) if (id !== fromView) sink(changes, next);
    this.set({ doc: next, dirty: !next.eq(this.state.saved), actionError: undefined });
    window.clearTimeout(this.draftTimer);
    this.draftTimer = window.setTimeout(() => void this.keepDraft(), 900);
  }

  /** True while a typed change has not reached the draft store yet. */
  pendingDraft(): boolean {
    return this.draftTimer !== 0;
  }

  /** Keeps the unsaved buffer in the service (recoverable after a restart); a clean buffer has no draft. */
  async keepDraft(): Promise<void> {
    window.clearTimeout(this.draftTimer);
    this.draftTimer = 0;
    const s = this.state;
    if (!s.base) return;
    if (!s.dirty) {
      await this.clearDraft();
      return;
    }
    const base = s.base;
    await draftWrite(this.draftKey, () => wsApi.putDraft(this.draftKey, 'editor', s.doc.toString(), { root: this.root, path: this.path, version: base.version ?? '', encoding: base.encoding, eol: base.eol }));
  }

  private clearDraft(): Promise<void> {
    return draftWrite(this.draftKey, () => wsApi.removeDraft(this.draftKey));
  }

  /** Explicit save. Refused (and nothing written) when the file is not the version the buffer came from. */
  async save(): Promise<boolean> {
    const s = this.state;
    if (s.status !== 'ready' || !s.base || s.base.readOnly || s.saving) return false;
    if (s.conflict) return false;
    const doc = s.doc;
    this.set({ saving: true, actionError: undefined });
    try {
      const r = await wsApi.write({ root: this.root, path: this.path, text: doc.toString(), encoding: s.base.encoding, eol: s.base.eol, baseVersion: s.base.version });
      window.clearTimeout(this.draftTimer);
      this.draftTimer = 0;
      const base = { ...this.state.base!, version: r.version, size: r.size, mtimeMs: r.mtimeMs };
      // typing during the save stays unsaved (it is newer than what was written)
      const dirty = !this.state.doc.eq(doc);
      this.set({ saving: false, dirty, saved: doc, conflict: undefined, recovered: undefined, base });
      if (dirty) void this.keepDraft();
      else await this.clearDraft();
      return true;
    } catch (err) {
      const e = err as { status?: number; message?: string; payload?: { current?: { exists?: boolean; version?: string } } };
      if (e.status === 409) {
        const cur = e.payload?.current;
        if (cur && cur.exists === false) this.set({ saving: false, conflict: { kind: 'deleted' } });
        else {
          let disk: Conflict['disk'];
          const now = await wsApi.read(this.root, this.path).catch(() => undefined);
          if (now && 'text' in now) disk = { version: now.version, text: now.text };
          else if (cur?.version) disk = { version: cur.version };
          this.set({ saving: false, conflict: { kind: 'changed', disk } });
        }
      } else this.set({ saving: false, actionError: e.message ?? 'The file could not be saved.' });
      void this.keepDraft();
      return false;
    }
  }

  /** Saves the buffer over what is on disk now (the user chose to), against the version they were shown. */
  async overwrite(): Promise<boolean> {
    const s = this.state;
    if (!s.base) return false;
    let version: string | null;
    if (s.conflict?.kind === 'deleted') version = null;
    else if (s.conflict?.disk) version = s.conflict.disk.version;
    else {
      const st = await wsApi.stat(this.root, this.path).catch(() => undefined);
      version = st?.exists ? (st.version ?? null) : null;
    }
    this.set({ base: { ...s.base, version }, conflict: undefined });
    return this.save();
  }

  /** Replaces the buffer with what is on disk (the user's explicit choice); the draft goes. */
  async reload(): Promise<void> {
    window.clearTimeout(this.draftTimer);
    this.draftTimer = 0;
    await this.clearDraft();
    this.set({ dirty: false, recovered: undefined, conflict: undefined, actionError: undefined });
    this.loaded = this.load(this.state.status === 'ready');
    await this.loaded;
  }

  /** Throws the unsaved changes away without reading the file again (closing the last view). */
  async discard(): Promise<void> {
    window.clearTimeout(this.draftTimer);
    this.draftTimer = 0;
    await this.clearDraft();
    this.set({ doc: this.state.saved, dirty: false, recovered: undefined, conflict: undefined });
    this.reset(this.state.saved);
  }

  /** Writes the buffer to a new file in the same folder; this document keeps its own state. */
  async saveCopy(name: string): Promise<string> {
    const s = this.state;
    if (!s.base) throw new Error('Nothing to save.');
    const dir = this.path.includes('/') ? this.path.slice(0, this.path.lastIndexOf('/') + 1) : '';
    const r = await wsApi.write({ root: this.root, path: `${dir}${name}`, text: s.doc.toString(), encoding: s.base.encoding, eol: s.base.eol, baseVersion: null });
    return r.path;
  }

  /** Checks the file on disk: a clean buffer follows it; an unsaved one is told it changed. */
  async check(): Promise<void> {
    const s = this.state;
    if (s.status !== 'ready' || !s.base || s.saving || s.conflict) return;
    const st = await wsApi.stat(this.root, this.path).catch(() => undefined);
    if (!st || this.state.saving || this.state.conflict) return;
    if (!st.exists) {
      if (s.base.version !== null) this.set({ conflict: { kind: 'deleted' } });
      return;
    }
    if (!st.version || st.version === this.state.base?.version) return;
    if (!this.state.dirty) {
      this.loaded = this.load(true);
      await this.loaded;
      if (!this.state.conflict) this.set({ reloadedAt: Date.now() });
      return;
    }
    const now = await wsApi.read(this.root, this.path).catch(() => undefined);
    this.set({ conflict: { kind: 'changed', disk: now && 'text' in now ? { version: now.version, text: now.text } : { version: st.version } } });
  }

  /**
   * While a view is shown, the file is checked every few seconds. Counted (2026-11-20): with two views of one file, the
   * one hidden used to stop the checks for the one still shown; they run while at least one view watches.
   */
  watch(on: boolean): void {
    this.watchers = Math.max(0, this.watchers + (on ? 1 : -1));
    if (this.watchers > 0 && !this.pollTimer) this.pollTimer = window.setInterval(() => void this.check(), 4000);
    else if (this.watchers === 0 && this.pollTimer) {
      window.clearInterval(this.pollTimer);
      this.pollTimer = 0;
    }
  }
}

/** Before the window goes: typed changes that have not reached the draft store are sent now. */
export async function flushDrafts(): Promise<void> {
  await Promise.all([...docs.values()].filter(d => d.pendingDraft()).map(d => d.keepDraft()));
}
onQuitSave(flushDrafts);

window.addEventListener('pagehide', flushDrafts);
document.addEventListener('visibilitychange', () => document.visibilityState === 'hidden' && flushDrafts());
