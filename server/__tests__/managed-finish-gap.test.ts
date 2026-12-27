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
 * A send that comes in while the turn before it is still being finished (2026-11-20 cross-check, C1). finished() records a
 * turn's result (the conversation stops reading as active) and only then closes its runtime; the runtime's own exit can be
 * seen first, and its custody released and its handle let go, while that close has not come back (a slow close, or the
 * forced end after a Stop). A send in that gap read the conversation as free and launched itself, and finished() then
 * launched the same send a second time once its close came back. It is now queued while the turn is being finished, and
 * finished() launches it, once. Stand-ins only: the runtime is in this process and its exit and close are the test's.
 */
const identity: OwnedProcessIdentity = { pid: 700645, createdAt: '133700000000000645', executable: 'C:\\synthetic\\runtime.exe' };
type Turn = { spec: RuntimeSpec; exit: () => void; closed: () => void };

/** A runtime whose turn reports its result at once. Held (hold): its exit and its close are each the test's to give,
 * apart (close() does not come back when it exits). Otherwise it exits with its result, and close() comes back then. */
class Gap implements RuntimeAdapter {
  id = 'finish-gap'; turns: Turn[] = []; hold = false;
  start(spec: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
    let finish!: (r: Awaited<RuntimeHandle['done']>) => void, exit!: () => void, closed: () => void = () => undefined;
    const done = new Promise<Awaited<RuntimeHandle['done']>>(r => { finish = r; }), exited = new Promise<void>(r => { exit = r; });
    const hold = this.hold, closing = hold ? new Promise<void>(r => { closed = r; }) : exited;
    const turn: Turn = { spec, exit, closed: () => closed() };
    this.turns.push(turn);
    sink.process?.(identity);
    const submitted = submitLikeARuntime(sink, (error) => finish({ state: 'failed', error }), () => { sink.identified?.(spec.nativeId ?? randomUUID()); sink.acknowledged(`turn-${spec.actionId}`); });
    // a runtime refused before input exits (it was given nothing); one that submitted replies, and exits unless held
    setTimeout(() => void submitted.then((ok) => { if (!ok) { exit(); return; } sink.event({ kind: 'text', text: 'reply', nativeTurnId: `turn-${spec.actionId}` }); finish({ state: 'finished' }); if (!hold) exit(); }), 5);
    return { generation: spec.generation!, done, exited, cleanupCause: () => 'cooperative', close: () => closing, interrupt: async () => { finish({ state: 'interrupted' }); exit(); return 'fixture'; } };
  }
}

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

function fixture() {
  const h = testApp(); void h.ctx.rooms.stop();
  h.config.appRoot = path.join(h.root, 'application'); fs.mkdirSync(h.config.appRoot);
  const cwd = path.join(h.root, 'work'); fs.mkdirSync(cwd); fs.writeFileSync(path.join(cwd, 'README.md'), '# Readme\n');
  h.ctx.store.state.projects.push({ id: 'gap-folder', name: 'Gap folder', rootPath: cwd, archived: false } as never);
  const adapter = new Gap(), gate = { paused: undefined as string | undefined };
  // releaseWaitMs: a send into this folder waits (as long as the test needs) for the turn being finished to let it go
  const managed = new ManagedSessions({ config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, attachments: h.ctx.attachments, adapters: { claude: adapter }, checkWriter: async () => undefined, inspectProcess: (async () => ({ state: 'gone' })) as ProcessInspector, releaseWaitMs: 60_000, pause: { holding: () => gate.paused } });
  h.ctx.agents.managed = managed;
  cleanup.push(async () => { gate.paused = undefined; for (const t of adapter.turns) { t.exit(); t.closed(); } await managed.shutdown(); managed.detachForQuit(false); });
  const agent = managed.create({ provider: 'claude', title: 'Writer', projectId: 'gap-folder', idempotencyKey: randomUUID(), config: { model: 'claude-fixture', policy: 'workspace', role: 'edit', access: 'restricted', trustRuntime: true } });
  const send = (text: string) => managed.send(agent.id, { idempotencyKey: randomUUID(), text });
  const action = (id: string) => managed.snapshot(agent.id).actions.find(x => x.id === id);
  /** The first turn has ended and been recorded, its runtime has exited and its custody is released, and its close has
   * not come back: the gap. */
  const gap = async () => {
    adapter.hold = true;
    await send('First.');
    await waitFor(() => managed.get(agent.id).execution === 'finished' || undefined);
    adapter.hold = false;
    adapter.turns[0]!.exit();
    await waitFor(() => managed.custody.get(agent.id)?.state === 'released' || undefined);
    expect(managed.get(agent.id)).toMatchObject({ execution: 'finished', activeAction: undefined });
  };
  /** What became of a send once things have settled (bounded): every runtime started for it, and its record. */
  const settled = async (id: string) => {
    await waitFor(() => { const a = action(id); return a && a.delivery !== 'pending' && a.delivery !== 'transmitting' && managed.get(agent.id).execution !== 'starting' && managed.get(agent.id).execution !== 'running' || undefined; }, 10_000).catch(() => undefined);
    await new Promise(r => setTimeout(r, 300));
    return { starts: adapter.turns.filter(t => t.spec.actionId === id).length, record: action(id) };
  };
  return { managed, adapter, gate, agent, send, action, gap, settled };
}

describe('a send while the turn before it is still being finished', () => {
  it('is queued and launched once by finished(), never twice, and is never marked cancelled', async () => {
    const f = fixture();
    await f.gap();
    // the gap: not active, not starting, no runtime attached; a send comes in
    const sending = f.send('Second, sent while the first was being closed.');
    await new Promise(r => setTimeout(r, 300));
    expect(f.adapter.turns).toHaveLength(1);
    // the first turn's close comes back: finished() lets go and takes the queue
    f.adapter.turns[0]!.closed();
    const second = await sending;
    const { starts, record } = await f.settled(second.id);
    expect(starts, `runtimes started for the second send (it ended ${record?.delivery}: ${record?.error ?? 'no error'})`).toBe(1);
    expect(record).toMatchObject({ delivery: 'acknowledged', terminalResult: { state: 'finished' } });
    expect(record?.error).toBeUndefined();
    expect(f.managed.get(f.agent.id).execution).toBe('finished');
  }, 30_000);

  it('a send the pause held, released while the turn is being finished, is started by finished(), once', async () => {
    const f = fixture();
    await f.gap();
    f.gate.paused = 'Lattice Aspect is paused (holding new work) since 10:00, by the owner (a test).';
    const second = await f.send('Second, held by the pause.');
    await new Promise(r => setTimeout(r, 200));
    expect(f.adapter.turns).toHaveLength(1);
    // the release in the gap: resumeHeld leaves a conversation whose turn is being finished to finished()
    f.gate.paused = undefined;
    f.managed.resumeHeld();
    await new Promise(r => setTimeout(r, 200));
    expect(f.adapter.turns).toHaveLength(1);
    f.adapter.turns[0]!.closed();
    const { starts, record } = await f.settled(second.id);
    expect(starts, `runtimes started for the second send (it ended ${record?.delivery}: ${record?.error ?? 'no error'})`).toBe(1);
    expect(record).toMatchObject({ delivery: 'acknowledged', terminalResult: { state: 'finished' } });
    expect(record?.error).toBeUndefined();
  }, 30_000);
});
