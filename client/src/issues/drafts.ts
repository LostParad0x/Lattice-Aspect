import { draftWrite, onQuitSave } from '../workspaces/save-on-quit';
import { useSyncExternalStore } from 'react';
import { EVIDENCE_LIMITS, ISSUE_LIMITS, type IssueCreateInput, type IssueDetail, type IssuePriority, type IssueType } from '@shared/issues';
import { ApiError } from '../api';
import { wsApi } from '../workspaces/api';
import { issuesApi, newRequestKey } from './api';

/**
 * Quick-capture drafts (2026-11-19, package B1; docs/issues/notes/B1.md "Drafts"). A draft is an issue not yet filed: its
 * fields, where it came from (a message or a task) and its one request key. The key is minted when the draft is made and
 * never changes, so a create that timed out and is tried again returns the first result instead of a second issue.
 *
 * Kept in two places: here in memory (with the files waiting to upload, which only a page holds) and in the service's
 * drafts store under `issue:<id>` (server/drafts/store.ts: bounded, 30 days, never in a layout or an export), so the text
 * survives a closed panel, a reload and a failed request. A draft leaves both when everything it asked for is filed.
 *
 * What a retry sends: when the outcome of a create is unknown (no answer, a timeout, a server error) the exact payload sent
 * is kept (`sent`) and sent again with the same key, whatever was typed since; what was typed since is applied afterwards
 * as an edit of the filed issue. When the service refused the create outright (it changes nothing and frees the key), the
 * next try sends the fields as they are now, with the same key.
 */

export interface PendingFile { key: string; file: File; name: string; size: number; state: 'waiting' | 'uploading' | 'done' | 'failed'; progress?: number; error?: string }
export type CaptureSource =
  // observed (G1): a session the app only reads; its message is named by provider and transcript event, and seq is 0
  | { kind: 'message'; conversationKind: 'managed' | 'room' | 'observed'; conversationId: string; seq: number; provider?: 'claude' | 'codex'; event?: string; label: string; who: string; text: string; selected: boolean; truncated: boolean }
  | { kind: 'task'; teamId: string; taskId: string; number: number; title: string; teamName: string };
export interface CaptureFields { projectId: string; title: string; type: IssueType; priority: IssuePriority; description: string; buildLabel: string; environment: string }
export interface CaptureDraft {
  id: string;
  /** The one request key of this draft's create. */
  key: string;
  /** The request key of the message excerpt kept as evidence. */
  evidenceKey: string;
  fields: CaptureFields;
  source?: CaptureSource;
  /** The exact create payload whose outcome is not known yet: a retry sends this again. */
  sent?: IssueCreateInput;
  created?: { projectId: string; issueId: string; key: string; revision: number };
  steps: { fields?: boolean; evidence?: boolean; task?: boolean };
  /** Memory only: a page holds the bytes; a reloaded draft lists them as gone. */
  files: PendingFile[];
  lostFiles?: string[];
  state: 'editing' | 'saving' | 'failed' | 'saved';
  error?: string;
  updatedAt: string;
}

/** Where a draft's text is kept between page loads (the service's drafts store; tests give their own). */
export interface DraftPort {
  get(key: string): Promise<string | undefined>;
  put(key: string, text: string): Promise<void>;
  remove(key: string): Promise<void>;
  list(): Promise<string[]>;
}
const servicePort: DraftPort = {
  get: async (key) => { const d = await wsApi.draft(key); return 'text' in d ? d.text : undefined; },
  put: async (key, text) => { await wsApi.putDraft(key, 'issue', text); },
  remove: async (key) => { await wsApi.removeDraft(key); },
  list: async () => (await wsApi.drafts('issue:')).drafts.map((d) => d.key),
};
type Api = Pick<typeof issuesApi, 'create' | 'update' | 'evidenceText' | 'link' | 'upload'>;
let port: DraftPort = servicePort;
let api: Api = issuesApi;
/** Tests: a stand-in store and client. */
export function setDraftDeps(deps: { port?: DraftPort; api?: Api }): void { if (deps.port) port = deps.port; if (deps.api) api = deps.api; }

const drafts = new Map<string, CaptureDraft>();
const listeners = new Set<() => void>();
let version = 0;
const timers = new Map<string, ReturnType<typeof setTimeout>>();
const storeKey = (id: string) => `issue:${id}`;
const changed = () => { version++; for (const l of listeners) { try { l(); } catch { /* one reader's problem */ } } };
const now = () => new Date().toISOString();
const rand = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);

export function subscribeDrafts(l: () => void): () => void { listeners.add(l); return () => { listeners.delete(l); }; }
export function useDraft(id: string | undefined): CaptureDraft | undefined {
  useSyncExternalStore(subscribeDrafts, () => version, () => version);
  return id ? drafts.get(id) : undefined;
}
export function draftNow(id: string): CaptureDraft | undefined { return drafts.get(id); }
/** Tests: forget what memory holds (as a reload does). */
export function forgetMemory(): void { drafts.clear(); for (const t of timers.values()) clearTimeout(t); timers.clear(); changed(); }

/** What the service keeps of a draft: everything but the bytes of waiting files. */
function serialize(d: CaptureDraft): string {
  const { files, ...rest } = d;
  return JSON.stringify({ ...rest, state: d.state === 'saving' ? 'failed' : d.state, lostFiles: [...(d.lostFiles ?? []), ...files.filter((f) => f.state !== 'done').map((f) => f.name)].slice(0, 40) });
}
function parse(id: string, text: string): CaptureDraft | undefined {
  try {
    const d = JSON.parse(text) as CaptureDraft;
    if (!d || typeof d.key !== 'string' || !d.fields || typeof d.fields.title !== 'string') return undefined;
    // a save that was on its way when the page went is not known to have arrived: it is retried with the same key
    return { ...d, id, files: [], steps: d.steps ?? {}, state: d.state === 'saving' ? 'failed' : d.state, ...(d.state === 'saving' ? { error: 'The page closed while this was saving. Try again: the same request is sent, so it is filed once.' } : {}) };
  } catch { return undefined; }
}

function schedule(id: string, delay = 400): void {
  const t = timers.get(id); if (t) clearTimeout(t);
  timers.set(id, setTimeout(() => { timers.delete(id); void persist(id); }, delay));
}
async function persist(id: string): Promise<void> {
  const d = drafts.get(id);
  if (!d) return;
  const key = storeKey(id);
  await draftWrite(key, () => d.state === 'saved' ? port.remove(key) : port.put(key, serialize(d)));
}
/** Writes every draft waiting to be kept now (the page going away, a test). */
export async function flushDrafts(): Promise<void> {
  const ids = [...timers.keys()];
  for (const id of ids) { clearTimeout(timers.get(id)!); timers.delete(id); }
  await Promise.all(ids.map((id) => persist(id)));
}
onQuitSave(flushDrafts);
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') window.addEventListener('pagehide', () => void flushDrafts());

function put(d: CaptureDraft, keep = true): CaptureDraft {
  drafts.set(d.id, d);
  changed();
  if (keep) schedule(d.id);
  return d;
}

declare const __LATTICE_VERSION__: string | undefined;
/** The app this page belongs to, as Settings › About names it, for "Affected build". A test page has no version. */
export const runningBuild = (version = typeof __LATTICE_VERSION__ === 'string' ? __LATTICE_VERSION__ : ''): string => version ? `Lattice Aspect ${version}`.slice(0, 40) : '';

/** A new draft: title first; the project defaults to the one the caller follows. The affected build starts as the running app and stays editable. */
export function newDraft(seed: { projectId?: string; title?: string; type?: IssueType; source?: CaptureSource; description?: string } = {}, build = runningBuild()): CaptureDraft {
  const d: CaptureDraft = {
    id: `d${rand()}`, key: newRequestKey(), evidenceKey: newRequestKey(),
    fields: { projectId: seed.projectId ?? '', title: (seed.title ?? '').slice(0, ISSUE_LIMITS.title), type: seed.type ?? (seed.source?.kind === 'message' ? 'bug' : 'general'), priority: 'none', description: seed.description ?? '', buildLabel: build, environment: '' },
    ...(seed.source ? { source: seed.source } : {}), steps: {}, files: [], state: 'editing', updatedAt: now(),
  };
  return put(d);
}

/** A draft by id: memory first, else the service's copy (after a reload); undefined when it is gone. */
export async function loadDraft(id: string): Promise<CaptureDraft | undefined> {
  const mem = drafts.get(id);
  if (mem) return mem;
  const text = await port.get(storeKey(id)).catch(() => undefined);
  const d = text ? parse(id, text) : undefined;
  if (d) put(d, false);
  return d;
}
/** Drafts not yet filed (kept by the service), for "Unsaved drafts". */
export async function listDraftIds(): Promise<string[]> {
  const kept = await port.list().catch(() => [] as string[]);
  const ids = new Set(kept.filter((k) => k.startsWith('issue:') && !k.startsWith('issue:detail:')).map((k) => k.slice(6)));
  for (const d of drafts.values()) if (d.state !== 'saved') ids.add(d.id);
  return [...ids];
}

export function editDraft(id: string, patch: Partial<CaptureFields>): void {
  const d = drafts.get(id);
  if (!d || d.created || d.state === 'saving') return;
  put({ ...d, fields: { ...d.fields, ...patch }, state: d.state === 'failed' ? 'failed' : 'editing', updatedAt: now() });
}
export function addFiles(id: string, files: File[]): string | undefined {
  const d = drafts.get(id);
  if (!d) return undefined;
  const room = EVIDENCE_LIMITS.perIssueFiles - d.files.length;
  const big = files.find((f) => f.size > EVIDENCE_LIMITS.fileBytes);
  const ok = files.filter((f) => f.size <= EVIDENCE_LIMITS.fileBytes).slice(0, Math.max(0, room));
  put({ ...d, files: [...d.files, ...ok.map((file): PendingFile => ({ key: newRequestKey(), file, name: file.name.slice(0, EVIDENCE_LIMITS.nameChars) || 'file', size: file.size, state: 'waiting' }))], updatedAt: now() });
  if (big) return `“${big.name}” is larger than ${EVIDENCE_LIMITS.fileBytes / 1024 / 1024} MB; it was not added.`;
  if (ok.length < files.length) return `An issue keeps at most ${EVIDENCE_LIMITS.perIssueFiles} files.`;
  return undefined;
}
export function removeFile(id: string, key: string): void {
  const d = drafts.get(id);
  if (!d) return;
  put({ ...d, files: d.files.filter((f) => f.key !== key || f.state === 'done' || f.state === 'uploading'), updatedAt: now() });
}
/** Drops a draft (asked by the person): from memory and from the service. */
export async function discardDraft(id: string): Promise<void> {
  const t = timers.get(id); if (t) { clearTimeout(t); timers.delete(id); }
  drafts.delete(id);
  changed();
  await draftWrite(storeKey(id), () => port.remove(storeKey(id)));
}

/** The create payload for the fields as they are now. */
export function createPayload(d: CaptureDraft): IssueCreateInput {
  const f = d.fields;
  const affected = f.buildLabel.trim() || f.environment.trim() ? { ...(f.buildLabel.trim() ? { buildLabel: f.buildLabel.trim().slice(0, 40) } : {}), ...(f.environment.trim() ? { environment: f.environment.trim().slice(0, ISSUE_LIMITS.environment) } : {}) } : undefined;
  const src = d.source;
  const note = src?.kind === 'task' ? `Filed from T${src.number} “${src.title}” in ${src.teamName}.` : '';
  const description = [f.description.trim(), note].filter(Boolean).join('\n\n').slice(0, ISSUE_LIMITS.description);
  return {
    idempotencyKey: d.key, projectId: f.projectId, title: f.title.trim(), description, type: f.type, priority: f.priority, labels: [], status: 'inbox', acceptance: [],
    ...(affected ? { affected } : {}),
    ...(src?.kind === 'message' ? { conversation: src.conversationKind === 'observed' ? { kind: 'observed' as const, id: src.conversationId, provider: src.provider, ...(src.event ? { event: src.event } : {}) } : { kind: src.conversationKind, id: src.conversationId, seq: src.seq } } : {}),
  };
}

/** A refusal that changed nothing (the service frees the key): the next try may send new fields. */
export function refusedOutright(error: unknown): boolean {
  return error instanceof ApiError && [400, 403, 404, 413, 422].includes(error.status);
}

/** What a save says while it runs and after: saving, saved, or failed with the reason (the draft is kept). */
export function saveState(d: CaptureDraft): { tone: 'quiet' | 'busy' | 'ok' | 'bad'; text: string } {
  if (d.state === 'saving') return { tone: 'busy', text: d.created ? `Filed as ${d.created.key}; adding the rest…` : 'Saving…' };
  if (d.state === 'saved' && d.created) return { tone: 'ok', text: `Saved as ${d.created.key}` };
  if (d.state === 'failed') return { tone: 'bad', text: `${d.created ? `Filed as ${d.created.key}, but not all of it: ` : 'Not saved: '}${d.error ?? 'the request failed.'} The draft is kept.` };
  return { tone: 'quiet', text: 'Draft kept as you type' };
}

/**
 * Files the draft: the create (with its one key), then what it brings along (an edit for what was typed after an uncertain
 * first try, the message excerpt as evidence, the task link, each waiting file with its own key). Each step that finished
 * is remembered, so a retry does only what is left. Creating an issue starts nothing.
 */
export async function submitDraft(id: string): Promise<CaptureDraft | undefined> {
  let d = drafts.get(id);
  if (!d || d.state === 'saving' || d.state === 'saved') return d;
  if (!d.created && (!d.fields.title.trim() || !d.fields.projectId)) { put({ ...d, state: 'failed', error: !d.fields.projectId ? 'Choose a project.' : 'Give the issue a title.' }); return drafts.get(id); }
  d = put({ ...d, state: 'saving', error: undefined });
  let detail: IssueDetail | undefined;
  try {
    let sentFields: CaptureFields | undefined;
    if (!d.created) {
      const payload = d.sent ?? createPayload(d);
      // what is sent is kept before it goes: if no answer comes, the retry sends exactly this with the same key
      d = put({ ...d, sent: payload });
      await flushOne(id);
      try {
        const r = await api.create(payload);
        detail = r.detail;
        sentFields = fieldsOf(payload);
        d = put({ ...drafts.get(id)!, sent: undefined, created: { projectId: r.detail.issue.projectId, issueId: r.detail.issue.id, key: r.detail.key, revision: r.detail.issue.revision } });
      } catch (error) {
        if (refusedOutright(error)) d = put({ ...drafts.get(id)!, sent: undefined });
        throw error;
      }
    }
    const c = () => drafts.get(id)!.created!;
    const setRev = (revision: number) => { const cur = drafts.get(id)!; put({ ...cur, created: { ...cur.created!, revision } }); };
    // typed after an uncertain first try: applied to the issue that try made
    if (sentFields && !drafts.get(id)!.steps.fields) {
      const patch = fieldPatch(sentFields, drafts.get(id)!.fields);
      if (patch) { detail = await withRevision(() => c().revision, (rev) => api.update(c().projectId, c().issueId, { expectedRevision: rev, ...patch })); setRev(detail.issue.revision); }
      put({ ...drafts.get(id)!, steps: { ...drafts.get(id)!.steps, fields: true } });
    }
    const src = drafts.get(id)!.source;
    if (src?.kind === 'message' && !drafts.get(id)!.steps.evidence) {
      const r = await api.evidenceText(c().projectId, c().issueId, { idempotencyKey: drafts.get(id)!.evidenceKey, kind: 'message-excerpt', name: `${src.conversationKind === 'observed' ? 'Message' : `Message #${src.seq}`}· ${src.who}`.slice(0, EVIDENCE_LIMITS.nameChars), text: src.text, message: src.conversationKind === 'observed' ? { conversationKind: 'observed', id: src.conversationId, provider: src.provider, ...(src.event ? { event: src.event } : {}), label: src.label.slice(0, 200) } : { conversationKind: src.conversationKind, id: src.conversationId, seq: src.seq, label: src.label.slice(0, 200) } });
      setRev(r.revision);
      put({ ...drafts.get(id)!, steps: { ...drafts.get(id)!.steps, evidence: true } });
    }
    if (src?.kind === 'task' && !drafts.get(id)!.steps.task) {
      detail = await withRevision(() => c().revision, (rev) => api.link(c().projectId, c().issueId, { kind: 'task', expectedRevision: rev, teamId: src.teamId, taskId: src.taskId }));
      setRev(detail.issue.revision);
      put({ ...drafts.get(id)!, steps: { ...drafts.get(id)!.steps, task: true } });
    }
    for (const f of drafts.get(id)!.files) {
      if (f.state === 'done') continue;
      setFile(id, f.key, { state: 'uploading', progress: 0, error: undefined });
      try {
        const r = await api.upload(c().projectId, c().issueId, f.file, f.name, f.key, (p) => setFile(id, f.key, { progress: p })).done;
        setRev(r.revision);
        setFile(id, f.key, { state: 'done', progress: 1 });
      } catch (error) {
        setFile(id, f.key, { state: 'failed', error: (error as Error).message });
        throw new Error(`“${f.name}” did not upload (${(error as Error).message}).`);
      }
    }
    put({ ...drafts.get(id)!, state: 'saved', error: undefined, updatedAt: now() });
    await flushOne(id);
    return drafts.get(id);
  } catch (error) {
    put({ ...drafts.get(id)!, state: 'failed', error: (error as Error).message || 'The request failed.', updatedAt: now() });
    await flushOne(id);
    return drafts.get(id);
  }
}
async function flushOne(id: string): Promise<void> {
  const t = timers.get(id); if (t) { clearTimeout(t); timers.delete(id); }
  await persist(id);
}
function setFile(id: string, key: string, patch: Partial<PendingFile>): void {
  const d = drafts.get(id);
  if (!d) return;
  put({ ...d, files: d.files.map((f) => (f.key === key ? { ...f, ...patch } : f)) }, false);
}
const fieldsOf = (p: IssueCreateInput): CaptureFields => ({ projectId: p.projectId, title: p.title, type: p.type ?? 'general', priority: p.priority ?? 'none', description: p.description ?? '', buildLabel: p.affected?.buildLabel ?? '', environment: p.affected?.environment ?? '' });
/** What differs between the fields a create carried and the fields now (the description without the task note). */
function fieldPatch(sent: CaptureFields, cur: CaptureFields): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = {};
  if (cur.title.trim() && cur.title.trim() !== sent.title) out.title = cur.title.trim();
  if (cur.type !== sent.type) out.type = cur.type;
  if (cur.priority !== sent.priority) out.priority = cur.priority;
  if (!sent.description.startsWith(cur.description.trim())) out.description = cur.description.trim();
  if (cur.buildLabel.trim() !== sent.buildLabel || cur.environment.trim() !== sent.environment) out.affected = cur.buildLabel.trim() || cur.environment.trim() ? { ...(cur.buildLabel.trim() ? { buildLabel: cur.buildLabel.trim() } : {}), ...(cur.environment.trim() ? { environment: cur.environment.trim() } : {}) } : null;
  return Object.keys(out).length ? out : undefined;
}
/** A change that names the revision it was based on: once more against the current revision when only the revision moved. */
async function withRevision<T>(rev: () => number, fn: (rev: number) => Promise<T>): Promise<T> {
  try { return await fn(rev()); }
  catch (error) {
    const current = error instanceof ApiError && error.code === 'CONFLICT' ? (error.payload?.current as IssueDetail | undefined) : undefined;
    if (!current?.issue) throw error;
    return await fn(current.issue.revision);
  }
}

// ---------------------------------------------------------------- seeds from other places

/** The selected text inside an element, when the selection lies in it; else undefined. */
export function selectionIn(el: Element | null | undefined): string | undefined {
  if (!el) return undefined;
  const sel = el.ownerDocument?.getSelection?.();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return undefined;
  const range = sel.getRangeAt(0);
  if (!el.contains(range.commonAncestorContainer)) return undefined;
  const text = sel.toString().trim();
  return text || undefined;
}

/** A message as what an issue imports: the selected words, else the whole message, bounded. */
export function messageSource(m: { conversationKind: 'managed' | 'room' | 'observed'; conversationId: string; seq: number; provider?: 'claude' | 'codex'; event?: string; label: string; who: string; text: string; selected?: string }): CaptureSource {
  const raw = (m.selected ?? m.text).trim();
  const max = EVIDENCE_LIMITS.excerptChars;
  return { kind: 'message', conversationKind: m.conversationKind, conversationId: m.conversationId, seq: m.seq, ...(m.provider ? { provider: m.provider } : {}), ...(m.event ? { event: m.event } : {}), label: m.label, who: m.who, text: raw.length > max ? raw.slice(0, max) : raw, selected: !!m.selected, truncated: raw.length > max };
}
