import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { testApp, tmpDir } from './helpers.js';
import { fingerprint, questionRecord, studioRecord } from './components-fixture.js';
import { ManagedComponents } from '../agents/managed/components.js';
import { HistoryCapacity } from '../orchestration/history-capacity.js';
import { OrchestrationStore } from '../orchestration/store.js';
import { COMPONENT_EVIDENCE_MAX, COMPONENT_FILE_MAX } from '../../shared/components.js';
import type { PendingRequest } from '../../shared/unified.js';

// Interactive components on disk (2026-11-25, docs/COMPONENTS.md; server/agents/managed/components.ts): one file per
// component in data/managed-components/<session>/, read defensively, never in managed-history/. Temporary folders only.
const S = 'b'.repeat(32), OTHER = 'c'.repeat(32);
const fileOf = (store: ManagedComponents, sessionId: string, id: string) => path.join(store.root, sessionId, `${id}.json`);
const everyFile = (dir: string): string[] => (fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? everyFile(path.join(dir, e.name)) : [path.join(dir, e.name)])) : []);
const prints = (dir: string) => Object.fromEntries(everyFile(dir).map((f) => [f, fingerprint(f)]));

describe('component records on disk', () => {
  it('a record is one file in managed-components/<session>/, read back whole by a later start', () => {
    const dir = tmpDir(), store = new ManagedComponents(dir), r = questionRecord(S);
    store.save(r);
    expect(everyFile(path.join(dir, 'managed-components'))).toEqual([fileOf(store, S, r.id)]);
    const later = new ManagedComponents(dir);
    expect(later.list(S)).toEqual([{ drawable: true, record: r }]);
    expect(later.get(S, r.id)?.record.text).toBe(r.text);
    expect(later.list(OTHER)).toEqual([]);
    // a revision is written over the same file, whole
    store.save({ ...r, rev: 2, state: 'withdrawn', updatedAt: new Date().toISOString() });
    expect(new ManagedComponents(dir).get(S, r.id)?.record).toMatchObject({ rev: 2, state: 'withdrawn' });
    expect(store.revision(S)).toBe('1:2');
  });

  it('paths come only from ids of their form; a record that is not whole, or too large for a file, is not written', () => {
    const dir = tmpDir(), store = new ManagedComponents(dir), r = questionRecord(S);
    expect(() => store.list('..\\..\\x')).toThrow(/Invalid managed session/);
    expect(() => store.save({ ...r, id: '../escape' })).toThrow();
    expect(() => store.save({ ...r, sessionId: 'not-a-session' })).toThrow(/Invalid managed session/);
    expect(() => store.save({ ...r, state: 'done' as never })).toThrow(/not a whole record/);
    expect(() => store.save({ ...r, body: { question: 'x' } })).toThrow(/not a whole record/);
    expect(() => store.save({ ...r, v: 2 })).toThrow(/not a whole record/);
    expect(() => store.save({ ...r, interactions: Array.from({ length: 8 }, (_, i) => ({ id: `press-000${i}`, kind: 'reply' as const, reply: 'answer', by: 'person' as const, at: r.createdAt, value: { choices: [0] }, text: 'y'.repeat(9000), status: 'recorded' as const, actionKey: 'k' })) })).toThrow(new RegExp(`${COMPONENT_FILE_MAX} bytes`));
    // a reply its type does not read is not written either (review L8)
    expect(() => store.save({ ...r, state: 'answered', interactions: [{ id: 'press-0001', kind: 'reply', reply: 'answer', by: 'person', at: r.createdAt, value: { choices: 'all' }, text: 'y', status: 'recorded', actionKey: 'k' }] })).toThrow(/not a whole record/);
    expect(everyFile(dir)).toEqual([]);
  });

  it('a write that fails leaves nothing held: the record is the file or nothing', () => {
    const dir = tmpDir(), store = new ManagedComponents(dir, () => { throw new Error('disk full'); });
    expect(() => store.save(questionRecord(S))).toThrow('disk full');
    expect(store.list(S)).toEqual([]);
  });

  it('(10) a missing, corrupt, oversized, mismatched or invalid file is skipped and counted, never thrown, rewritten or deleted', () => {
    const dir = tmpDir(), store = new ManagedComponents(dir), good = questionRecord(S);
    store.save(good);
    const folder = path.join(store.root, S), put = (name: string, text: string) => { fs.writeFileSync(path.join(folder, name), text); return name; };
    const bad = [
      put(`${randomUUID()}.json`, '{ not json'),
      put(`${randomUUID()}.json`, JSON.stringify({ ...questionRecord(S), text: 'x'.repeat(COMPONENT_FILE_MAX) })),
      put(`${randomUUID()}.json`, JSON.stringify(questionRecord(S))), // its id is another one
      put(`${randomUUID()}.json`, JSON.stringify(questionRecord(OTHER))), // another conversation's
      put(`${randomUUID()}.json`, '[]'),
    ];
    const invalid = questionRecord(S); put(`${invalid.id}.json`, JSON.stringify({ ...invalid, body: { question: 'no options' } }));
    const extra = questionRecord(S); put(`${extra.id}.json`, JSON.stringify({ ...extra, sources: { question: 'lattice' }, smuggled: true }));
    const noText = questionRecord(S); put(`${noText.id}.json`, JSON.stringify({ ...noText, text: 7 }));
    // not component files at all: a temporary file of an interrupted write, a backup, another name
    put(`${good.id}.json.tmp-123-abcdef12`, 'partial'); put(`${good.id}.json.bak`, 'old'); put('notes.txt', 'x');
    fs.mkdirSync(path.join(folder, `${randomUUID()}.json`)); // a folder with a component's name
    const before = prints(folder);
    const later = new ManagedComponents(dir);
    expect(later.list(S).map((c) => c.record.id)).toEqual([good.id]);
    expect(later.skipped(S)).toBe(bad.length + 4);
    expect(later.get(S, invalid.id)).toBeUndefined();
    expect(prints(folder)).toEqual(before);
    // one of them is never written over, and the good one still can be
    expect(() => later.save({ ...invalid, sources: { ...invalid.sources } })).toThrow(/could not be read/);
    later.save({ ...good, rev: 2 });
    expect(fingerprint(path.join(folder, `${invalid.id}.json`))).toBe(before[path.join(folder, `${invalid.id}.json`)]);
    // a conversation with no folder, or a file where its folder should be, has none
    fs.mkdirSync(path.join(dir, 'managed-components'), { recursive: true }); fs.writeFileSync(path.join(dir, 'managed-components', OTHER), 'not a folder');
    expect(later.list(OTHER)).toEqual([]);
    expect(later.list('d'.repeat(32))).toEqual([]);
  });

  it('(5) an unknown type, a newer version or a newer schema is listed as its text (drawable false), and its file is never rewritten', () => {
    const dir = tmpDir(), store = new ManagedComponents(dir), folder = path.join(store.root, S);
    fs.mkdirSync(folder, { recursive: true });
    const poll = { ...questionRecord(S), type: 'poll', body: { anything: true }, text: 'A poll from a newer build.' };
    const newerV = { ...questionRecord(S), v: 2, body: { question: 'v2', choices: ['a'] }, text: 'A v2 question.' };
    const newerSchema = { ...questionRecord(S), schema: 2, newField: { x: 1 }, text: 'A record of schema 2.', origin: { kind: 'robot' } };
    for (const r of [poll, newerV, newerSchema]) fs.writeFileSync(path.join(folder, `${r.id}.json`), JSON.stringify(r, null, 1));
    const before = prints(folder);
    const listed = new ManagedComponents(dir).list(S);
    expect(listed.map((c) => [c.drawable, c.record.type, c.record.text])).toEqual(expect.arrayContaining([[false, 'poll', 'A poll from a newer build.'], [false, 'question', 'A v2 question.'], [false, 'question', 'A record of schema 2.']]));
    const schema2 = listed.find((c) => c.record.id === newerSchema.id)!;
    expect(schema2.record).toMatchObject({ schema: 2, v: 1, body: null, sources: {}, interactions: [], state: 'open' });
    expect(schema2.record.origin).toBeUndefined(); // its origin is not one this build reads, so none is claimed for it
    expect(listed.find((c) => c.record.id === poll.id)!.record.origin).toEqual(poll.origin);
    // refused, whatever is written beside it
    const again = new ManagedComponents(dir);
    expect(() => again.save({ ...questionRecord(S), id: poll.id })).toThrow(/show only as text/);
    again.save(questionRecord(S));
    expect(Object.fromEntries(Object.entries(prints(folder)).filter(([f]) => f in before))).toEqual(before);
    // one without a usable id, session, type, state, creation time or text is skipped
    const unusable = { ...questionRecord(S), schema: 2, state: 'pondering' };
    fs.writeFileSync(path.join(folder, `${unusable.id}.json`), JSON.stringify(unusable));
    expect(new ManagedComponents(dir).get(S, unusable.id)).toBeUndefined();
  });

  it('(review L8) a reply its type cannot read (a value its schema refuses, a reply it does not take) makes the record text only, its file untouched', () => {
    const dir = tmpDir(), store = new ManagedComponents(dir), folder = path.join(store.root, S);
    fs.mkdirSync(folder, { recursive: true });
    const reply = (id: string, value: unknown, name = 'answer') => ({ id, kind: 'reply', reply: name, by: 'person', at: new Date().toISOString(), value, text: 'x', status: 'sent', actionKey: `component:k:${id}` });
    const records = [{ ...questionRecord(S), state: 'answered', interactions: [reply('press-val1', { choices: 'all' })] }, { ...questionRecord(S), state: 'answered', interactions: [reply('press-val2', { choices: [0], extra: 1 })] }, { ...questionRecord(S), state: 'answered', interactions: [reply('press-name', { choices: [0] }, 'poke')] }];
    for (const r of records) fs.writeFileSync(path.join(folder, `${r.id}.json`), JSON.stringify(r));
    const before = prints(folder), listed = new ManagedComponents(dir).list(S);
    expect(listed).toHaveLength(3);
    expect(listed.map((c) => [c.drawable, c.record.text, c.record.interactions.length])).toEqual(expect.arrayContaining(records.map((r) => [false, r.text, 0])));
    expect(prints(folder)).toEqual(before);
  });

  it('removeSession takes the conversation\'s folder and nothing else', () => {
    const dir = tmpDir(), store = new ManagedComponents(dir), mine = questionRecord(S), theirs = questionRecord(OTHER);
    store.save(mine); store.save(theirs);
    store.removeSession(S);
    expect(fs.existsSync(path.join(store.root, S))).toBe(false);
    expect(store.list(S)).toEqual([]);
    expect(new ManagedComponents(dir).list(OTHER).map((c) => c.record.id)).toEqual([theirs.id]);
  });

  it('withdrawing a conversation that was never used removes its components folder, as its context folder is', () => {
    const h = testApp(); void h.ctx.rooms.stop();
    const managed = h.ctx.agents.managed!;
    const s = managed.create({ provider: 'claude', idempotencyKey: randomUUID(), config: { model: 'm', policy: 'review', trustRuntime: true } });
    managed.componentStore.save(questionRecord(s.id));
    const folder = path.join(h.config.dataDir, 'managed-components', s.id);
    expect(fs.existsSync(folder)).toBe(true);
    expect(managed.withdraw(s.id, new Set())).toBe(true);
    expect(fs.existsSync(folder)).toBe(false);
  });
});

describe('Phase 2 on disk: evidence beside the records, and records that hold only what their type takes', () => {
  const sha = (text: string) => createHash('sha256').update(text).digest('hex');

  it('a snapshot is one file in evidence/, written once with its size and SHA-256, read back only while both match', () => {
    const dir = tmpDir(), store = new ManagedComponents(dir), r = studioRecord(S), value = { runId: '3fa2c1d0', prompt: 'A lighthouse.', files: [{ index: 0, filename: 'a.png' }] };
    const kept = store.saveEvidence(S, r.id, 1, value, 32_000), file = path.join(store.root, S, 'evidence', `${r.id}.1.json`), text = JSON.stringify(value);
    expect(kept).toEqual({ bytes: Buffer.byteLength(text), sha256: sha(text) });
    expect(fs.readFileSync(file, 'utf8')).toBe(text);
    const entry = { id: 'e1', ...kept };
    expect(new ManagedComponents(dir).readEvidence(S, r.id, entry)).toEqual({ value });
    // a changed byte (same size), a longer file, a missing one, a folder in its place: not read, and left as they are
    fs.writeFileSync(file, text.replace('lighthouse', 'Lighthouse'));
    expect(store.readEvidence(S, r.id, entry)).toBeUndefined();
    fs.writeFileSync(file, `${text} `);
    expect(store.readEvidence(S, r.id, entry)).toBeUndefined();
    expect(fs.readFileSync(file, 'utf8')).toBe(`${text} `);
    expect(store.readEvidence(S, r.id, { ...entry, id: 'e2' })).toBeUndefined();
    fs.rmSync(file); fs.mkdirSync(file);
    expect(store.readEvidence(S, r.id, entry)).toBeUndefined();
  });

  it('caps: the type\'s cap, never past the 262,144-byte ceiling; two snapshots; paths only from ids of their form', () => {
    const dir = tmpDir(), store = new ManagedComponents(dir), r = studioRecord(S);
    expect(() => store.saveEvidence(S, r.id, 1, { t: 'x'.repeat(32_000) }, 32_000)).toThrow(/more than the 32000/);
    expect(() => store.saveEvidence(S, r.id, 1, { t: 'x'.repeat(COMPONENT_EVIDENCE_MAX) }, 10_000_000)).toThrow(new RegExp(`more than the ${COMPONENT_EVIDENCE_MAX}`));
    expect(() => store.saveEvidence(S, r.id, 3, {}, 32_000)).toThrow(/Invalid component evidence/);
    expect(() => store.saveEvidence(S, '../x', 1, {}, 32_000)).toThrow(/Invalid component evidence/);
    expect(() => store.saveEvidence('..', r.id, 1, {}, 32_000)).toThrow(/Invalid managed session/);
    expect(() => store.saveEvidence(S, r.id, 1, undefined, 32_000)).toThrow(/not JSON/);
    expect(everyFile(dir)).toEqual([]);
  });

  it('the loader never reads the evidence folder: the records list as before and nothing is counted skipped', () => {
    const dir = tmpDir(), store = new ManagedComponents(dir), q = questionRecord(S), r = studioRecord(S);
    store.save(q); store.save(r);
    store.saveEvidence(S, r.id, 1, { a: 1 }, 32_000); store.saveEvidence(S, r.id, 2, { a: 2 }, 32_000);
    fs.writeFileSync(path.join(store.root, S, 'evidence', `${randomUUID()}.json`), JSON.stringify(questionRecord(S)));
    const later = new ManagedComponents(dir);
    expect(later.list(S).map((c) => [c.drawable, c.record.id])).toEqual(expect.arrayContaining([[true, q.id], [true, r.id]]));
    expect(later.list(S)).toHaveLength(2);
    expect(later.skipped(S)).toBe(0);
  });

  it('removeSession takes the evidence with the conversation', () => {
    const dir = tmpDir(), store = new ManagedComponents(dir), r = studioRecord(S), theirs = studioRecord(OTHER);
    store.save(r); store.saveEvidence(S, r.id, 1, { a: 1 }, 32_000); store.saveEvidence(OTHER, theirs.id, 1, { b: 1 }, 32_000);
    store.removeSession(S);
    expect(fs.existsSync(path.join(store.root, S))).toBe(false);
    expect(everyFile(path.join(store.root, OTHER))).toEqual([path.join(store.root, OTHER, 'evidence', `${theirs.id}.1.json`)]);
  });

  it('a record holding what its type does not take is not written, and read only as its text', () => {
    const dir = tmpDir(), store = new ManagedComponents(dir), folder = path.join(store.root, S), q = questionRecord(S), r = studioRecord(S);
    const press = { id: 'press-0001', kind: 'action' as const, action: 'make-again', by: 'person' as const, at: r.createdAt, text: 'Make again pressed.', status: 'recorded' as const };
    const entry = (n: number, bytes = 100) => ({ id: `e${n}`, kind: 'studio-run', at: r.createdAt, bytes, sha256: 'a'.repeat(64) });
    const bad: Array<[string, unknown]> = [
      ['a question with a link', { ...q, refs: [{ kind: 'studio-run', id: '3fa2c1d0' }] }],
      ['a question with evidence', { ...q, evidence: [entry(1)] }],
      ['a press on a question', { ...q, interactions: [press] }],
      ['a press of an action the type lacks', { ...r, interactions: [{ ...press, action: 'delete' }] }],
      ['a link the type would not make', { ...r, refs: [{ kind: 'studio-run', id: 'ffffffff' }] }],
      ['evidence over the type\'s cap', { ...r, evidence: [entry(1, 32_001)] }],
      ['evidence out of order', { ...r, evidence: [entry(2)] }],
      ['nine replies on a question', { ...q, state: 'answered', interactions: Array.from({ length: 9 }, (_, i) => ({ id: `press-000${i}`, kind: 'reply', reply: 'answer', by: 'person', at: q.createdAt, value: { choices: [0] }, text: 'y', status: 'sent', actionKey: 'k' })) }],
    ];
    for (const [why, record] of bad) expect(() => store.save(record as never), why).toThrow(/not a whole record/);
    fs.mkdirSync(folder, { recursive: true });
    for (const [, record] of bad) { const rec = { ...(record as object), id: randomUUID() }; fs.writeFileSync(path.join(folder, `${rec.id}.json`), JSON.stringify(rec)); }
    const before = prints(folder), listed = new ManagedComponents(dir).list(S);
    expect(listed).toHaveLength(bad.length);
    expect(listed.every((c) => !c.drawable)).toBe(true);
    expect(prints(folder)).toEqual(before);
    // what it takes is written and read whole: a press, two snapshots, its link
    const whole = { ...r, interactions: [press], evidence: [entry(1), entry(2)] };
    store.save(whole);
    expect(new ManagedComponents(dir).get(S, r.id)).toEqual({ drawable: true, record: whole });
  });
});

describe('(9) rollback safety: the folder is where an older build neither reclaims nor chokes', () => {
  it('beside managed-history, the current census, payload reclamation and the request archive run and leave every component file as it was', async () => {
    const h = testApp(); void h.ctx.rooms.stop();
    const store = h.ctx.orchestration.store, managed = h.ctx.agents.managed!;
    const records = [questionRecord(S), questionRecord(S), questionRecord(OTHER)];
    for (const r of records) managed.componentStore.save(r);
    const root = path.join(h.config.dataDir, 'managed-components'), before = prints(root);
    expect(Object.keys(before)).toHaveLength(3);
    // the census an older build runs at start, over the current folder layout
    const census = new HistoryCapacity(store.managedHistory.dir);
    await expect(census.start()).resolves.toBeUndefined();
    // a full admission with its maintenance: abandoned-artifact cleanup and payload reclamation
    await store.prepareAdmission();
    expect(store.maintenanceWarning).toBeUndefined();
    // reclamation as if a day had passed (everything unreferenced is old enough to go), and the request archive
    await expect(store.managedHistory.reclaim([], { managed: store.managedHistory.project(store.state.managed) }, Date.now() + 3 * 86_400_000)).resolves.toMatchObject({ removed: expect.any(Number) });
    const request = { id: randomUUID(), sessionId: S, actionId: randomUUID(), nativeId: 'n', nativeTurnId: 't', itemId: 'i', generation: 'g', argsDigest: 'd', policyVersion: 1, binding: 'b'.repeat(64), expiresAt: new Date().toISOString(), kind: 'approval', title: 'x', detail: 'x', scope: 'x', questions: [], decisions: ['deny'], state: 'expired', createdAt: new Date().toISOString() } satisfies PendingRequest;
    expect(() => store.managedHistory.archiveRequests([request])).not.toThrow();
    // and a later start of the operational store over the same data folder is not fenced
    const later = new OrchestrationStore(h.config.dataDir);
    expect(later.readOnly).toBe(false);
    await expect(new HistoryCapacity(later.managedHistory.dir).start()).resolves.toBeUndefined();
    expect(prints(root)).toEqual(before);
  });

  it('(Phase 2) with evidence/ beside the records, the census, reclamation and a later start still run and leave every file as it was', async () => {
    const h = testApp(); void h.ctx.rooms.stop();
    const store = h.ctx.orchestration.store, managed = h.ctx.agents.managed!;
    const r = studioRecord(S), q = questionRecord(S);
    managed.componentStore.save(r); managed.componentStore.save(q);
    managed.componentStore.saveEvidence(S, r.id, 1, { runId: '3fa2c1d0' }, 32_000); managed.componentStore.saveEvidence(S, r.id, 2, { runId: '3fa2c1d0', changed: true }, 32_000);
    const root = path.join(h.config.dataDir, 'managed-components'), before = prints(root);
    expect(Object.keys(before)).toHaveLength(4);
    await expect(new HistoryCapacity(store.managedHistory.dir).start()).resolves.toBeUndefined();
    await store.prepareAdmission();
    expect(store.maintenanceWarning).toBeUndefined();
    await expect(store.managedHistory.reclaim([], { managed: store.managedHistory.project(store.state.managed) }, Date.now() + 3 * 86_400_000)).resolves.toMatchObject({ removed: expect.any(Number) });
    const later = new OrchestrationStore(h.config.dataDir);
    expect(later.readOnly).toBe(false);
    await expect(new HistoryCapacity(later.managedHistory.dir).start()).resolves.toBeUndefined();
    expect(prints(root)).toEqual(before);
  });

  it('why not inside managed-history/: the census an older build runs at every start refuses a folder it does not know', async () => {
    const dir = path.join(tmpDir(), 'managed-history');
    fs.mkdirSync(path.join(dir, 'payloads'), { recursive: true });
    await expect(new HistoryCapacity(dir).start()).resolves.toBeUndefined();
    const other = path.join(tmpDir(), 'managed-history');
    fs.mkdirSync(path.join(other, 'managed-components', S), { recursive: true });
    await expect(new HistoryCapacity(other).start()).rejects.toThrow(/Unexpected managed history entry/);
  });
});
