import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { wsApi } from '../../workspaces/api';
import { saveBeforeQuit } from '../../workspaces/save-on-quit';
import { IssueBuffer, issueFormKey } from '../issue-form-draft';
import { listDraftIds } from '../drafts';

const owner = { id: 'i1', projectId: 'p1', revision: 3 };
const key = issueFormKey(owner, 'release');
const initial = { releaseNote: 'base', technicalResolution: '' };
const store = new Map<string, string>();
const summary = (key: string) => ({ kind: 'issue' as const, key, updatedAt: 'now', chars: store.get(key)?.length ?? 0 });
const open = () => new IssueBuffer(key, initial, owner.revision);

describe('unsent issue forms', () => {
  beforeEach(() => {
    store.clear();
    vi.spyOn(wsApi, 'draft').mockImplementation(async k => store.has(k) ? { ...summary(k), text: store.get(k)! } : { missing: true });
    vi.spyOn(wsApi, 'putDraft').mockImplementation(async (k, _kind, text) => { store.set(k, text); return summary(k); });
    vi.spyOn(wsApi, 'removeDraft').mockImplementation(async k => { store.delete(k); return { ok: true }; });
    vi.spyOn(wsApi, 'drafts').mockImplementation(async () => ({ drafts: [...store.keys()].map(summary) }));
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it('keeps project, issue and form separate and does not list existing records as Quick Capture', async () => {
    expect(new Set([key, issueFormKey({ ...owner, id: 'i2' }, 'release'), issueFormKey({ ...owner, projectId: 'p2' }, 'release'),
      ...['acceptance', 'waiver', 'rejection'].map(mode => issueFormKey(owner, mode))]).size).toBe(6);
    store.set(key, 'draft');
    store.set('issue:new', 'capture');
    expect(await listDraftIds()).toEqual(['new']);
  });

  it('retains the original conflict base when Back unmounts the editor before debounce', async () => {
    const a = open();
    await a.load();
    const close = a.subscribe(() => {});
    a.edit({ ...initial, releaseNote: 'my text' });
    close();
    await saveBeforeQuit();
    const b = new IssueBuffer(key, { ...initial, releaseNote: 'remote change' }, 4);
    await b.load();
    expect(b.view).toMatchObject({ draft: true, base: initial, fields: { releaseNote: 'my text' }, revision: 3 });
    expect(b.clear(b.view.fields)).toBe(true);
    await saveBeforeQuit();
    expect(store.size).toBe(0);
  });

  it('drains the last keystroke after a delayed write and will not clear it for a stale submit', async () => {
    const a = open();
    await a.load();
    const close = a.subscribe(() => {});
    let unblock!: () => void;
    const hold = new Promise<void>(resolve => { unblock = resolve; });
    vi.mocked(wsApi.putDraft).mockImplementationOnce(async (k, _kind, t) => { await hold; store.set(k, t); return summary(k); });
    a.edit({ ...initial, releaseNote: 'first' });
    const submitted = a.view.fields;
    void a.flush();
    a.edit({ ...initial, releaseNote: 'last' });
    expect(a.clear(submitted)).toBe(false);
    const quitting = saveBeforeQuit();
    unblock();
    await quitting;
    close();
    expect(JSON.parse(store.get(key)!).fields.releaseNote).toBe('last');
  });

  it('retries an unmounted panel’s failed write on Quit and retires the retry after success', async () => {
    const a = open();
    await a.load();
    const close = a.subscribe(() => {});
    vi.mocked(wsApi.putDraft).mockRejectedValueOnce(new Error('temporarily unavailable'));
    a.edit({ ...initial, releaseNote: 'still here' });
    close();
    await saveBeforeQuit();
    expect(JSON.parse(store.get(key)!).fields.releaseNote).toBe('still here');
    await saveBeforeQuit();
    expect(wsApi.putDraft).toHaveBeenCalledTimes(2);
  });

  it('keeps text after a failed save, retries, and rejects extra fields on recovery', async () => {
    const a = open();
    await a.load();
    vi.mocked(wsApi.putDraft).mockRejectedValueOnce(new Error('busy'));
    a.edit({ ...initial, technicalResolution: 'details' });
    await a.flush();
    expect(a.view).toMatchObject({ status: 'failed', fields: { technicalResolution: 'details' } });
    await a.flush();
    expect(a.view.status).toBe('ready');
    store.set(key, JSON.stringify({ revision: 3, base: initial, fields: { ...initial, title: 'unrelated' } }));
    const b = open();
    await b.load();
    expect(b.view.status).toBe('unreadable');
    expect(b.view.fields).toEqual(initial);
  });
});
