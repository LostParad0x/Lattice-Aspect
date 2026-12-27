import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { submitLikeARuntime, testApp, waitFor } from './helpers.js';
import { ManagedSessions } from '../agents/managed/service.js';
import { claudeRequestParts } from '../agents/managed/claude.js';
import type { RuntimeAdapter, RuntimeHandle, RuntimeSink, RuntimeSpec } from '../agents/managed/contract.js';
import type { RequestParts, RuntimeAnswer } from '../../shared/unified.js';
import { canonical, sha256 } from '../orchestration/dispatch.js';

/**
 * A request's parts are presentation only (2026-12-01, after the third real turn drew an Edit's arguments as raw JSON): the
 * same Edit request, with its file parts and without them, is bound to the same arguments (the digest the service checks a
 * reused request identity against), keeps the same detail, decisions and title, and is answered with exactly the same
 * decision; a runtime that resends the request with other parts but the same arguments is not taken for a changed one.
 */
class FixtureAdapter implements RuntimeAdapter {
  id = 'parts-test';
  calls: Array<{ spec: RuntimeSpec; sink: RuntimeSink; finish: (r: Awaited<RuntimeHandle['done']>) => void; submitted: Promise<boolean> }> = [];
  answers: RuntimeAnswer[] = [];
  models = async () => [{ id: 'fixture-model', label: 'Fixture model', efforts: ['high'], images: false }];
  start(spec: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
    let finish!: (r: Awaited<RuntimeHandle['done']>) => void;
    const done = new Promise<Awaited<RuntimeHandle['done']>>((r) => { finish = r; });
    let submittedNow!: (ok: boolean) => void;
    const submitted = new Promise<boolean>((resolve) => { submittedNow = resolve; });
    const handle = { generation: spec.generation ?? randomUUID(), done, cleanupCause: () => 'cooperative' as const, interrupt: async () => { finish({ state: 'interrupted' }); return 'receipt'; }, close: async () => { finish({ state: 'unknown' }); } };
    this.calls.push({ spec, sink, finish, submitted });
    queueMicrotask(() => {
      sink.binding(spec.nativeId ?? `native-${spec.osId}`, { requested: spec.config.policy, version: 'parts-test/1', runtime: {}, enforcement: ['fixture only'], limitations: ['not a real provider'], observedAt: new Date().toISOString(), verified: 'fixture-tested' });
      void submitLikeARuntime(sink, (error) => finish({ state: 'failed', error }), () => sink.acknowledged(`work-${spec.actionId}`)).then(submittedNow);
    });
    return handle;
  }
  request(at: number, id: string, args: Record<string, unknown>, parts?: RequestParts) {
    const c = this.calls[at]!;
    c.sink.request({ id, nativeTurnId: `work-${c.spec.actionId}`, itemId: `tool-${id}`, kind: 'approval', title: 'Allow Edit?', scope: c.spec.cwd, args, detail: JSON.stringify(args), ...(parts ? { parts } : {}), questions: [], decisions: ['allow-once', 'deny', 'cancel'], respond: async (answer) => { this.answers.push(answer); return 'sent'; } });
  }
}

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0)) await close(); });

describe('a request’s parts do not touch what its decision is bound to', () => {
  it('binds the same arguments, detail and decisions with parts or without, and sends the same decision', async () => {
    const h = testApp({ vault: true, vaultFiles: { 'selected.md': 'fact' } });
    const dirs = Object.fromEntries(['claudeProjects', 'codexSessions', 'claudeApp', 'claudeSessions'].map((key) => { const dir = path.join(h.root, 'providers', key); fs.mkdirSync(dir, { recursive: true }); return [key, dir]; }));
    Object.assign(h.ctx.agents, { dirs, claudeLiveFn: async () => [] });
    const adapter = new FixtureAdapter();
    const managed = new ManagedSessions({ config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, checkWriter: async () => undefined, adapters: { claude: adapter, codex: adapter } } as never);
    cleanups.push(() => managed.shutdown());
    const args = { file_path: 'C:\\Temp\\proj\\src\\app.js', old_string: "const name = 'World';", new_string: "const name = 'Lattice';", replace_all: false };
    const parts = claudeRequestParts('Edit', args)!;
    expect(parts.file).toBe(args.file_path);
    const open = async (key: string, n: number) => {
      const s = managed.create({ idempotencyKey: randomUUID(), provider: 'codex', title: key, config: { model: 'fixture-model', policy: 'review', trustRuntime: true } });
      await managed.send(s.id, { idempotencyKey: key, text: 'go' });
      await waitFor(() => adapter.calls.length === n);
      await adapter.calls[n - 1]!.submitted;
      return s;
    };
    const plain = await open('plain', 1);
    adapter.request(0, 'n1', { ...args });
    await waitFor(() => managed.get(plain.id).execution === 'awaiting-approval');
    const withParts = await open('parts', 2);
    adapter.request(1, 'n2', { ...args }, parts);
    await waitFor(() => managed.get(withParts.id).execution === 'awaiting-approval');
    const a = managed.snapshot(plain.id).requests[0]!, b = managed.snapshot(withParts.id).requests[0]!;
    // the bytes the decision is bound to: the arguments' digest, the same with parts or without
    expect(b.argsDigest).toBe(a.argsDigest);
    expect(b.argsDigest).toBe(sha256(canonical(args)));
    expect([b.title, b.detail, b.decisions, b.kind]).toEqual([a.title, a.detail, a.decisions, a.kind]);
    expect(a.parts).toBeUndefined();
    expect(b.parts).toEqual(parts);
    // the same request identity resent with other parts but the same arguments is the same request, not a changed one
    expect(() => adapter.request(1, 'n2', { ...args }, { ...parts, changes: [{ old: 'x', new: 'y' }] })).not.toThrow();
    expect(managed.snapshot(withParts.id).requests).toHaveLength(1);
    // and with other arguments it is refused, parts or not, as before
    expect(() => adapter.request(1, 'n2', { ...args, new_string: 'other' }, parts)).toThrow('The AI tool sent different details for a request it already made.');
    await managed.answer(b.id, b.binding, { decision: 'allow-once' });
    await managed.answer(a.id, a.binding, { decision: 'allow-once' });
    expect(adapter.answers).toEqual([{ decision: 'allow-once' }, { decision: 'allow-once' }]);
  });
});
