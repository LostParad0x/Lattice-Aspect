import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { record } from '../__tests__/dispatch-fixture.js';
import { createContext } from '../app.js';
import { loadConfig } from '../config.js';
import { submitLikeARuntime, tmpDir, waitFor } from '../__tests__/helpers.js';
import type { RuntimeAdapter, RuntimeHandle } from '../agents/managed/contract.js';
import { deterministicLegacyExecId } from './shadow-import.js';
import { backupPaths, fileDigest, takeLatticeBackup } from './lattice-backups.js';
import { deleteUndoCopy, listLatticeBackups, restoreLatticeBackup } from './lattice-recovery.js';

const roots: string[] = [], closes = new Set<() => Promise<void>>();
afterEach(async () => {
  for (const close of closes) await close();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

function profile() {
  const root = tmpDir('la-recover-agent-');
  roots.push(root);
  const dir = path.join(root, 'data'), cwd = path.join(root, 'work');
  for (const d of [dir, cwd, path.join(root, 'application')]) fs.mkdirSync(d);
  const starts: string[] = [];
  async function open() {
    const config = loadConfig({ repoRoot: root, dataDir: dir, port: 49481, roots: [cwd] });
    config.appRoot = path.join(root, 'application');
    config.providers.allowManagedSessions = true;
    const ctx = createContext(config, { seedReal: false, discoverVault: false, nativeHostFlags: { shadowDb: true, agentRegistryRead: true, agentsSqlite: true, roomsSqlite: true } });
    const close = async () => {
      closes.delete(close);
      ctx.agentRegistryShadow?.stopStartupShadowImport();
      ctx.agentRegistryShadow?.stopDriftSchedule();
      await ctx.rooms.stop();
      await ctx.orchestration.stop();
      await ctx.agents.managed!.shutdown();
      await ctx.nativeHosts!.stop();
    };
    closes.add(close);
    await ctx.nativeHosts!.start();
    await ctx.agentRegistryShadow?.whenStartupImportIdle();
    const store = ctx.orchestration.store, managed = ctx.agents.managed!, db = ctx.nativeHosts!.persistence!.db;
    store.attachSharedSqlite(() => ctx.nativeHosts?.persistence?.isOpen ? db : undefined);
    if (!ctx.store.state.projects.some(p => p.id === 'restore')) ctx.store.state.projects.push({ id: 'restore', name: 'Restore', rootPath: cwd, status: 'active', slug: 'restore', tags: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
    let during: (() => void) | undefined;
    const adapter: RuntimeAdapter = {
      id: 'offline-restore',
      start(spec, sink) {
        starts.push(spec.actionId);
        let finish!: (result: Awaited<RuntimeHandle['done']>) => void;
        const done = new Promise<Awaited<RuntimeHandle['done']>>(r => { finish = r; });
        sink.process?.({ pid: 700545, createdAt: '133700000000000545', executable: 'C:/fixture/agent.exe' });
        void submitLikeARuntime(sink, error => finish({ state: 'failed', error }), () => {
          sink.identified?.(spec.nativeId ?? randomUUID());
          sink.acknowledged('stand-in-' + spec.actionId);
        }).then(ok => {
          if (!ok) return;
          during?.();
          sink.event({ kind: 'text', text: 'fixture response' });
          finish({ state: 'finished' });
        });
        return { done, generation: spec.generation!, exited: done.then(() => undefined), cleanupCause: () => 'cooperative', close: async () => undefined, interrupt: async () => 'fixture' };
      },
    };
    // The real service has already run startup reconciliation. All launches below use this in-process stand-in.
    Object.assign((managed as unknown as { deps: object }).deps, { adapters: { claude: adapter }, checkWriter: async () => undefined, inspectProcess: async () => ({ state: 'gone' }) });
    const create = () => managed.create({ provider: 'claude', title: 'Writer', projectId: 'restore', idempotencyKey: randomUUID(), config: { model: 'claude-fixture', policy: 'workspace', role: 'edit', access: 'restricted', trustRuntime: true } }).id;
    const send = async (id: string, onInput?: () => void) => {
      during = onInput;
      const start = performance.now();
      const a = await managed.send(id, { idempotencyKey: randomUUID(), text: 'Local fixture' });
      const admission = performance.now() - start;
      await waitFor(() => managed.get(id).execution === 'finished' && managed.custody.get(id)?.actionId === a.id && managed.custody.get(id)?.state === 'released' || undefined, 8000).catch(error => {
        const s = managed.snapshot(id);
        throw new Error(JSON.stringify({ state: s.session.execution, delivery: s.actions.at(-1)?.delivery, error: s.actions.at(-1)?.error, last: s.events.at(-1)?.text, pending: s.requests.length }), { cause: error });
      });
      expect(managed.snapshot(id).actions.find(item => item.id === a.id)?.delivery).toBe('acknowledged');
      return admission;
    };
    const projected = (id: string) => db.rawDb.prepare('SELECT custody_state FROM execution_sessions WHERE id=?').get(deterministicLegacyExecId(id))?.custody_state;
    return { managed, close, create, send, projected, db, store };
  }
  return { open, dir, cwd, starts, ledger: path.join(dir, 'orchestration', 'custody.json') };
}

function agePayloads(dir: string) {
  const folder = path.join(dir, 'orchestration', 'managed-history', 'payloads');
  const past = new Date(Date.now() - 4 * 86_400_000);
  for (const name of fs.readdirSync(folder)) fs.utimesSync(path.join(folder, name), past, past);
  return folder;
}

describe('offline restore and agent custody', () => {
  it.each([false, true])('retries an interrupted deletion on startup only for a known copy (extra file %s)', async extra => {
    const { open, dir } = profile(), app = await open(), id = app.create();
    await app.send(id);
    const saved = takeLatticeBackup(dir);
    await app.send(id);
    await app.close();
    const payloads = agePayloads(dir);
    const contents = () => fs.readdirSync(payloads).map(name => [name, fileDigest(path.join(payloads, name))]);
    const before = contents();
    await restoreLatticeBackup(dir, saved.id);
    const { folder } = backupPaths(dir);
    const undo = listLatticeBackups(dir, undefined, true).find(x => x.previous)!;
    const unlink = fs.unlinkSync;
    const cut = vi.spyOn(fs, 'unlinkSync').mockImplementation(file => {
      if (path.basename(String(file)) === 'previous.sqlite') throw new Error('cut short');
      unlink(file);
    });
    try { await expect(deleteUndoCopy(dir, undo.id, undo.revision!)).rejects.toThrow('cut short'); }
    finally { cut.mockRestore(); }
    const discard = path.join(folder, fs.readdirSync(folder).find(name => name.startsWith('discard-'))!);
    const foreign = path.join(folder, 'discard-' + randomUUID() + '-' + '1'.repeat(32));
    fs.mkdirSync(foreign);
    fs.writeFileSync(path.join(foreign, 'previous.sqlite'), 'unrelated');
    if (extra) fs.writeFileSync(path.join(discard, 'unknown'), 'keep');
    const remaining = fs.readdirSync(discard);
    expect(listLatticeBackups(dir, undefined, true).some(x => x.previous)).toBe(false);
    const again = await open();
    await again.close();
    expect(fs.existsSync(discard)).toBe(extra);
    if (extra) expect(fs.readdirSync(discard)).toEqual(remaining);
    expect(fs.readFileSync(path.join(foreign, 'previous.sqlite'), 'utf8')).toBe('unrelated');
    expect(contents()).toEqual(before);
  });

  it('keeps ten valid undo copies, isolates damage and never deletes shared aged messages', async () => {
    const { open, dir } = profile(), app = await open(), id = app.create();
    await app.send(id);
    const saved = takeLatticeBackup(dir);
    await app.send(id);
    await app.close();
    const payloads = agePayloads(dir), files = fs.readdirSync(payloads);
    const list = () => listLatticeBackups(dir, undefined, true).filter(x => x.previous);
    await restoreLatticeBackup(dir, saved.id);
    const broken = list()[0]!;
    fs.appendFileSync(path.join(backupPaths(dir).folder, broken.id, 'previous.sqlite'), 'damage');
    await restoreLatticeBackup(dir, saved.id);
    const oldest = list().find(c => !c.damaged)!;
    for (let i = 0; i < 10; i++) await restoreLatticeBackup(dir, saved.id);
    expect(list().filter(c => !c.damaged)).toHaveLength(10);
    expect(list().some(c => c.id === oldest.id)).toBe(false);
    expect(list().find(c => c.id === broken.id)?.damaged).toBe(true);
    const recent = list()[0]!;
    await expect(deleteUndoCopy(dir, saved.id, recent.revision!)).rejects.toThrow();
    await expect(deleteUndoCopy(dir, recent.id, 'stale')).rejects.toThrow();
    await deleteUndoCopy(dir, recent.id, recent.revision!);
    await deleteUndoCopy(dir, broken.id, broken.revision!);
    expect(list()).toHaveLength(9);
    expect(fs.readdirSync(payloads)).toEqual(files);
    await restoreLatticeBackup(dir, list()[0]!.id);
    const restored = await open();
    await restored.send(id);
  }, 90000);

  it.each(['undo', 'mid-turn', 'migration'])('protects four-day-old payloads through a send and %s recovery', async kind => {
    const { open, dir } = profile(), first = await open();
    const id = first.create();
    let copy = '';
    await first.send(id, () => { if (kind !== 'undo') copy = takeLatticeBackup(dir, kind === 'migration' ? 7 : undefined).id; });
    if (kind === 'undo') copy = takeLatticeBackup(dir).id;
    await first.send(id);
    const other = first.create();
    await first.send(other);
    await first.store.pendingMaintenance();
    await first.close();
    agePayloads(dir);
    if (kind === 'undo') await restoreLatticeBackup(dir, copy);
    const next = await open();
    await next.send(id);
    await next.store.pendingMaintenance();
    expect(next.store.maintenanceWarning).toBeUndefined();
    await next.close();
    const target = kind === 'undo' ? listLatticeBackups(dir).find(b => b.previous)!.id : copy;
    await restoreLatticeBackup(dir, target);
    const restored = await open();
    expect(restored.managed.availability()).toBeUndefined();
    await restored.send(kind === 'undo' ? other : id);
  }, 60000);

  it('keeps context and outbox contents while reclaiming only the old orphan after over 200 archived actions', async () => {
    const { open, dir } = profile(), first = await open();
    const id = first.create();
    const context = first.managed.context(id, [], 'Use the instructions saved with this copy.');
    const snapshot = record('queued', 'pending-approval', { text: 'Message for the outbox' });
    const createdAt = new Date().toISOString();
    first.store.mutate(state => {
      state.dispatches.push(snapshot);
      for (let i = 0; i < 408; i++) state.managed.actions.push({ id: 'archive' + i, key: 'key' + i, sessionId: id, kind: 'answer', digest: 'd' + i, delivery: 'acknowledged', createdAt, updatedAt: createdAt, text: 'Answer ' + i });
    });
    const copy = takeLatticeBackup(dir);
    first.store.mutate(state => {
      delete state.managed.sessions.find(s => s.id === id)!.context;
      state.dispatches = [];
    });
    await first.store.prepareAdmission();
    expect(first.store.state.managed.actions.length).toBeLessThan(200);
    expect(first.store.managedHistory.action('key200')?.text).toBe('Answer 200');
    await first.close();
    const folder = agePayloads(dir);
    const orphan = path.join(folder, 'a'.repeat(64) + '.json');
    fs.writeFileSync(orphan, '{}'); fs.utimesSync(orphan, 1, 1);
    const next = await open();
    await next.store.prepareAdmission();
    expect(next.store.maintenanceWarning).toBeUndefined();
    expect(fs.existsSync(orphan)).toBe(false);
    await next.close();
    expect(listLatticeBackups(dir).some(c => c.id === copy.id)).toBe(true);
    await restoreLatticeBackup(dir, copy.id);
    const restored = await open();
    expect(restored.managed.availability()).toBeUndefined();
    expect(restored.store.state.dispatches.find(d => d.id === 'queued')?.text).toBe('Message for the outbox');
    expect(restored.store.state.managed.sessions.find(s => s.id === id)?.context).toEqual(context);
    expect(restored.store.state.managed.actions.find(a => a.key === 'key200')?.text).toBe('Answer 200');
    await restored.send(id);
  }, 60000);

  it.each(['regular', 'undo'])('deletes nothing on an unreadable %s copy', async kind => {
    const { open, dir } = profile(), first = await open();
    const id = first.create(); await first.send(id);
    const copy = takeLatticeBackup(dir);
    await first.close();
    const { copies, folder } = backupPaths(dir);
    if (kind === 'undo') await restoreLatticeBackup(dir, copy.id);
    const target = kind === 'undo' ? path.join(folder, listLatticeBackups(dir).find(c => c.previous)!.id, 'previous.sqlite') : path.join(copies, copy.id);
    fs.appendFileSync(target, 'damaged');
    const payloads = agePayloads(dir), orphan = path.join(payloads, 'b'.repeat(64) + '.json');
    fs.writeFileSync(orphan, '{}'); fs.utimesSync(orphan, 1, 1);
    const next = await open();
    await next.store.prepareAdmission();
    expect(next.store.maintenanceWarning).toContain('payload reclamation was skipped');
    expect(fs.existsSync(orphan)).toBe(true);
  }, 30000);

  it.each(['before review', 'during review'])('refuses a missing payload %s without a move and omits the copy from the picker', async when => {
    const { open, dir, ledger } = profile(), first = await open();
    const id = first.create();
    await first.send(id);
    first.store.mutate(state => state.dispatches.push(record('gone', 'pending-approval', { text: 'Only in this copy' })));
    const copy = takeLatticeBackup(dir);
    const row = first.db.rawDb.prepare("SELECT value FROM metadata WHERE key='agents_store:orchestration_state'").get()!;
    const ref = JSON.parse(String(row.value)).dispatches[0].dispatchRef;
    first.store.mutate(state => { state.dispatches = []; });
    await first.close();
    const file = path.join(agePayloads(dir), ref + '.json');
    const { db, folder, pending } = backupPaths(dir);
    const fingerprint = () => [fileDigest(db), fileDigest(ledger), fs.existsSync(pending), fs.readdirSync(folder).filter(f => f.startsWith('recovery-'))];
    const before = fingerprint();
    if (when === 'before review') fs.unlinkSync(file);
    let moved = false, reviewed = false;
    await expect(restoreLatticeBackup(dir, copy.id, () => { moved = true; }, async () => {
      reviewed = true; fs.unlinkSync(file); return true;
    })).rejects.toThrow(/missing or damaged/);
    expect(moved).toBe(false);
    expect(reviewed).toBe(when === 'during review');
    expect(fingerprint()).toEqual(before);
    const reasons: string[] = [];
    expect(listLatticeBackups(dir, reason => reasons.push(reason)).some(c => c.id === copy.id)).toBe(false);
    expect(reasons.join(' ')).toContain('missing or damaged');
  }, 30000);

  it('measures first send with minimal and full backup rotation while reclaiming real old orphans', async () => {
    const fixtures = [];
    for (const full of [false, true]) {
      const fixture = profile(), first = await fixture.open();
      const id = first.create();
      await first.send(id);
      await first.store.pendingMaintenance();
      const now = Date.now() - 1000;
      let last = '';
      if (!full) takeLatticeBackup(fixture.dir);
      else {
        for (let i = 0; i < 8; i++) last = takeLatticeBackup(fixture.dir, i < 3 ? 7 : undefined, now + i).id;
      }
      await first.close();
      if (full) await restoreLatticeBackup(fixture.dir, last);
      fixtures.push({ ...fixture, id, full });
    }
    const samples = [];
    for (let i = 0; i < 5; i++) {
      fixtures.reverse();
      for (const f of fixtures) {
        const copies = listLatticeBackups(f.dir);
        expect(copies.filter(c => !c.previous && !c.migration)).toHaveLength(f.full ? 5 : 1);
        expect(copies.filter(c => c.migration)).toHaveLength(f.full ? 3 : 0);
        expect(copies.filter(c => c.previous)).toHaveLength(f.full ? 1 : 0);
        const folder = agePayloads(f.dir);
        const orphan = path.join(folder, 'c'.repeat(64) + '.json');
        fs.writeFileSync(orphan, '{}'); fs.utimesSync(orphan, 1, 1);
        const start = performance.now();
        const next = await f.open();
        const ready = performance.now();
        const admitted = await next.send(f.id);
        const done = performance.now();
        await next.store.pendingMaintenance();
        samples.push({ copies: copies.length, open: Math.round(ready - start), admitted: Math.round(admitted), completed: Math.round(done - ready), includingMaintenance: Math.round(performance.now() - ready) });
        expect(next.store.maintenanceWarning).toBeUndefined();
        expect(fs.existsSync(orphan)).toBe(false);
        await next.close();
      }
    }
    console.info('Backup timings in ms', JSON.stringify(samples));
  }, 90000);

  it('keeps and marks only the messages outside each chosen copy, through sends, restart and undo', async () => {
    const { open, dir } = profile(), original = await open();
    const id = original.create();
    const messages = (app: typeof original) => app.managed.snapshot(id).events
      .filter(e => e.kind === 'user' || e.kind === 'text').map(e => [e.seq, !!e.outsideRestore]);
    await original.send(id);
    const seed = messages(original), regular = takeLatticeBackup(dir);
    expect(seed.length).toBe(2);
    await original.send(id);
    const before = messages(original);
    expect(before.length).toBe(4);
    const native = original.managed.get(id).binding.nativeId;
    await original.close();
    await restoreLatticeBackup(dir, regular.id);
    const restored = await open();
    expect(restored.managed.get(id).binding.nativeId).toBe(native);
    const outside = before.slice(2).map(([seq]) => [seq, true]);
    expect(messages(restored)).toEqual([...seed, ...outside]);
    await restored.send(id);
    const during = messages(restored).slice(4);
    expect(during.map(pair => pair[1])).toEqual([false, false]);
    const second = takeLatticeBackup(dir);
    await restored.close();
    const restart = await open();
    expect(messages(restart)).toEqual([...seed, ...outside, ...during]);
    await restart.close();
    await restoreLatticeBackup(dir, listLatticeBackups(dir).find(b => b.previous)!.id);
    const undone = await open();
    const work = during.map(([seq]) => [seq, true]);
    expect(messages(undone)).toEqual([...before, ...work]);
    await undone.send(id);
    const latest = messages(undone).slice(6);
    expect(latest.map(pair => pair[1])).toEqual([false, false]);
    await undone.close();
    await restoreLatticeBackup(dir, second.id);
    const again = await open();
    expect(messages(again)).toEqual([...seed, ...outside, ...during, ...latest.map(([seq]) => [seq, true])]);
    expect(again.store.managedHistory.events.every(e => !e.outsideRestore)).toBe(true);
  }, 60000);

  it('restores after more turns and a new conversation, starts a writer, and can undo', async () => {
    const { open, dir, starts, ledger } = profile(), first = await open();
    const id = first.create();
    await first.send(id);
    const copy = takeLatticeBackup(dir);
    await first.send(id);
    const other = first.create();
    await first.send(other);
    await first.close();
    const before = fileDigest(ledger);
    await restoreLatticeBackup(dir, copy.id);
    const restored = await open();
    expect(restored.managed.availability()).toBeUndefined();
    expect(starts).toHaveLength(3);
    expect(restored.managed.all().some(s => s.id === other)).toBe(false);
    await restored.send(id);
    await restored.close();
    const undo = listLatticeBackups(dir).find(item => item.id.startsWith('recovery-'))!;
    expect(fileDigest(path.join(backupPaths(dir).folder, undo.id, 'previous.custody.json'))).toBe(before);
    await restoreLatticeBackup(dir, undo.id);
    const back = await open();
    expect(back.managed.get(other).id).toBe(other);
    expect(starts).toHaveLength(4);
    await back.send(other);
  }, 45000);

  it.each([false, true])('reopens a mid-turn copy with exact exit evidence (later turn %s)', async later => {
    const { open, dir, starts } = profile(), first = await open();
    const id = first.create();
    let copy = '', during: unknown;
    await first.send(id, () => { during = first.projected(id); copy = takeLatticeBackup(dir).id; });
    expect(during).toBe('uncertain');
    if (later) await first.send(id);
    await first.close();
    await restoreLatticeBackup(dir, copy);
    const next = await open();
    expect(next.managed.availability()).toBeUndefined();
    expect(next.projected(id)).toBe('released');
    expect(next.db.rawDb.prepare("SELECT key FROM metadata WHERE key GLOB 'managed_turn_fence:*'").all()).toEqual([]);
    expect(starts).toHaveLength(later ? 2 : 1);
    await next.send(id);
  }, 45000);

  it('keeps the uncertain SQL row and the folder when a snapshot has no proof of exit', async () => {
    const { open, dir, starts, cwd, ledger } = profile(), first = await open();
    const id = first.create();
    let copy = '', inFlight = '';
    await first.send(id, () => { inFlight = fs.readFileSync(ledger, 'utf8'); copy = takeLatticeBackup(dir).id; });
    await first.close();
    // Simulate a stopped desktop which only recorded the in-flight runtime.
    fs.writeFileSync(ledger, inFlight);
    let warned = false;
    await restoreLatticeBackup(dir, copy, undefined, async review => {
      warned = review.held.includes(cwd) && review.uncertain > 0;
      return true;
    });
    expect(warned).toBe(true);
    const next = await open();
    expect(next.projected(id)).toBe('uncertain');
    expect(next.db.rawDb.prepare("SELECT key FROM metadata WHERE key GLOB 'managed_turn_fence:*'").all()).toHaveLength(1);
    expect(() => next.managed.custody.assertWriter(cwd)).toThrow(/may still be working in/);
    expect(starts).toHaveLength(1);
  }, 45000);

  it('refuses damaged custody evidence before any replacement and detects changes during review', async () => {
    const { open, dir, ledger } = profile(), first = await open();
    const id = first.create();
    await first.send(id);
    const copy = takeLatticeBackup(dir);
    await first.close();
    const original = fs.readFileSync(ledger), { db } = backupPaths(dir), sha = fileDigest(db);
    fs.writeFileSync(ledger, '{"version":1,"records":[{"state":"released"}]}');
    await expect(restoreLatticeBackup(dir, copy.id)).rejects.toThrow(/custody/i);
    fs.writeFileSync(ledger, original);
    await expect(restoreLatticeBackup(dir, copy.id, undefined, async () => { fs.appendFileSync(ledger, ' '); return true; })).rejects.toThrow(/changed during/);
    expect(fileDigest(db)).toBe(sha);
    expect(fs.readFileSync(ledger, 'utf8')).toEqual(original.toString() + ' ');
  }, 45000);

  it('preserves an unmatched unfinished writer on its own folder across restart and rollback', async () => {
    const { open, dir, cwd, ledger, starts } = profile(), first = await open();
    const copy = takeLatticeBackup(dir), id = first.create();
    first.managed.custody.reserve(first.managed.get(id), 'outstanding', randomUUID());
    await first.close();
    const sha = fileDigest(ledger);
    await expect(restoreLatticeBackup(dir, copy.id, step => { if (step === 'replaced') throw Error('interrupted'); })).rejects.toThrow('interrupted');
    expect(fileDigest(ledger)).toBe(sha);
    const review: string[] = [];
    expect(await restoreLatticeBackup(dir, copy.id, undefined, async info => { review.push(...info.held); return false; })).toBe(false);
    expect(review).toEqual([cwd]);
    expect(fileDigest(ledger)).toBe(sha);
    await restoreLatticeBackup(dir, copy.id);
    const next = await open();
    expect(next.managed.availability()).toBeUndefined();
    expect(() => next.managed.custody.assertWriter(cwd)).toThrow(/may still be working in/);
    expect(() => next.managed.custody.assertWriter(path.join(dir, 'other'))).not.toThrow();
    expect(starts).toEqual([]);
    await next.close();
    const again = await open();
    expect(() => again.managed.custody.assertWriter(cwd)).toThrow(/may still be working in/);
    const hold = again.managed.custody.unresolved()[0]!;
    expect(hold).toMatchObject({ origin: 'recovery', recoverySessionId: id, actionId: 'outstanding' });
    again.managed.custody.attest(hold.sessionId, hold.actionId, hold.revision, 'Independently checked this test folder.', true);
    expect(() => again.managed.custody.assertWriter(cwd)).not.toThrow();
  }, 45000);
});
