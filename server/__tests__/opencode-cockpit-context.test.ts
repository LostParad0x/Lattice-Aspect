import { fixtureProbeCustody } from './fixtures/opencode-probe-custody.js';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ManagedConfig } from '../../shared/unified.js';
import type { RuntimeSink } from '../agents/managed/contract.js';
import { OpenCodeManagedAdapter, openCodeManagedProfile, type OpenCodeLocalRoute } from '../agents/managed/opencode.js';
import type { LocalEndpointConfig } from '../local/endpoints.js';
import { localServers } from '../local/routes.js';
import { testApp } from './helpers.js';

const ENDPOINT: LocalEndpointConfig = { id: 'fixture', label: 'Fixture', baseUrl: 'http://127.0.0.1:8999', healthPath: '/health', startTimeoutSec: 5, contextTokens: 262144 };
const MODEL = 'qwen-27b';
const FIXTURE = path.join(__dirname, 'fixtures', 'fake-opencode.mjs');
const AGENT = 'opencode-context-fixture';
type RouteSelection = Pick<ManagedConfig, 'model' | 'localEndpoint'>;
type PrivateRouting = { openCodeLocalRoute(config: RouteSelection): OpenCodeLocalRoute | undefined };

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

async function fixture() {
  const h = testApp({ modulesOn: ['local-models'] }); await h.ctx.rooms.stop();
  const put = (...endpoints: LocalEndpointConfig[]) => { h.config.local = { ...h.config.local, endpoints }; };
  put(ENDPOINT);
  vi.stubEnv('STRATA_API_KEY', '');
  const response = { up: true, redirectModels: false, models: [{ id: MODEL, max_model_len: 201520 }, { id: 'other', max_model_len: 251904 }] as Array<Record<string, unknown>>, status: {} as Record<string, unknown> };
  const fetch = vi.fn(async (url: string) => {
    const parsed = new URL(url);
    if (parsed.origin !== ENDPOINT.baseUrl) throw new Error(`Unexpected fixture URL ${url}`);
    if (parsed.pathname === '/health') return new Response(null, { status: response.up ? 200 : 503 });
    if (parsed.pathname === '/v1/models') {
      const models = Response.json({ data: response.models });
      if (response.redirectModels) Object.defineProperty(models, 'redirected', { value: true });
      return models;
    }
    if (parsed.pathname === '/v1/status') return Response.json(response.status);
    throw new Error(`Unexpected fixture path ${parsed.pathname}`);
  });
  vi.stubGlobal('fetch', fetch);
  const select = (model = MODEL, id = ENDPOINT.id): RouteSelection => ({ model: `lattice-local-${id}/${model}`, localEndpoint: id });
  const route = (selection = select()) => (h.ctx.agents.managed as unknown as PrivateRouting).openCodeLocalRoute(selection);
  const read = () => localServers(h.ctx).state(ENDPOINT.id, true);
  return { h, put, response, select, route, read, fetch };
}

describe('OpenCode Cockpit context', () => {
  it('uses the selected model’s served figure instead of the launch setting or another model’s larger window', async () => {
    const f = await fixture();
    expect(await f.read()).toMatchObject({ state: 'running', contextTokens: 262144, context: 251904 });
    expect(f.route()).toMatchObject({ contextTokens: 201520, contextSource: 'served' });
    expect(f.route(f.select('other'))).toMatchObject({ contextTokens: 251904, contextSource: 'served' });
    expect(f.route(f.select('missing'))).toMatchObject({ contextTokens: 262144, contextSource: 'launcher' });
    f.put({ ...ENDPOINT, windowTokens: 131072 });
    expect(f.route()).toMatchObject({ contextTokens: 131072, contextSource: 'owner' });
    f.put({ ...ENDPOINT, windowTokens: 240000 });
    expect(f.route()).toMatchObject({ contextTokens: 201520, contextSource: 'served' });
    expect(f.fetch).toHaveBeenCalledTimes(3);
  });

  it('distinguishes owner, launcher, and unknown when no matching server window has been observed', async () => {
    const f = await fixture();
    expect(f.route()).toMatchObject({ contextTokens: 262144, contextSource: 'launcher' });
    f.put({ ...ENDPOINT, windowTokens: 131072 });
    expect(f.route()).toMatchObject({ contextTokens: 131072, contextSource: 'owner' });
    f.put({ ...ENDPOINT, contextTokens: undefined });
    expect(f.route()).toEqual({ providerId: 'lattice-local-fixture', modelId: MODEL, baseUrl: `${ENDPOINT.baseUrl}/v1`, authentication: 'none' });
    expect(f.fetch).not.toHaveBeenCalled();
  });

  it('drops readings from a different endpoint or an earlier check, or after the endpoint stops answering', async () => {
    const f = await fixture();
    let now = Date.now(); vi.spyOn(Date, 'now').mockImplementation(() => now);
    await f.read();
    f.put(ENDPOINT, { ...ENDPOINT, id: 'other-endpoint' });
    expect(f.route(f.select(MODEL, 'other-endpoint'))).toMatchObject({ contextSource: 'launcher' });
    f.put({ ...ENDPOINT, baseUrl: 'http://127.0.0.1:9001' });
    expect(f.route()).toMatchObject({ baseUrl: 'http://127.0.0.1:9001/v1', contextSource: 'launcher' });
    f.put(ENDPOINT);
    now += 4_000;
    expect(f.route()).toMatchObject({ contextSource: 'launcher' });
    await f.read();
    expect(f.route()).toMatchObject({ contextSource: 'served' });
    f.response.up = false;
    expect(await f.read()).toMatchObject({ state: 'not-running' });
    expect(f.route()).toMatchObject({ contextSource: 'launcher' });
  });

  it('uses a status window only for the named loaded model and discards redirected or credentialed model readings', async () => {
    const f = await fixture();
    f.response.models = [{ id: MODEL }, { id: 'other' }];
    f.response.status = { model: 'other', loaded: true, context: { native: 201520 } };
    await f.read();
    expect(f.route()).toMatchObject({ contextSource: 'launcher' });
    expect(f.route(f.select('other'))).toMatchObject({ contextTokens: 201520, contextSource: 'served' });
    f.response.models[1]!.status = { value: 'unloaded' };
    await f.read();
    expect(f.route(f.select('other'))).toMatchObject({ contextSource: 'launcher' });
    f.response.models = [{ id: MODEL, max_model_len: 201520 }];
    f.response.status = {};
    f.response.redirectModels = true;
    await f.read();
    expect(f.route()).toMatchObject({ contextSource: 'launcher' });
    f.response.redirectModels = false;
    vi.stubEnv('STRATA_API_KEY', 'synthetic-fixture-key');
    await f.read();
    expect(f.route()).toMatchObject({ contextSource: 'launcher' });
  });

  it.each([{ source: 'served', tokens: 201520 }, { source: 'unknown', tokens: undefined }])('passes the $source context only to the selected model’s per-turn config and reports its source', async ({ source, tokens }) => {
    const f = await fixture();
    if (tokens !== undefined) await f.read();
    else f.put({ ...ENDPOINT, contextTokens: undefined });
    const work = path.join(f.h.root, 'work'); fs.mkdirSync(work);
    const profile = openCodeManagedProfile(f.h.config.dataDir, AGENT);
    const adapter = new OpenCodeManagedAdapter({
      bin: { path: process.execPath, prefixArgs: [FIXTURE], needsShell: false, identityFiles: [FIXTURE] },
      privateRoom: true, privateProfile: profile, localRoute: ({ config }) => f.route(config), testOnlyLauncher: true, conformanceFixture: true,
    });
    const binding = vi.fn<RuntimeSink['binding']>();
    const sink: RuntimeSink = { binding, acknowledged: () => undefined, event: () => undefined, request: () => undefined, resolved: () => undefined };
    const handle = adapter.start({ openCodeProbeCustody: fixtureProbeCustody(), osId: AGENT, actionId: 'cockpit-context', cwd: work, text: 'Fixture turn.', config: { ...f.select(), effort: 'medium', policy: 'review', access: 'standard', network: 'on', approvals: 'ask', trustRuntime: true } }, sink);
    try { await expect(handle.done).resolves.toMatchObject({ state: 'finished' }); } finally { await handle.close(); }
    const calls = fs.readFileSync(path.join(f.h.root, 'opencode-calls.jsonl'), 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line));
    const started = calls.find(call => call.initialize);
    expect(started?.contentProviderOverlay).toEqual({ model: f.select().model, providers: { 'lattice-local-fixture': { baseURL: `${ENDPOINT.baseUrl}/v1`, models: { [MODEL]: tokens === undefined ? {} : { contextTokens: tokens } } } } });
    const runtime = binding.mock.calls[0]?.[1]?.runtime;
    expect(runtime?.contextSource).toBe(source);
    expect(runtime?.contextTokens).toBe(tokens);
    const saved = fs.readFileSync(path.join(profile.path, 'config', 'opencode', 'opencode.json'), 'utf8');
    const marker = fs.readFileSync(path.join(profile.path, '.lattice-opencode-profile.json'), 'utf8');
    expect(saved).not.toMatch(/"limit"|contextSource|201520|262144/);
    expect(marker).not.toMatch(/contextTokens|contextSource|201520|262144/);
    expect(f.fetch).toHaveBeenCalledTimes(tokens === undefined ? 0 : 3);
  }, 30_000);
});
