import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { call, createApp, submitLikeARuntime, testApp, waitFor } from './helpers.js';
import { ManagedSessions } from '../agents/managed/service.js';
import type { RuntimeAdapter, RuntimeHandle, RuntimeSink, RuntimeSpec } from '../agents/managed/contract.js';
import type { ManagedConfig, ManagedSession } from '../../shared/unified.js';

/**
 * The model and reasoning level picked in an agent's own chat (the owner, 2026-12-23): at once when it is idle, before its next
 * reply when it is busy, and never anything but the model and the level.
 */
class Adapter implements RuntimeAdapter {
  id = 'choose-model-test';
  calls: Array<{ spec: RuntimeSpec; finish: (state: 'finished' | 'interrupted') => void }> = [];
  models = async () => [{ id: 'one', label: 'One', efforts: ['low', 'high'], images: false }, { id: 'two', label: 'Two', efforts: ['low', 'high'], images: false }];
  start(spec: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
    let finish!: (result: Awaited<RuntimeHandle['done']>) => void;
    const done = new Promise<Awaited<RuntimeHandle['done']>>((r) => { finish = r; });
    this.calls.push({ spec, finish: (state) => finish({ state }) });
    queueMicrotask(() => {
      sink.binding(spec.nativeId ?? `native-${spec.osId}`, { requested: spec.config.policy, version: 'choose/1', runtime: {}, enforcement: ['fixture'], limitations: [], observedAt: new Date().toISOString(), verified: 'supported' });
      void submitLikeARuntime(sink, () => finish({ state: 'failed' }), () => sink.acknowledged(`turn-${spec.actionId}`));
    });
    return { generation: spec.generation ?? randomUUID(), done, cleanupCause: () => 'cooperative' as const, interrupt: async () => { finish({ state: 'interrupted' }); return 'stopped'; }, close: async () => undefined } as RuntimeHandle;
  }
}
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0)) await close(); });
function setup(extra: { configureProblem?: (s: ManagedSession, next: ManagedConfig) => string | undefined } = {}, local?: Partial<ManagedConfig>) {
  const adapter = new Adapter(), h = testApp({ vault: true });
  if (local) h.config.local = { ...h.config.local!, endpoints: ['desk', 'workstation'].map((id) => ({ id, label: id, host: '127.0.0.1', port: 9 })) } as typeof h.config.local;
  const dirs = Object.fromEntries(['claudeProjects', 'codexSessions', 'claudeApp', 'claudeSessions'].map((key) => { const dir = path.join(h.root, 'providers', key); fs.mkdirSync(dir, { recursive: true }); return [key, dir]; }));
  Object.assign(h.ctx.agents, { dirs, claudeLiveFn: async () => [] });
  const deps = { config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, checkWriter: async () => undefined, adapters: { claude: adapter, codex: adapter, local: adapter }, ...extra };
  const managed = new ManagedSessions(deps); h.ctx.agents.managed = managed;
  cleanups.push(() => managed.shutdown());
  const s = managed.create({ idempotencyKey: randomUUID(), provider: local ? 'local' : 'codex', title: 'Agent', config: { model: 'one', effort: 'low', policy: 'review', trustRuntime: true, ...local } });
  const send = (text: string) => managed.send(s.id, { idempotencyKey: randomUUID(), text });
  return { ...h, deps, adapter, managed, s, send, app: createApp(h.ctx), headers: { origin: 'http://127.0.0.1:4871', 'x-agentic-os-approval': h.ctx.orchestration.approvalToken } };
}
const tuned = (c: Pick<ManagedConfig, 'model' | 'effort'>) => [c.model, c.effort];

describe('choosing the model and reasoning level in an agent’s chat', () => {
  it('an idle agent takes it at once, its permissions stay as they are, and its next reply runs with it', async () => {
    const h = setup(), { model: _m, effort: _e, ...rest } = h.managed.get(h.s.id).config;
    const after = h.managed.chooseModel(h.s.id, { model: 'one', effort: 'high' });
    expect(tuned(after.config)).toEqual(['one', 'high']);
    expect(after.nextModel).toBeUndefined();
    const { model: _m2, effort: _e2, ...restAfter } = after.config;
    expect(restAfter).toEqual(rest);
    await h.send('go');
    expect(tuned(h.adapter.calls[0]!.spec.config)).toEqual(['one', 'high']);
  });
  it('no level is the model’s own default', () => {
    const h = setup();
    expect('effort' in h.managed.chooseModel(h.s.id, { model: 'two' }).config).toBe(false);
  });
  it('picked during a reply: that reply keeps what it was sent with, and the message already waiting goes out with the new choice', async () => {
    const h = setup();
    await h.send('first');
    const queued = await h.send('second');
    expect(queued.delivery).toBe('pending');
    const kept = h.managed.chooseModel(h.s.id, { model: 'two', effort: 'high' });
    expect(tuned(kept.config)).toEqual(['one', 'low']);
    expect(kept.nextModel).toEqual({ model: 'two', effort: 'high' });
    h.adapter.calls[0]!.finish('finished');
    await waitFor(() => h.adapter.calls.length === 2);
    expect(tuned(h.adapter.calls[0]!.spec.config)).toEqual(['one', 'low']);
    expect(tuned(h.adapter.calls[1]!.spec.config)).toEqual(['two', 'high']);
    await waitFor(() => h.managed.snapshot(h.s.id).actions.find((a) => a.id === queued.id)?.delivery === 'acknowledged');
    expect(h.managed.get(h.s.id).nextModel).toBeUndefined();
    expect(tuned(h.managed.get(h.s.id).config)).toEqual(['two', 'high']);
  });
  it('is taken on when the reply ends with nothing waiting, and picking the current one again drops a kept choice', async () => {
    const h = setup();
    await h.send('first');
    h.managed.chooseModel(h.s.id, { model: 'two' });
    expect(h.managed.chooseModel(h.s.id, { model: 'one', effort: 'low' }).nextModel).toBeUndefined();
    h.managed.chooseModel(h.s.id, { model: 'one', effort: 'high' });
    h.adapter.calls[0]!.finish('finished');
    await waitFor(() => h.managed.get(h.s.id).config.effort === 'high');
    expect(h.managed.get(h.s.id).nextModel).toBeUndefined();
  });
  it('a kept choice nothing took on yet, as a restart leaves it, goes with the next message', async () => {
    const h = setup();
    await h.send('first');
    h.managed.chooseModel(h.s.id, { model: 'two', effort: 'high' });
    h.adapter.calls[0]!.finish('finished');
    await waitFor(() => !h.managed.get(h.s.id).nextModel);
    // as a restart between the reply's end and the choice being taken on leaves it
    h.managed.get(h.s.id).nextModel = { model: 'one', effort: 'high' };
    await h.send('second');
    expect(tuned(h.adapter.calls[1]!.spec.config)).toEqual(['one', 'high']);
  });
  it('a choice that can no longer be used is dropped, the agent keeps its model and the conversation says why', async () => {
    let refuse = false;
    const h = setup({ configureProblem: () => (refuse ? 'That model is gone.' : undefined) });
    await h.send('first');
    h.managed.chooseModel(h.s.id, { model: 'two' });
    refuse = true;
    h.adapter.calls[0]!.finish('finished');
    await waitFor(() => !h.managed.get(h.s.id).nextModel);
    expect(h.managed.get(h.s.id)).toMatchObject({ config: { model: 'one', effort: 'low' }, modelNote: expect.stringContaining('That model is gone.') });
    // still said while other replies run, and gone once the person writes again
    refuse = false;
    await h.send('second');
    expect(h.managed.get(h.s.id).modelNote).toBeUndefined();
  });
  it('a local model runs on the server that has it, also when only the server changes during a reply (2026-12-23)', async () => {
    const h = setup({}, { model: 'strata:a' });
    expect(() => h.managed.chooseModel(h.s.id, { model: 'strata:b', localEndpoint: 'gone' })).toThrow(/not in the list any more/);
    // the first server is the one an agent with none recorded runs on: naming it changes nothing
    expect(h.managed.chooseModel(h.s.id, { model: 'strata:a', effort: 'low', localEndpoint: 'desk' })).toMatchObject({ configVersion: 1 });
    expect(h.managed.chooseModel(h.s.id, { model: 'strata:b', localEndpoint: 'workstation' }).config).toMatchObject({ model: 'strata:b', localEndpoint: 'workstation' });
    await h.send('first');
    expect(h.managed.chooseModel(h.s.id, { model: 'strata:b', localEndpoint: 'desk' }).nextModel).toEqual({ model: 'strata:b', localEndpoint: 'desk' });
    h.adapter.calls[0]!.finish('finished');
    await waitFor(() => h.managed.get(h.s.id).config.localEndpoint === 'desk');
    const taken = h.managed.get(h.s.id);
    expect(taken.nextModel).toBeUndefined();
    const version = taken.configVersion;
    await h.send('second');
    expect(h.adapter.calls[1]!.spec.config).toMatchObject({ model: 'strata:b', localEndpoint: 'desk' });
    expect(h.managed.get(h.s.id).configVersion).toBe(version);
    const other = setup();
    expect(() => other.managed.chooseModel(other.s.id, { model: 'two', localEndpoint: 'desk' })).toThrow(/local model server/);
  });
  it('the route takes a model and a level only, from the page', async () => {
    const h = setup(), url = `/api/managed/sessions/${h.s.id}/model`;
    const post = (body: unknown, headers: Record<string, string> = h.headers) => call(h.app, 'POST', url, body, headers);
    expect((await post({ model: 'one', effort: 'high', access: 'standard' })).status).toBe(400);
    expect((await post({ model: 'one', effort: 'high' }, { origin: h.headers.origin })).status).toBe(403);
    expect(h.managed.get(h.s.id).config.effort).toBe('low');
    expect((await post({ model: 'one', effort: 'high' })).status).toBe(200);
    expect(h.managed.get(h.s.id).config.effort).toBe('high');
  });
});
