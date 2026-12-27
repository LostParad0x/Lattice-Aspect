import fs from 'node:fs';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { tmpDir } from './helpers.js';
import { emptyOrchestration, OrchestrationStore, writeDurable } from '../orchestration/store.js';
import type { ManagedAction, ManagedEvent } from '../../shared/unified.js';
afterEach(() => vi.restoreAllMocks());
const event = (seq: number, sessionId = 'one'): ManagedEvent => ({ seq, id: String(seq), sessionId, generation: 'fixture', kind: 'text', observedAt: 'fixture', text: `event ${seq}` });
const action = (id: string): ManagedAction => ({ id, key: id, digest: id, sessionId: 'one', kind: 'send', delivery: 'acknowledged', createdAt: 'fixture', updatedAt: 'fixture', text: `retained exact intent ${id}` });

describe('H4/M4/M5 corrective journal and immutable history durability', () => {
  it('incremental compaction yields and retains batches appended while preparing its replacement', async () => {
    const dir = tmpDir(), store = new OrchestrationStore(dir); store.save();
    for (let n = 1; n <= 3200; n += 100) store.appendManagedEvents(Array.from({ length: 100 }, (_, i) => event(n + i)));
    const compact = store.managedHistory.compactIncrementally(); expect(store.managedHistory.compactIncrementally()).toBe(compact);
    store.appendManagedEvents([event(3201, 'other')]); await compact;
    const restart = new OrchestrationStore(dir); expect(restart.readOnly).toBe(false); expect(restart.state.managed.nextSeq).toBe(3202); expect(restart.state.managed.events.at(-1)?.sessionId).toBe('other');
  });
  it('missing authority with a cached cursor fences writes instead of resetting history', () => {
    const dir = tmpDir(), store = new OrchestrationStore(dir); store.appendManagedEvents([event(1)]); store.save();
    fs.renameSync(store.managedHistory.eventsFile, `${store.managedHistory.eventsFile}.fixture-removed`);
    const restart = new OrchestrationStore(dir); expect(restart.readOnly).toBe(true); expect(restart.readOnlyReason).toMatch(/missing/i);
  });
  it.each(['gap', 'inflated-cursor'])('rejects a checksummed but noncontiguous %s', mode => {
    const dir = tmpDir(), store = new OrchestrationStore(dir); store.save(); store.appendManagedEvents([event(1)]);
    const payload = JSON.stringify({ events: [event(mode === 'gap' ? 3 : 2)], nextSeq: 4 });
    fs.appendFileSync(store.managedHistory.eventsFile, JSON.stringify({ version: 1, digest: createHash('sha256').update(payload).digest('hex'), payload }) + '\n');
    expect(new OrchestrationStore(dir).readOnly).toBe(true);
  });
  it('rollback retains shared immutable evidence identity inside a replaced mutable envelope', () => {
    const dir = tmpDir(), store = new OrchestrationStore(dir), a = action('nested');
    const before = { observedAt: 'fixture', root: 'fixture', files: [] }; a.evidence = { before }; store.mutate(s => s.managed.actions.push(a));
    vi.spyOn(store, 'save').mockImplementationOnce(() => { throw Error('injected shared writer failure'); });
    expect(() => store.mutate(s => { s.managed.actions[0]!.evidence = { before: { ...before, root: 'other' } }; })).toThrow('injected');
    expect(a.evidence?.before).toBe(before); expect(a.evidence?.before.root).toBe('fixture');
  });
  it('streaming batches append without rewriting the mutable state, and rebuild per-session cursors', () => {
    const dir = tmpDir(), writes: string[] = [], store = new OrchestrationStore(dir, (file, text) => { writes.push(file); writeDurable(file, text); });
    store.save(); const before = fs.readFileSync(store.file); writes.length = 0;
    store.appendManagedEvents([event(1, 'one'), event(2, 'two')]); store.appendManagedEvents([event(3, 'one')]);
    expect(writes).toEqual([]); expect(fs.readFileSync(store.file)).toEqual(before);
    const restart = new OrchestrationStore(dir); expect(restart.state.managed.events.map(e => e.seq)).toEqual([1, 2, 3]); expect(restart.state.managed.cursors).toMatchObject({ one: { last: 3 }, two: { last: 2 } }); expect(restart.state.managed.nextSeq).toBe(4);
  });
  it('large text and evidence never enter the mutable snapshot and exact payloads survive restart', () => {
    const dir = tmpDir(), store = new OrchestrationStore(dir), a = action('large'); a.text = 'multibyte 😀 '.repeat(1200); a.evidence = { before: { observedAt: 'fixture', root: 'fixture', files: Array.from({ length: 200 }, (_, i) => ({ path: `file-${i}`, hash: 'a'.repeat(64), status: ' M' })) } };
    store.mutate(s => s.managed.actions.push(a)); const text = fs.readFileSync(store.file, 'utf8');
    expect(text).not.toContain('multibyte'); expect(text).not.toContain('file-199'); expect(Buffer.byteLength(text)).toBeLessThan(2000);
    expect(new OrchestrationStore(dir).state.managed.actions[0]).toEqual(a);
  });
  it('partial tail is preserved and replay exposes only complete checksummed batches', () => {
    const dir = tmpDir(), store = new OrchestrationStore(dir); store.save(); store.appendManagedEvents([event(1)]);
    fs.appendFileSync(store.managedHistory.eventsFile, '{"version":1,"payload":"incomplete');
    const restart = new OrchestrationStore(dir); expect(restart.readOnly).toBe(false); expect(restart.state.managed.events.map(e => e.seq)).toEqual([1]); expect(restart.state.managed.nextSeq).toBe(2);
    expect(restart.recovery.join(' ')).toMatch(/incomplete event batch/i); expect(fs.readdirSync(restart.managedHistory.dir).some(f => f.includes('.partial-'))).toBe(true);
  });
  for (const failure of ['append', 'fsync'] as const) it(`${failure} failure publishes no batch and fences execution until recovery`, () => {
    const dir = tmpDir(), store = new OrchestrationStore(dir); store.save(); store.appendManagedEvents([event(1)]);
    const originalWrite = fs.writeSync.bind(fs);
    if (failure === 'append') vi.spyOn(fs, 'writeSync').mockImplementationOnce(((fd: number, data: Buffer, offset: number, _length: number, position: number) => { originalWrite(fd, data, offset, 20, position); throw Error('injected append failure'); }) as typeof fs.writeSync);
    else vi.spyOn(fs, 'fsyncSync').mockImplementationOnce(() => { throw Error('injected fsync failure'); });
    expect(() => store.appendManagedEvents([event(2)])).toThrow('injected'); expect(store.state.managed.events.map(e => e.seq)).toEqual([1]); expect(store.readOnly).toBe(true);
    vi.restoreAllMocks(); const restart = new OrchestrationStore(dir); expect(restart.state.managed.events.map(e => e.seq)).toEqual([1]);
  });
  it('failed snapshot rename rolls back live references and retains the prior readable snapshot', () => {
    const dir = tmpDir(), store = new OrchestrationStore(dir), a = action('stable'); store.mutate(s => s.managed.actions.push(a));
    vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw Object.assign(Error('injected rename failure'), { code: 'ENOSPC' }); });
    expect(() => store.mutate(s => { s.usage.codex = { observedAt: 'now', info: {} }; s.managed.actions = [{ ...a, delivery: 'unknown' }]; })).toThrow('injected');
    expect(store.state.managed.actions[0]).toBe(a); expect(a.delivery).toBe('acknowledged'); vi.restoreAllMocks(); expect(new OrchestrationStore(dir).state.managed.actions[0]?.delivery).toBe('acknowledged');
  });
  it.each(['temporary-write', 'final-replace'])('interrupted compaction at %s retains a replayable journal; successful compaction keeps cursor gaps honest', point => {
    const dir = tmpDir(); let fail = false;
    const store = new OrchestrationStore(dir, (file, text) => { if (fail && point === 'temporary-write' && path.basename(file).startsWith('events.jsonl.compacting-')) throw Error('injected compaction interruption'); writeDurable(file, text); }); store.save();
    const rename = fs.renameSync.bind(fs);
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => { if (fail && point === 'final-replace' && to === store.managedHistory.eventsFile) throw Error('injected compaction replacement interruption'); return rename(from, to); });
    for (let n = 1; n <= 3200; n += 100) store.appendManagedEvents(Array.from({ length: 100 }, (_, i) => event(n + i, (n + i) % 2 ? 'one' : 'two')));
    const before = fs.readFileSync(store.managedHistory.eventsFile); fail = true; expect(() => store.managedHistory.compact()).toThrow('injected'); expect(fs.readFileSync(store.managedHistory.eventsFile)).toEqual(before);
    fail = false; store.managedHistory.compact(); const restart = new OrchestrationStore(dir); expect(restart.state.managed.events).toHaveLength(3000); expect(restart.state.managed.nextSeq).toBe(3201); expect(restart.state.managed.cursors).toEqual({ one: { last: 3199, trimmedThrough: 199 }, two: { last: 3200, trimmedThrough: 200 } });
  });
  it('newer journal schema and corrupt immutable payloads fail closed without rewriting either source', () => {
    const dir = tmpDir(), store = new OrchestrationStore(dir); store.mutate(s => s.managed.actions.push(action('protected')));
    const projection = JSON.parse(fs.readFileSync(store.file, 'utf8')), blob = path.join(store.managedHistory.dir, 'payloads', `${projection.managed.actions[0].payloadRef}.json`);
    fs.writeFileSync(blob, '{"text":"tampered"}'); expect(new OrchestrationStore(dir).readOnlyReason).toMatch(/hash mismatch/); expect(fs.readFileSync(blob, 'utf8')).toContain('tampered');
    const other = tmpDir(), second = new OrchestrationStore(other); second.save(); fs.mkdirSync(second.managedHistory.dir, { recursive: true }); fs.writeFileSync(second.managedHistory.eventsFile, '{"version":99}\n');
    expect(new OrchestrationStore(other).readOnlyReason).toMatch(/unsupported schema/); expect(fs.readFileSync(second.managedHistory.eventsFile, 'utf8')).toBe('{"version":99}\n');
  });
  it('schema-3 migration on a copy keeps the original backup and never replays transmitting commands', () => {
    const dir = tmpDir(), state = emptyOrchestration(); state.schemaVersion = 3; state.managed.actions.push({ ...action(randomUUID()), delivery: 'transmitting' }); state.managed.events = [event(1)]; state.managed.nextSeq = 2;
    const file = path.join(dir, 'orchestration', 'state.json'), original = JSON.stringify(state); writeDurable(file, original);
    const store = new OrchestrationStore(dir); store.save(); expect(fs.readFileSync(`${file}.v3.bak`, 'utf8')).toBe(original); expect(store.state.managed.actions[0]?.delivery).toBe('transmitting'); expect(store.state.managed.events).toHaveLength(1);
    expect(new OrchestrationStore(dir).state.managed.events).toHaveLength(1);
  });
  it('settled actions leave the hot set without losing exact idempotency records or unresolved requests', () => {
    const dir = tmpDir(), store = new OrchestrationStore(dir), actions = Array.from({ length: 210 }, (_, i) => action(`command-${i}`));
    actions[0]!.delivery = 'unknown'; store.mutate(s => { s.managed.actions = actions; }); store.archiveManaged();
    expect(store.state.managed.actions).toHaveLength(202); expect(store.state.managed.actions[0]?.id).toBe('command-0');
    expect(store.managedHistory.action('command-1')).toEqual(actions[1]); expect(store.managedHistory.actionById('command-1')).toEqual(actions[1]);
    expect(store.managedHistory.action('command-0')).toBeUndefined();
  });
  it('bad complete checksums never masquerade as a harmless partial tail', () => {
    const dir = tmpDir(), store = new OrchestrationStore(dir); store.save(); store.appendManagedEvents([event(1)]);
    const payload = JSON.stringify({ events: [event(2)], nextSeq: 3 }); fs.appendFileSync(store.managedHistory.eventsFile, JSON.stringify({ version: 1, digest: createHash('sha256').update('other').digest('hex'), payload }) + '\n');
    expect(new OrchestrationStore(dir).readOnlyReason).toMatch(/checksum mismatch/);
  });
});
