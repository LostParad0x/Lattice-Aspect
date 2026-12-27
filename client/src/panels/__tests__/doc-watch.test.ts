import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as DocModel from '../editor/docModel';

/**
 * The Editor's file check (2026-11-20 cross-check, F6b): one document per file however many views show it, so the check
 * is counted. With two views of one file, hiding one used to stop the checks for the one still shown.
 */

vi.mock('../../workspaces/api', () => ({
  wsApi: {
    read: vi.fn(() => new Promise(() => undefined)),
    stat: vi.fn(async () => ({ exists: true, version: 'v1' })),
    draft: vi.fn(async () => undefined),
  },
}));

let mod: typeof DocModel;

beforeEach(async () => {
  vi.useFakeTimers();
  // the module listens on the window and the document when it loads
  const on = { addEventListener: () => undefined, removeEventListener: () => undefined };
  vi.stubGlobal('window', { ...on, setInterval, clearInterval, setTimeout, clearTimeout });
  vi.stubGlobal('document', { ...on, visibilityState: 'visible' });
  vi.resetModules();
  mod = await import('../editor/docModel');
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('the editor file status', () => {
  const base: DocModel.DocBase = { version: 'v1', encoding: 'utf-8', eol: 'lf', mixedEol: false, readOnly: false, size: 0, mtimeMs: 0, name: 'notes.md' };

  it('does not claim a file is saved while opening it or after a missing-file response', async () => {
    const { wsApi } = await import('../../workspaces/api');
    vi.mocked(wsApi.read).mockRejectedValueOnce({ status: 404, message: 'File moved' });
    const d = mod.DocModel.open('root', base.name);
    expect(mod.editorFileStatus(d.state)).toBe('Opening…');
    await vi.waitFor(() => expect(d.state.status).toBe('missing'));
    expect(mod.editorFileStatus(d.state)).toBe('Missing');
    d.release();
  });

  it('shows the current read result even when an older version is still present', () => {
    const d = mod.DocModel.open('root', base.name);
    const label = (status: DocModel.DocStatus) => mod.editorFileStatus({ ...d.state, base, status });
    expect(label('loading')).toBe('Opening…');
    expect(label('error')).toBe('Unavailable');
    expect(label('missing')).toBe('Missing');
    expect(label('too-large')).toBe('Too large');
    expect(label('binary')).toBe('Not text');
    d.release();
  });

  it('distinguishes a clean saved file from a new file, a draft and a conflict', () => {
    const d = mod.DocModel.open('root', base.name);
    const label = (patch: Partial<DocModel.DocState>) => mod.editorFileStatus({ ...d.state, status: 'ready', base, ...patch });
    expect(label({})).toBe('Saved');
    expect(label({ base: undefined })).toBe('Unavailable');
    expect(label({ base: { ...base, version: null } })).toBe('New');
    expect(label({ base: { ...base, readOnly: true } })).toBe('Read-only');
    expect(label({ saving: true, dirty: true })).toBe('Saving…');
    expect(label({ dirty: true })).toBe('Unsaved');
    expect(label({ conflict: { kind: 'deleted' } })).toBe('Missing');
    expect(label({ dirty: true, conflict: { kind: 'deleted' } })).toBe('Not saved');
    expect(label({ dirty: true, conflict: { kind: 'changed' } })).toBe('Not saved');
    d.release();
  });
});

describe('the file check', () => {
  it('runs while at least one view of the file watches it', () => {
    const a = mod.DocModel.open('root', 'notes.md');
    const b = mod.DocModel.open('root', 'notes.md');
    expect(b).toBe(a);
    const check = vi.spyOn(a, 'check').mockResolvedValue(undefined);
    a.watch(true);
    b.watch(true);
    vi.advanceTimersByTime(4000);
    expect(check).toHaveBeenCalledTimes(1);
    // the second view is hidden: the first still shows the file, so it is still checked
    b.watch(false);
    vi.advanceTimersByTime(8000);
    expect(check).toHaveBeenCalledTimes(3);
    // both hidden: no more checks
    a.watch(false);
    vi.advanceTimersByTime(12000);
    expect(check).toHaveBeenCalledTimes(3);
    // shown again: one timer, not one per earlier call
    a.watch(true);
    vi.advanceTimersByTime(4000);
    expect(check).toHaveBeenCalledTimes(4);
    a.watch(false);
    a.release();
    b.release();
  });

  it('an extra unwatch never goes below zero, and the last view letting go stops the checks', () => {
    const d = mod.DocModel.open('root', 'plan.md');
    const check = vi.spyOn(d, 'check').mockResolvedValue(undefined);
    d.watch(false);
    d.watch(true);
    vi.advanceTimersByTime(4000);
    expect(check).toHaveBeenCalledTimes(1);
    d.release();
    vi.advanceTimersByTime(12000);
    expect(check).toHaveBeenCalledTimes(1);
  });
});
