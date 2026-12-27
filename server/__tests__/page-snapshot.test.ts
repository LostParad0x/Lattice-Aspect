import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { describe, it, expect, afterEach } from 'vitest';
import { createApp, testApp, call, waitFor, submitLikeARuntime } from './helpers.js';
import { ManagedSessions } from '../agents/managed/service.js';
import type { RuntimeAdapter, RuntimeHandle, RuntimeSink, RuntimeSpec } from '../agents/managed/contract.js';
import type { ManagedSnapshot } from '../../shared/unified.js';

/**
 * The conversation snapshot the page fetches (package G, item 8): GET /api/managed/sessions/:id leaves each action's
 * context manifest out, which nothing on the page reads; the Context view reads one turn's through its own route. Every
 * other part is what snapshot() returns, the text of every send and the turns' evidence included.
 */
class Runtime implements RuntimeAdapter {
  id = 'page-snapshot-test';
  calls: Array<{ spec: RuntimeSpec; sink: RuntimeSink; finish: (result: Awaited<RuntimeHandle['done']>) => void; submitted: Promise<boolean> }> = [];
  models = async () => [{ id: 'fixture-model', label: 'Fixture model', efforts: ['high'], images: false }];
  start(spec: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
    let finish!: (result: Awaited<RuntimeHandle['done']>) => void;
    const done = new Promise<Awaited<RuntimeHandle['done']>>((r) => { finish = r; });
    const submitted = new Promise<boolean>((resolve) => queueMicrotask(() => { sink.binding(spec.nativeId ?? `native-${spec.osId}`, { requested: spec.config.policy, version: 'page-snapshot/1', runtime: {}, enforcement: ['fixture only'], limitations: ['not a real provider'], observedAt: new Date().toISOString(), verified: 'fixture-tested' }); void submitLikeARuntime(sink, (error) => finish({ state: 'failed', error }), () => sink.acknowledged(`work-${spec.actionId}`)).then(resolve); }));
    this.calls.push({ spec, sink, finish, submitted });
    return { generation: spec.generation ?? randomUUID(), done, cleanupCause: () => 'cooperative' as const, interrupt: async () => { finish({ state: 'interrupted' }); return 'fixture'; }, close: async () => { finish({ state: 'unknown' }); } };
  }
}
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0)) await close(); });

describe('the snapshot the page fetches', () => {
  it('leaves out each action\'s context manifest, keeps everything else, and the turn\'s context stays readable by its route', async () => {
    const notes = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`note-${i}.md`, `Fact ${i}\n`.repeat(20)]));
    const h = testApp({ vault: true, vaultFiles: notes });
    const dirs = Object.fromEntries(['claudeProjects', 'codexSessions', 'claudeApp', 'claudeSessions'].map((key) => { const dir = path.join(h.root, 'providers', key); fs.mkdirSync(dir, { recursive: true }); return [key, dir]; }));
    Object.assign(h.ctx.agents, { dirs, claudeLiveFn: async () => [] });
    const runtime = new Runtime(), managed = new ManagedSessions({ config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, checkWriter: async () => undefined, adapters: { codex: runtime, claude: runtime } });
    h.ctx.agents.managed = managed; cleanups.push(() => managed.shutdown());
    const app = createApp(h.ctx), s = managed.create({ idempotencyKey: randomUUID(), provider: 'codex', title: 'Snapshot', config: { model: 'fixture-model', policy: 'review', trustRuntime: true } });
    managed.context(s.id, Object.keys(notes).map((file) => ({ kind: 'file' as const, root: 'vault', path: file, reason: `the owner chose ${file} for this agent` })), 'Use these notes');
    for (const [i, text] of ['first message', 'second message'].entries()) {
      await managed.send(s.id, { idempotencyKey: `page-snapshot-${i}`, text }); await runtime.calls[i]!.submitted;
      runtime.calls[i]!.finish({ state: 'finished' }); await waitFor(() => managed.get(s.id).execution === 'finished' && !managed.get(s.id).activeAction);
    }
    const inProcess = managed.snapshot(s.id);
    expect(inProcess.actions.filter(a => a.contextManifest)).toHaveLength(2);
    const fetched = await call(app, 'GET', `/api/managed/sessions/${s.id}?cursor=0`);
    expect(fetched.status).toBe(200);
    const page = fetched.json as ManagedSnapshot;
    expect(page.actions.some(a => 'contextManifest' in a)).toBe(false);
    // everything else as snapshot() returns it: the sends' text and delivery, the evidence, the events and the session
    const without = (snap: ManagedSnapshot) => ({ ...snap, actions: snap.actions.map(({ contextManifest: _m, ...a }) => a) });
    expect(page).toEqual(JSON.parse(JSON.stringify(without(inProcess))));
    expect(page.actions.map(a => [a.text, a.delivery, !!a.evidence?.before, !!a.contextId, a.contextSubmitted])).toEqual([['first message', 'acknowledged', true, true, true], ['second message', 'acknowledged', true, true, false]]);
    // the Context view's own route still reads the manifest of the turn that carried it
    const context = await call(app, 'GET', `/api/managed/actions/${page.actions[0]!.id}/context`);
    expect(context.status).toBe(200);
    expect(context.json.manifest.entries).toHaveLength(12);
    expect(context.json.submittedOnThisTurn).toBe(true);
    // what each fetch no longer carries, for the record
    const saved = JSON.stringify(inProcess.actions).length - JSON.stringify(page.actions).length;
    expect(saved).toBeGreaterThan(2 * 12 * 50);
  });
});
