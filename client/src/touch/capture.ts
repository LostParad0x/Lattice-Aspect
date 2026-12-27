import { EVIDENCE_LIMITS, ISSUE_LIMITS, type EvidenceRecord, type IssueCreateInput, type IssueDetail, type IssuePriority, type IssueType } from '@shared/issues';
import { ApiError } from '../api';

/**
 * The touch view's capture (Issues and Releases E, 2026-11-20; docs/issues/notes/E.md "The draft and the queue"). One draft
 * at a time: its fields, its one request key, the files queued with it (each with its own request key) and where the save
 * stands. Kept on this device only, never presented as an issue on the PC until the PC said it filed it:
 *
 * - The text (fields, phase, keys, the queued files' names and sizes) is written to the browser's localStorage on every
 *   change, under TOUCH_STORAGE_PREFIX, so it survives moving between screens, a reload, the page being closed and a
 *   request that failed. Bounded: the service's own field limits, at most TOUCH_LIMITS.files files.
 * - A queued file's bytes are held in this page's memory and, while they fit in TOUCH_LIMITS.keptBytes, copied into the
 *   browser's IndexedDB (TOUCH_DB) so a reload still has them. A file past that, or a browser that refuses IndexedDB (a
 *   private window), is kept in memory only and is marked "choose again" after a reload: never silently dropped.
 * - Phases: editing (nothing sent), pending (a request on its way), failed (the PC did not confirm the issue), partial
 *   (the issue was filed but at least one file did not upload or must be chosen again), saved (the issue and every file).
 *   A save is never called saved while a file is outstanding.
 * - Retries are idempotent: the create is sent with the draft's key; when its outcome is unknown (no answer, a timeout, a
 *   page closed mid-send) the exact payload sent is kept and sent again with the same key, so the service replays the first
 *   result instead of filing a second issue; the fields stay locked until then. A refusal that changed nothing (the
 *   service frees the key) unlocks them. Each file is sent with its own key the same way.
 * - Revocation: `clearPrivate()` forgets the draft, the queued bytes and the cached lists (cache.ts) and stops writing.
 */

export const TOUCH_STORAGE_PREFIX = 'aos-touch:';
export const TOUCH_DB = 'aos-touch';
const MB = 1024 * 1024;
export const TOUCH_LIMITS = {
  /** Files one capture queues (an issue keeps up to EVIDENCE_LIMITS.perIssueFiles). */
  files: 10,
  /** One file: the service's own limit. */
  fileBytes: EVIDENCE_LIMITS.fileBytes,
  /** Queued bytes kept on this device across reloads (IndexedDB); past it a file is in memory only. */
  keptBytes: 50 * MB,
  /** How long a create waits for the PC before its outcome is treated as unknown (retried with the same key). */
  createTimeoutMs: 30_000,
} as const;

const DRAFT_KEY = `${TOUCH_STORAGE_PREFIX}draft`;
const PREFS_KEY = `${TOUCH_STORAGE_PREFIX}prefs`;
const LAST_KEY = `${TOUCH_STORAGE_PREFIX}last-saved`;

export type CapturePhase = 'editing' | 'pending' | 'failed' | 'partial' | 'saved';
export type FileState = 'queued' | 'uploading' | 'saved' | 'failed' | 'reselect';
export interface QueuedFile {
  /** The upload's request key: a retry with it returns the first result. */
  key: string;
  name: string; size: number; type: string;
  /** Its bytes are kept on this device (IndexedDB) and survive a reload. */
  kept: boolean;
  state: FileState;
  progress?: number; error?: string; evidenceId?: string;
}
export interface TouchFields { projectId: string; title: string; type: IssueType; priority: IssuePriority; buildLabel: string; description: string }
export interface TouchDraft {
  v: 1;
  id: string;
  /** The create's one request key. */
  key: string;
  fields: TouchFields;
  /** The exact create payload whose outcome is not known: a retry sends this again, and the fields are locked. */
  sent?: IssueCreateInput;
  phase: CapturePhase;
  /** Set only from the PC's answer: the issue exists there. */
  created?: { projectId: string; issueId: string; key: string; title: string };
  files: QueuedFile[];
  error?: string;
  updatedAt: string;
}
export interface LastSaved { key: string; projectId: string; issueId: string; title: string; files: number; at: string }

/** A synchronous key-value store (localStorage, or a stand-in in tests). */
export interface KeyValue { getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem(key: string): void; keys(): string[] }
/** Where queued bytes are kept between page loads (IndexedDB, or a stand-in in tests). put answers false when it could not. */
export interface FileStore { put(key: string, blob: Blob): Promise<boolean>; get(key: string): Promise<Blob | undefined>; remove(key: string): Promise<void>; clear(): Promise<void> }
export interface CaptureApi {
  create(input: IssueCreateInput): Promise<{ detail: IssueDetail; replayed: boolean }>;
  upload(projectId: string, issueId: string, file: Blob, name: string, key: string, onProgress?: (fraction: number) => void): { done: Promise<{ evidence: EvidenceRecord; revision: number; replayed: boolean }>; abort: () => void };
}
export interface CaptureDeps {
  kv: KeyValue; files: FileStore; api: CaptureApi;
  now?: () => string; newKey?: () => string; createTimeoutMs?: number;
  /** The device was revoked or unpaired (the door said REMOTE_UNPAIRED): the caller clears everything private. */
  onUnpaired?: () => void;
}

/** A file to queue: a File from the picker, or its parts (tests). */
export interface FileInput { blob: Blob; name: string; type?: string }

export const touchKey = () => `touch:${globalThis.crypto.randomUUID()}`;
export const isUnpaired = (error: unknown) => error instanceof ApiError && error.status === 401 && error.code === 'REMOTE_UNPAIRED';
/** A refusal that changed nothing (the service frees the key): the next try may send the fields as they are now. */
export const refusedOutright = (error: unknown) => error instanceof ApiError && [400, 403, 404, 413, 422].includes(error.status);

/** What a failure says, in words a phone shows. */
export function failureText(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === 'REMOTE_OFF') return 'Remote access is off on the PC.';
    if (error.code === 'MODULE_OFF') return 'Issues and Releases is switched off on the PC.';
    if (error.status === 0) return error.message || 'The PC did not answer.';
    return error.message;
  }
  if (error instanceof TimeoutError) return error.message;
  return 'Lattice Aspect on the PC could not be reached.';
}
class TimeoutError extends Error {}

export function createPayload(d: Pick<TouchDraft, 'key' | 'fields'>): IssueCreateInput {
  const f = d.fields;
  const build = f.buildLabel.trim().slice(0, 40);
  return {
    idempotencyKey: d.key, projectId: f.projectId, title: f.title.trim().slice(0, ISSUE_LIMITS.title), description: f.description.trim().slice(0, ISSUE_LIMITS.description),
    type: f.type, priority: f.priority, labels: [], status: 'inbox', acceptance: [],
    ...(build ? { affected: { buildLabel: build } } : {}),
  };
}

const clampFields = (f: TouchFields): TouchFields => ({ ...f, title: f.title.slice(0, ISSUE_LIMITS.title), description: f.description.slice(0, ISSUE_LIMITS.description), buildLabel: f.buildLabel.slice(0, 40) });

/** What a draft says about itself: the words the capture screen shows for its phase (never "saved" with a file outstanding). */
export function captureStatus(d: TouchDraft): { tone: 'quiet' | 'busy' | 'ok' | 'warn' | 'bad'; title: string; text: string } {
  const out = d.files.filter((f) => f.state !== 'saved');
  const saved = d.files.length - out.length;
  const files = (n: number) => `${n} file${n === 1 ? '' : 's'}`;
  switch (d.phase) {
    case 'pending': return { tone: 'busy', title: 'Pending', text: d.created ? `Filed as ${d.created.key}. Uploading ${files(out.length)}…` : 'Sending to Lattice Aspect on your PC…' };
    case 'saved': return { tone: 'ok', title: 'Saved', text: `Saved on the PC as ${d.created!.key}${d.files.length ? ` with ${files(saved)}` : ''}.` };
    case 'partial': return { tone: 'warn', title: 'Partly saved', text: `Saved on the PC as ${d.created!.key}, but ${out.length} of ${files(d.files.length)} did not upload${out.some((f) => f.state === 'reselect') ? ' or must be chosen again' : ''}. The issue is filed. The rest is kept here to retry.` };
    case 'failed': return d.created
      ? { tone: 'warn', title: 'Partly saved', text: `Saved on the PC as ${d.created.key}. ${d.error ?? ''} Tap Retry to send what is left.`.replace(/\s+/g, ' ').trim() }
      : { tone: 'bad', title: 'Failed', text: `Not saved: ${d.error ?? 'the request failed.'} The draft is kept on this device${d.sent ? '. Retry sends the same request, so it is filed once' : ''}.` };
    default: return { tone: 'quiet', title: 'Draft', text: hasContent(d) ? 'Draft kept on this device only. It is not on the PC until you save it.' : 'Nothing typed yet.' };
  }
}
export const hasContent = (d: TouchDraft) => !!(d.fields.title.trim() || d.fields.description.trim() || d.fields.buildLabel.trim() || d.files.length);

export class CaptureController {
  private draft: TouchDraft;
  private readonly blobs = new Map<string, Blob>();
  private readonly listeners = new Set<() => void>();
  /** After clearPrivate: nothing is written again from this page. */
  private closed = false;
  private readonly now: () => string;
  private readonly newKey: () => string;

  constructor(private readonly deps: CaptureDeps) {
    this.now = deps.now ?? (() => new Date().toISOString());
    this.newKey = deps.newKey ?? touchKey;
    this.draft = this.read() ?? this.fresh();
  }

  /** After a reload: files whose bytes this device kept come back; the rest are marked to be chosen again. */
  async restore(): Promise<void> {
    const want = this.draft.files.filter((f) => f.state !== 'saved' && !this.blobs.has(f.key));
    for (const f of want) {
      const blob = f.kept ? await this.deps.files.get(f.key).catch(() => undefined) : undefined;
      if (this.closed) return;
      if (blob) this.blobs.set(f.key, blob);
      else this.setFile(f.key, { state: 'reselect', kept: false, error: f.kept ? 'This device no longer holds the file. Choose it again.' : 'The file was only in the page that was closed. Choose it again.' });
    }
  }

  get snapshot(): TouchDraft { return this.draft; }
  subscribe = (fn: () => void): (() => void) => { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; };
  getSnapshot = (): TouchDraft => this.draft;
  /** The bytes of a queued file this page holds (for a thumbnail), if any. */
  blob(key: string): Blob | undefined { return this.blobs.get(key); }
  /** The project and type the last capture used, as the next one's defaults. */
  prefs(): { projectId?: string; type?: IssueType } { return parse(this.deps.kv.getItem(PREFS_KEY)) ?? {}; }
  lastSaved(): LastSaved | undefined { return parse<LastSaved>(this.deps.kv.getItem(LAST_KEY)); }
  /** Whether the fields can be edited now (not while sending, not once filed, not while a sent payload's outcome is unknown). */
  get editable(): boolean { return !this.draft.created && !this.draft.sent && this.draft.phase !== 'pending'; }

  edit(patch: Partial<TouchFields>): void {
    if (!this.editable) return;
    this.put({ ...this.draft, fields: clampFields({ ...this.draft.fields, ...patch }), phase: 'editing', error: undefined });
  }

  /** Queues files: refused past the count or size limit (said in the answer), kept on this device while they fit. */
  async addFiles(inputs: FileInput[]): Promise<string[]> {
    const notes: string[] = [];
    if (this.closed || this.draft.phase === 'pending' || this.draft.phase === 'saved') return ['Files cannot be added right now.'];
    for (const input of inputs) {
      const name = (input.name || 'file').slice(0, EVIDENCE_LIMITS.nameChars);
      if (this.draft.files.length >= TOUCH_LIMITS.files) { notes.push(`A capture holds at most ${TOUCH_LIMITS.files} files; "${name}" was not added.`); continue; }
      if (input.blob.size > TOUCH_LIMITS.fileBytes) { notes.push(`"${name}" is larger than ${TOUCH_LIMITS.fileBytes / MB} MB. It was not added.`); continue; }
      if (input.blob.size === 0) { notes.push(`"${name}" is empty. It was not added.`); continue; }
      const key = this.newKey();
      this.blobs.set(key, input.blob);
      const kept = await this.keep(key, input.blob);
      if (this.closed) return notes;
      if (!kept) notes.push(`"${name}" is kept in this page only: choose it again if the page reloads before it uploads.`);
      this.put({ ...this.draft, files: [...this.draft.files, { key, name, size: input.blob.size, type: input.type || input.blob.type || 'application/octet-stream', kept, state: 'queued' }] });
    }
    // added after the issue was filed: the capture is not finished until they upload
    if (this.draft.created && this.draft.files.some((f) => f.state !== 'saved')) this.put({ ...this.draft, phase: 'partial' });
    return notes;
  }

  /** A file that must be chosen again (or failed): the same key when it is the same file by name and size, a new one otherwise. */
  async reselect(key: string, input: FileInput): Promise<void> {
    const f = this.draft.files.find((x) => x.key === key);
    if (!f || f.state === 'saved' || f.state === 'uploading' || input.blob.size > TOUCH_LIMITS.fileBytes || input.blob.size === 0) return;
    const same = input.name.slice(0, EVIDENCE_LIMITS.nameChars) === f.name && input.blob.size === f.size;
    const next = same ? key : this.newKey();
    if (next !== key) { this.blobs.delete(key); await this.deps.files.remove(key).catch(() => undefined); }
    this.blobs.set(next, input.blob);
    const kept = await this.keep(next, input.blob, key);
    if (this.closed) return;
    this.put({ ...this.draft, files: this.draft.files.map((x) => (x.key === key ? { key: next, name: input.name.slice(0, EVIDENCE_LIMITS.nameChars) || 'file', size: input.blob.size, type: input.type || input.blob.type || 'application/octet-stream', kept, state: 'queued' } : x)) });
  }

  removeFile(key: string): void {
    const f = this.draft.files.find((x) => x.key === key);
    if (!f || f.state === 'saved' || f.state === 'uploading') return;
    this.blobs.delete(key);
    void this.deps.files.remove(key).catch(() => undefined);
    const files = this.draft.files.filter((x) => x.key !== key);
    const phase: CapturePhase = this.draft.created ? (files.every((x) => x.state === 'saved') ? 'saved' : 'partial') : this.draft.phase;
    this.put({ ...this.draft, files, phase });
    if (phase === 'saved') this.remember();
  }

  /**
   * Files the draft: the create with its one key (or the exact payload already sent, when its outcome is unknown), then each
   * file not yet saved with its own key. Whatever finished is remembered, so a retry does only what is left.
   */
  async submit(): Promise<TouchDraft> {
    if (this.closed || this.draft.phase === 'pending') return this.draft;
    if (!this.draft.created) {
      const f = this.draft.fields;
      if (!f.projectId || !f.title.trim()) { this.put({ ...this.draft, error: !f.projectId ? 'Choose a project.' : 'Give the issue a title.' }); return this.draft; }
      const payload = this.draft.sent ?? createPayload(this.draft);
      // kept before it goes: if no answer comes, the retry sends exactly this with the same key
      this.put({ ...this.draft, sent: payload, phase: 'pending', error: undefined });
      this.savePrefs();
      const call = this.deps.api.create(payload);
      try {
        const r = await withTimeout(call, this.deps.createTimeoutMs ?? TOUCH_LIMITS.createTimeoutMs);
        if (this.closed) return this.draft;
        this.adopt(r.detail, payload.idempotencyKey);
      } catch (error) {
        if (this.closed) return this.draft;
        if (isUnpaired(error)) { this.deps.onUnpaired?.(); return this.draft; }
        if (refusedOutright(error)) this.put({ ...this.draft, sent: undefined, phase: 'failed', error: failureText(error) });
        else {
          this.put({ ...this.draft, phase: 'failed', error: `${failureText(error)} The PC may still have it.` });
          // an answer that comes after the wait is still the PC's answer: the issue is taken as filed
          // (a retry already on its way finishes the job itself)
          void call.then((r) => {
            if (this.closed || this.draft.created || this.draft.key !== payload.idempotencyKey || this.draft.phase === 'pending') return;
            this.adopt(r.detail, payload.idempotencyKey);
            const done = this.draft.files.every((x) => x.state === 'saved');
            this.put({ ...this.draft, phase: done ? 'saved' : 'failed', error: done ? undefined : 'The PC answered late. The files are still to upload.' });
            if (done) this.remember();
          }, () => undefined);
        }
        return this.draft;
      }
    }
    this.put({ ...this.draft, phase: 'pending', error: undefined });
    for (const f of this.draft.files) {
      if (this.closed) return this.draft;
      if (f.state !== 'saved') await this.upload(f.key);
    }
    return this.settle();
  }

  /** Retries one file of a partly saved capture. */
  async retryFile(key: string): Promise<TouchDraft> {
    if (this.closed || !this.draft.created || this.draft.phase === 'pending') return this.draft;
    this.put({ ...this.draft, phase: 'pending', error: undefined });
    await this.upload(key);
    return this.settle();
  }

  /** Starts over: the draft and its queued bytes are forgotten (the last saved issue is still named). */
  discard(): void {
    if (this.closed) return;
    for (const f of this.draft.files) void this.deps.files.remove(f.key).catch(() => undefined);
    this.blobs.clear();
    this.put(this.fresh());
  }

  /** Revocation or logout: every draft, queued file and the preferences on this device are forgotten; nothing is written after. */
  async clearPrivate(): Promise<void> {
    this.closed = true;
    this.blobs.clear();
    for (const k of this.deps.kv.keys()) if (k.startsWith(TOUCH_STORAGE_PREFIX)) { try { this.deps.kv.removeItem(k); } catch { /* the store went away */ } }
    this.draft = this.fresh();
    this.emit();
    await this.deps.files.clear().catch(() => undefined);
  }

  // ---------------------------------------------------------------- internals
  private async upload(key: string): Promise<void> {
    const f = this.draft.files.find((x) => x.key === key), c = this.draft.created;
    if (!f || !c || f.state === 'saved') return;
    const blob = this.blobs.get(key);
    if (!blob) { this.setFile(key, { state: 'reselect', error: 'Choose this file again to upload it.' }); return; }
    this.setFile(key, { state: 'uploading', progress: 0, error: undefined });
    try {
      const r = await this.deps.api.upload(c.projectId, c.issueId, blob, f.name, f.key, (p) => this.setFile(key, { progress: p }, false)).done;
      if (this.closed) return;
      this.setFile(key, { state: 'saved', progress: 1, evidenceId: r.evidence.id, error: undefined });
      this.blobs.delete(key);
      void this.deps.files.remove(key).catch(() => undefined);
    } catch (error) {
      if (this.closed) return;
      if (isUnpaired(error)) { this.deps.onUnpaired?.(); return; }
      this.setFile(key, { state: 'failed', progress: undefined, error: failureText(error) });
    }
  }
  private settle(): TouchDraft {
    if (this.closed) return this.draft;
    const done = this.draft.files.every((f) => f.state === 'saved');
    this.put({ ...this.draft, phase: done ? 'saved' : 'partial' });
    if (done) this.remember();
    return this.draft;
  }
  private adopt(detail: IssueDetail, key: string): void {
    if (this.draft.key !== key) return;
    this.put({ ...this.draft, sent: undefined, created: { projectId: detail.issue.projectId, issueId: detail.issue.id, key: detail.key, title: detail.issue.title } });
  }
  private remember(): void {
    const c = this.draft.created;
    if (!c) return;
    this.write(LAST_KEY, JSON.stringify({ key: c.key, projectId: c.projectId, issueId: c.issueId, title: c.title, files: this.draft.files.length, at: this.now() } satisfies LastSaved));
  }
  private savePrefs(): void { this.write(PREFS_KEY, JSON.stringify({ projectId: this.draft.fields.projectId, type: this.draft.fields.type })); }
  /** Copies a file's bytes to this device's store while the queue's kept bytes stay under the limit. */
  private async keep(key: string, blob: Blob, replacing?: string): Promise<boolean> {
    const used = this.draft.files.filter((f) => f.kept && f.state !== 'saved' && f.key !== replacing).reduce((n, f) => n + f.size, 0);
    if (used + blob.size > TOUCH_LIMITS.keptBytes) return false;
    return await this.deps.files.put(key, blob).catch(() => false);
  }
  private fresh(): TouchDraft {
    const p = this.prefs();
    return { v: 1, id: `td-${this.newKey().slice(6, 18)}`, key: this.newKey(), fields: { projectId: p.projectId ?? '', title: '', type: p.type ?? 'bug', priority: 'none', buildLabel: '', description: '' }, phase: 'editing', files: [], updatedAt: this.now() };
  }
  /** The draft as this device kept it; a send or upload that was on its way when the page went is not known to have arrived. */
  private read(): TouchDraft | undefined {
    const d = parse<TouchDraft>(this.deps.kv.getItem(DRAFT_KEY));
    if (!d || d.v !== 1 || typeof d.key !== 'string' || !d.fields || typeof d.fields.title !== 'string' || !Array.isArray(d.files)) return undefined;
    const files = d.files.slice(0, TOUCH_LIMITS.files).map((f): QueuedFile => (f.state === 'uploading' ? { ...f, state: 'failed', progress: undefined, error: 'The page closed during the upload. Retry sends the same file with the same key.' } : f));
    if (d.phase !== 'pending') return { ...d, fields: clampFields(d.fields), files };
    return { ...d, fields: clampFields(d.fields), files, phase: 'failed', error: d.created ? 'The page closed while files were uploading.' : 'The page closed while this was being sent. The PC may have it. Retry sends the same request, so it is filed once.' };
  }
  private setFile(key: string, patch: Partial<QueuedFile>, keep = true): void {
    const next = { ...this.draft, files: this.draft.files.map((f) => (f.key === key ? { ...f, ...patch } : f)) };
    if (keep) this.put(next);
    else { this.draft = next; this.emit(); }
  }
  private put(d: TouchDraft): void {
    if (this.closed) return;
    this.draft = { ...d, updatedAt: this.now() };
    this.write(DRAFT_KEY, JSON.stringify(this.draft));
    this.emit();
  }
  private write(key: string, value: string): void {
    if (this.closed) return;
    try { this.deps.kv.setItem(key, value); } catch { /* full or refused: the page still holds it */ }
  }
  private emit(): void { for (const l of this.listeners) { try { l(); } catch { /* one reader's problem */ } } }
}

function parse<T>(text: string | null): T | undefined {
  if (!text) return undefined;
  try { return JSON.parse(text) as T; } catch { return undefined; }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new TimeoutError(`The PC did not answer within ${Math.round(ms / 1000)} seconds.`)), ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}
