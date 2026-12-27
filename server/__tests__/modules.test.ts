import fs from 'node:fs';
import path from 'node:path';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { call, NO_PAGE_KEY, testApp, tmpDir } from './helpers.js';
import { loadConfig } from '../config.js';
import { ModuleRegistry, SERVER_MODULES, type ServerModule } from '../modules/index.js';
import { graphModule } from '../graph/module.js';
import { newsModule } from '../home/news-module.js';
import { MODULE_IDS, MODULES, allModulesOn, moduleOffText, moduleStates, resolveModules } from '../../shared/modules.js';
import type { AppContext } from '../app.js';

/**
 * The optional modules (upgrade plan 1.10, 2026-11-10; docs/MODULES.md): the switches in data/config.json, the
 * registry that never starts or mounts a module that is off, and the two wired ones, Graph and AI news, each off and on.
 * With one off the app still starts, everything else answers, and that module's routes say it is off.
 */

const saved = process.env.AGENTIC_OS_MODULES_OFF;
let warned: string[] = [];
beforeEach(() => {
  delete process.env.AGENTIC_OS_MODULES_OFF;
  warned = [];
  vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => { warned.push(args.map(String).join(' ')); });
});
afterEach(() => {
  if (saved === undefined) delete process.env.AGENTIC_OS_MODULES_OFF; else process.env.AGENTIC_OS_MODULES_OFF = saved;
  vi.restoreAllMocks();
});

const off = (id: string) => ({ error: moduleOffText(id as never), code: 'MODULE_OFF', module: id });
const NOTE = '# Home\n\nSee [[Other]] and [the plan](Plan.md).\n';
const VAULT = { 'Home.md': NOTE, 'Other.md': '# Other\n\nBack to [[Home]].\n', 'Plan.md': '# Plan\n' };

describe('the switches', () => {
  // every module can be switched off since upgrade plan 5.2 (modules-off.test.ts has the rest of 5.2)
  it('every module is on until something switches it off, and every one can be', () => {
    expect(MODULE_IDS).toEqual(['voice', 'voice-talk', 'remote', 'graph', 'canvas', 'news', 'local-models', 'local-media', 'mcp-gateway', 'previews', 'notifications', 'activity', 'issues', 'collaboration']);
    expect(MODULES.filter((m) => m.wired).map((m) => m.id)).toEqual([...MODULE_IDS]);
    // but Voice talk and Shared projects (optIn): off until each is turned on, on any setup
    expect(resolveModules(undefined)).toEqual({ modules: { ...allModulesOn(), 'voice-talk': false, collaboration: false }, problems: [], why: { 'voice-talk': 'opt-in', collaboration: 'opt-in' } });
    expect(resolveModules({ 'voice-talk': true, collaboration: true })).toEqual({ modules: allModulesOn(), problems: [], why: {} });
    expect(resolveModules({ news: false, graph: true })).toEqual({ modules: { ...allModulesOn(), 'voice-talk': false, collaboration: false, news: false }, problems: [], why: { 'voice-talk': 'opt-in', collaboration: 'opt-in', news: 'file' } });
    expect(resolveModules({}, 'graph, news')).toEqual({ modules: { ...allModulesOn(), 'voice-talk': false, collaboration: false, graph: false, news: false }, problems: [], why: { 'voice-talk': 'opt-in', collaboration: 'opt-in', graph: 'env', news: 'env' } });
  });

  it('says what it cannot honour, by key, and changes nothing for it', () => {
    const { modules, problems } = resolveModules({ voice: false, newz: false, graph: 'off', canvas: true });
    expect(modules).toEqual({ ...allModulesOn(), voice: false, 'voice-talk': false, collaboration: false });
    expect(problems).toEqual([
      '"modules.newz": there is no module with that name. The modules are: voice, voice-talk, remote, graph, canvas, news, local-models, local-media, mcp-gateway, previews, notifications, activity, issues, collaboration.',
      '"modules.graph" must be true or false.',
    ]);
    expect(resolveModules(['news']).problems).toEqual(['"modules" must be a set of module names, each true or false, such as { "news": false }.']);
    expect(resolveModules(undefined, 'remotes').problems).toEqual(['AGENTIC_OS_MODULES_OFF (remotes): there is no module with that name. The modules are: voice, voice-talk, remote, graph, canvas, news, local-models, local-media, mcp-gateway, previews, notifications, activity, issues, collaboration, or all.']);
  });

  it('the configuration reads them from data/config.json and from the environment, and reports what it could not honour', () => {
    const dir = tmpDir('aos-modules-');
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ configVersion: 1, modules: { news: false, voice: false } }));
    const c = loadConfig({ dataDir: dir });
    expect(c.modules).toEqual({ ...allModulesOn(), news: false, voice: false, 'voice-talk': false, collaboration: false });
    expect(c.configFile?.problems).toEqual([]);
    process.env.AGENTIC_OS_MODULES_OFF = 'graph';
    expect(loadConfig({ dataDir: dir }).modules).toEqual({ ...allModulesOn(), news: false, voice: false, 'voice-talk': false, collaboration: false, graph: false });
    // a configuration built by hand, with no modules at all, has every one on
    expect(new ModuleRegistry(undefined, SERVER_MODULES).states().every((m) => m.on)).toBe(true);
  });

  it('states every module for the page: on, or off with why', () => {
    expect(moduleStates({ news: false }, { graph: 'no disk' }).filter((m) => !m.on)).toEqual([
      { id: 'graph', label: 'Graph', wired: true, on: false, note: 'It did not start: no disk' },
      { id: 'news', label: 'AI news', wired: true, on: false, note: 'Switched off in Settings › Modules.', why: 'file' },
    ]);
    // the off text names what switched it off: the file and Settings, or the environment variable that the switch cannot undo
    expect(moduleOffText('news')).toBe('AI news is off. Turn it on in Settings › Modules, then restart Lattice Aspect.');
    expect(moduleOffText('news', 'env')).toBe('AI news is off because AGENTIC_OS_MODULES_OFF names it. Remove it from that variable, then restart Lattice Aspect.');
    expect(moduleStates({ news: false }, {}, { news: 'env' }).find((m) => m.id === 'news')).toMatchObject({ on: false, why: 'env' });
  });
});

describe('the registry', () => {
  /** A module that records what the registry asked of it. */
  function probe(id: 'news' | 'graph', log: string[], start?: () => void): ServerModule {
    return {
      id,
      start: () => { log.push(`${id}:start`); start?.(); },
      routes: (api) => {
        log.push(`${id}:routes`);
        api.get(`/${id}/one`, (c) => c.json({ from: id }));
        api.post(`/${id}/two/:x`, (c) => c.json({ from: id }));
        api.delete(`/${id}/three`, (c) => c.json({ from: id }));
      },
    };
  }
  const ctx = {} as AppContext;
  const ask = async (app: Hono, method: string, url: string) => { const r = await app.request(url, { method }); return { status: r.status, json: await r.json() }; };

  it('never starts or mounts a module that is off: its handlers are not registered, and each of its routes says it is off', async () => {
    const log: string[] = [], reached: string[] = [];
    const guarded: ServerModule = { ...probe('news', log), routes: (api) => { log.push('news:routes'); api.get('/news/one', (c) => { reached.push('news'); return c.json({ from: 'news' }); }); api.post('/news/two/:x', (c) => { reached.push('news'); return c.json({}); }); } };
    const registry = new ModuleRegistry({ news: false }, [guarded, probe('graph', log)]);
    registry.start(ctx, { real: true });
    expect(log).toEqual(['graph:start']);
    const app = new Hono(), api = app.basePath('/api');
    registry.mount(api, ctx);
    expect([registry.on('news'), registry.on('graph'), registry.on('voice')]).toEqual([false, true, true]);
    expect(await ask(app, 'GET', '/api/graph/one')).toEqual({ status: 200, json: { from: 'graph' } });
    expect(await ask(app, 'POST', '/api/graph/two/7')).toEqual({ status: 200, json: { from: 'graph' } });
    expect(await ask(app, 'GET', '/api/news/one')).toEqual({ status: 404, json: off('news') });
    expect(await ask(app, 'POST', '/api/news/two/7')).toEqual({ status: 404, json: off('news') });
    expect(reached).toEqual([]);
    // the off answers come from the module's own route list, so every path it would have registered is covered
    expect(registry.owned(guarded, ctx)).toEqual([{ method: 'get', path: '/news/one' }, { method: 'post', path: '/news/two/:x' }]);
    // a path the module never had is not the registry's to answer
    expect((await app.request('/api/news/other')).status).toBe(404);
    expect(await (await app.request('/api/news/other')).text()).not.toContain('MODULE_OFF');
  });

  it('mounts each listener\'s app on its own: the same registry answers for the local app and the remote door\'s', async () => {
    const registry = new ModuleRegistry({ graph: false }, [probe('news', []), probe('graph', [])]);
    for (const app of [new Hono(), new Hono()]) {
      registry.mount(app.basePath('/api'), ctx);
      expect((await ask(app, 'DELETE', '/api/news/three')).status).toBe(200);
      expect(await ask(app, 'DELETE', '/api/graph/three')).toEqual({ status: 404, json: off('graph') });
    }
  });

  it('a module that fails to start is off for this run and says why; the others start and the app still answers', async () => {
    const log: string[] = [];
    const registry = new ModuleRegistry(undefined, [probe('news', log, () => { throw new Error('its cache folder cannot be read'); }), probe('graph', log)]);
    expect(() => registry.start(ctx, { real: true })).not.toThrow();
    expect(log).toEqual(['news:start', 'graph:start']);
    expect(registry.on('news')).toBe(false);
    expect(registry.states().find((m) => m.id === 'news')).toEqual({ id: 'news', label: 'AI news', wired: true, on: false, note: 'It did not start: its cache folder cannot be read' });
    expect([registry.failure('news'), registry.failure('graph')]).toEqual(['its cache folder cannot be read', undefined]);
    expect(warned.join('\n')).toContain('AI news did not start and is off for this run: its cache folder cannot be read');
    const app = new Hono();
    registry.mount(app.basePath('/api'), ctx);
    expect(await ask(app, 'GET', '/api/news/one')).toEqual({ status: 503, json: { error: 'AI news did not start, so it is off until Lattice Aspect is restarted: its cache folder cannot be read', code: 'MODULE_OFF', module: 'news' } });
    expect((await ask(app, 'GET', '/api/graph/one')).status).toBe(200);
  });

  it('the service\'s own list is every module with a service side, each with the routes it owns', () => {
    expect(SERVER_MODULES.map((m) => m.id)).toEqual(['graph', 'news', 'voice', 'voice-talk', 'remote', 'canvas', 'local-models', 'local-media', 'mcp-gateway', 'notifications', 'activity', 'issues', 'collaboration']);
    const registry = new ModuleRegistry(undefined, SERVER_MODULES), { ctx: real } = testApp();
    expect(registry.owned(newsModule, real)).toEqual([{ method: 'get', path: '/home/news' }, { method: 'post', path: '/home/news/refresh' }]);
    expect(registry.owned(graphModule, real).map((r) => `${r.method} ${r.path}`)).toEqual(['get /graphs', 'get /graphs/:ns', 'get /graphs/:ns/overview', 'get /graphs/:ns/subgraph', 'get /graphs/:ns/cloud', 'get /graphs/:ns/node/:id', 'get /graphs/:ns/edge/:id', 'post /projects/:id/graphify', 'post /graphs/markdown-links']);
  });
});

describe('the app with every module on (as it always was)', () => {
  it('reports each module in the health route, and the wired ones answer', async () => {
    const { app, ctx } = testApp();
    const health = await call(app, 'GET', '/api/health');
    expect(health.status).toBe(200);
    expect(health.json.modules.map((m: { id: string; on: boolean }) => [m.id, m.on])).toEqual(MODULE_IDS.map((id) => [id, true]));
    expect(health.json.config).toEqual({ version: 1, problems: [] });
    expect(ctx.news).toBeDefined();
    expect((await call(app, 'GET', '/api/home/news')).json).toMatchObject({ enabled: false, items: [] });
    expect((await call(app, 'GET', '/api/graphs')).json).toEqual([]);
    expect((await call(app, 'GET', '/api/graphs/nope/overview')).json).toEqual({ error: 'Graph not found' });
  });

  it('the Graph module\'s start builds the vault\'s link map in the real service', () => {
    const { ctx } = testApp({ vault: true, vaultFiles: VAULT });
    expect(ctx.graphs.listManifests()).toEqual([]);
    new ModuleRegistry(undefined, [graphModule]).start(ctx, { real: false });
    expect(ctx.graphs.listManifests()).toEqual([]);
    new ModuleRegistry(undefined, [graphModule]).start(ctx, { real: true });
    expect(ctx.graphs.listManifests().map((m) => m.kind)).toEqual(['markdown-links']);
  });
});

describe('AI news switched off', () => {
  it('the app starts, the news service is never made, and its routes say the module is off, not an error', async () => {
    const { app, ctx } = testApp({ modulesOff: ['news'] });
    expect(ctx.news).toBeUndefined();
    expect(fs.existsSync(path.join(ctx.config.dataDir, 'news'))).toBe(false);
    expect(await call(app, 'GET', '/api/home/news')).toEqual({ status: 404, json: off('news') });
    expect(await call(app, 'POST', '/api/home/news/refresh', {})).toEqual({ status: 404, json: off('news') });
    // a change still needs the page key first: the off answer gives nothing to a caller the app does not know
    expect((await call(app, 'POST', '/api/home/news/refresh', {}, NO_PAGE_KEY)).status).toBe(403);
    const health = await call(app, 'GET', '/api/health');
    expect(health.status).toBe(200);
    expect(health.json.modules.filter((m: { on: boolean }) => !m.on)).toEqual([{ id: 'news', label: 'AI news', wired: true, on: false, note: 'Switched off in Settings › Modules.', why: 'file' }]);
  });

  it('everything else answers as before: Home\'s projects, the workspace, the graph, the providers and the rest of the core', async () => {
    const { app } = testApp({ modulesOff: ['news'] });
    for (const url of ['/api/home/projects', '/api/workspace', '/api/graphs', '/api/overview', '/api/agents', '/api/orchestration/status', '/api/canvas', '/api/memory', '/api/pause', '/api/local/endpoints', '/api/events']) {
      const r = await call(app, 'GET', url);
      expect([url, r.status]).toEqual([url, 200]);
    }
  });
});

describe('the Graph switched off', () => {
  it('the app starts, no link map is built, and every graph route says the module is off, not an error', async () => {
    const { app, ctx } = testApp({ vault: true, vaultFiles: VAULT, modulesOff: ['graph'] });
    // what the real service would have done at start: nothing, for a module that is off
    ctx.modules.start(ctx, { real: true });
    expect(ctx.graphs.listManifests()).toEqual([]);
    for (const url of ['/api/graphs', '/api/graphs/vault', '/api/graphs/vault/overview', '/api/graphs/vault/subgraph?q=x', '/api/graphs/vault/cloud', '/api/graphs/vault/node/n1', '/api/graphs/vault/edge/e1']) {
      expect([url, await call(app, 'GET', url)]).toEqual([url, { status: 404, json: off('graph') }]);
    }
    expect(await call(app, 'POST', '/api/graphs/markdown-links', {})).toEqual({ status: 404, json: off('graph') });
    expect(await call(app, 'POST', '/api/projects/proj_x/graphify', {})).toEqual({ status: 404, json: off('graph') });
    expect(ctx.graphs.listManifests()).toEqual([]);
    expect((await call(app, 'GET', '/api/health')).json.modules.filter((m: { on: boolean }) => !m.on).map((m: { id: string }) => m.id)).toEqual(['graph']);
  });

  it('everything else answers as before, and the workspace lists no graph even when one is on disk', async () => {
    const { app, ctx } = testApp({ vault: true, vaultFiles: VAULT, modulesOff: ['graph'] });
    // a map built while the module was on stays on disk; with the module off the page is not told of it
    graphModule.start!(ctx, { real: true });
    expect(ctx.graphs.listManifests()).toHaveLength(1);
    const ws = await call(app, 'GET', '/api/workspace');
    expect([ws.status, ws.json.graphs]).toEqual([200, []]);
    for (const url of ['/api/home/projects', '/api/home/news', '/api/overview', '/api/agents', '/api/orchestration/status', '/api/canvas', '/api/memory', '/api/pause', '/api/vault/notes', '/api/activity/feed', '/api/local/endpoints']) {
      const r = await call(app, 'GET', url);
      expect([url, r.status]).toEqual([url, 200]);
    }
    // the other projects routes still take their own requests: only the code map's is the module's
    expect((await call(app, 'GET', '/api/projects/proj_x/page')).status).toBe(404);
    expect((await call(app, 'GET', '/api/projects/proj_x/page')).json.code).not.toBe('MODULE_OFF');
  });

  it('both off at once: the core still stands', async () => {
    const { app, ctx } = testApp({ modulesOff: ['graph', 'news'] });
    expect(ctx.news).toBeUndefined();
    expect((await call(app, 'GET', '/api/health')).json.modules.filter((m: { on: boolean }) => !m.on).map((m: { id: string }) => m.id)).toEqual(['graph', 'news']);
    for (const url of ['/api/workspace', '/api/home/projects', '/api/overview', '/api/agents', '/api/providers', '/api/managed/status', '/api/workspaces', '/api/pause']) {
      const r = await call(app, 'GET', url);
      expect([url, r.status]).toEqual([url, 200]);
    }
    expect((await call(app, 'GET', '/api/home/news')).json.code).toBe('MODULE_OFF');
    expect((await call(app, 'GET', '/api/graphs')).json.code).toBe('MODULE_OFF');
  });
});
