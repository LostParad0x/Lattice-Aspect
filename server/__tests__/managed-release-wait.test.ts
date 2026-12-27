import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
// No Git here: what is checked is the order at a turn's end, not the repository observation around it.
vi.mock('../lib/evidence.js', async original => ({ ...await original<object>(), treeEvidence: async () => undefined, writerRootEvidence: async () => undefined }));
import type { ProcessInspector } from '../agents/managed/custody.js';
import { ManagedSessions } from '../agents/managed/service.js';
import type { RuntimeAdapter, RuntimeHandle, RuntimeSink, RuntimeSpec } from '../agents/managed/contract.js';
import type { OwnedProcessIdentity } from '../../shared/unified.js';
import { submitLikeARuntime, testApp, waitFor } from './helpers.js';

/**
 * Two writers in one folder, one after the other (2026-11-11). A turn's end is recorded in this order (service.ts
 * finished()): its result in custody, then the conversation's state ("finished"), and only then is its runtime closed;
 * its custody, slot and writer lock are let go once that runtime's exit is observed. A send to the next writer that came
 * in between was held with "Runtime custody ... still owns" for good (the parity walk timed out 2 runs in 4). The send
 * now waits for that release, bounded (releaseWaitMs); custody still held after it, a turn still running and cleanup
 * that needs the owner's inspection are refused exactly as before. The runtime's exit is held here by the test.
 */
const identity: OwnedProcessIdentity = { pid: 700644, createdAt: '133700000000000644', executable: 'C:\\synthetic\\runtime.exe' };
type Turn = { spec: RuntimeSpec; finish: () => void; exit: () => void; failClose: (why: string) => void };

/** A runtime whose turn reports its result at once (unless `finish` is off) and whose process exits with it (unless `exit`
 * is off: then only when the test calls exit(), and close() waits for that, as an owned transport's close does). */
class Gated implements RuntimeAdapter {
  id = 'release-wait'; turns: Turn[] = []; finish = true; exit = true;
  start(spec: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
    let finish!: (r: Awaited<RuntimeHandle['done']>) => void, exit!: () => void, failClose!: (why: string) => void;
    const done = new Promise<Awaited<RuntimeHandle['done']>>(r => { finish = r; }), exited = new Promise<void>(r => { exit = r; });
    const closing = new Promise<void>((resolve, reject) => { void exited.then(resolve); failClose = (why) => reject(new Error(why)); });
    closing.catch(() => undefined);
    const turn: Turn = { spec, finish: () => { sink.event({ kind: 'text', text: 'reply', nativeTurnId: `turn-${spec.actionId}` }); finish({ state: 'finished' }); }, exit, failClose };
    this.turns.push(turn);
    sink.process?.(identity);
    // as every real adapter does: submitted after beforeSubmit (the checks that guard input are joined there); its own end
    // waits for that submission
    // (its exit stays the test's to give, as for every turn here)
    const submitted = submitLikeARuntime(sink, (error) => finish({ state: 'failed', error }), () => { sink.identified?.(spec.nativeId ?? randomUUID()); sink.acknowledged(`turn-${spec.actionId}`); });
    const exits = this.exit, finishes = this.finish;
    if (finishes) setTimeout(() => void submitted.then((ok) => { if (!ok) return; turn.finish(); if (exits) exit(); }), 5);
    return { generation: spec.generation!, done, exited, cleanupCause: () => 'cooperative', close: () => closing, interrupt: async () => { finish({ state: 'interrupted' }); exit(); return 'fixture'; } };
  }
}

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

function fixture(releaseWaitMs: number) {
  const h = testApp(); void h.ctx.rooms.stop();
  h.config.appRoot = path.join(h.root, 'application'); fs.mkdirSync(h.config.appRoot);
  const cwd = path.join(h.root, 'work'); fs.mkdirSync(cwd); fs.writeFileSync(path.join(cwd, 'README.md'), '# Readme\n');
  h.ctx.store.state.projects.push({ id: 'shared-folder', name: 'Shared folder', rootPath: cwd, archived: false } as never);
  const adapter = new Gated();
  const managed = new ManagedSessions({ config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, attachments: h.ctx.attachments, adapters: { claude: adapter }, checkWriter: async () => undefined, inspectProcess: (async () => ({ state: 'gone' })) as ProcessInspector, releaseWaitMs });
  h.ctx.agents.managed = managed;
  cleanup.push(async () => { for (const t of adapter.turns) { t.finish(); t.exit(); } await managed.shutdown(); managed.detachForQuit(false); });
  // two editing agents of one team, sharing its one work folder
  const make = (title: string) => managed.create({ provider: 'claude', title, projectId: 'shared-folder', idempotencyKey: randomUUID(), config: { model: 'claude-fixture', policy: 'workspace', role: 'edit', access: 'restricted', trustRuntime: true } });
  const send = (id: string, text: string) => managed.send(id, { idempotencyKey: randomUUID(), text });
  return { managed, adapter, make, send };
}
const HELD = /^A program from .* may still be working in .*\. Check it in Unfinished programs before another agent edits that folder\.$/;

describe('a send to the next writer in a folder whose previous writer\'s turn has just ended', () => {
  it('waits for that turn\'s custody to be released once its runtime exits, then runs', async () => {
    const f = fixture(60_000), a = f.make('First writer'), b = f.make('Next writer');
    f.adapter.exit = false;
    await f.send(a.id, 'Write the notes.');
    // the first turn shows as ended; its runtime has not exited, so its custody still owns the folder
    await waitFor(() => f.managed.get(a.id).execution === 'finished' || undefined);
    expect(f.managed.custody.get(a.id)).toMatchObject({ state: 'owned', turn: { state: 'finished' } });
    f.adapter.exit = true;
    const sent = f.send(b.id, 'Now check them.');
    await new Promise(r => setTimeout(r, 300));
    // the next send waits: not held, nothing started
    expect(f.managed.snapshot(b.id).actions.map(x => x.delivery)).toEqual(['pending']);
    expect(f.adapter.turns).toHaveLength(1);
    f.adapter.turns[0]!.exit();
    // answered once its runtime was asked to start; acknowledged once its checks passed and it submitted (send speed)
    const next = await sent; await waitFor(() => next.delivery === 'acknowledged' || undefined);
    await waitFor(() => f.managed.get(b.id).execution === 'finished' || undefined);
    expect(f.managed.custody.get(a.id)).toMatchObject({ state: 'released', descendants: 'runtime-cleanup' });
    expect(f.adapter.turns.map(t => t.spec.osId)).toEqual([a.id, b.id]);
  }, 30_000);

  it('is held with the custody refusal as before when the release has not come within the wait', async () => {
    const f = fixture(300), a = f.make('First writer'), b = f.make('Next writer');
    f.adapter.exit = false;
    await f.send(a.id, 'Write the notes.');
    await waitFor(() => f.managed.get(a.id).execution === 'finished' || undefined);
    const held = await f.send(b.id, 'Now check them.');
    expect(held.delivery).toBe('held');
    expect(held.error).toMatch(HELD);
    expect(f.managed.custody.get(a.id)).toMatchObject({ state: 'owned', turn: { state: 'finished' } });
    expect(f.adapter.turns).toHaveLength(1);
  }, 30_000);

  it('is held at once, with no wait, while the previous writer\'s turn is still running', async () => {
    // a wait would last 60 s here, past the test's own limit
    const f = fixture(60_000), a = f.make('First writer'), b = f.make('Next writer');
    f.adapter.finish = false;
    await f.send(a.id, 'Write the notes.');
    // running once its checks passed and it submitted (send speed: they are joined before its input)
    await waitFor(() => f.managed.get(a.id).execution === 'running' || undefined);
    const held = await f.send(b.id, 'Now check them.');
    expect(held.delivery).toBe('held');
    expect(held.error).toMatch(HELD);
    expect(f.adapter.turns).toHaveLength(1);
  }, 30_000);

  it('is held when the previous runtime\'s exit could not be confirmed: that custody still needs the owner\'s inspection', async () => {
    const f = fixture(60_000), a = f.make('First writer'), b = f.make('Next writer');
    f.adapter.exit = false;
    await f.send(a.id, 'Write the notes.');
    await waitFor(() => f.managed.get(a.id).execution === 'finished' || undefined);
    const sent = f.send(b.id, 'Now check them.');
    await new Promise(r => setTimeout(r, 100));
    expect(f.managed.snapshot(b.id).actions.map(x => x.delivery)).toEqual(['pending']);
    f.adapter.turns[0]!.failClose('Owned runtime exit is unconfirmed; repository ownership is retained.');
    const held = await sent;
    expect(held.delivery).toBe('held');
    expect(held.error).toMatch(HELD);
    expect(f.managed.custody.get(a.id)).toMatchObject({ state: 'cleanup-pending', turn: { state: 'finished' } });
    expect(f.managed.get(a.id).error).toMatch(/couldn’t confirm that the AI tool closed/);
    expect(f.adapter.turns).toHaveLength(1);
  }, 30_000);
});
