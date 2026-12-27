import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { call, createApp, NO_PAGE_KEY, pageCookieOf, standInAgentPlaces, testApp, testConfig, tmpDir, waitFor, submitLikeARuntime } from './helpers.js';
import { createContext, type AppContext } from '../app.js';
import { loadConfig, type AppConfig } from '../config.js';
import { readConfigFile, upgradeConfigFile, writeConfigChange, writeConfigSwitch, writeConfigValues } from '../config/file.js';
import { ModuleRegistry, SERVER_MODULES } from '../modules/index.js';
import { deliveryKey, deliveryKeyFile } from '../platform/mcp-inbox.js';
import { startServer } from '../start.js';
import { ManagedSessions } from '../agents/managed/service.js';
import { HERMES_NO_GATEWAY, HermesPlanner, type HermesClient } from '../voice/hermes.js';
import type { RuntimeAdapter, RuntimeHandle, RuntimeSink, RuntimeSpec } from '../agents/managed/contract.js';
import { MODULE_IDS, MODULES, allModulesOn, dependents, moduleOffText, newInstallModules, resolveModules, type ModuleDef, type ModuleId } from '../../shared/modules.js';

/**
 * Upgrade plan 5.2 (2026-11-11; docs/MODULES.md): every optional module can be off. Off means off: its routes answer one
 * plain "off" in the same shape, its services are never made, its background work and checks never start. The core stands
 * alone with every module off. A new install starts with the Remote door and the MCP gateway off; an existing setup of any
 * version keeps every module on and its config.json as it is. Settings › Modules switches one for the next start.
 */

const ALL = [...MODULE_IDS] as ModuleId[];
const savedEnv = { off: process.env.AGENTIC_OS_MODULES_OFF, defaults: process.env.AGENTIC_OS_MODULE_DEFAULTS };
beforeEach(() => {
  delete process.env.AGENTIC_OS_MODULES_OFF;
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  for (const [name, value] of [['AGENTIC_OS_MODULES_OFF', savedEnv.off], ['AGENTIC_OS_MODULE_DEFAULTS', savedEnv.defaults]] as const) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
  vi.restoreAllMocks();
});
const off = (id: ModuleId) => ({ error: moduleOffText(id), code: 'MODULE_OFF', module: id });
/** A route's path with each parameter filled in, so it can be asked. */
const concrete = (p: string) => p.replace(/:[A-Za-z]+/g, (m) => (m === ':id' ? 'a1b2c3d4' : 'x1'));
const approval = (ctx: AppContext) => ({ origin: 'http://127.0.0.1:4871', 'x-agentic-os-approval': ctx.orchestration.approvalToken });
/**
 * A service on loadConfig's own reading of a test's data folder (what these tests are about: the modules, the config file),
 * with the stand-ins testConfig gives every other test (home-folder sweep, 2026-12-02): CLIs that are not on this PC, the
 * closed model-server port, the attachments folder and the home in the test's own folder, and agent detection's own places.
 * Without them the service took this PC's real claude and codex for its runtimes (its health and provider checks ask them
 * their version), and its issues evidence store looked through, and would clean, the real attachments folder's interrupted
 * uploads. Nothing a test here asserts depends on those.
 */
function contextFor(config: AppConfig): AppContext {
  const t = testConfig().config;
  const binaries = Object.fromEntries(Object.entries(t.providers).filter(([key]) => key.endsWith('Binary')));
  const ctx = createContext({ ...config, providers: { ...config.providers, ...binaries }, local: t.local, attachments: t.attachments, ...(config.paths && t.paths ? { paths: { ...config.paths, home: t.paths.home } } : {}) }, { seedReal: false });
  standInAgentPlaces(ctx);
  return ctx;
}

/** A test-only runtime: binds, acknowledges and finishes a turn when asked. No process, no provider. */
class FixtureAdapter implements RuntimeAdapter {
  id = 'modules-fixture';
  calls: Array<{ spec: RuntimeSpec; sink: RuntimeSink; finish: (r: Awaited<RuntimeHandle['done']>) => void }> = [];
  models = async () => [{ id: 'fixture-model', label: 'Fixture model', efforts: ['high'], images: false }];
  start(spec: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
    let finish!: (r: Awaited<RuntimeHandle['done']>) => void;
    const done = new Promise<Awaited<RuntimeHandle['done']>>((r) => { finish = r; });
    this.calls.push({ spec, sink, finish });
    queueMicrotask(() => { sink.binding(spec.nativeId ?? `native-${spec.osId}`, { requested: spec.config.policy, version: 'fixture/1', runtime: {}, enforcement: ['fixture only'], limitations: ['not a real provider'], observedAt: new Date().toISOString(), verified: 'fixture-tested' }); void submitLikeARuntime(sink, (error) => finish({ state: 'failed', error }), () => sink.acknowledged(`work-${spec.actionId}`)); });
    return { generation: spec.generation ?? randomUUID(), done, cleanupCause: () => 'cooperative' as const, interrupt: async () => { finish({ state: 'interrupted' }); return 'fixture'; }, close: async () => { finish({ state: 'unknown' }); } };
  }
}

describe('the switches: a new install, an existing setup, the dependencies', () => {
  it('a new install has every module on but Voice talk, the Remote door, the MCP gateway and Shared projects; a setup with a config.json has all but Voice talk and Shared projects', () => {
    expect(MODULES.filter((m) => !m.newInstall).map((m) => m.id)).toEqual(['voice-talk', 'remote', 'mcp-gateway', 'collaboration']);
    expect(MODULES.filter((m) => m.optIn).map((m) => m.id)).toEqual(['voice-talk', 'collaboration']);
    expect(MODULES.every((m) => m.wired && m.about.length > 10 && m.offStops.length > 10)).toBe(true);
    const fresh = resolveModules(undefined, undefined, { newInstall: true });
    expect(fresh.modules).toEqual({ ...allModulesOn(), 'voice-talk': false, remote: false, 'mcp-gateway': false, collaboration: false });
    expect(fresh.why).toEqual({ 'voice-talk': 'opt-in', remote: 'new-install', 'mcp-gateway': 'new-install', collaboration: 'opt-in' });
    expect(newInstallModules()).toEqual(fresh.modules);
    // a stand-in or the test suite: every module from on
    expect(resolveModules(undefined, undefined, { newInstall: true, defaults: 'all' }).modules).toEqual(allModulesOn());
    // turned on in the file, it is on even on a new install's reading
    expect(resolveModules({ remote: true }, undefined, { newInstall: true }).modules.remote).toBe(true);
    // any config.json: what it does not name is on, but an optIn module, which is on only once the file names it so
    expect(resolveModules({}, undefined, { newInstall: false }).modules).toEqual({ ...allModulesOn(), 'voice-talk': false, collaboration: false });
    expect(resolveModules({ 'voice-talk': true, collaboration: true }, undefined, { newInstall: false })).toEqual({ modules: allModulesOn(), problems: [], why: {} });
    expect(resolveModules(undefined, 'all').modules).toEqual(Object.fromEntries(ALL.map((id) => [id, false])));
  });

  it('a module that needs one that is off is off too and says so; dependents walks the chain', () => {
    const defs: ModuleDef[] = [
      { id: 'voice', label: 'A', about: '', offStops: '', wired: true, newInstall: true, needs: [], uses: [] },
      { id: 'remote', label: 'B', about: '', offStops: '', wired: true, newInstall: true, needs: ['voice'], uses: [] },
      { id: 'graph', label: 'C', about: '', offStops: '', wired: true, newInstall: true, needs: ['remote'], uses: [] },
    ];
    const r = resolveModules({ voice: false }, undefined, { defs });
    expect(r.modules).toMatchObject({ voice: false, remote: false, graph: false });
    expect(r.why).toEqual({ voice: 'file', remote: 'needs', graph: 'needs' });
    expect(r.problems).toEqual(['B needs A, which is off, so B is off too.', 'C needs B, which is off, so C is off too.']);
    expect(dependents('voice', defs)).toEqual(['remote', 'graph']);
    // Voice talk needs Voice, and no other module needs another; the parts they take from another are listed
    expect(MODULES.filter((m) => m.needs.length).map((m) => [m.id, m.needs])).toEqual([['voice-talk', ['voice']]]);
    expect(dependents('voice')).toEqual(['voice-talk']);
    // Voice off takes Voice talk with it, said once; Voice talk already off (not turned on) is not said again
    expect(resolveModules({ voice: false, 'voice-talk': true })).toMatchObject({ modules: { voice: false, 'voice-talk': false }, why: { voice: 'file', 'voice-talk': 'needs' }, problems: ['Voice talk needs Voice, which is off, so Voice talk is off too.'] });
    expect(resolveModules({ voice: false }).problems).toEqual([]);
    // Image and video takes the card tag from Local models' servers while that module is on (cockpit plan M1)
    expect(MODULES.flatMap((m) => m.uses.map((u) => `${m.id}>${u.id}`))).toEqual(['voice>mcp-gateway', 'voice>remote', 'graph>activity', 'canvas>activity', 'local-media>local-models', 'notifications>remote', 'notifications>mcp-gateway', 'issues>mcp-gateway', 'issues>notifications']);
  });

  it('loadConfig: no config.json is a new install; a config.json written before 5.2 keeps every module on', () => {
    delete process.env.AGENTIC_OS_MODULE_DEFAULTS;
    const fresh = loadConfig({ dataDir: tmpDir('aos-mod-new-') });
    expect(fresh.modules).toEqual({ ...allModulesOn(), 'voice-talk': false, remote: false, 'mcp-gateway': false, collaboration: false });
    expect(fresh.moduleReasons).toEqual({ 'voice-talk': 'opt-in', remote: 'new-install', 'mcp-gateway': 'new-install', collaboration: 'opt-in' });
    for (const file of [{ ownerName: 'Pat' }, { configVersion: 1, ownerName: 'Pat' }, '{ not json']) {
      // an earlier install: the file beside the state the app wrote over its runs (config/origin.ts)
      const dir = tmpDir('aos-mod-old-');
      fs.writeFileSync(path.join(dir, 'config.json'), typeof file === 'string' ? file : JSON.stringify(file));
      fs.writeFileSync(path.join(dir, 'workspace.json'), '{}');
      expect(loadConfig({ dataDir: dir }).modules).toEqual({ ...allModulesOn(), 'voice-talk': false, collaboration: false });
      // the same file written by hand into a new install's folder (2026-11-26): the new-install switches, Remote door off
      const hand = tmpDir('aos-mod-hand-');
      fs.writeFileSync(path.join(hand, 'config.json'), typeof file === 'string' ? file : JSON.stringify(file));
      expect(loadConfig({ dataDir: hand }).modules).toEqual(fresh.modules);
    }
  });

  it('the first config.json the app writes says which modules a new install has off, so its reading does not change', () => {
    delete process.env.AGENTIC_OS_MODULE_DEFAULTS;
    const a = tmpDir('aos-mod-w1-'), b = tmpDir('aos-mod-w2-'), c = tmpDir('aos-mod-w3-');
    writeConfigSwitch(a, ['usage', 'storedSignIn', 'claude'], true);
    writeConfigValues(b, [{ keys: ['ownerName'], value: 'Pat' }]);
    writeConfigChange(c, 'feeds', (raw) => { raw.ownerName = 'Pat'; });
    for (const dir of [a, b, c]) {
      // Voice talk and Shared projects are not named: a file that leaves them out has them off
      expect(JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8')).modules).toEqual({ remote: false, 'mcp-gateway': false });
      expect(JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'))).toMatchObject({ configVersion: 1 });
      expect(loadConfig({ dataDir: dir }).modules).toEqual({ ...allModulesOn(), 'voice-talk': false, remote: false, 'mcp-gateway': false, collaboration: false });
    }
    // with every module on from the start (a stand-in, the suite), the first file names none
    process.env.AGENTIC_OS_MODULE_DEFAULTS = 'all';
    const d = tmpDir('aos-mod-w4-');
    writeConfigSwitch(d, ['usage', 'storedSignIn', 'claude'], true);
    expect(JSON.parse(fs.readFileSync(path.join(d, 'config.json'), 'utf8')).modules).toBeUndefined();
  });
});

describe('Settings › Modules on a new install', () => {
  it('turning the Remote door on writes the first config.json with it on and the gateway still off, for the next start', async () => {
    delete process.env.AGENTIC_OS_MODULE_DEFAULTS;
    const { config } = testConfig();
    fs.rmSync(path.join(config.dataDir, 'config.json'), { force: true });
    const fresh = loadConfig({ dataDir: config.dataDir });
    const ctx = contextFor(fresh), app = createApp(ctx);
    expect([ctx.modules.on('remote'), ctx.remote]).toEqual([false, undefined]);
    const before = (await call(app, 'GET', '/api/modules')).json.modules.find((m: { id: string }) => m.id === 'remote');
    expect(before).toMatchObject({ on: false, next: false, nextWhy: 'new-install', newInstall: false });
    const r = await call(app, 'POST', '/api/modules/remote', { on: true }, approval(ctx));
    expect(r.json.message).toBe('Saved: Remote door will be on from the next start. It takes effect when Lattice Aspect next starts.');
    expect(JSON.parse(fs.readFileSync(path.join(config.dataDir, 'config.json'), 'utf8'))).toEqual({ configVersion: 1, modules: { remote: true, 'mcp-gateway': false } });
    // the door itself stays shut after the restart until its owner turns it on, as before
    const next = contextFor(loadConfig({ dataDir: config.dataDir }));
    expect(next.remote?.enabled).toBe(false);
    await ctx.voice?.stop(); await ctx.activity?.stop(); await next.voice?.stop(); await next.activity?.stop();
  });
});

describe('an existing setup after the upgrade', () => {
  /** A data folder as the owner's is: a config.json from before versions, every feature in use, no "modules". */
  function existing() {
    const { config, root } = testConfig({ vault: true, vaultFiles: { 'Home.md': '# Home' } });
    const file = path.join(config.dataDir, 'config.json');
    const text = `${JSON.stringify({ ownerName: 'Pat', remoteAgents: true, vaultPath: config.vaultPath, news: { enabled: true }, activity: { retentionHours: 72 }, providers: { allowManagedSessions: true } }, null, 2)}\n`;
    fs.writeFileSync(file, text);
    fs.writeFileSync(path.join(config.dataDir, 'remote.json'), JSON.stringify({ version: 1, enabled: false, devices: [], pairings: [] }));
    return { file, text, dataDir: config.dataDir, root };
  }

  it('loads with every module on but Voice talk and Shared projects (newer, off until turned on), starts every one, and leaves its config.json byte for byte as it was', async () => {
    delete process.env.AGENTIC_OS_MODULE_DEFAULTS;
    const e = existing();
    const config = loadConfig({ dataDir: e.dataDir });
    expect(config.modules).toEqual({ ...allModulesOn(), 'voice-talk': false, collaboration: false });
    expect(config.moduleReasons).toEqual({ 'voice-talk': 'opt-in', collaboration: 'opt-in' });
    expect(config.configFile).toMatchObject({ exists: true, version: 0 });
    expect(upgradeConfigFile(e.dataDir).upgraded).toBe(false);
    const ctx = contextFor(config);
    const app = createApp(ctx);
    for (const service of [ctx.voice, ctx.remote, ctx.canvas, ctx.activity, ctx.notifications, ctx.assistants, ctx.localProfiles, ctx.localModels, ctx.localMedia, ctx.news]) expect(service).toBeDefined();
    const health = await call(app, 'GET', '/api/health');
    expect(health.json.modules.filter((m: { on: boolean }) => !m.on)).toEqual([{ id: 'voice-talk', label: 'Voice talk', wired: true, on: false, note: 'Off until you turn it on in Settings › Modules.', why: 'opt-in' }, { id: 'collaboration', label: 'Shared projects', wired: true, on: false, note: 'Off until you turn it on in Settings › Modules.', why: 'opt-in' }]);
    expect(ctx.collab).toBeUndefined();
    expect(health.json.config).toEqual({ version: 0, problems: [] });
    const settings = await call(app, 'GET', '/api/modules');
    expect(settings.json.restartNeeded).toBe(false);
    const optIn = (id: string) => id === 'voice-talk' || id === 'collaboration';
    expect(settings.json.modules.map((m: { id: string; on: boolean; next: boolean }) => [m.id, m.on, m.next])).toEqual(ALL.map((id) => [id, !optIn(id), !optIn(id)]));
    expect(settings.json.modules.find((m: { id: string }) => m.id === 'voice-talk')).toMatchObject({ nextWhy: 'opt-in', newInstall: false, needs: ['voice'] });
    expect((await call(app, 'GET', '/api/voice/talk/settings')).json).toEqual({ error: moduleOffText('voice-talk'), code: 'MODULE_OFF', module: 'voice-talk' });
    expect((await call(app, 'GET', '/api/collab/status')).json).toEqual({ error: moduleOffText('collaboration'), code: 'MODULE_OFF', module: 'collaboration' });
    expect(fs.readFileSync(e.file, 'utf8')).toBe(e.text);
    await ctx.voice?.stop(); await ctx.activity?.stop(); await ctx.notifications?.stop();
  });

  it('a module switched off in Settings adds only that key, and the file stays version 0 (what an older build reads)', async () => {
    const e = existing();
    const { ctx, app } = (() => { const config = loadConfig({ dataDir: e.dataDir }); const ctx = contextFor(config); return { ctx, app: createApp(ctx) }; })();
    expect((await call(app, 'POST', '/api/modules/voice', { on: false })).status).toBe(403);
    const r = await call(app, 'POST', '/api/modules/voice', { on: false }, approval(ctx));
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ changed: 'voice', on: false, alsoOff: [], restartNeeded: true });
    expect(r.json.message).toBe('Saved: Voice will be off from the next start. It takes effect when Lattice Aspect next starts.');
    const after = JSON.parse(fs.readFileSync(e.file, 'utf8'));
    expect(after).toEqual({ ...JSON.parse(e.text), modules: { voice: false } });
    expect(after.configVersion).toBeUndefined();
    expect(readConfigFile(e.dataDir)).toMatchObject({ version: 0, v0: true, problems: [] });
    // the file it replaced is kept beside it
    expect(fs.readdirSync(e.dataDir).filter((f) => f.startsWith('config.json.modules-')).length).toBe(1);
    // still running now, off from the next start; switching it back needs no restart
    const row = (await call(app, 'GET', '/api/modules')).json.modules.find((m: { id: string }) => m.id === 'voice');
    expect(row).toMatchObject({ on: true, next: false, nextWhy: 'file' });
    const back = await call(app, 'POST', '/api/modules/voice', { on: true }, approval(ctx));
    expect(back.json.message).toBe('Saved: Voice is on now and stays so; no restart is needed.');
    expect(back.json.restartNeeded).toBe(false);
    expect((await call(app, 'POST', '/api/modules/nope', { on: true }, approval(ctx))).status).toBe(404);
    process.env.AGENTIC_OS_MODULES_OFF = 'canvas';
    expect((await call(app, 'POST', '/api/modules/canvas', { on: true }, approval(ctx)))).toMatchObject({ status: 409 });
    await ctx.voice?.stop(); await ctx.activity?.stop();
  });
});

describe('off means off: every module switched off', () => {
  it('no service of a module is made, no key or door file is touched, and the core keeps its seen marks', async () => {
    const { ctx, app } = testApp({ modulesOff: ALL });
    for (const service of [ctx.voice, ctx.remote, ctx.canvas, ctx.activity, ctx.notifications, ctx.assistants, ctx.localProfiles, ctx.localHubAuth, ctx.localModels, ctx.localMedia, ctx.news, ctx.issues, ctx.collab]) expect(service).toBeUndefined();
    expect(fs.existsSync(path.join(ctx.config.dataDir, 'local-media'))).toBe(false);
    expect(fs.existsSync(path.join(ctx.config.dataDir, 'issues'))).toBe(false);
    expect(fs.existsSync(path.join(ctx.config.dataDir, 'collab'))).toBe(false);
    expect(ctx.seen).toBeDefined();
    expect(fs.existsSync(deliveryKeyFile(ctx.config.dataDir))).toBe(false);
    expect(fs.existsSync(path.join(ctx.config.dataDir, 'remote.json'))).toBe(false);
    expect(fs.existsSync(path.join(ctx.config.dataDir, 'notifications', 'state.json'))).toBe(false);
    expect(fs.existsSync(path.join(ctx.config.dataDir, 'voice'))).toBe(false);
    expect((await call(app, 'GET', '/api/seen')).status).toBe(200);
    expect((await call(app, 'GET', '/api/health')).json.modules.map((m: { on: boolean }) => m.on)).toEqual(ALL.map(() => false));
  });

  it('every route of every module answers the same plain "off", and a change still needs the page key first', async () => {
    const { ctx, app } = testApp({ modulesOff: ALL });
    const registry = new ModuleRegistry(allModulesOn(), SERVER_MODULES);
    let asked = 0;
    for (const m of SERVER_MODULES) {
      const owned = registry.owned(m, ctx);
      expect([m.id, owned.length > 0]).toEqual([m.id, true]);
      for (const r of owned) {
        // the page's own key (call() leaves it off the gateway's paths, where the gateway's key is the one that counts, and
        // while the module is off that key opens nothing: a read without the page key is refused before routing, as ever)
        const got = await call(app, r.method.toUpperCase(), `/api${concrete(r.path)}`, r.method === 'get' ? undefined : {}, { cookie: pageCookieOf(ctx) });
        expect([m.id, r.method, r.path, got.status, got.json]).toEqual([m.id, r.method, r.path, 404, off(m.id)]);
        asked++;
      }
    }
    // 102 before Issues and Releases (2026-11-19), whose module owns 56 routes (45 of package A1, 9 of package F, 2 of package A3);
    // the MCP gateway module owns 5 more since package D (the issue tools and the issue events' feed); G1 (2026-11-20) added
    // two paged reads to the issues module (GET receipts and GET observations); the issue import from a file (2026-11-20)
    // two more (POST /issues/import-file/preview and /apply); the issues drop folder (2026-11-20) three (GET and POST
    // /issues/drop-folder, POST /issues/drop-folder/switch); the count cards (2026-11-20) one (GET /issues/counts); the
    // local models catalog (cockpit plan C1, 2026-11-21) one (GET /local/catalog); server settings in depth (cockpit plan
    // C2, 2026-11-21) two (POST /local/profiles/capabilities and /local/profiles/devices); Hugging Face as a model source
    // (cockpit plan C3, 2026-11-22) four (POST /local/models/hub/files, /hub/download, /hub/cancel, /catalog/download);
    // engines, native (cockpit plan C4, 2026-11-22) six (GET /local/engines, POST /local/engines/folder, /check, /install,
    // /cancel, /remove); the owner's own builds (cockpit plan C6, 2026-11-22) two (POST /local/catalog/files and
    // /local/catalog/files/remove); Image and video (cockpit plan M1, 2026-11-22) eleven (GET /local-media, POST
    // /local-media/installs, /installs/:id/read, /installs/:id/remove, /profiles, /profiles/:id, /profiles/:id/delete, /start,
    // /stop, /health, /settings); its Generate tab (cockpit plan M3, 2026-11-22) seven (GET /local-media/generate and
    // /runs/:id/view, POST /local-media/workflows, /workflows/:id, /workflows/:id/delete, /runs, /runs/:id/cancel); the
    // one-click setup (2026-11-22) four (GET /local/oneclick, POST /local/oneclick/start, /retry, /cancel);
    // Shared projects (2026-11-22) one (GET /collab/status), then its identity routes fourteen (/collab/identity/…), the
    // engine binding's fix pass one more (POST /collab/identity/raise-floor), the identity's second fix pass one more
    // (POST /collab/identity/raise-floor/preview); the service side of sharing and joining (package 2E) nineteen
    // (/collab/projects/…, /collab/join/…, /collab/unlock, /collab/connection/…, /collab/diagnostics); its follow-on one
    // more (POST /collab/projects/:id/attach); the shared room (package 3B) thirty (/collab/projects/:id/room/…: twelve
    // reads, eighteen changes); shared knowledge and the decision log (package 3D) seventeen (/collab/projects/:id/knowledge/…
    // and /collab/projects/:id/decisions/…: nine reads, eight changes);
    // offered agents and their runs (package 5A) nine (/collab/projects/:id/agents/…, /runs/…: four reads, five changes);
    // source proposals (package 4D) eighteen (/collab/projects/:id/source/…: four reads, fourteen changes);
    // offered terminals and previews (package 6B) sixteen (/collab/projects/:id/terminals/… and previews/…: four reads, twelve changes);
    // the lifecycle (package 7B) twenty-five (/collab/projects/:id/lifecycle/…: eight reads, seventeen changes);
    // artifacts, shared issues and evidence (package 3C) twenty-five (/collab/projects/:id/artifacts/…, issues/…, /evidence/…: eight reads, seventeen changes);
    // the shared call (package 6A) eleven (/collab/projects/:id/call/…: two reads, six changes; collab/call/settings: one read, two changes);
    // shared documents (package 4E) twenty-five (/collab/projects/:id/docs/…: nine reads, sixteen changes);
    // the sanitized diagnostics export (package 8A) one (GET /collab/diagnostics/export);
    // hosting and recovery (package 7A) twelve (/collab/projects/:id/hosting/…, /recovery/…: three reads, nine changes);
    // offering and withdrawing an agent (package W1) two (POST /collab/projects/:id/agents/offer and /agents/:agent/withdraw);
    // connecting with no setup (package Z2) two (GET /collab/projects/:id/reconnect-link, POST /collab/join/reconnect);
    // Find a model on Hugging Face (2026-11-22) three (POST /local/models/hub/search, /hub/open, /hub/get); the Advanced
    // Workflow Editor's one click (2026-11-22) one (POST /local-media/quick-start); Creative Studio (2026-11-22) six
    // (GET /local-media/studio and /studio/results/:id/file, POST /local-media/studio/create, /studio/check,
    // /studio/results/:id/cancel, /studio/results/:id/remove); finding ComfyUI and installing a fresh copy (2026-11-23)
    // five (GET and POST /local-media/find, POST /local-media/comfy-install/check, /comfy-install/start, /comfy-install/cancel);
    // workflows from the Advanced Workflow Editor into Creative Studio (2026-11-23) three (GET /local-media/editor/runs and
    // /editor/runs/:id/view, POST /local-media/editor/add); sharing what you make (2026-11-23) three (GET /local-media/studio/share, POST /local-media/studio/results/:id/share,
    // /local-media/studio/share/auto); Download the missing files (2026-11-23) two (POST /local-media/studio/fetch,
    // /studio/fetch/cancel); the local voice brain (2026-11-23) one (GET /voice/talk/endpoints); a running model joins the
    // team (2026-11-23) two (GET and POST /local/team); the one-press voice setup (2026-11-23) three (GET and POST /voice/setup,
    // POST /voice/setup/cancel); room wake-ups (list 2, 2026-11-23) three (GET /collab/projects/:id/wake, POST
    // /collab/projects/:id/wake/agents and /wake/pause); optional Hugging Face token (Stage 2, 2026-11-24) four
    // (GET /local/models/hub/auth, POST /local/models/hub/auth, /auth/check and /auth/clear)
    // Creative Studio also serves the original starting picture of a finished run.
    // "Can it run here?" (Model Intelligence slice 1, 2026-11-24) two (POST /local/models/hub/assess and /hub/close)
    // Compare & Evidence (Model Intelligence slices 3 & 4, 2026-11-25) two (POST /local/models/hub/compare, GET /local/models/evidence)
    // the Creative Studio result card's read (Phase 2, 2026-11-25) one (GET /local-media/studio/results/:id)
    // unloading a warm speech server (Voice newcomer pass, 2026-11-27) one (POST /voice/talk/speech/unload)
    // voice reference sample preview (Voice review follow-up V7, 2026-11-27) one (GET /voice/talk/voice-sample)
    // Kokoro-82M local CPU sample preview (Kokoro voice branch, 2026-11-27) one (GET /voice/talk/kokoro-sample)
    // WP-7 ephemeral compute consumers (Batch C, 2026-12-09) six (GET /local-media/studio/compute/targets,
    // POST /local-media/studio/compute/preview, GET /local/profiles/compute/targets, POST /local/profiles/compute/preview,
    // /run and /:allocationId/stop); other computers (2026-12-22) ten under /local/machines
    // (GET the list, a server's log and what was found; POST add, connect, helper, remove, servers, start and stop)
    // shared compute (2026-12-22) four: one computer's ComfyUI (POST /local/machines/:id/engine) and three under
    // /collab/projects/:id/compute (GET the report; POST people and work/:wid/stop)
    expect(asked).toBe(503);
    expect((await call(app, 'POST', '/api/voice/calls', {}, NO_PAGE_KEY)).status).toBe(403);
    expect((await call(app, 'GET', '/api/local/endpoints', undefined, NO_PAGE_KEY)).status).toBe(403);
  });

  it('the checks of off modules are not listed, the gateway\'s key opens no read, and the export leaves the Canvas out', async () => {
    const { ctx, app } = testApp({ modulesOff: ALL });
    const ids = ctx.health.report().checks.map((c) => c.id);
    for (const id of ['gateway', 'gateway-reads', 'gateway-keys', 'news', 'remote-door']) expect(ids).not.toContain(id);
    expect(ids).toEqual(expect.arrayContaining(['runtimes', 'vault', 'data-folder', 'pause']));
    const runtimes = await ctx.health.run('runtimes');
    expect(runtimes.rows.map((r) => r.id ?? '').filter((id) => id.includes('local-'))).toEqual([]);
    const key = deliveryKey(ctx.config.dataDir);
    expect((await call(app, 'GET', '/api/agents', undefined, { ...NO_PAGE_KEY, 'x-agentic-os-mcp-delivery': key })).status).toBe(403);
    const exported = await call(app, 'GET', '/api/export');
    expect(exported.status).toBe(200);
    expect(exported.json).not.toHaveProperty('canvas');
    expect((await call(app, 'GET', '/api/workspace')).json.graphs).toEqual([]);
  });

  it('Local is refused for a new agent and not activated for one already made; a summary set to Local is refused at once', async () => {
    const { ctx, app } = testApp({ modulesOff: ['local-models'] });
    const managed = ctx.agents.managed!;
    expect(() => managed.create({ idempotencyKey: randomUUID(), provider: 'local', config: { model: 'm', policy: 'review', trustRuntime: true } })).toThrow(moduleOffText('local-models'));
    expect(managed.activation('local')).toBe(moduleOffText('local-models'));
    expect(managed.activation('codex')).not.toBe(moduleOffText('local-models'));
    const r = await call(app, 'POST', '/api/managed/sessions', { idempotencyKey: randomUUID(), provider: 'local', config: { model: 'm', policy: 'review', trustRuntime: true } }, approval(ctx));
    expect([r.status, r.json.code, r.json.error]).toEqual([404, 'MODULE_OFF', moduleOffText('local-models')]);
    // a summary set to Local is not handed to Claude instead: it is refused at once, says why, and nothing is queued
    ctx.config.jobs = { summaries: 'local' };
    const folder = path.join(ctx.config.repoRoot, 'summary-project');
    fs.mkdirSync(folder, { recursive: true });
    const project = await call(app, 'POST', '/api/projects', { name: 'Summary project', rootPath: folder });
    const summary = await call(app, 'POST', `/api/projects/${project.json.id}/summary`, {});
    expect([summary.status, summary.json.code]).toEqual([404, 'MODULE_OFF']);
    expect(summary.json.error).toBe(`${moduleOffText('local-models')} No summary was written.`);
    // the usage rows ask no model server and add no Local row
    const usage = await call(app, 'GET', '/api/platform/usage');
    expect(usage.status).toBe(200);
    expect(JSON.stringify(usage.json)).not.toMatch(/"provider":"local"/);
  });

  it('the service starts and stops with every module off: no door, no notification timer, nothing left running', async () => {
    const { config } = testConfig();
    config.modules = Object.fromEntries(ALL.map((id) => [id, false])) as typeof config.modules;
    config.port = await freePort();
    // a port of its own for the door, which must stay shut (the default, port + 2, may be another program's here)
    config.remotePort = await freePort();
    fs.writeFileSync(path.join(config.dataDir, 'remote.json'), JSON.stringify({ version: 1, enabled: true, devices: [], pairings: [] }));
    const service = await startServer({ config, seedReal: false });
    try {
      const health = await fetch(`http://127.0.0.1:${config.port}/api/health`);
      expect(health.status).toBe(200);
      // the door's port stays closed: nothing listens on the service port + 2
      expect(await listening(config.remotePort)).toBe(false);
    } finally {
      await service.stop();
    }
    expect(await listening(config.port)).toBe(false);
  });
});

describe('a module switched on that does not start: said plainly, not hidden', () => {
  it('Settings says why and asks for no restart, Health warns with the reason, and the module\'s own checks are not listed', async () => {
    // a folder where the gateway's delivery key is written: making the key at the module's start fails
    const dataDir = path.join(tmpDir(), 'data');
    fs.mkdirSync(deliveryKeyFile(dataDir), { recursive: true });
    const { ctx, app } = testApp({ dataDir, modulesOn: ['mcp-gateway'] });
    expect(ctx.modules.on('mcp-gateway')).toBe(false);
    const reason = ctx.modules.failure('mcp-gateway')!;
    expect(reason).toMatch(/EISDIR|EPERM|directory/i);
    const settings = await call(app, 'GET', '/api/modules');
    expect(settings.json.restartNeeded).toBe(false);
    expect(settings.json.modules.find((m: { id: string }) => m.id === 'mcp-gateway')).toMatchObject({ on: false, next: true, failed: reason, note: `It did not start: ${reason}` });
    const ids = ctx.health.report().checks.map((c) => c.id);
    for (const id of ['gateway', 'gateway-reads', 'gateway-keys']) expect(ids).not.toContain(id);
    const { rows } = await ctx.health.run('modules');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: 'modules:mcp-gateway', check: 'modules', title: 'Module: MCP gateway', state: 'warning' });
    // the list keeps each sentence short (a long reason is cut there; Settings shows it whole)
    expect(rows[0]!.sentence).toMatch(/^MCP gateway is on but didn’t start, so it’s off until Lattice Aspect restarts: E[A-Z]+: /);
    expect(`MCP gateway is on but didn’t start, so it’s off until Lattice Aspect restarts: ${reason}`.startsWith(rows[0]!.sentence.replace(/[….]$/, ''))).toBe(true);
    // with every module started, the same check is fine
    const fine = testApp();
    expect((await fine.ctx.health.run('modules')).rows.map((r) => r.state)).toEqual(['ok']);
  });
});

describe('Voice while the MCP gateway module is off (what Settings says steps back)', () => {
  it('Hermes is not told to act through the gateway, and the call says it cannot act on the app and why', async () => {
    const inputs: string[] = [];
    const client = { startRun: async (x: { input: string }) => { inputs.push(x.input); return { runId: `run-${inputs.length}` }; }, events: async () => ({ event: 'run.completed', output: 'done' }), approve: async () => ({}), stop: async () => ({}) } as unknown as HermesClient;
    const said: string[] = [], bg = { callId: 'call-1', active: () => true, announce: (t: string) => { said.push(t); }, ask: () => undefined };
    const ask = { request: 'List my teams', transcript: [], ui: '', pending: [], recent: [] };
    const off = await new HermesPlanner(() => client, { gateway: () => false }).run(ask, undefined, new AbortController().signal, bg);
    expect(off.text).toBe(`Hermes is on it. I'll tell you when it's done; carry on. ${HERMES_NO_GATEWAY}`);
    expect(inputs[0]).not.toContain('voice_action');
    expect(inputs[0]).toContain('its MCP gateway module is switched off');
    const on = await new HermesPlanner(() => client, { gateway: () => true }).run(ask, undefined, new AbortController().signal, bg);
    expect(on.text).toBe("Hermes is on it. I'll tell you when it's done; carry on.");
    expect(inputs[1]).toContain('use the Lattice Aspect MCP tool voice_action');
    // the voice service reads the module: off in this app, on in one with every module on
    const acts = (ctx: AppContext) => (ctx.voice!.hermesPlanner as unknown as { acts: boolean }).acts;
    expect(acts(testApp({ modulesOff: ['mcp-gateway'] }).ctx)).toBe(false);
    expect(acts(testApp().ctx)).toBe(true);
  });
});

describe('a layout an agent proposes that names a panel of an off module', () => {
  it('is accepted and made into a workspace with every panel record kept, which the page then shows as off', async () => {
    const { ctx, app } = testApp({ modulesOff: ['canvas', 'activity', 'graph', 'voice'] });
    const delivery = { 'x-agentic-os-mcp-delivery': deliveryKey(ctx.config.dataDir) };
    const proposal = { name: 'Watch', reason: 'A view of the work.', icon: 'layout', layout: { row: [{ panel: 'canvas' }, { column: [{ panel: 'activity' }, { panel: 'graph' }, { panel: 'voice' }] }, { panel: 'editor' }] } };
    const made = await call(app, 'POST', '/api/platform/mcp/workspace-proposals', { from: 'aura', proposal }, delivery);
    expect(made.json).toMatchObject({ accepted: true, problems: [] });
    const done = await call(app, 'POST', `/api/workspace-proposals/${made.json.proposal.id}/instantiate`, { revision: made.json.proposal.revision });
    expect(done.status).toBe(200);
    expect(Object.values(done.json.workspace.panels as Record<string, { type: string }>).map((p) => p.type).sort()).toEqual(['activity', 'canvas', 'editor', 'graph', 'voice']);
  });
});

describe('the core stands alone with every optional module off', () => {
  it('its routes answer, a project is made, the first-run setup and the starters answer, and a conversation is started', async () => {
    const h = testApp({ modulesOff: ALL });
    for (const url of ['/api/health', '/api/workspace', '/api/home/projects', '/api/overview', '/api/agents', '/api/providers', '/api/managed/status', '/api/workspaces', '/api/pause', '/api/events', '/api/memory', '/api/vault/notes', '/api/search?q=x', '/api/setup', '/api/starters', '/api/runtimes/contract', '/api/connections', '/api/orchestration/status', '/api/modules', '/api/seen', '/api/trust/grants', '/api/system/health']) {
      const r = await call(h.app, 'GET', url);
      expect([url, r.status]).toEqual([url, 200]);
    }
    const folder = path.join(h.root, 'first-project');
    fs.mkdirSync(folder, { recursive: true });
    const made = await call(h.app, 'POST', '/api/projects', { name: 'First project', rootPath: folder });
    expect(made.status).toBe(201);
    // a conversation with an agent, through the routes the page uses, on a stand-in runtime (no process, no provider)
    const adapter = new FixtureAdapter();
    const managed = new ManagedSessions({ config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, checkWriter: async () => undefined, adapters: { claude: adapter, codex: adapter }, runtimeOff: (p) => (p === 'local' && !h.ctx.modules.on('local-models') ? moduleOffText('local-models') : undefined) });
    h.ctx.agents.managed = managed;
    const app = createApp(h.ctx);
    const created = await call(app, 'POST', '/api/managed/sessions', { idempotencyKey: randomUUID(), provider: 'codex', projectId: made.json.id, config: { model: 'fixture-model', policy: 'review', trustRuntime: true } }, approval(h.ctx));
    expect(created.status).toBe(200);
    const sent = await call(app, 'POST', `/api/managed/sessions/${created.json.id}/send`, { idempotencyKey: randomUUID(), text: 'Hello from a core with no modules.' }, approval(h.ctx));
    expect(sent.status).toBe(200);
    await waitFor(() => adapter.calls.length === 1);
    expect(adapter.calls[0]!.spec.text ?? '').toContain('Hello from a core with no modules.');
    await managed.shutdown();
  });
});

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}
function listening(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port }, () => { s.destroy(); resolve(true); });
    s.on('error', () => resolve(false));
    s.setTimeout(1000, () => { s.destroy(); resolve(false); });
  });
}
