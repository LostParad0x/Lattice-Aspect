import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
// This file exercises OpenCode's ACP adapter through the managed service, not a hand-written RuntimeHandle. Repository
// evidence is outside its narrow adapter/attention assertions and is made deterministically unavailable like carry-on.
vi.mock('../lib/evidence.js', async original => ({ ...await original<object>(), treeEvidence: async () => undefined, writerRootEvidence: async () => undefined, handoffEvidence: async () => ({ commits: [] }) }));
import { OpenCodeManagedAdapter } from '../agents/managed/opencode.js';
import { call, testApp, waitFor } from './helpers.js';
import type { ManagedConfig } from '../../shared/unified.js';
import type { Project } from '../../shared/types.js';

const FIXTURE = path.join(__dirname, 'fixtures', 'fake-opencode.mjs');
const MODEL = 'lattice-local-fixture/model';
const ORIGIN = 'http://127.0.0.1:4871';
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0)) await close(); });

const calls = (root: string): Array<Record<string, unknown>> => {
  const file = path.join(root, 'opencode-calls.jsonl');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>) : [];
};

function setup(mode = 'ok') {
  const h = testApp(); void h.ctx.rooms.stop();
  const work = path.join(h.root, 'work'); fs.mkdirSync(work);
  fs.mkdirSync(path.join(h.config.dataDir, 'managed-opencode'), { recursive: true });
  h.config.local = { ...h.config.local, endpoints: [{ id: 'fixture', label: 'Fixture', baseUrl: 'http://127.0.0.1:8999/v1', healthPath: '/v1/models', startTimeoutSec: 5 }] };
  const at = new Date().toISOString();
  h.ctx.store.state.projects.push({ id: 'opencode-carry-on', name: 'OpenCode carry-on fixture', kind: 'software', description: '', rootPath: work, tags: [], archived: false, createdAt: at, updatedAt: at } satisfies Project);
  const adapter = new OpenCodeManagedAdapter({
    bin: { path: process.execPath, prefixArgs: [FIXTURE, `--fixture-mode=${mode}`], needsShell: false, identityFiles: [FIXTURE] },
    env: { PATH: process.env.PATH, PATHEXT: process.env.PATHEXT, SYSTEMROOT: process.env.SYSTEMROOT, WINDIR: process.env.WINDIR, COMSPEC: process.env.COMSPEC },
    privateProfile: osId => ({ path: path.join(h.config.dataDir, 'managed-opencode', 'profiles', osId), root: path.join(h.config.dataDir, 'managed-opencode'), owned: true }),
    privateRoom: true, testOnlyLauncher: true, conformanceFixture: true,
    localRoute: { providerId: 'lattice-local-fixture', modelId: 'model', baseUrl: 'http://127.0.0.1:8999/v1' },
  });
  const managed = h.ctx.agents.managed!;
  const deps = (managed as unknown as { deps: Record<string, unknown> }).deps;
  deps.adapters = { ...(deps.adapters as Record<string, unknown> | undefined), opencode: adapter };
  deps.checkWriter = async () => undefined;
  deps.inspectProcess = async () => ({ state: 'gone' });
  const config = (more: Partial<ManagedConfig> = {}): ManagedConfig => ({ model: MODEL, localEndpoint: 'fixture', effort: 'high', access: 'standard', network: 'on', policy: 'review', approvals: 'ask', trustRuntime: true, ...more });
  const create = (more: Partial<ManagedConfig> = {}) => managed.create({ idempotencyKey: randomUUID(), provider: 'opencode', title: 'OpenCode carry-on fixture', projectId: 'opencode-carry-on', config: config(more) });
  cleanups.push(() => managed.shutdown());
  return { ...h, work, managed, config, create };
}

describe('OpenCode ACP limits, controls, and carry-on', () => {
  it('carries an actual redacted ACP rate refusal through ManagedSessions attention and the read-only carry-on offer', async () => {
    const h = setup('mcpecho-limit'), session = h.create();
    const sent = await h.managed.send(session.id, { idempotencyKey: randomUUID(), text: 'Continue the settings task.' });
    await waitFor(() => h.managed.actionOutcome(sent.id)?.settled ? true : undefined, 20_000);
    const action = h.managed.snapshot(session.id).actions.find(item => item.id === sent.id)!;
    expect(action).toMatchObject({ delivery: 'unknown', stage: 'terminal', terminalResult: { state: 'unknown' }, limit: { runtime: 'opencode', kind: 'rate', basis: 'words', outcome: 'unknown' } });
    expect(action.limit?.words).toContain('rate limit exceeded');
    const attention = await call(h.app, 'GET', '/api/orchestration/attention');
    expect(attention.status).toBe(200);
    expect(attention.json.items.find((item: any) => item.key === `managed-limit:${sent.id}`)).toMatchObject({ kind: 'provider-limit', agentKey: session.key, actions: ['open-conversation', 'carry-on'] });
    const offer = await call(h.app, 'GET', `/api/managed/sessions/${session.id}/carry-on`, undefined, { origin: ORIGIN });
    expect(offer.status).toBe(200);
    expect(offer.json).toMatchObject({ sessionId: session.id, actionId: sent.id, finding: { runtime: 'opencode', kind: 'rate', outcome: 'unknown' }, sourcePermissions: { access: 'standard', network: 'on', approvals: 'ask' } });
  }, 45_000);

  it('uses Within scope for a complete in-root ACP read, while a provider refusal remains a finished non-limit outcome', async () => {
    const h = setup(), scoped = h.create({ policy: 'workspace', approvals: 'scoped' });
    fs.writeFileSync(path.join(h.work, 'scoped.txt'), 'fixture');
    const allowed = await h.managed.send(scoped.id, { idempotencyKey: randomUUID(), text: '[scoped-read]' });
    await waitFor(() => h.managed.actionOutcome(allowed.id)?.settled ? true : undefined, 20_000);
    expect(calls(h.root).find(call => 'scopedReadPermission' in call)).toEqual({ scopedReadPermission: { outcome: { outcome: 'selected', optionId: 'once' } } });
    expect(h.managed.snapshot(scoped.id).requests.filter(request => request.actionId === allowed.id)).toEqual([]);
    expect(h.managed.get(scoped.id).effective?.enforcement).toEqual(expect.arrayContaining([expect.stringContaining('Within scope')]));

    const refused = h.create();
    const rejected = await h.managed.send(refused.id, { idempotencyKey: randomUUID(), text: '[refusal]' });
    await waitFor(() => h.managed.actionOutcome(rejected.id)?.settled ? true : undefined, 20_000);
    const action = h.managed.snapshot(refused.id).actions.find(item => item.id === rejected.id)!;
    expect(action).toMatchObject({ delivery: 'acknowledged', stage: 'terminal', terminalResult: { state: 'finished' } });
    expect(action.limit).toBeUndefined();
  }, 45_000);

  it('distinguishes a cooperative cancellation from a provider refusal, and cancels an actual post-Stop ACP request', async () => {
    const h = setup(), cancelled = h.create();
    const cancelSend = await h.managed.send(cancelled.id, { idempotencyKey: randomUUID(), text: '[slow]' });
    await waitFor(() => h.managed.get(cancelled.id).execution === 'running' ? true : undefined, 20_000);
    await h.managed.interrupt(cancelled.id, 'Pause everything, cancel', { cooperative: true });
    await waitFor(() => h.managed.actionOutcome(cancelSend.id)?.settled ? true : undefined, 20_000);
    const cancellation = h.managed.snapshot(cancelled.id).actions.find(item => item.id === cancelSend.id)!;
    expect(cancellation).toMatchObject({ stage: 'terminal', terminalResult: { state: 'interrupted' } });
    expect(cancellation.limit).toBeUndefined();

    // The requested fixture operation is an execute; give the real adapter a role that may ask about it rather than
    // refusing it at review-only admission, so the Stop path has an actual provider callback to cancel.
    const stopped = h.create({ policy: 'workspace' });
    const sent = await h.managed.send(stopped.id, { idempotencyKey: randomUUID(), text: '[ask-after-stop]' });
    const request = await waitFor(() => h.managed.snapshot(stopped.id).requests.find(item => item.actionId === sent.id && item.state === 'pending'), 20_000);
    await h.managed.interrupt(stopped.id);
    await waitFor(() => h.managed.actionOutcome(sent.id)?.settled ? true : undefined, 20_000);
    const closed = h.managed.snapshot(stopped.id).requests.find(item => item.id === request.id)!;
    expect(closed).toMatchObject({ state: 'resolved', receipt: 'The turn ended before an answer.' });
    await expect(h.managed.answer(request.id, request.binding, { decision: 'allow-once' })).rejects.toMatchObject({ code: 'STALE' });
    await waitFor(() => calls(h.root).find(call => 'afterStopPermission' in call));
    expect(calls(h.root).find(call => 'beforeStopPermission' in call)).toEqual({ beforeStopPermission: { outcome: { outcome: 'cancelled' } } });
    expect(calls(h.root).find(call => 'afterStopPermission' in call)).toEqual({ afterStopPermission: { outcome: { outcome: 'cancelled' } } });
    const stoppedAction = h.managed.snapshot(stopped.id).actions.find(item => item.id === sent.id)!;
    expect(stoppedAction).toMatchObject({ stage: 'terminal', terminalResult: { state: 'interrupted' } });
    expect(stoppedAction.limit).toBeUndefined();
    const attention = await call(h.app, 'GET', '/api/orchestration/attention');
    expect(attention.json.items.some((item: any) => item.key === `managed-limit:${cancelSend.id}` || item.key === `managed-limit:${sent.id}`)).toBe(false);
  }, 60_000);
});
