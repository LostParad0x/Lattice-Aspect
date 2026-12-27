import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { call, ownerAct, testApp } from '../../../__tests__/helpers.js';
import { createRemoteApp } from '../../../app.js';
import { ModuleRegistry } from '../../../modules/registry.js';
import { moduleOffText } from '../../../../shared/modules.js';
import { collaborationModule } from '../../module.js';
import { fixture, snapshot } from '../../projects/__tests__/standin.js';
import { AGENT_DOOR_ALLOWED, attachAgents } from '../routes.js';
import { attachSource } from '../../source/routes.js';
import { attachWork } from '../../work/routes.js';

/**
 * The agents' routes (package 5A) on disposable apps, the engine a stand-in through the supervisor's seam (package 2E's,
 * unchanged; the agents' ops answered by a wrapper on its child, as the room's test does): the exact route list; the
 * approval token and Origin on every change, checked before its body, read from the module's own route list; the module
 * switched off; bounds and ids before the engine is asked; how the host's refusal is answered; the door.
 *
 * Caps: no process (the stand-in engine is in memory), no network; temporary data folders only.
 */

const APPROVAL_TEXT = 'This action requires the current Lattice Aspect page. Reload after a service restart.';
const DOOR_TEXT = 'Offering agents, asking them for work and retrying runs happen only in Lattice Aspect on the PC.';
const HOST = 'pc.example.ts.net', LOGIN = 'owner@example.com', DOOR_ORIGIN = `https://${HOST}`;
const SP = `sp_${'0'.repeat(32)}`;
const RUN = `run_${'1'.repeat(32)}`;
const PERSON = `pid1_${'A'.repeat(43)}`;
const DEVICE = '12D3KooWQYhTNQdmr3ArTeUHRYzFg94BKyTkoWBDWez9kSCVe2Xo';

function agentRoutes(ctx: Parameters<ModuleRegistry['owned']>[1]) {
  return new ModuleRegistry({ collaboration: true }, [collaborationModule]).owned(collaborationModule, ctx)
    .filter((r) => r.path.startsWith('/collab/projects/:id/agents') || r.path.startsWith('/collab/projects/:id/runs'))
    .map((r) => ({ ...r, url: `/api${r.path.replace(':id', SP).replace(':run', RUN).replace(':agent', 'alpha')}` }));
}

function answerAgentOps(f: Awaited<ReturnType<typeof fixture>>, answer: (op: string, body: Record<string, unknown>) => unknown) {
  const child = f.world.current!;
  const asked: Array<{ op: string; body: Record<string, unknown> }> = [];
  const send = child.send.bind(child);
  child.send = (message: unknown, callback?: (error: Error | null) => void) => {
    const m = message as { kind?: string; id?: string; op?: string; body?: Record<string, unknown> };
    if (m?.kind !== 'request' || !m.op?.startsWith('agents.')) return send(message, callback);
    callback?.(null);
    asked.push({ op: m.op, body: JSON.parse(JSON.stringify(m.body ?? {})) });
    const result = answer(m.op, m.body ?? {});
    queueMicrotask(() => child.emit('message', JSON.parse(JSON.stringify({ kind: 'reply', id: m.id, ok: true, result }))));
    return true;
  };
  return asked;
}

const assignBody = {
  agent: { personId: PERSON, deviceId: DEVICE, localAgentId: 'alpha' }, category: 'research', scopeId: 'project', taskId: null, expectedTaskRevision: null, dependsOn: [],
  source: { kind: 'none', ref: null, hash: null }, brief: 'Find the almanac.', budget: { turns: 5 }, output: { kind: 'conversation', id: 'main' },
  initiating: { kind: 'message', id: 'msg-1' }, discussionOnly: false, parentRunId: null, grantId: null, idempotent: false, requestKey: 'assign-key-01',
};

describe('the agents\' routes: who may change anything', () => {
  it('lists exactly its routes; every change needs the approval token and the app\'s Origin before its body; reads never 403', { timeout: 30_000 }, async () => {
    const f = await fixture({ start: false });
    const routes = agentRoutes(f.ctx);
    expect(routes.map((r) => `${r.method.toUpperCase()} ${r.path.replace('/collab/projects/:id', '')}`).sort()).toEqual([
      'GET /agents', 'GET /agents/usage', 'GET /runs', 'GET /runs/:run',
      'POST /agents/:agent/offer', 'POST /agents/:agent/withdraw', 'POST /agents/offer', 'POST /agents/plan', 'POST /runs', 'POST /runs/:run/cancel', 'POST /runs/:run/retry',
    ]);
    const before = snapshot(f.config.dataDir);
    const origin = `http://127.0.0.1:${f.ctx.config.port}`, token = f.ctx.orchestration.approvalToken;
    for (const r of routes.filter((x) => x.method !== 'get')) {
      const noOrigin = await call(f.app, 'POST', r.url, {}, { 'x-agentic-os-approval': token });
      expect([r.path, noOrigin.status, noOrigin.json?.error]).toEqual([r.path, 403, APPROVAL_TEXT]);
      const noToken = await call(f.app, 'POST', r.url, {}, { origin });
      expect([r.path, noToken.status, noToken.json?.error]).toEqual([r.path, 403, APPROVAL_TEXT]);
      const owner = await f.act('POST', r.url, { unexpected: true });
      expect([r.path, owner.status, owner.json?.code]).toEqual([r.path, 400, 'BAD_REQUEST']);
    }
    expect(snapshot(f.config.dataDir)).toEqual(before);
    for (const r of routes.filter((x) => x.method === 'get')) {
      const got = await call(f.app, 'GET', r.url);
      expect([r.path, got.status === 503]).toEqual([r.path, true]);
    }
  });

  it('with the module off, every agents route answers 404 MODULE_OFF and nothing is made', { timeout: 30_000 }, async () => {
    const { app, ctx } = testApp({ modulesOff: ['collaboration'] });
    const routes = agentRoutes(ctx);
    expect(routes.length).toBe(11);
    for (const r of routes) {
      const got = await call(app, r.method.toUpperCase(), r.url, r.method === 'get' ? undefined : {}, ownerAct(ctx));
      expect([r.path, got.status, got.json]).toEqual([r.path, 404, { error: moduleOffText('collaboration'), code: 'MODULE_OFF', module: 'collaboration' }]);
    }
    expect(fs.existsSync(path.join(ctx.config.dataDir, 'collab'))).toBe(false);
  });

  it('refuses bad ids and bounds before asking the engine; answers the host\'s refusal with its own status', { timeout: 30_000 }, async () => {
    const f = await fixture();
    const asked = answerAgentOps(f, (op) => (op === 'agents.assign'
      ? { ok: true, runId: RUN, operationId: `op_${'2'.repeat(32)}`, commandKey: `${DEVICE}/c${'3'.repeat(32)}`, durability: 'rejected', code: 'exists', current: null }
      : { ok: false, code: 'not-open', message: 'That shared project is not open in this engine.' }));
    expect((await f.act('GET', `/api/collab/projects/${SP}/runs/run_nope`)).status).toBe(400);
    expect((await f.act('GET', `/api/collab/projects/${SP}/runs?limit=101`)).status).toBe(400);
    expect((await f.act('GET', `/api/collab/projects/${SP}/runs?after=7`)).status).toBe(400);
    expect((await f.act('POST', `/api/collab/projects/${SP}/runs`, { ...assignBody, brief: 'x'.repeat(16_001) })).status).toBe(400);
    expect((await f.act('POST', `/api/collab/projects/${SP}/runs`, { ...assignBody, category: 'anything' })).status).toBe(400);
    expect((await f.act('POST', `/api/collab/projects/${SP}/agents/alpha/offer`, { provider: 'anthropic', capacity: 99, scopes: ['project'], categories: ['research'], paused: false, usageShare: 'summary', maxTurns: 5, maxHops: 0 })).status).toBe(400);
    const big = await f.act('POST', `/api/collab/projects/${SP}/runs`, { ...assignBody, brief: 'x'.repeat(70 * 1024) });
    expect([big.status, big.json?.code]).toEqual([413, 'TOO_LARGE']);
    expect(asked).toEqual([]);
    // one event plans once: the host's refusal is a 409 with words, not a new run
    const dup = await f.act('POST', `/api/collab/projects/${SP}/runs`, assignBody);
    expect([dup.status, dup.json?.code]).toEqual([409, 'CONFLICT']);
    const { requestKey, ...rest } = assignBody;
    expect(asked).toEqual([{ op: 'agents.assign', body: { projectId: SP, ...rest, requestKey } }]);
    const closed = await f.act('GET', `/api/collab/projects/${SP}/agents`);
    expect([closed.status, closed.json?.code]).toEqual([409, 'NOT_OPEN']);
  });
});

describe('package W1: offering one of my agents, withdrawing it, and the live hints', () => {
  it('offers only this PC\'s own managed agents, with the label and runtime from the app\'s listing; withdraws by id; starts nothing', { timeout: 30_000 }, async () => {
    const f = await fixture();
    const asked = answerAgentOps(f, () => ({ ok: true, commandKey: `${DEVICE}/c${'4'.repeat(32)}`, durability: 'accepted', code: null }));
    const sessions = [
      { id: 'mine-1', key: 'k-mine-1', title: 'Orion', provider: 'claude' },
      { id: 'old-1', key: 'k-old-1', title: 'Old', provider: 'codex', archivedAt: '2026-11-01T00:00:00Z' },
      { id: 'run-1', key: `shared-run:${SP}:${RUN}:1`, title: 'Shared run', provider: 'claude' },
    ];
    const managed = f.ctx.agents.managed as unknown as { get: (id: string) => unknown };
    const realGet = managed.get;
    const started: string[] = [];
    managed.get = (id: string) => { const s = sessions.find((x) => x.id === id || x.key === id); if (!s) throw new Error('Managed session not found.'); return s; };
    const sendSpy = (f.ctx.agents.managed as unknown as { send?: unknown }).send;
    (f.ctx.agents.managed as unknown as { send: unknown }).send = () => { started.push('send'); throw new Error('nothing is sent'); };
    try {
      const before = snapshot(f.config.dataDir);
      for (const localAgentId of ['nobody', 'old-1', 'run-1', 'k-mine-1']) {
        const r = await f.act('POST', `/api/collab/projects/${SP}/agents/offer`, { localAgentId });
        expect([localAgentId, r.status, r.json?.code]).toEqual([localAgentId, 404, 'NOT_FOUND']);
      }
      expect(asked).toEqual([]);
      expect((await f.act('POST', `/api/collab/projects/${SP}/agents/offer`, { localAgentId: 'mine-1', label: 'Chosen by the page' })).status).toBe(400);
      const ok = await f.act('POST', `/api/collab/projects/${SP}/agents/offer`, { localAgentId: 'mine-1', requestKey: 'offer-key-01' });
      expect([ok.status, ok.json?.durability]).toEqual([200, 'accepted']);
      const gone = await f.act('POST', `/api/collab/projects/${SP}/agents/mine-1/withdraw`, { requestKey: 'withdraw-key-01' });
      expect(gone.status).toBe(200);
      expect(asked).toEqual([
        { op: 'agents.offer.add', body: { projectId: SP, localAgentId: 'mine-1', label: 'Orion', runtime: 'claude', requestKey: 'offer-key-01' } },
        { op: 'agents.offer.withdraw', body: { projectId: SP, localAgentId: 'mine-1', requestKey: 'withdraw-key-01' } },
      ]);
      expect(started).toEqual([]);
      expect(snapshot(f.config.dataDir)).toEqual(before);
    } finally {
      managed.get = realGet;
      (f.ctx.agents.managed as unknown as { send: unknown }).send = sendSpy;
    }
  });

  it('source, work and agent events become the ids-only project hint, once per service', async () => {
    const listeners = new Map<string, Array<(e: Record<string, unknown>) => void>>();
    const hints: Array<[string, string | undefined]> = [];
    const s = {
      supervisor: { on: (event: string, fn: (e: Record<string, unknown>) => void) => { listeners.set(event, [...(listeners.get(event) ?? []), fn]); return () => undefined; } },
      feed: { change: (k: string, p?: string) => { hints.push([k, p]); } },
    };
    const ctx = { collab: s } as unknown as Parameters<typeof attachAgents>[0];
    for (let i = 0; i < 2; i++) { attachAgents(ctx); attachSource(ctx); attachWork(ctx); }
    expect([...listeners.entries()].map(([k, v]) => [k, v.length]).sort()).toEqual([['agent-change', 1], ['source-change', 1], ['work-change', 1]]);
    listeners.get('source-change')![0]!({ kind: 'event', event: 'source-change', projectId: SP, change: 'proposal', id: 'p1' });
    listeners.get('work-change')![0]!({ kind: 'event', event: 'work-change', projectId: SP, change: 'artifact', id: 'a1' });
    listeners.get('agent-change')![0]!({ kind: 'event', event: 'agent-change', projectId: SP, change: 'run', runId: RUN });
    expect(hints).toEqual([['project', SP], ['project', SP], ['project', SP]]);
  });
});

describe('the agents\' routes: the remote door', () => {
  it('a paired device reads, asks who would answer and stops a run; offering, asking for work and retrying are the PC\'s only', { timeout: 30_000 }, async () => {
    const f = await fixture({ start: false });
    const client = path.join(f.root, 'client-build');
    fs.mkdirSync(client, { recursive: true });
    fs.writeFileSync(path.join(client, 'index.html'), '<!doctype html><title>Lattice Aspect (stand-in build)</title>');
    const door = createRemoteApp(f.ctx, { clientDir: client });
    const served = { host: HOST, 'x-forwarded-host': HOST, 'x-forwarded-for': '100.64.0.7', 'x-forwarded-proto': 'https', 'tailscale-user-login': LOGIN };
    const viaServe = async (method: string, url: string, o: { body?: unknown; cookie?: string; headers?: Record<string, string> } = {}) => {
      const headers: Record<string, string> = { ...served, ...(o.cookie ? { cookie: o.cookie } : {}), ...(method === 'GET' ? {} : { origin: DOOR_ORIGIN }), ...(o.body !== undefined ? { 'content-type': 'application/json' } : {}), ...o.headers };
      const res = await door.request(`https://${HOST}${url}`, { method, headers, body: o.body !== undefined ? JSON.stringify(o.body) : undefined });
      const text = await res.text();
      let json: any = null;
      try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text }; }
      return { status: res.status, json };
    };
    expect((await f.act('POST', '/api/remote/switch', { enabled: true })).status).toBe(200);
    const p = (await viaServe('POST', '/api/remote/pair', { body: { name: 'iPad' } })).json;
    expect((await f.act('POST', `/api/remote/pairings/${p.pairingId}/approve`)).status).toBe(200);
    const claim = await door.request(`https://${HOST}/api/remote/claim/${p.pairingId}`, { headers: { ...served, 'x-agentic-os-claim': p.claimSecret } });
    const cookie = claim.headers.get('set-cookie')!.split(';')[0]!;
    const token = { 'x-agentic-os-approval': f.ctx.orchestration.approvalToken };
    expect([...AGENT_DOOR_ALLOWED].sort()).toEqual(['POST /collab/projects/:id/agents/plan', 'POST /collab/projects/:id/runs/:run/cancel']);
    const unchanged = () => Object.fromEntries(Object.entries(snapshot(f.config.dataDir)).filter(([k]) => !k.startsWith('remote.json')));
    const before = unchanged();
    for (const r of agentRoutes(f.ctx)) {
      if (r.method === 'get') {
        const got = await viaServe('GET', r.url, { cookie });
        expect([r.path, got.status === 403]).toEqual([r.path, false]);
        continue;
      }
      const got = await viaServe('POST', r.url, { cookie, body: { unexpected: true }, headers: token });
      if (AGENT_DOOR_ALLOWED.has(`POST ${r.path}`)) expect([r.path, got.status, got.json?.code]).toEqual([r.path, 400, 'BAD_REQUEST']);
      else expect([r.path, got.status, got.json?.error]).toEqual([r.path, 403, DOOR_TEXT]);
      const noToken = await viaServe('POST', r.url, { cookie, body: { unexpected: true } });
      expect([r.path, noToken.status]).toEqual([r.path, 403]);
    }
    expect(unchanged()).toEqual(before);
  });
});
