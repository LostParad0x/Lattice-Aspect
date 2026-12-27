import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hono, type Context } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LatticePersistenceOwner } from '../../db/persistence-owner.js';
import { coded } from '../../lib/http.js';
import { DEFAULT_NATIVE_HOST_FLAGS } from '../../native-hosts/flags.js';
import { createManagedWakeDispatchAdapter, type ManagedSessionLike, type ManagedWakeTarget, type ScopedWorkerProvisionRequest } from './live-bridges.js';
import { createAppHumanOwnerVerifier } from './owner-verifier.js';
import { registerSwarmRoutes, type SwarmNativeHostsLike, type SwarmStateResponse } from './routes.js';
import { OrchestrationV2Facade, OrchestrationV2FacadeError } from './service-facade.js';

/**
 * The Swarm redesign, phase 2 (2026-12-09): the engine's refusals come back as 4xx with a plain message, a Start the
 * engine refuses leaves no Draft behind, the person's choice of where new agents work reaches the provisioner, and the
 * state says when the engine is still starting.
 */
const TOKEN = 'swarm-refusals-approval-token-0123456789';
const ORIGIN = 'http://127.0.0.1:4871';
const owners: LatticePersistenceOwner[] = [];
const dirs: string[] = [];
afterEach(async () => {
  while (owners.length) await owners.pop()!.close();
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

const headers = { 'content-type': 'application/json', origin: ORIGIN, 'x-agentic-os-approval': TOKEN };
const requireApproval = (c: Context) => {
  const asked = c.req.header('x-agentic-os-approval'); if (asked !== TOKEN) throw coded('Not approved.', 'FORBIDDEN');
};
const grant = () => ({ expiresAt: new Date(Date.now() + 3_600_000).toISOString(), maxAgents: 4, maxParallel: 2, maxDispatches: 10, allowScopedWorkers: true, allowedTools: ['assign_lead', 'provision_worker', 'dispatch_task'] });

async function harness(provision: (req: ScopedWorkerProvisionRequest) => ReturnType<NonNullable<ConstructorParameters<typeof OrchestrationV2Facade>[0]['provisionScopedWorker']>>, hostsOver: Partial<SwarmNativeHostsLike> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-refusals-'));
  dirs.push(dir);
  const owner = await LatticePersistenceOwner.open(dir);
  owners.push(owner);
  const sessions: Array<ManagedSessionLike & { execution: string }> = [];
  const managed: ManagedWakeTarget = { list: () => sessions, send: vi.fn(async () => ({ id: 'act_1', delivery: 'acknowledged' })), interrupt: vi.fn(async () => ({ ok: true, confirmed: true })), cancel: vi.fn() };
  const box: { current?: OrchestrationV2Facade } = {};
  const facade = new OrchestrationV2Facade({
    db: owner.db,
    verifyHumanOwner: createAppHumanOwnerVerifier({ expectedApprovalToken: () => TOKEN, expectedOwnerId: 'owner' }),
    wakeAdapter: createManagedWakeDispatchAdapter({ getManaged: () => managed, getWakeNegotiator: () => box.current?.wakeNegotiator }),
    getManaged: () => managed,
    provisionScopedWorker: provision,
  });
  box.current = facade;
  const hosts: SwarmNativeHostsLike = { flags: { ...DEFAULT_NATIVE_HOST_FLAGS, shadowDb: true, orchestrationV2: true }, orchestrationV2: facade, revisionReviews: undefined, worktreePool: undefined, supervisedRuntimeHost: undefined, ...hostsOver };
  const app = new Hono();
  registerSwarmRoutes(app, { getNativeHosts: () => hosts, getManaged: () => managed, getProjects: () => [{ id: 'proj-a', name: 'Lodestone' }], getIssues: () => undefined, getPause: () => undefined, requireApproval });
  return { app, facade, sessions };
}

const start = (app: Hono, body: Record<string, unknown> = {}) => app.request('/native-hosts/swarm/runs', {
  method: 'POST', headers,
  body: JSON.stringify({ title: 'Gamepad menus', projectId: 'proj-a', initialStatus: 'pending', grant: grant(), leadMode: 'scoped', leadSpec: { label: 'Coordinator', provider: 'claude' }, ...body }),
});

describe('a Start the engine refuses', () => {
  it('no model set up: 409 with the plain sentence, and the run it made is cancelled, not left as a Draft', async () => {
    const h = await harness(() => { throw new OrchestrationV2FacadeError('UNAVAILABLE', 'No configured model is available for Claude on this PC, so a new agent on it can’t join. Pick another runtime, or set it up in Agents first.'); });
    const res = await start(h.app);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'UNAVAILABLE', error: expect.stringMatching(/^No configured model is available for Claude on this PC/) });
    const runs = h.facade.runs.listRuns({});
    expect(runs).toHaveLength(1);
    expect(runs[0]!.status).toBe('cancelled');
    expect(h.facade.isRunStopped(runs[0]!.id)).toBe(true);
  });

  it('a runtime that refuses the configuration: 422, never a 500', async () => {
    const h = await harness(() => { throw coded('That runtime does not take this configuration.', 'UNSUPPORTED'); });
    const res = await start(h.app);
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ code: 'UNSUPPORTED', error: 'That runtime does not take this configuration.' });
  });

  it('a runtime that can’t be kept to its copy when the person asked for that: 409 with the plain sentence', async () => {
    const { scopedAgentConfig } = await import('./live-bridges.js');
    const h = await harness((req) => { scopedAgentConfig('grok', 'm', 'coordinate', req, undefined); throw new Error('not reached'); });
    const res = await start(h.app, { newAgentAccess: 'restricted', leadSpec: { label: 'Coordinator', provider: 'grok' } });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toMatch(/^Grok can’t be kept to its own copy on this PC/);
  });
});

describe('where new agents work reaches the provisioner', () => {
  it('kept to their own copy: the Coordinator and every worker are asked for Project Restricted; absent, nothing is asked', async () => {
    const asked: ScopedWorkerProvisionRequest[] = [];
    let n = 0;
    const h = await harness((req) => {
      asked.push(req);
      n += 1;
      const session = { id: `sess-${n}`, title: `Scoped ${n}`, provider: req.provider ?? 'claude', projectId: 'proj-a', cwd: `C:/wt/${n}`, configVersion: 1, execution: 'idle' };
      h0.sessions.push(session);
      return { session, worktreePath: `C:/wt/${n}` };
    });
    const h0 = h;
    const res = await start(h.app, { newAgentAccess: 'restricted' });
    expect(res.status).toBe(200);
    const { run } = await res.json() as { run: { id: string } };
    const worker = await h.app.request(`/native-hosts/swarm/runs/${run.id}/workers`, { method: 'POST', headers, body: JSON.stringify({ label: 'Builder 1', provider: 'claude', role: 'edit' }) });
    expect(worker.status).toBe(200);
    expect(asked.map((r) => r.access)).toEqual(['restricted', 'restricted']);
    // the Coordinator is no longer forced offline: its network follows the configuration, not the request
    expect(asked[0]!.network).toBeUndefined();

    const open = await start(h.app, { title: 'Second' });
    expect(open.status).toBe(200);
    expect(asked[2]!.access).toBeUndefined();
  });
});

describe('the engine still starting', () => {
  it('the state says starting, then failed with its reason, so the screen never says swarms are off when they are not', async () => {
    const h = await harness(() => { throw new Error('unused'); }, { orchestrationV2: undefined, orchestrationV2Phase: { phase: 'starting' } });
    const st = await (await h.app.request('/native-hosts/swarm/state')).json() as SwarmStateResponse;
    expect(st).toMatchObject({ orchestrationEnabled: false, orchestrationPhase: 'starting' });
    const failed = await harness(() => { throw new Error('unused'); }, { orchestrationV2: undefined, orchestrationV2Phase: { phase: 'failed', reason: 'Shared LatticeDb writer lock unavailable.' } });
    const st2 = await (await failed.app.request('/native-hosts/swarm/state')).json() as SwarmStateResponse;
    expect(st2).toMatchObject({ orchestrationEnabled: false, orchestrationPhase: 'failed', orchestrationProblem: 'Shared LatticeDb writer lock unavailable.' });
    const ready = await (await h.app.request('/native-hosts/swarm/state')).json() as SwarmStateResponse;
    expect(ready.orchestrationPhase).toBe('starting');
  });
});
