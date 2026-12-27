import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { IssueCreateInput, IssueDetail } from '@shared/issues';
import { ApiError } from '../../api';
import { CaptureController, TOUCH_LIMITS, TOUCH_STORAGE_PREFIX, captureStatus, type CaptureApi, type FileStore, type KeyValue } from '../capture';
import { TouchCache } from '../cache';
import { TouchSession } from '../session';
import { CaptureView } from '../CaptureScreen';

/**
 * Remote interruption (assignment section 12; docs/issues/notes/E.md "Tests"): the touch view's draft survives a reload and
 * a failed request; one request key per draft and per file, so a timeout and a retry send the same key (the service replays
 * the first result: one issue); queued files are kept within the limits or marked to be chosen again; a partly saved capture
 * is never called saved and offers a retry of the file that failed; revocation clears everything the device kept.
 */

const MB = 1024 * 1024;
function memoryKv(): KeyValue & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return { map, getItem: (k) => map.get(k) ?? null, setItem: (k, v) => { map.set(k, v); }, removeItem: (k) => { map.delete(k); }, keys: () => [...map.keys()] };
}
function memoryFiles(opts: { refuse?: boolean } = {}): FileStore & { map: Map<string, Blob>; cleared: number } {
  const map = new Map<string, Blob>();
  const s = {
    map, cleared: 0,
    put: async (k: string, b: Blob) => { if (opts.refuse) return false; map.set(k, b); return true; },
    get: async (k: string) => map.get(k),
    remove: async (k: string) => { map.delete(k); },
    clear: async () => { map.clear(); s.cleared++; },
  };
  return s;
}
const detail = (key = 'AOS-142'): IssueDetail => ({ issue: { id: 'iss_1', projectId: 'aos', title: 'Crash', revision: 1 }, key } as unknown as IssueDetail);
type Outcome = unknown | Error | 'hang' | 'ok';
/** A stand-in client: each call answers the next planned outcome (an error, never, or 'ok' for the usual answer). */
function fakeApi(plan: { create?: Outcome[]; upload?: Outcome[] } = {}) {
  const creates: IssueCreateInput[] = [];
  const uploads: Array<{ name: string; key: string }> = [];
  const next = (q: Outcome[] | undefined, fallback: unknown): Promise<any> => {
    const planned = q?.length ? q.shift() : 'ok';
    const v = planned === 'ok' ? fallback : planned;
    if (v === 'hang') return new Promise(() => undefined);
    return v instanceof Error ? Promise.reject(v) : Promise.resolve(v);
  };
  const api: CaptureApi = {
    create: (input) => { creates.push(structuredClone(input)); return next(plan.create, { detail: detail(), replayed: creates.length > 1 }); },
    upload: (_p, _i, _f, name, key) => { uploads.push({ name, key }); return { done: next(plan.upload, { evidence: { id: `ev_${uploads.length}` }, revision: 2, replayed: false }), abort: () => undefined }; },
  };
  return { api, creates, uploads };
}
const png = (n = 4) => ({ blob: new Blob([new Uint8Array(n)], { type: 'image/png' }), name: `shot-${n}.png`, type: 'image/png' });
/** A file of a given size without allocating it (the limits only read its size). */
const sized = (bytes: number, name: string) => ({ blob: { size: bytes, type: 'application/octet-stream' } as Blob, name });
let n = 0;
const keys = () => `touch:test-${++n}-${'x'.repeat(12)}`;

function controller(deps: Partial<ConstructorParameters<typeof CaptureController>[0]> & { api: CaptureApi }) {
  return new CaptureController({ kv: memoryKv(), files: memoryFiles(), newKey: keys, createTimeoutMs: 20, ...deps });
}

describe('the draft on the device', () => {
  it('survives a reload: the fields, the key and the queued files (bytes kept here come back; the rest must be chosen again)', async () => {
    const kv = memoryKv(), files = memoryFiles();
    const { api } = fakeApi();
    const a = controller({ kv, files, api });
    a.edit({ projectId: 'aos', title: 'Crash on save', description: 'Tapped Save twice.', buildLabel: 'B104' });
    expect(await a.addFiles([png(8)])).toEqual([]);
    const key = a.snapshot.key, fileKey = a.snapshot.files[0]!.key;
    expect(a.snapshot.files[0]).toMatchObject({ kept: true, state: 'queued' });

    const b = controller({ kv, files, api });
    expect(b.snapshot.key).toBe(key);
    expect(b.snapshot.fields).toMatchObject({ projectId: 'aos', title: 'Crash on save', description: 'Tapped Save twice.', buildLabel: 'B104' });
    await b.restore();
    expect(b.blob(fileKey)?.size).toBe(8);
    expect(b.snapshot.files[0]!.state).toBe('queued');

    // a browser that keeps no bytes (a private window): the file is in this page only, and after a reload it is to be chosen again
    const kv2 = memoryKv(), none = memoryFiles({ refuse: true });
    const c = controller({ kv: kv2, files: none, api });
    c.edit({ projectId: 'aos', title: 'x' });
    expect((await c.addFiles([png(5)]))[0]).toMatch(/in this page only/);
    const d = controller({ kv: kv2, files: none, api });
    await d.restore();
    expect(d.snapshot.files[0]).toMatchObject({ state: 'reselect', kept: false });
    expect(d.snapshot.files[0]!.error).toMatch(/Choose it again/);
  });

  it('holds files within its limits and says what it refused', async () => {
    const { api } = fakeApi();
    const files = memoryFiles();
    const c = controller({ files, api });
    expect((await c.addFiles([sized(TOUCH_LIMITS.fileBytes + 1, 'huge.mov')]))[0]).toMatch(/larger than 25 MB/);
    // bytes are kept on the device up to 50 MB in all; past that a file stays in memory only and is said to be
    const notes = await c.addFiles([sized(20 * MB, 'a.mov'), sized(20 * MB, 'b.mov'), sized(20 * MB, 'c.mov')]);
    expect(c.snapshot.files.map((f) => f.kept)).toEqual([true, true, false]);
    expect(notes).toEqual([expect.stringMatching(/"c.mov" is kept in this page only/)]);
    await c.addFiles(Array.from({ length: 10 }, (_, i) => sized(10, `f${i}.txt`)));
    expect(c.snapshot.files).toHaveLength(TOUCH_LIMITS.files);
  });
});

describe('saving with retries', () => {
  it('a timeout leaves the outcome unknown; the retry sends the same key and payload, and the fields stay locked until then', async () => {
    const { api, creates } = fakeApi({ create: ['hang'] });
    const c = controller({ api });
    c.edit({ projectId: 'aos', title: 'Crash on save', type: 'bug' });
    await c.submit();
    expect(c.snapshot.phase).toBe('failed');
    expect(c.snapshot.sent).toBeDefined();
    expect(c.snapshot.created).toBeUndefined();
    expect(captureStatus(c.snapshot)).toMatchObject({ title: 'Failed' });
    expect(captureStatus(c.snapshot).text).toMatch(/same request/);
    c.edit({ title: 'Edited meanwhile' });
    expect(c.snapshot.fields.title).toBe('Crash on save');
    await c.submit();
    expect(creates).toHaveLength(2);
    expect(creates[1]).toEqual(creates[0]);
    expect(creates[0]!.idempotencyKey).toBe(c.snapshot.key);
    expect(c.snapshot).toMatchObject({ phase: 'saved', created: { key: 'AOS-142' } });
    expect(c.snapshot.sent).toBeUndefined();
  });

  it('a page closed while sending comes back as failed with the same request to retry', async () => {
    const kv = memoryKv();
    const first = fakeApi({ create: ['hang'] });
    const a = controller({ kv, api: first.api, createTimeoutMs: 2000 });
    a.edit({ projectId: 'aos', title: 'Sent, then closed' });
    void a.submit();
    await Promise.resolve();
    expect(a.snapshot.phase).toBe('pending');
    const second = fakeApi();
    const b = controller({ kv, api: second.api });
    expect(b.snapshot.phase).toBe('failed');
    expect(b.snapshot.error).toMatch(/page closed/);
    await b.submit();
    expect(second.creates[0]).toEqual(first.creates[0]);
    expect(b.snapshot.phase).toBe('saved');
  });

  it('a refusal that changed nothing unlocks the fields; the next try sends them as they are now with the same key', async () => {
    const { api, creates } = fakeApi({ create: [new ApiError('A title is required.', 400, 'BAD_REQUEST')] });
    const c = controller({ api });
    c.edit({ projectId: 'aos', title: 'First' });
    await c.submit();
    expect(c.snapshot).toMatchObject({ phase: 'failed', error: 'A title is required.' });
    expect(c.snapshot.sent).toBeUndefined();
    c.edit({ title: 'Second' });
    await c.submit();
    expect(creates.map((x) => x.title)).toEqual(['First', 'Second']);
    expect(creates[1]!.idempotencyKey).toBe(creates[0]!.idempotencyKey);
  });

  it('an answer that arrives after the wait is taken as the PC\'s: the issue is filed and nothing is sent twice', async () => {
    let answer!: (v: unknown) => void;
    const late = new Promise((r) => { answer = r; });
    const creates: IssueCreateInput[] = [];
    const api: CaptureApi = { create: (i) => { creates.push(i); return late as never; }, upload: () => ({ done: Promise.reject(new Error('no')), abort: () => undefined }) };
    const c = controller({ api });
    c.edit({ projectId: 'aos', title: 'Slow PC' });
    await c.submit();
    expect(c.snapshot.phase).toBe('failed');
    answer({ detail: detail('AOS-9'), replayed: false });
    await new Promise((r) => setTimeout(r, 0));
    expect(c.snapshot).toMatchObject({ phase: 'saved', created: { key: 'AOS-9' } });
    expect(creates).toHaveLength(1);
  });
});

describe('a partly saved capture', () => {
  it('says the issue is filed but a file is not, offers a retry of that file with its own key, and is saved only when all are', async () => {
    const { api, uploads } = fakeApi({ upload: ['ok', new ApiError('The upload didn\'t reach Lattice Aspect. Try again.', 0)] });
    const c = controller({ api });
    c.edit({ projectId: 'aos', title: 'Two screenshots' });
    await c.addFiles([png(3), png(4)]);
    await c.submit();
    expect(c.snapshot.phase).toBe('partial');
    expect(c.snapshot.created?.key).toBe('AOS-142');
    expect(c.snapshot.files.map((f) => f.state)).toEqual(['saved', 'failed']);
    const s = captureStatus(c.snapshot);
    expect(s.title).toBe('Partly saved');
    expect(s.text).toMatch(/AOS-142, but 1 of 2 files did not upload/);
    expect(s.tone).not.toBe('ok');

    const html = renderToStaticMarkup(createElement(CaptureView, { capture: c, draft: c.snapshot, reachable: true, onOpen: () => undefined, notes: [], setNotes: () => undefined, more: false, setMore: () => undefined }));
    expect(html).toContain('Partly saved');
    expect(html).toContain('Retry files');
    expect(html).toContain('Upload failed');
    expect(html).not.toMatch(/<strong>Saved\.<\/strong>/);

    const failedKey = c.snapshot.files[1]!.key;
    await c.retryFile(failedKey);
    expect(uploads.map((u) => u.key)).toEqual([c.snapshot.files[0]!.key, failedKey, failedKey]);
    expect(c.snapshot.phase).toBe('saved');
    expect(captureStatus(c.snapshot).text).toBe('Saved on the PC as AOS-142 with 2 files.');
  });

  it('after a reload, a file whose bytes are gone is to be chosen again; the same file keeps its key, another gets a new one', async () => {
    const kv = memoryKv(), files = memoryFiles({ refuse: true });
    const first = fakeApi({ upload: [new ApiError('The upload didn\'t reach Lattice Aspect. Try again.', 0)] });
    const a = controller({ kv, files, api: first.api });
    a.edit({ projectId: 'aos', title: 'Lost on reload' });
    await a.addFiles([png(6)]);
    await a.submit();
    expect(a.snapshot.phase).toBe('partial');
    const fileKey = a.snapshot.files[0]!.key;

    const second = fakeApi();
    const b = controller({ kv, files, api: second.api });
    await b.restore();
    expect(b.snapshot.files[0]!.state).toBe('reselect');
    expect(captureStatus(b.snapshot).text).toMatch(/must be chosen again/);
    await b.reselect(fileKey, png(6));
    expect(b.snapshot.files[0]!.key).toBe(fileKey);
    await b.submit();
    expect(second.creates).toHaveLength(0);
    expect(second.uploads[0]!.key).toBe(fileKey);
    expect(b.snapshot.phase).toBe('saved');

    const c = controller({ kv: memoryKv(), files, api: fakeApi({ upload: [new Error('x')] }).api });
    c.edit({ projectId: 'aos', title: 'Other file' });
    await c.addFiles([png(6)]);
    await c.submit();
    const old = c.snapshot.files[0]!.key;
    await c.reselect(old, png(9));
    expect(c.snapshot.files[0]!.key).not.toBe(old);
  });
});

describe('revocation and logout', () => {
  it('clear the draft, the queued bytes, the preferences and the cached lists, and nothing is written after', async () => {
    const kv = memoryKv(), files = memoryFiles();
    const { api } = fakeApi({ create: ['hang'] });
    const c = controller({ kv, files, api });
    const cache = new TouchCache(kv);
    c.edit({ projectId: 'aos', title: 'Private' });
    await c.addFiles([png(3)]);
    await c.submit();
    cache.put('list', 'open', { items: [{ title: 'Private issue' }] });
    cache.put('detail', 'aos/iss_1', { issue: { title: 'Private issue' } });
    expect(kv.keys().filter((k) => k.startsWith(TOUCH_STORAGE_PREFIX)).length).toBeGreaterThanOrEqual(4);
    expect(files.map.size).toBe(1);

    cache.clear();
    await c.clearPrivate();
    expect(kv.keys()).toEqual([]);
    expect(files.map.size).toBe(0);
    expect(files.cleared).toBe(1);
    expect(c.snapshot.fields.title).toBe('');
    c.edit({ title: 'after' });
    cache.put('list', 'open', { items: [] });
    await c.addFiles([png(2)]);
    expect(kv.keys()).toEqual([]);
  });

  it('a REMOTE_UNPAIRED answer while saving clears the device and leaves for the pairing page', async () => {
    const kv = memoryKv(), files = memoryFiles();
    let left = 0;
    const unpaired = new ApiError('This device is not paired with Lattice Aspect. Open the page to pair it.', 401, 'REMOTE_UNPAIRED');
    const session = new TouchSession({ kv, files, api: fakeApi({ create: [unpaired] }).api, leave: () => { left++; } });
    session.capture.edit({ projectId: 'aos', title: 'Filed as the device was revoked' });
    await session.capture.addFiles([png(3)]);
    session.cache.put('projects', 'all', [{ name: 'Lattice Aspect' }]);
    await session.capture.submit();
    await new Promise((r) => setTimeout(r, 0));
    expect(left).toBe(1);
    expect(kv.keys()).toEqual([]);
    expect(files.map.size).toBe(0);
    // any other read that learns it (a list, the health check) does the same, once
    session.note(unpaired);
    await new Promise((r) => setTimeout(r, 0));
    expect(left).toBe(1);
  });

  it('the pairing page forgets the same storage when the door answers the device as unpaired', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const script = fs.readFileSync(path.resolve(__dirname, '../../../public/remote-pair.js'), 'utf8');
    const { TOUCH_DB } = await import('../capture');
    expect(script).toContain(`indexOf('${TOUCH_STORAGE_PREFIX}') === 0`);
    expect(script).toContain(`deleteDatabase('${TOUCH_DB}')`);
    expect(script).toMatch(/res\.status === 401\) \{\s*forgetTouchData\(\);/);
  });
});
