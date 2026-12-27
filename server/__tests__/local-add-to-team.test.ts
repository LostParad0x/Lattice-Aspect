import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { testApp, call, NO_PAGE_KEY } from './helpers.js';
import { LaunchProfiles } from '../local/profiles.js';
import { LocalManagedAdapter } from '../agents/managed/local.js';
import { distinctName, localTeammateConfig } from '../../shared/local-team.js';
import { agentDefaultsOf } from '../../shared/access.js';

/**
 * A running local model joins the team in one press (2026-11-23; server/local/team.ts, shared/local-team.ts). The server is
 * the stand-in model server (fixtures/fake-model-server.cjs) on a free port this test chose, run in place of the profile's
 * program; it ends itself within 20 s and each test ends what it started by its handle. No model, no real agent, no turn.
 */

const STANDIN = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-model-server.cjs');
const children: ChildProcess[] = [];
const dirs: string[] = [];

afterEach(() => {
  for (const c of children.splice(0)) if (c.exitCode === null && c.signalCode === null) { try { c.kill(); } catch { /* gone */ } }
  for (const d of dirs.splice(0)) { try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 }); } catch { /* a log still open */ } }
});

function sandbox() {
  const dir = fs.mkdtempSync(path.join(process.env.TEMP ?? os.tmpdir(), 'lt-'));
  dirs.push(dir);
  const bin = path.join(dir, 'bin'); fs.mkdirSync(bin);
  const llama = path.join(bin, 'llama-server.exe'), model = path.join(dir, 'Qwen3.5-4B-Q4_K_M.gguf');
  fs.writeFileSync(llama, ''); fs.writeFileSync(model, Buffer.alloc(2048));
  return { dir, llama, model };
}
const freePort = (): Promise<number> => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => resolve(p)); }); });
const standinSpawn = (command: string, args: string[], options: SpawnOptions) => {
  const c = nodeSpawn(process.execPath, [STANDIN, ...args], { ...options, env: { ...options.env, STANDIN_MODE: 'props-131072', STANDIN_LIFE_MS: '20000' } });
  children.push(c);
  return c;
};

async function setUp() {
  const s = sandbox(), port = await freePort();
  const h = testApp();
  h.ctx.localProfiles = new LaunchProfiles({ dataDir: h.config.dataDir, spawn: standinSpawn, pause: h.ctx.pause, pollMs: 100, graceMs: 500 });
  const headers = { origin: 'http://127.0.0.1:4871', 'x-agentic-os-approval': h.ctx.orchestration.approvalToken };
  const created = await call(h.app, 'POST', '/api/local/profiles', { name: 'Qwen3.5 4B', backend: 'llama-cpp', executable: s.llama, model: s.model, port, contextTokens: 131072, gpuLayers: 999, extraArgs: [], startTimeoutSec: 10 }, headers);
  expect(created.status).toBe(200);
  const id = created.json.profile.id as string;
  return { h, headers, id, endpoint: `profile-${id}` };
}

describe('Add it to my team', () => {
  it('a stopped profile is a server with its own Start; the endpoints route starts and stops it through the profile', async () => {
    const { h, headers, endpoint, id } = await setUp();
    const listed = (await call(h.app, 'GET', '/api/local/endpoints')).json.endpoints.find((e: { id: string }) => e.id === endpoint);
    expect(listed).toMatchObject({ label: 'Qwen3.5 4B', state: 'not-running', canStart: true, canStop: false, contextTokens: 131072 });
    expect((await call(h.app, 'POST', `/api/local/endpoints/${endpoint}/start`, {}, { ...headers, ...NO_PAGE_KEY })).status).toBe(403);
    expect((await call(h.app, 'POST', `/api/local/endpoints/${endpoint}/start`, {}, headers)).json).toMatchObject({ id: endpoint, state: 'starting' });
    await h.ctx.localProfiles!.settled(id);
    expect((await call(h.app, 'GET', `/api/local/endpoints/${endpoint}`)).json).toMatchObject({ state: 'running', canStop: true });
    expect((await call(h.app, 'POST', `/api/local/endpoints/${endpoint}/stop`, {}, headers)).json).toMatchObject({ id: endpoint, state: 'not-running', canStart: true });
    expect(h.ctx.localProfiles!.get(id).state).toBe('stopped');
  }, 30_000);

  it('makes one Local · Strata agent on the running endpoint with New agent\'s permissions, sends nothing, and an exact retry is the same agent', async () => {
    const { h, headers, endpoint, id } = await setUp();
    // not running: refused, nothing made
    const early = await call(h.app, 'POST', '/api/local/team', { endpoint, idempotencyKey: 'key-00000001' }, headers);
    expect(early.json).toMatchObject({ code: 'CONFLICT' });
    expect(early.json.error).toContain('Qwen3.5 4B is not running');
    expect(h.ctx.agents.managed!.all()).toHaveLength(0);
    await h.ctx.localProfiles!.start(id);
    await h.ctx.localProfiles!.settled(id);
    // the guards every change holds
    expect((await call(h.app, 'POST', '/api/local/team', { endpoint }, { ...headers, ...NO_PAGE_KEY })).status).toBe(403);
    expect((await call(h.app, 'POST', '/api/local/team', { endpoint }, { origin: 'http://127.0.0.1:4871' })).status).toBe(403);
    expect((await call(h.app, 'POST', '/api/local/team', { endpoint: 'Not An Id' }, headers)).status).toBe(400);
    expect((await call(h.app, 'POST', '/api/local/team', { endpoint: 'nobody-here' }, headers)).status).toBe(404);
    const added = await call(h.app, 'POST', '/api/local/team', { endpoint, idempotencyKey: 'key-00000002' }, headers);
    expect(added.status).toBe(200);
    expect(added.json).toMatchObject({ model: 'standin-model', created: true, teammate: { endpoint, title: 'Qwen3.5 4B' } });
    const s = h.ctx.agents.managed!.get(added.json.teammate.id);
    // exactly what New agent proposes with no starting point: Review, Project Restricted, network off, every edit asked
    expect(s.provider).toBe('local');
    expect(s.config).toMatchObject({ ...localTeammateConfig('standin-model', endpoint, undefined) });
    expect(s.config).toMatchObject({ model: 'strata:standin-model', localEndpoint: endpoint, access: 'restricted', policy: 'review' });
    expect(s.config.network).toBeUndefined();
    expect(s.execution).toBe('idle');
    expect(h.ctx.agents.managed!.snapshot(s.id, 0).actions).toHaveLength(0);
    // an exact retry is the same agent
    const again = await call(h.app, 'POST', '/api/local/team', { endpoint, idempotencyKey: 'key-00000002' }, headers);
    expect(again.json).toMatchObject({ created: false, teammate: { id: s.id } });
    expect(h.ctx.agents.managed!.all()).toHaveLength(1);
    expect((await call(h.app, 'GET', '/api/local/team')).json).toEqual({ teammates: [{ endpoint, id: s.id, key: s.key, title: 'Qwen3.5 4B' }] });
    // the owner's starting point (Settings, "Your agents") is applied as New agent applies it
    await call(h.app, 'PATCH', '/api/preferences', { agentDefaults: { access: 'standard', network: 'on', approvals: 'trusted' } });
    const trusted = await call(h.app, 'POST', '/api/local/team', { endpoint, idempotencyKey: 'key-00000003' }, headers);
    const t = h.ctx.agents.managed!.get(trusted.json.teammate.id);
    expect(t.config).toMatchObject(localTeammateConfig('standin-model', endpoint, agentDefaultsOf({ access: 'standard', network: 'on', approvals: 'trusted' })));
    expect(t.config).toMatchObject({ access: 'standard', network: 'on', approvals: 'trusted' });
    // a second agent on the same model gets a name of its own (2026-11-23, list 3 real use: both were "Qwen3.5-4B")
    expect(t.title).toBe('Qwen3.5 4B 2');
    expect(distinctName('Qwen3.5 4B', ['Qwen3.5 4B', 'qwen3.5 4b 2'])).toBe('Qwen3.5 4B 3');
    expect(distinctName('Qwen3.5 4B', ['Something else'])).toBe('Qwen3.5 4B');
  }, 30_000);

  it('a turn for an agent whose profile is stopped says plainly that its model is not running, and sends nothing', async () => {
    const adapter = new LocalManagedAdapter({ url: 'http://127.0.0.1:1', keyEnv: 'X', dataDir: fs.mkdtempSync(path.join(process.env.TEMP ?? os.tmpdir(), 'lt-a-')), endpoints: [] });
    const refused = await adapter.endpointModels('profile-abcd1234').catch((e: Error & { code?: string }) => e);
    expect(refused).toMatchObject({ code: 'UNAVAILABLE', message: 'The model this agent uses is not running. Start it from the agent\'s conversation or from Local models, then send again.' });
  });
});
