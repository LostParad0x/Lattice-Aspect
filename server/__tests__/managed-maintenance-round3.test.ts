import { vi } from 'vitest';
vi.hoisted(() => { process.kill = (() => { throw Error('Host termination forbidden'); }) as typeof process.kill; globalThis.fetch = (() => { throw Error('Network forbidden'); }) as typeof fetch; });
vi.mock('node:child_process', async original => { const actual = await original<object>(), forbidden = () => { throw Error('Processes forbidden in storage tests'); }; const guarded = { ...actual, spawn: forbidden, spawnSync: forbidden, exec: forbidden, execSync: forbidden, execFile: forbidden, execFileSync: forbidden, fork: forbidden }; return { ...guarded, default: guarded }; });
vi.mock('../agents/managed/windows-process.js', () => ({ inspectWindowsProcess: () => { throw Error('Process inspection forbidden'); } }));
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { OrchestrationStore } from '../orchestration/store.js';
import { ManagedSessions } from '../agents/managed/service.js';
import { encodedEventBytes } from '../orchestration/event-frames.js';
import type { ManagedEvent, PendingRequest } from '../../shared/unified.js';

const stores: OrchestrationStore[] = [];
const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), 'aos-round3-storage-'));
function storeAt(dir = scratch()) { const store = new OrchestrationStore(dir); stores.push(store); return store; }
const event = (seq: number, text = 'fixture'): ManagedEvent => ({ id: `g:${seq}`, seq, sessionId: 's', actionId: 'a', generation: 'g', kind: 'text', observedAt: 'fixture', text });
const request = (i: number): PendingRequest => ({ id: `request-${i}`, sessionId: 's', actionId: 'a', nativeId: `native-${i}`, nativeTurnId: 't', itemId: `item-${i}`, generation: 'g', argsDigest: 'digest', policyVersion: 1, binding: 'binding', expiresAt: 'fixture', kind: 'approval', title: 'Synthetic', detail: 'Retained history', scope: 'fixture', questions: [], decisions: ['deny'], state: 'unknown', createdAt: 'fixture' });
afterEach(async () => { vi.restoreAllMocks(); for (const store of stores.splice(0)) await store.managedHistory.stopMaintenance(); });

describe('round 3 maintenance publication and durable sequence', () => {
  it('live pressure preparation yields and never invokes the synchronous rewrite barrier', async () => {
    const store = storeAt(), h = store.managedHistory, compact = vi.spyOn(h, 'compact'); let seq = 1, ticks = 0, waits = 0;
    const pulse = setInterval(() => { ticks++; }, 1);
    try {
      for (let batch = 0; batch < 8; batch++) {
        const events = Array.from({ length: 100 }, (_, i) => event(seq + i, '漢字/fixture/'.repeat(15_000)));
        const prepared = h.prepareAppend(events, seq + 100); if (prepared) { waits++; const before = ticks; await prepared; expect(ticks).toBeGreaterThan(before); }
        store.appendManagedEvents(events); seq += 100;
      }
      expect(waits).toBeGreaterThan(0); expect(compact).not.toHaveBeenCalled(); store.save(); await h.stopMaintenance();
      const reopened = storeAt(path.dirname(store.dir)); expect(reopened.readOnly).toBe(false); expect(reopened.state.managed.nextSeq).toBe(seq); expect(reopened.state.managed.events.at(-1)?.seq).toBe(seq - 1);
    } finally { clearInterval(pulse); }
  }, 60_000);
  it.each(['raw', 'sanitized', 'multilingual-paths'] as const)('%s: pressure supersedes a compaction held in its tail, preserving every acknowledged sequence across three boots', async shape => {
    let template: ManagedEvent | undefined;
    if (shape !== 'raw') {
      const shaped = storeAt(), service = new ManagedSessions({ operations: shaped, config: { dataDir: path.dirname(shaped.dir) } } as any) as any;
      service.event({ id: 's' }, { id: 'a', generation: 'g' }, shape === 'sanitized' ? { kind: 'tool', text: '\ud800'.repeat(8000), detail: { out: '\\'.repeat(8000) } } : { kind: 'tool', text: 'C:\\合成\\项目\\构件.tsx\n'.repeat(600), detail: { a: '資料設定'.repeat(2000), b: 'D:\\路径\\模型.tsx'.repeat(800) } }); service.flush(); clearTimeout(service.flushTimer);
      template = shaped.state.managed.events[0]!; expect(encodedEventBytes(template)).toBeGreaterThan(40_000);
    }
    const dir = scratch(), store = storeAt(dir), h = store.managedHistory as any; store.save(); await h.capacity.start();
    let seq = 1;
    const add = (n: number, text?: string) => { store.appendManagedEvents(Array.from({ length: n }, (_, i) => template ? { ...template, seq: seq + i, id: `g:${seq + i}` } : event(seq + i, text))); seq += n; };
    for (let batches = 0; !h.compacting && batches < 40; batches++) add(100, 'x'.repeat(200_000));
    const generation = h.compacting; expect(generation).toBeTruthy();
    const tailStartBytes = h.bytes; add(100, 'small tail');
    if (shape !== 'raw') { const batchBytes = h.bytes - tailStartBytes; for (let batches = 0; h.bytes + batchBytes * 1.06 < 102_000_000 && batches < 20; batches++) add(100); }
    add(shape === 'raw' ? 100 : 5, 'small tail');
    const remaining = shape === 'raw' ? 100 : 5;
    for (let ticks = 0; generation.tail.length !== remaining && h.compacting === generation && ticks < 1000; ticks++) await new Promise<void>(resolve => setImmediate(resolve));
    // The assertion proves the test reached the tail await, not an unrelated earlier gate.
    expect(h.compacting).toBe(generation); expect(generation.tail).toHaveLength(remaining);
    const before = h.bytes; add(100, 'y'.repeat(230_000));
    expect(generation.cancelled).toBe(true); expect(h.bytes).toBeLessThan(before);
    const authoritative = fs.readFileSync(h.eventsFile), nextSeq = store.state.managed.nextSeq, cursors = structuredClone(h.cursors);
    await generation.promise;
    expect(fs.readFileSync(h.eventsFile).equals(authoritative)).toBe(true); expect(h.cursors).toEqual(cursors); expect(h.nextSeq).toBe(nextSeq);
    add(1, 'after'); store.save();
    for (let boot = 0; boot < 3; boot++) { const restarted = storeAt(dir); expect(restarted.readOnly, restarted.readOnlyReason).toBe(false); expect(restarted.state.managed.nextSeq).toBe(nextSeq + 1); expect(restarted.state.managed.events.at(-1)?.seq).toBe(nextSeq); expect(restarted.state.managed.cursors).toEqual(h.cursors); }
  }, 60_000);
  it.each(['rename', 'fsync'] as const)('%s failure cannot publish partial replacement or move saved cursors', async fault => {
    const store = storeAt(); store.appendManagedEvents([event(1), event(2)]); store.save(); const h = store.managedHistory;
    const original = fs.readFileSync(h.eventsFile), cursors = structuredClone(h.cursors);
    const work = h.compactIncrementally();
    if (fault === 'rename') vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw Error('Injected rename fault'); });
    else vi.spyOn(fs, 'fsyncSync').mockImplementationOnce(() => { throw Error('Injected fsync fault'); });
    await expect(work).rejects.toThrow(/Injected/); vi.restoreAllMocks();
    expect(fs.readFileSync(h.eventsFile).equals(original)).toBe(true); expect(h.cursors).toEqual(cursors); expect(fs.readdirSync(h.dir).some(f => f.includes('.compacting-'))).toBe(false);
    expect(storeAt(path.dirname(store.dir)).readOnly).toBe(false);
  });
  it('overlapping maintenance coalesces; shutdown joins the cancelled generation and preserves the authoritative journal', async () => {
    const store = storeAt(); store.appendManagedEvents(Array.from({ length: 60 }, (_, i) => event(i + 1))); const h = store.managedHistory;
    const original = fs.readFileSync(h.eventsFile), first = h.compactIncrementally(); expect(h.compactIncrementally()).toBe(first);
    await h.stopMaintenance(); await first; expect(fs.readFileSync(h.eventsFile).equals(original)).toBe(true); expect(fs.readdirSync(h.dir).some(f => f.includes('.compacting-'))).toBe(false);
  });
});

describe('optional maintenance versus authority and capacity', () => {
  it('backup recovery with a preserved unreadable snapshot admits work, pins orphans and backs off repeated reclamation', async () => {
    const dir = scratch(), original = storeAt(dir); original.save(); original.save();
    const blob = original.managedHistory.blob({ synthetic: 'must remain while reference roots are uncertain' }), file = path.join(original.managedHistory.dir, 'payloads', `${blob}.json`); fs.utimesSync(file, 1, 1);
    fs.writeFileSync(original.file, '{broken'); const store = storeAt(dir); expect(store.readOnly).toBe(false);
    const reclaim = vi.spyOn(store.managedHistory, 'reclaim'); await expect(store.prepareAdmission()).resolves.toBeUndefined();
    expect(store.maintenanceWarning).toMatch(/complete reference set/); expect(fs.existsSync(file)).toBe(true); expect(reclaim).toHaveBeenCalledTimes(1);
    await store.prepareAdmission(); await store.prepareAdmission(); expect(reclaim).toHaveBeenCalledTimes(1); expect(store.readOnly).toBe(false);
    const forensic = fs.readdirSync(store.dir).find(name => name.includes('unreadable'))!;
    expect([...store.managedHistory.capacity.entries()].some(([f]) => f === path.join(store.dir, forensic))).toBe(true);
  });
  it.each(['torn temporary', 'hard-linked temporary', 'reference junction'] as const)('%s cannot turn optional cleanup into a global admission fence', async kind => {
    const store = storeAt(); store.save(); const dir = path.join(store.managedHistory.dir, 'actions'); fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${'a'.repeat(64)}.json.tmp-123-abcd1234`);
    if (kind === 'reference junction') { const target = path.join(path.dirname(store.dir), 'synthetic-link-target'); fs.mkdirSync(target); fs.symlinkSync(target, path.join(store.dir, 'untrusted-reference'), 'junction'); }
    else { fs.writeFileSync(file, '{torn'); if (kind === 'hard-linked temporary') { fs.linkSync(file, file + '.fixture-hardlink'); fs.utimesSync(file, 1, 1); } }
    await expect(store.prepareAdmission()).resolves.toBeUndefined(); expect(store.maintenanceWarning).toMatch(/skipped/); expect(store.readOnly).toBe(false);
    if (kind !== 'reference junction') expect(fs.readFileSync(file, 'utf8')).toBe('{torn');
  });
  it('an unknown census entry refuses unconfirmed capacity without corrupting authority', async () => {
    const dir = scratch(); fs.mkdirSync(path.join(dir, 'orchestration/managed-history/unexpected'), { recursive: true });
    // Existing history without snapshots is independently damaged; create the authoritative snapshot first.
    const fresh = storeAt(); fresh.save(); fs.copyFileSync(fresh.file, path.join(dir, 'orchestration/state.json'));
    const store = storeAt(dir); await expect(store.prepareAdmission()).rejects.toMatchObject({ code: 'UNAVAILABLE', message: expect.stringContaining('capacity cannot be established') }); expect(store.readOnly).toBe(false);
  });
  it('current authoritative corruption without a valid backup still fences execution', async () => {
    const dir = scratch(), first = storeAt(dir); first.save(); fs.writeFileSync(first.file, '{broken'); const next = storeAt(dir); expect(next.readOnly).toBe(true); await expect(next.prepareAdmission()).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  });
});

describe('bounded request archive pages', () => {
  it('200 requests at 59,806 counted files fit the admitted turn and remain exact after restart', async () => {
    const dir = scratch(), store = storeAt(dir), h = store.managedHistory; store.save(); await h.capacity.start();
    for (let i = h.capacity.snapshot().files; i < 59_806; i++) h.capacity.record(path.join(h.dir, `census-fixture-${i}`), 1);
    h.capacity.reserve('admitted-turn'); const before = h.capacity.snapshot().files;
    const requests = Array.from({ length: 200 }, (_, i) => request(i)); h.archiveRequests(requests);
    expect(h.capacity.snapshot().files - before).toBeLessThanOrEqual(5); expect(store.readOnly).toBe(false);
    const restored = storeAt(dir), rows: PendingRequest[] = []; let cursor: number | undefined;
    do { const page = restored.managedHistory.requestHistory('s', cursor); rows.unshift(...page.requests); cursor = page.hasEarlier ? page.before : undefined; } while (cursor !== undefined);
    expect(rows).toEqual(requests); expect(restored.state.managed.requests).toEqual([]);
  });
  it('an incomplete multibyte tail is preserved byte for byte before later append and through three boots', () => {
    const dir = scratch(), store = storeAt(dir), h = store.managedHistory; store.save(); h.archiveRequests([request(1)]);
    const file = path.join(h.dir, 'requests.jsonl'), partial = Buffer.from([123, 34, 120, 34, 58, 34, 0xe6, 0xbc]); fs.appendFileSync(file, partial);
    const restarted = storeAt(dir); expect(restarted.readOnly, restarted.readOnlyReason).toBe(false); restarted.managedHistory.archiveRequests([request(2)]);
    const saved = fs.readdirSync(h.dir).find(name => name.startsWith('requests.jsonl.partial-')); expect(saved, 'Incomplete request bytes must have a separate preserved file before append').toBeDefined(); expect(fs.readFileSync(path.join(h.dir, saved!))).toEqual(partial);
    for (let boot = 0; boot < 3; boot++) { const next = storeAt(dir); expect(next.readOnly).toBe(false); expect(next.managedHistory.requestHistory('s').requests.map(r => r.id)).toEqual(['request-1', 'request-2']); }
  });
  it('old single-request payloads and new pages can be read together without restoring response authority', () => {
    const store = storeAt(), h = store.managedHistory, old = request(1), payloadRef = h.blob({ request: old });
    fs.writeFileSync(path.join(h.dir, 'requests.jsonl'), JSON.stringify({ id: old.id, sessionId: old.sessionId, actionId: old.actionId, payloadRef }) + '\n');
    h.archiveRequests([request(2)]); expect(h.requestHistory('s').requests).toEqual([old, request(2)]); expect(store.state.managed.requests).toEqual([]);
  });
});
