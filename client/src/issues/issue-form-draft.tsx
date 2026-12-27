import { useLayoutEffect, useState } from 'react';
import { wsApi } from '../workspaces/api';
import { draftWrite, onQuitSave } from '../workspaces/save-on-quit';

// Keep issue edits separate from Quick Capture. The draft is private to this data folder,
// never included in layouts, and the normal 30-day draft retention policy applies.
type Subject = { projectId: string; id: string; revision: number };
type Snapshot<T> = { fields: T; base: T; revision: number };
export function issueFormKey(issue: Subject, part: string) {
  return 'issue:detail:' + JSON.stringify([issue.projectId, issue.id, part]);
}

function decode<T extends object>(raw: string, initial: T): Snapshot<T> {
  const value = JSON.parse(raw);
  const keys = Object.keys(initial);
  // Do not pass extra, possibly hidden fields to the update builder.
  const matches = (obj: Record<string, unknown>) => obj && Object.keys(obj).length === keys.length
    && keys.every(k => typeof obj[k] === 'string');
  if (!Number.isSafeInteger(value?.revision) || value.revision < 0 || !matches(value.base) || !matches(value.fields)) {
    throw new Error('Unexpected issue draft');
  }
  return { fields: value.fields, base: value.base, revision: value.revision };
}

type Status = 'loading' | 'ready' | 'unreadable' | 'failed';
type View<T> = Snapshot<T> & { status: Status; draft: boolean };
const open = new Map<string, IssueBuffer<object>>();

// One buffer per form, also when two panels show it. Closing a panel flushes synchronously
// into the same queue that Quit drains. A slow save cannot erase a subsequent keystroke.
export class IssueBuffer<T extends object> {
  private listeners = new Set<() => void>();
  private timer?: ReturnType<typeof setTimeout>;
  private pending = false;
  private writing = 0;
  private submitting = 0;
  private stopSaving?: () => void;
  private lastWrite?: Promise<void>;
  private loading = false;
  view: View<T>;

  constructor(readonly key: string, initial: T, revision: number) {
    this.view = { fields: initial, base: initial, revision, status: 'loading', draft: false };
  }

  private publish(change: Partial<View<T>>) {
    this.view = { ...this.view, ...change };
    this.listeners.forEach(fn => fn());
  }

  subscribe(fn: () => void) {
    this.listeners.add(fn);
    if (this.view.status === 'loading') void this.load();
    // A failed write can outlive the panel that started it. Keep the retry
    // registered until the queue is empty, including across Board and Back.
    this.stopSaving ??= onQuitSave(async () => {
      await this.flush();
      if (this.pending) await this.flush();
    });
    return () => {
      this.listeners.delete(fn);
      if (!this.listeners.size) { void this.flush(); this.release(); }
    };
  }

  private release() {
    if (this.listeners.size || this.pending || this.writing || this.submitting) return;
    this.stopSaving?.();
    this.stopSaving = undefined;
    if (open.get(this.key) === this) open.delete(this.key);
  }

  async load() {
    if (this.loading) return;
    this.loading = true;
    this.publish({ status: 'loading' });
    try {
      const d = await wsApi.draft(this.key);
      if ('text' in d) this.publish({ ...decode(d.text, this.view.base), status: 'ready', draft: true });
      else this.publish({ status: 'ready' });
    } catch { this.publish({ status: 'unreadable' }); }
    finally { this.loading = false; }
  }

  edit(fields: T) {
    const { base, status } = this.view;
    if (status === 'loading' || status === 'unreadable') return;
    this.pending = true;
    this.publish({ fields, draft: Object.keys(base).some(k => fields[k as keyof T] !== base[k as keyof T]) });
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.flush(), 300);
  }

  // If the user leaves and returns before the server replies, the new view must
  // share the very same buffer, so the old reply cannot clear newer text.
  retain() {
    this.submitting++;
    return () => { this.submitting--; this.release(); };
  }

  clear(submitted: T): boolean {
    if (submitted !== this.view.fields) return false;
    if (this.view.draft) {
      this.pending = true;
      this.publish({ fields: this.view.base, draft: false });
      void this.flush();
    }
    return true;
  }

  flush() {
    clearTimeout(this.timer);
    if (!this.pending) return this.lastWrite;
    this.pending = false;
    this.writing++;
    const { fields, base, revision, draft } = this.view;
    this.lastWrite = draftWrite(this.key, async () => {
      try {
        if (draft) await wsApi.putDraft(this.key, 'issue', JSON.stringify({ fields, base, revision }));
        else await wsApi.removeDraft(this.key);
        if (fields === this.view.fields) this.publish({ status: 'ready' });
      } catch {
        if (fields === this.view.fields) { this.pending = true; this.publish({ status: 'failed' }); }
      } finally { this.writing--; this.release(); }
    });
    return this.lastWrite;
  }
}

export function useIssueDraft<T extends object>(issue: Subject, part: string, initial: T) {
  const key = issueFormKey(issue, part);
  const [buffer, setBuffer] = useState(() => new IssueBuffer(key, initial, issue.revision));
  const [, refresh] = useState(0);
  useLayoutEffect(() => {
    // Capture the opening revision once. Live refreshes must not rebase unsent edits.
    const current = (open.get(key) as IssueBuffer<T> | undefined) ?? new IssueBuffer(key, initial, issue.revision);
    open.set(key, current);
    setBuffer(current);
    return current.subscribe(() => refresh(n => n + 1));
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  const { status, fields, draft, base, revision } = buffer.view;
  const waiting = buffer.key !== key || status === 'loading' ? <p className="faint" role="status">Checking for a draft…</p>
    : status === 'unreadable' ? <p className="err" role="alert">Could not open the draft. <button type="button" className="btn sm" onClick={() => void buffer.load()}>Try again</button></p> : null;
  const notice = status === 'failed' ? <p className="err" role="alert">Could not update the draft on disk. <button type="button" className="btn sm" onClick={() => void buffer.flush()}>Retry</button></p>
    : draft ? <p className="faint" role="status">Local draft · Reopen this form to continue.{issue.revision !== revision ? ' The issue has changed. Review it before submitting.' : ''}</p> : null;
  return { waiting, notice, fields, base, revision, draft, edit: (changes: Partial<T>) => buffer.edit({ ...buffer.view.fields, ...changes }),
    retain: () => buffer.retain(), clear: () => buffer.clear(fields), cancelLabel: draft ? 'Discard draft' : 'Cancel' };
}
