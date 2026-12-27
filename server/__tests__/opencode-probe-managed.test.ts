import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { ManagedAction } from '../../shared/unified.js';
import type { RuntimeAdapter, RuntimeHandle, RuntimeSink, RuntimeSpec } from '../agents/managed/contract.js';
import { ManagedSessions } from '../agents/managed/service.js';
import { OrchestrationStore } from '../orchestration/store.js';
import { testApp, waitFor } from './helpers.js';

vi.mock('../lib/evidence.js', async original => ({
  ...await original<object>(), treeEvidence: async () => undefined, writerRootEvidence: async () => undefined,
}));

function barrier() {
  let open!: () => void;
  const reached = new Promise<void>(resolve => { open = resolve; });
  return { reached, open };
}

function setup(preflight?: RuntimeAdapter['preflight']) {
  const h = testApp();
  void h.ctx.rooms.stop();
  const work = path.join(h.root, 'work');
  fs.mkdirSync(work);
  const at = new Date().toISOString(), projectId = 'probe-managed-fixture';
  h.ctx.store.state.projects.push({ id: projectId, name: 'Probe fixture', kind: 'software', description: '', rootPath: work, tags: [], archived: false, createdAt: at, updatedAt: at });
  h.config.local = { ...h.config.local, endpoints: [{ id: 'fixture', label: 'Fixture', baseUrl: 'http://127.0.0.1:8999/v1', healthPath: '/v1/models', startTimeoutSec: 5 }] };
  const starts: Array<{ spec: RuntimeSpec; sink: RuntimeSink; finish: (result: Awaited<RuntimeHandle['done']>) => void }> = [];
  const input: string[] = [];
  const start = (spec: RuntimeSpec, sink: RuntimeSink): RuntimeHandle => {
    let finish!: (result: Awaited<RuntimeHandle['done']>) => void;
    const done = new Promise<Awaited<RuntimeHandle['done']>>(resolve => { finish = resolve; });
    const exit = barrier();
    starts.push({ spec, sink, finish });
    return {
      generation: spec.generation!, done, exited: exit.reached, cleanupCause: () => 'cooperative',
      interrupt: async () => { finish({ state: 'interrupted' }); return 'fixture'; },
      close: async () => { finish({ state: 'interrupted' }); exit.open(); },
      tree: () => ({ job: 'attached', endedJob: true, atExit: { live: 0, at } }),
    };
  };
  const launch = (operations = h.ctx.orchestration.store) => {
    const managed = new ManagedSessions({
      config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations, files: h.ctx.files, notes: h.ctx.notes,
      checkWriter: async () => undefined, inspectProcess: async () => ({ state: 'gone' }),
      adapters: { opencode: { id: 'opencode-stand-in', preflight, start }, codex: { id: 'codex-stand-in', start } },
    });
    return managed;
  };
  let managed = launch();
  cleanups.push(async () => { await managed.shutdown(); managed.detachForQuit(false); });
  return {
    get managed() { return managed; },
    async reopen() {
      await managed.shutdown(); managed.detachForQuit(false);
      managed = launch(new OrchestrationStore(h.config.dataDir));
    },
    starts, input,
    create: (provider: 'opencode' | 'codex') => managed.create({
      idempotencyKey: randomUUID(), title: `${provider} fixture`, provider, projectId,
      config: { policy: 'workspace', trustRuntime: true, ...(provider === 'opencode'
        ? { model: 'lattice-local-fixture/model', localEndpoint: 'fixture', access: 'standard', network: 'on', approvals: 'ask' }
        : { model: 'fixture-model' }) },
    }),
    send: (id: string, text: string) => managed.send(id, { idempotencyKey: randomUUID(), text }),
    async ready(index: number) {
      const started = starts[index]!;
      started.sink.binding(`native-${started.spec.osId}`, { requested: 'workspace', version: 'stand-in/1', runtime: {}, enforcement: [], limitations: [], verified: 'fixture-tested', observedAt: at });
      await started.sink.beforeSubmit?.();
      return started;
    },
    dispatch(started: (typeof starts)[number]) {
      started.sink.stage?.('submission-begun');
      input.push(started.spec.osId);
      started.sink.acknowledged(`turn-${started.spec.actionId}`);
    },
    seedCrash(session: ReturnType<ManagedSessions['get']>, key: string) {
      const actionId = randomUUID(), generation = randomUUID(), operations = h.ctx.orchestration.store;
      managed.custody.reserve(session, actionId, generation);
      operations.mutate(({ managed: state }) => {
        Object.assign(session, { execution: 'starting', activeAction: actionId });
        session.binding.generation = generation;
        state.actions.push({
          id: actionId, key: randomUUID(), digest: randomUUID(), sessionId: session.id, kind: 'send', delivery: 'transmitting', stage: 'preparing',
          createdAt: at, updatedAt: at, text: 'Probe crash fixture', generation, policyVersion: session.configVersion,
        } satisfies ManagedAction);
      });
      managed.custody.reserveOpenCodeProbe(session.id, actionId, key);
      return actionId;
    },
  };
}

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

it('fences a second runtime through OpenCode preflight, handover and dispatch, then lets it write after release', async () => {
  const inProbe = barrier(), letProbeFinish = barrier(), key = randomUUID();
  const f = setup(async spec => {
    spec.openCodeProbeCustody!.reserve(key);
    inProbe.open();
    await letProbeFinish.reached;
    spec.openCodeProbeCustody!.clear(key);
  });
  const first = f.create('opencode'), second = f.create('codex');
  const sending = f.send(first.id, 'first writer');
  try {
    await inProbe.reached;
    expect(f.managed.custody.get(first.id)).toMatchObject({ state: 'reserved', openCodeProbe: key, access: 'write' });
    expect(await f.send(second.id, 'during probe')).toMatchObject({ delivery: 'held', error: expect.stringContaining('Unfinished programs') });
    expect(f.starts).toHaveLength(0);
    expect(f.input).toEqual([]);
  } finally { letProbeFinish.open(); }
  const firstSend = await sending;
  const ready = await f.ready(0);
  expect(await f.send(second.id, 'after handover')).toMatchObject({ delivery: 'held', error: expect.stringContaining('Unfinished programs') });
  f.dispatch(ready);
  expect(await f.send(second.id, 'after dispatch')).toMatchObject({ delivery: 'held', error: expect.stringContaining('Unfinished programs') });
  expect(f.starts.map(start => start.spec.osId)).toEqual([first.id]);
  expect(f.input).toEqual([first.id]);
  ready.finish({ state: 'finished' });
  await waitFor(() => f.managed.actionOutcome(firstSend.id)?.settled || undefined);
  const next = await f.send(second.id, 'after release');
  const nextReady = await f.ready(1);
  f.dispatch(nextReady);
  expect(next.delivery).toBe('acknowledged');
  expect(f.input).toEqual([first.id, second.id]);
  nextReady.finish({ state: 'finished' });
});

it('lets a different writer proceed with retained probe custody and lets the original agent send after attestation on reopen', async () => {
  const f = setup(), owner = f.create('opencode'), other = f.create('codex'), probe = randomUUID();
  const actionId = f.seedCrash(owner, probe);
  await f.reopen();
  const record = f.managed.custody.get(owner.id)!;
  expect(record).toMatchObject({ actionId, openCodeProbe: probe, state: 'cleanup-pending', submitted: false });
  expect(f.managed.get(owner.id).execution).toBe('unknown');
  await expect(f.send(owner.id, 'before attestation')).rejects.toThrow(/Unfinished programs.*send again.*also checks it with Windows/);
  const next = await f.send(other.id, 'separate writer');
  const ready = await f.ready(0);
  f.dispatch(ready);
  expect(f.input).toEqual([other.id]);
  ready.finish({ state: 'finished' });
  await waitFor(() => f.managed.actionOutcome(next.id)?.settled || undefined);
  const inspected = await f.managed.inspectCustody(owner.id, actionId, record.revision);
  expect(f.managed.attestCustody(owner.id, actionId, inspected.revision, 'Independently confirmed the fixture job ended.', true).state).toBe('attested');
  expect(f.managed.get(owner.id)).toMatchObject({ execution: 'interrupted', exitConfirmedFor: actionId });
  expect(f.managed.snapshot(owner.id).actions.find(action => action.id === actionId)?.delivery).not.toBe('acknowledged');
  const fresh = await f.send(owner.id, 'a deliberate new send');
  const freshReady = await f.ready(1);
  f.dispatch(freshReady);
  expect(fresh.delivery).toBe('acknowledged');
  expect(f.input).toEqual([other.id, owner.id]);
  freshReady.finish({ state: 'finished' });
});

it('refuses handover while the probe still owns the launch even if preflight returns', async () => {
  const key = randomUUID();
  const f = setup(async spec => {
    spec.openCodeProbeCustody!.reserve(key);
    spec.openCodeProbeCustody!.retain(key);
  });
  const owner = f.create('opencode');
  expect(await f.send(owner.id, 'held before handover')).toMatchObject({
    delivery: 'failed', error: 'The OpenCode safety check still owns this launch. Nothing was sent.',
  });
  expect(f.managed.custody.get(owner.id)).toMatchObject({ state: 'cleanup-pending', openCodeProbe: key });
  expect(f.starts).toEqual([]);
  expect(f.input).toEqual([]);
});
