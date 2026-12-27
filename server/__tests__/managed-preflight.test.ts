import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('../agents/managed/windows-process.js', () => ({ inspectWindowsProcess: () => { throw Error('HOST PROCESS ACCESS FORBIDDEN IN PREFLIGHT FIXTURES'); } }));
vi.mock('../providers/common.js', async original => ({ ...await original<object>(), endOwnedChild: () => { throw Error('BARE PID TERMINATION FORBIDDEN'); } }));
import { testApp, waitFor, submitLikeARuntime } from './helpers.js';
import { ManagedSessions } from '../agents/managed/service.js';
import type { RuntimeAdapter, RuntimeHandle, RuntimeSink, RuntimeSpec } from '../agents/managed/contract.js';
import type { ProcessInspector } from '../agents/managed/custody.js';

/**
 * The adapter preflight hook (Herdr H5's hook, built on H3's branch, 2026-11-07): an optional async check awaited just
 * before start. Stand-ins only: a fixture runtime that never starts a process.
 */
class Fixture implements RuntimeAdapter {
  id = 'preflight-fixture';
  starts: RuntimeSpec[] = [];
  models = async () => [{ id: 'fixture-model', label: 'Fixture model', efforts: ['high'], images: false }];
  start(spec: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
    this.starts.push(spec);
    let finish!: (result: Awaited<RuntimeHandle['done']>) => void;
    const done = new Promise<Awaited<RuntimeHandle['done']>>(r => { finish = r; });
    queueMicrotask(() => { sink.binding(spec.nativeId ?? `native-${spec.osId}`, { requested: spec.config.policy, version: 'preflight-test/1', runtime: {}, enforcement: ['fixture only'], limitations: ['not a real provider'], observedAt: new Date().toISOString(), verified: 'fixture-tested' }); void submitLikeARuntime(sink, (error) => finish({ state: 'failed', error }), () => sink.acknowledged(`work-${spec.actionId}`)); });
    return { generation: spec.generation ?? randomUUID(), done, cleanupCause: () => 'cooperative' as const, interrupt: async () => { finish({ state: 'interrupted' }); return 'fixture'; }, close: async () => { finish({ state: 'unknown' }); } };
  }
}
class Preflighted extends Fixture {
  checked: RuntimeSpec[] = []; refuse?: string;
  async preflight(spec: RuntimeSpec) { this.checked.push(spec); if (this.refuse) throw Object.assign(new Error(this.refuse), { code: 'UNAVAILABLE' }); }
}

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0)) await close(); });
function setup(adapter: RuntimeAdapter) {
  const h = testApp(); void h.ctx.rooms.stop();
  for (const key of ['claudeProjects', 'codexSessions', 'claudeApp', 'claudeSessions']) fs.mkdirSync(path.join(h.root, 'providers', key), { recursive: true });
  const managed = new ManagedSessions({ config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, checkWriter: async () => undefined, adapters: { claude: adapter, codex: adapter }, inspectProcess: (async () => ({ state: 'gone' })) as ProcessInspector });
  h.ctx.agents.managed = managed;
  cleanups.push(() => managed.shutdown());
  const session = managed.create({ idempotencyKey: randomUUID(), provider: 'codex', title: 'Preflight', config: { model: 'fixture-model', policy: 'review', trustRuntime: true } });
  return { managed, session };
}

describe('adapter preflight', () => {
  it('a preflight that throws refuses the turn as not started, with its message, and start is never called', async () => {
    const adapter = new Preflighted(); adapter.refuse = 'The runtime CLI is not installed.';
    const f = setup(adapter);
    const action = await f.managed.send(f.session.id, { idempotencyKey: randomUUID(), text: 'not sent' });
    expect(action).toMatchObject({ delivery: 'failed', failureCode: 'UNAVAILABLE', error: 'The runtime CLI is not installed.', stage: 'terminal' });
    expect(adapter.checked).toHaveLength(1);
    expect(adapter.starts).toHaveLength(0);
    expect(f.managed.get(f.session.id)).toMatchObject({ execution: 'failed', error: 'The runtime CLI is not installed.' });
    expect(f.managed.get(f.session.id).activeAction).toBeUndefined(); // not started: no unresolved outcome is left behind
    // The same refusal path as a synchronous one: a later send runs once the check passes.
    adapter.refuse = undefined;
    const next = await f.managed.send(f.session.id, { idempotencyKey: randomUUID(), text: 'sent' });
    // acknowledged once its checks passed and it submitted (send speed: they are joined before its input)
    await waitFor(() => next.delivery === 'acknowledged' || undefined);
    expect(adapter.starts).toHaveLength(1);
    expect(adapter.checked.at(-1)).toBe(adapter.starts[0]); // preflight saw exactly the spec start received
  });

  it('an adapter without preflight starts as before', async () => {
    const adapter = new Fixture(), f = setup(adapter);
    const action = await f.managed.send(f.session.id, { idempotencyKey: randomUUID(), text: 'sent' });
    await waitFor(() => action.delivery === 'acknowledged' || undefined);
    await waitFor(() => f.managed.get(f.session.id).execution === 'running', 'turn runs');
    expect(adapter.starts).toHaveLength(1);
  });
});
