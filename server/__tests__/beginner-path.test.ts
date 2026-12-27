import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { call, NO_PAGE_KEY, testApp } from './helpers.js';
import type { RuntimeAdapter } from '../agents/managed/contract.js';
import { runtimeDetector } from '../agents/managed/runtime-detection.js';
import type { Backend, ManagedConfig } from '../../shared/unified.js';
import { RUNTIME_KEYS, type RuntimeKey } from '../../shared/runtimes.js';
import type { RuntimeStatus } from '../../shared/runtime-contract.js';
import { BEGINNER_TOOLS, mergeBeginner, sanitizeBeginner, shownTools } from '../../shared/beginner.js';
import { STARTERS, backendOf, starterDraft } from '../../shared/starters.js';
import { starterDrives } from '../starters/routes.js';
import { permissionProblem } from '../../shared/access.js';

/**
 * The beginner's path (upgrade plan 5.4) and starter projects (addition C), the service side:
 * - a setup that existed before keeps its workspace and preferences exactly, with no beginner's view; only a data folder
 *   in which nothing of the person's exists turns it on, and only when the key is absent;
 * - a starter is all or nothing: every refusal comes before the first write (the managed and team services' own checks
 *   included), a step that fails part-way takes back what that attempt made and says so, and nothing is sent or started;
 * - the folder rules hold against device paths, links into the app's folders, whole drives, home folders and names
 *   Windows refuses; two Creates at once never write one README twice; a changed form gets a new key and works.
 */

const ORIGIN = 'http://127.0.0.1:4871';
const page = (h: ReturnType<typeof testApp>) => ({ origin: ORIGIN, 'x-agentic-os-approval': h.ctx.orchestration.approvalToken });

// a vault named in this PC's environment would make every start look configured; the tests name their own. git asked
// about a temp folder never looks above the file's own temp folder.
let envVault: string | undefined, envCeiling: string | undefined;
beforeAll(() => {
  envVault = process.env.AGENTIC_OS_VAULT; delete process.env.AGENTIC_OS_VAULT;
  envCeiling = process.env.GIT_CEILING_DIRECTORIES; process.env.GIT_CEILING_DIRECTORIES = os.tmpdir();
});
afterAll(() => {
  if (envVault !== undefined) process.env.AGENTIC_OS_VAULT = envVault;
  if (envCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES; else process.env.GIT_CEILING_DIRECTORIES = envCeiling;
});

/** A runtime that refuses to start: a starter must never reach start. Its models are never asked for either. */
function stubs(started: string[]): Record<string, RuntimeAdapter> {
  const out: Record<string, RuntimeAdapter> = {};
  for (const provider of ['claude', 'codex', 'antigravity', 'grok', 'opencode', 'local']) {
    out[provider] = { id: `stub-${provider}`, models: async () => { started.push(`${provider}:models`); return []; }, start: () => { started.push(provider); throw new Error('A starter project must start no agent.'); } } as RuntimeAdapter;
  }
  return out;
}
/** Detection as it last answered, kept by the service (nothing is run to look). */
function detected(h: ReturnType<typeof testApp>, keys: readonly RuntimeKey[]) {
  const at = new Date().toISOString();
  const report = { checkedAt: at, freshUntil: at, runtimes: RUNTIME_KEYS.map((key): RuntimeStatus => ({ key, label: key, installed: keys.includes(key), accepts: 'any', signedIn: 'unknown', reason: '', checkedAt: at })) };
  Object.assign(runtimeDetector(h.ctx), { kept: { at: Date.now(), report } });
}
function withRuntimes(h: ReturnType<typeof testApp>, keys: readonly RuntimeKey[] = RUNTIME_KEYS) {
  const started: string[] = [];
  const deps = (h.ctx.agents.managed as unknown as { deps: Record<string, unknown> }).deps;
  deps.adapters = stubs(started);
  deps.checkWriter = async () => undefined;
  detected(h, keys);
  return started;
}
const MODEL: Record<RuntimeKey, string> = { claude: 'claude-stub', codex: 'gpt-stub', antigravity: 'gemini-stub', grok: 'grok-stub', opencode: 'lattice-local-fixture/model', 'local-strata': 'strata:qwen-stub', 'local-hermes': 'hermes:default' };
/**
 * What the dialog sends for a teammate: New team's seed (newDraft with the role's policy) through configFrom, written out
 * here for the server's side (client/src/workspaces/__tests__/beginner-path.test.ts checks the client's own seed).
 */
function config(key: RuntimeKey, role: 'edit' | 'review'): ManagedConfig {
  const { backend, localRuntime } = backendOf(key);
  const policy = role === 'edit' ? 'workspace' : 'review';
  const access = backend === 'claude' || backend === 'antigravity' || localRuntime === 'strata' ? 'restricted' : 'standard';
  return { model: MODEL[key], policy, trustRuntime: true, access, ...(key === 'opencode' ? { network: 'on' as const, localEndpoint: 'fixture' } : {}), ...(localRuntime === 'hermes' ? { localRuntime: 'hermes' as const, network: 'on' as const } : {}) } as ManagedConfig;
}
/** A Local · Strata server set up in this app's configuration (nothing answers at its address; nothing asks it). */
function serveStrata(h: ReturnType<typeof testApp>, id: string) {
  h.ctx.config.local = { ...(h.ctx.config.local ?? {}), endpoints: [{ id, label: 'Strata', baseUrl: 'http://127.0.0.1:9', healthPath: '/v1/models', startTimeoutSec: 30 }] } as NonNullable<typeof h.ctx.config.local>;
}
const members = (s: (typeof STARTERS)[number], keys: RuntimeKey[]) => s.roles.map((r, i) => ({ role: r.key, runtime: keys[i] ?? keys[0]!, config: config(keys[i] ?? keys[0]!, r.role) }));
const create = (h: ReturnType<typeof testApp>, body: Record<string, unknown>) => call(h.app, 'POST', '/api/starters', { trust: true, ...body }, page(h));

/** Every managed agent's record and every team conversation: nothing sent, nothing started, nothing queued. */
function nothingSent(h: ReturnType<typeof testApp>, sessionIds: string[], roomId?: string) {
  for (const id of sessionIds) {
    const snap = h.ctx.agents.managed!.snapshot(id);
    expect(snap.session.execution).toBe('idle');
    expect(snap.actions).toEqual([]);
  }
  if (roomId) expect(h.ctx.rooms.snapshot(roomId).messages.filter((m) => m.author === 'user')).toEqual([]);
}
/** What exists of a starter's attempt: the folder, the project, the agents and teams. */
const leftovers = (h: ReturnType<typeof testApp>, folder: string) => ({ folder: fs.existsSync(folder), projects: h.ctx.store.state.projects.length, agents: h.ctx.agents.managed!.list().length, teams: h.ctx.rooms.teams.list({ archived: false }).length, root: h.ctx.config.roots.includes(folder) });

describe('a setup that existed before is untouched', () => {
  it('upgrading an existing data folder shows the same workspace and preferences, with no beginner’s view, even after "Set up again"', async () => {
    const first = testApp({ vault: true });
    const folder = path.join(first.root, 'site');
    fs.mkdirSync(folder);
    expect((await call(first.app, 'POST', '/api/projects', { name: 'Site', rootPath: folder })).status).toBe(201);
    const ws = { id: 'w1', name: 'Build', projectId: null, layout: null, createdAt: '2026-11-01T10:00:00.000Z', panels: { p1: { id: 'p1', type: 'conversation', params: {}, context: { mode: 'pinned' }, createdAt: '2026-11-01T10:00:00.000Z' }, p2: { id: 'p2', type: 'canvas', params: {}, context: { mode: 'follow' }, createdAt: '2026-11-01T10:00:00.000Z' }, p3: { id: 'p3', type: 'activity', params: {}, context: { mode: 'follow' }, createdAt: '2026-11-01T10:00:00.000Z' } } };
    expect((await call(first.app, 'POST', '/api/workspaces', ws)).status).toBeLessThan(300);
    expect((await call(first.app, 'PATCH', '/api/workspaces/prefs', { library: { favorites: ['canvas', 'graph'] }, knowledge: 'notes', gettingStartedSeen: true, newTools: 'tab' })).status).toBe(200);
    const before = (await call(first.app, 'GET', '/api/workspaces')).json.state;
    expect(fs.readFileSync(path.join(first.config.dataDir, 'workspaces', 'state.json'), 'utf8')).not.toContain('beginner');

    const next = testApp({ dataDir: first.config.dataDir, vaultPath: first.config.vaultPath! });
    const after = (await call(next.app, 'GET', '/api/workspaces')).json.state;
    expect(after.workspaces.map((w: { id: string; name: string; panels: Record<string, { type: string }> }) => [w.id, w.name, Object.values(w.panels).map((p) => p.type).sort()])).toEqual([['w1', 'Build', ['activity', 'canvas', 'conversation']]]);
    expect(after.prefs).toEqual(before.prefs);
    expect(shownTools(after.prefs.beginner)).toBeUndefined();
    expect((await call(next.app, 'GET', '/api/setup')).json.due).toBe(false);
    const ended = await call(next.app, 'POST', '/api/setup/state', { outcome: 'finished' }, page(next));
    expect(ended.status).toBe(200);
    expect(ended.json.beginner).toBeUndefined();
    expect((await call(next.app, 'GET', '/api/workspaces')).json.state.prefs).toEqual(before.prefs);
    expect(fs.readFileSync(path.join(next.config.dataDir, 'workspaces', 'state.json'), 'utf8')).not.toContain('beginner');
  });

  it('a data folder with no vault and no project but a workspace (a copied share packet, say) is not fresh: its ending turns nothing on', async () => {
    const copy = testApp();
    expect((await call(copy.app, 'POST', '/api/workspaces', { id: 'w2', name: 'Copied', projectId: null, layout: null, createdAt: '2026-11-01T10:00:00.000Z', panels: {} })).status).toBeLessThan(300);
    const later = testApp({ dataDir: copy.config.dataDir });
    expect((await call(later.app, 'GET', '/api/setup')).json.due).toBe(true);
    const ended = await call(later.app, 'POST', '/api/setup/state', { outcome: 'finished' }, page(later));
    expect(ended.json.beginner).toBeUndefined();
    expect((await call(later.app, 'GET', '/api/workspaces')).json.state.prefs.beginner).toBeUndefined();
  });

  it('a setup with projects but no vault is not fresh either', async () => {
    const h = testApp();
    h.ctx.store.mutate((s) => { s.projects.push({ id: 'proj_old', name: 'Old', kind: 'code', description: '', tags: [], archived: false, createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-01T00:00:00Z' }); });
    const later = testApp({ dataDir: h.config.dataDir });
    expect((await call(later.app, 'POST', '/api/setup/state', { outcome: 'dismissed' }, page(later))).json.beginner).toBeUndefined();
  });
});

describe('a fresh start', () => {
  it('turns the beginner’s view on when its setup ends the first time, finished or skipped, and never again by itself', async () => {
    for (const outcome of ['finished', 'dismissed'] as const) {
      const h = testApp();
      expect((await call(h.app, 'GET', '/api/setup')).json.due).toBe(true);
      const ended = await call(h.app, 'POST', '/api/setup/state', { outcome }, page(h));
      expect(ended.status).toBe(200);
      expect(ended.json.beginner).toMatchObject({ on: true });
      expect((await call(h.app, 'PATCH', '/api/workspaces/prefs', { beginner: { on: false } })).json.beginner.on).toBe(false);
      expect((await call(h.app, 'POST', '/api/setup/state', { outcome: 'finished' }, page(h))).json.beginner).toBeUndefined();
      expect((await call(h.app, 'GET', '/api/workspaces')).json.state.prefs.beginner.on).toBe(false);
    }
  });

  it('never overwrites a beginner preference that is already there', async () => {
    const h = testApp();
    expect((await call(h.app, 'PATCH', '/api/workspaces/prefs', { beginner: { on: false } })).status).toBe(200);
    const ended = await call(h.app, 'POST', '/api/setup/state', { outcome: 'finished' }, page(h));
    expect(ended.json.beginner).toBeUndefined();
    expect((await call(h.app, 'GET', '/api/workspaces')).json.state.prefs.beginner.on).toBe(false);
  });

  it('refuses the ending without the page key or the approval token, and turns nothing on', async () => {
    const h = testApp();
    expect((await call(h.app, 'POST', '/api/setup/state', { outcome: 'finished' }, { ...page(h), ...NO_PAGE_KEY })).status).toBe(403);
    expect((await call(h.app, 'POST', '/api/setup/state', { outcome: 'finished' }, { origin: ORIGIN, 'x-agentic-os-approval': 'stale' })).status).toBe(403);
    expect((await call(h.app, 'GET', '/api/workspaces')).json.state.prefs.beginner).toBeUndefined();
  });
});

describe('the preference', () => {
  it('is read and written like the others: on and off restamp it, used tools are added (the newest kept), the rest is checked', async () => {
    const h = testApp();
    const on = (await call(h.app, 'PATCH', '/api/workspaces/prefs', { beginner: { on: true } })).json.beginner;
    expect(on).toMatchObject({ on: true });
    expect((await call(h.app, 'PATCH', '/api/workspaces/prefs', { beginner: { used: ['canvas'] } })).json.beginner).toEqual({ on: true, since: on.since, used: ['canvas'] });
    expect((await call(h.app, 'PATCH', '/api/workspaces/prefs', { beginner: { used: ['activity', 'canvas'] } })).json.beginner.used).toEqual(['canvas', 'activity']);
    expect((await call(h.app, 'PATCH', '/api/workspaces/prefs', { beginner: { used: ['Not A Type'] } })).status).toBe(400);
    const file = path.join(h.config.dataDir, 'workspaces', 'state.json');
    const garbled = JSON.parse(fs.readFileSync(file, 'utf8'));
    garbled.prefs.beginner = { on: 'yes', used: 7 };
    fs.writeFileSync(file, JSON.stringify(garbled));
    expect((await call(testApp({ dataDir: h.config.dataDir }).app, 'GET', '/api/workspaces')).json.state.prefs.beginner).toBeUndefined();
    const many = Array.from({ length: 44 }, (_, i) => `tool-${i}`);
    expect(mergeBeginner({ on: true, since: on.since, used: many.slice(0, 40) }, { used: ['last-one'] }, on.since)!.used!.slice(-1)).toEqual(['last-one']);
    expect(sanitizeBeginner({ on: true, since: on.since, used: many })!.used).toEqual(many.slice(-40));
    expect([...shownTools({ on: true, since: on.since }, ['graph'])!].sort()).toEqual([...BEGINNER_TOOLS, 'graph'].sort());
  });
});

describe('starter projects', () => {
  it('lists the shapes and where new folders are suggested', async () => {
    const r = await call(testApp().app, 'GET', '/api/starters');
    expect(r.json.starters.map((s: { id: string }) => s.id)).toEqual(['web-app', 'research', 'writing', 'existing-code']);
    expect(path.isAbsolute(r.json.folderRoot)).toBe(true);
  });

  it('says what a folder is before anything is made: not there, empty, holding files, already a project, refused', async () => {
    const h = testApp();
    const state = async (p: string, starter = 'web-app') => (await call(h.app, 'GET', `/api/starters/folder?starter=${starter}&path=${encodeURIComponent(p)}`)).json;
    expect(await state(path.join(h.root, 'new-one'))).toMatchObject({ state: 'missing' });
    fs.mkdirSync(path.join(h.root, 'empty-one'));
    expect(await state(path.join(h.root, 'empty-one'))).toMatchObject({ state: 'empty' });
    fs.mkdirSync(path.join(h.root, 'full-one', '.git'), { recursive: true });
    expect(await state(path.join(h.root, 'full-one'))).toMatchObject({ state: 'files', git: true });
    expect((await call(h.app, 'POST', '/api/projects', { name: 'Owner named it', rootPath: path.join(h.root, 'full-one') })).status).toBe(201);
    expect(await state(path.join(h.root, 'full-one'))).toMatchObject({ state: 'files', project: { name: 'Owner named it' } });
    expect(await state(path.join(h.root, 'missing-code'), 'existing-code')).toMatchObject({ state: 'refused', reason: expect.stringMatching(/was not found/) });
    expect(await state('\\\\server\\share\\x')).toMatchObject({ state: 'refused' });
    expect(fs.existsSync(path.join(h.root, 'new-one'))).toBe(false);
    // a read like every other: without the page key it answers nothing about any folder
    const unkeyed = await call(h.app, 'GET', `/api/starters/folder?starter=web-app&path=${encodeURIComponent(path.join(h.root, 'full-one'))}`, undefined, NO_PAGE_KEY);
    expect(unkeyed.status).toBe(403);
    expect(JSON.stringify(unkeyed.json)).not.toMatch(/Owner named it|files/);
  });

  it('refuses without the page key, the approval token or the owner’s trust tick, and makes nothing', async () => {
    const h = testApp(), folder = path.join(h.root, 'refused');
    withRuntimes(h);
    const input = { key: 'starter-refused-1', starter: 'web-app', name: 'Refused', folder, members: members(STARTERS[0]!, ['claude', 'codex']) };
    expect((await call(h.app, 'POST', '/api/starters', { ...input, trust: true }, { ...page(h), ...NO_PAGE_KEY })).status).toBe(403);
    expect((await call(h.app, 'POST', '/api/starters', { ...input, trust: true }, { origin: ORIGIN, 'x-agentic-os-approval': 'stale' })).status).toBe(403);
    const untrusted = await call(h.app, 'POST', '/api/starters', { ...input, trust: false }, page(h));
    // NOT_APPROVED, which the service answers as 409 (lib/http.ts), as for managed creation without the trust tick
    expect(untrusted.status).toBe(409);
    expect(untrusted.json.error).toMatch(/Tick “I trust these AI tools/);
    expect(leftovers(h, folder)).toEqual({ folder: false, projects: 0, agents: 0, teams: 0, root: false });
  });

  it('each starter makes what it says: the folder and its README, the project, a team with its roles, the draft; it sends, starts and lists nothing', async () => {
    for (const s of STARTERS) {
      const h = testApp();
      const started = withRuntimes(h);
      const folder = path.join(h.root, 'work', s.id);
      if (s.folder === 'existing') { fs.mkdirSync(folder, { recursive: true }); fs.writeFileSync(path.join(folder, 'index.js'), 'console.log(1);\n'); }
      const r = await create(h, { key: `starter-${s.id}-0001`, starter: s.id, name: `${s.projectName} test`, folder, members: members(s, ['claude', 'codex']) });
      expect(r.status, JSON.stringify(r.json)).toBe(200);
      if (s.folder === 'new') {
        expect(r.json.folder).toMatchObject({ made: true, readme: 'written' });
        expect(fs.readFileSync(path.join(folder, 'README.md'), 'utf8')).toContain(`# ${s.projectName} test`);
      } else {
        expect(r.json.folder).toMatchObject({ made: false, readme: 'none' });
        expect(fs.readdirSync(folder)).toEqual(['index.js']);
      }
      expect(r.json.project).toMatchObject({ made: true, name: `${s.projectName} test`, rootPath: path.resolve(folder) });
      const team = h.ctx.rooms.teams.snapshot(r.json.team.id);
      expect(team.participants.map((p) => [p.handle, p.role, p.provider])).toEqual(s.roles.map((role, i) => [role.handle, role.title, i === 0 ? 'claude' : 'codex']));
      for (const [i, role] of s.roles.entries()) expect(h.ctx.agents.managed!.get(r.json.team.members[i].sessionId).config.policy).toBe(role.role === 'edit' ? 'workspace' : 'review');
      // the first message waits as it is written, with no leading @ (the owner, 2026-11-13); the tick boxes choose who it goes to
      expect(h.ctx.rooms.draft(r.json.team.roomId).text).toBe(s.firstMessage);
      expect(h.ctx.rooms.draft(r.json.team.roomId).text).toBe(starterDraft(s));
      nothingSent(h, r.json.team.members.map((m: { sessionId: string }) => m.sessionId), r.json.team.roomId);
      // no runtime started, and no runtime asked for its models: Create starts no agent
      expect(started).toEqual([]);
      expect(r.json.message).toMatch(/Nothing was sent/);
    }
  });

  it('works with one runtime only, for each runtime the app runs, with the configuration New team gives it', async () => {
    for (const key of RUNTIME_KEYS) {
      const h = testApp();
      const started = withRuntimes(h, [key]);
      const s = STARTERS[0]!;
      if (key === 'local-strata') serveStrata(h, 'strata-one');
      if (key === 'opencode') h.ctx.config.local = { ...(h.ctx.config.local ?? {}), endpoints: [{ id: 'fixture', label: 'Fixture Cockpit', baseUrl: 'http://127.0.0.1:9/v1', healthPath: '/v1/models', startTimeoutSec: 30 }] } as NonNullable<typeof h.ctx.config.local>;
      const extra = key === 'local-strata' ? { localEndpoint: 'strata-one' } : {};
      const r = await create(h, { key: `starter-one-${key}`, starter: s.id, name: `Only ${key}`, folder: path.join(h.root, `only-${key}`), members: s.roles.map((role) => ({ role: role.key, runtime: key, config: { ...config(key, role.role), ...extra } })) });
      expect(r.status, `${key}: ${JSON.stringify(r.json)}`).toBe(200);
      for (const m of r.json.team.members) {
        const session = h.ctx.agents.managed!.get(m.sessionId);
        expect(session.provider).toBe(backendOf(key).backend as Backend);
        expect(permissionProblem(session.provider, session.config)).toBeUndefined();
        if (key === 'local-strata') expect(session.config.localEndpoint).toBe('strata-one');
        if (key === 'opencode') expect(session.config.localEndpoint).toBe('fixture');
      }
      expect(started).toEqual([]);
    }
  });

  it('refuses a runtime detection did not find, or when detection has not run, and a configuration that is not its role’s', async () => {
    const h = testApp();
    withRuntimes(h, ['claude']);
    const s = STARTERS[0]!;
    const notFound = await create(h, { key: 'starter-nf-0001', starter: s.id, name: 'X', folder: path.join(h.root, 'nf'), members: members(s, ['antigravity']) });
    expect(notFound.json.error).toMatch(/Gemini was not found on this PC when Lattice Aspect last looked \(just now\)\. .*Nothing was made\./);
    const wrongRole = await create(h, { key: 'starter-wr-0001', starter: s.id, name: 'X', folder: path.join(h.root, 'wr'), members: [{ role: 'builder', runtime: 'claude', config: config('claude', 'review') }] });
    expect(wrongRole.json.error).toMatch(/Builder writes in the folder, so its settings must say so\. Nothing was made\./);
    const fresh = testApp();
    (fresh.ctx.agents.managed as unknown as { deps: Record<string, unknown> }).deps.adapters = stubs([]);
    const unseen = await create(fresh, { key: 'starter-un-0001', starter: s.id, name: 'X', folder: path.join(fresh.root, 'un'), members: members(s, ['claude']) });
    expect(unseen.json.error).toMatch(/has not looked for AI tools since it started/);
    expect(leftovers(h, path.join(h.root, 'nf'))).toMatchObject({ folder: false, projects: 0, agents: 0 });
  });

  it('with no AI tool: the project is made without a team, and says so', async () => {
    const h = testApp(), folder = path.join(h.root, 'no-tools');
    const r = await create(h, { key: 'starter-none-0001', starter: 'research', name: 'Bees', folder, members: [], trust: false });
    expect(r.status).toBe(200);
    expect(r.json.team).toBeUndefined();
    expect(r.json.message).toMatch(/No team was made/);
    expect(h.ctx.rooms.teams.list({ archived: false })).toEqual([]);
  });

  it('refuses before any write what the managed service would refuse after one: a protected folder, a name Windows refuses, a device path, a link into the app’s data, a whole drive, a home folder', async () => {
    const h = testApp();
    withRuntimes(h);
    const s = STARTERS[0]!;
    const junction = path.join(h.root, 'link-to-data');
    fs.symlinkSync(h.config.dataDir, junction, 'junction');
    const cases: Array<[string, RegExp, string]> = [
      [path.join(h.root, '.config', 'site'), /overlaps protected configuration/, path.join(h.root, '.config')],
      [path.join(h.root, 'repo', '.git', 'x'), /overlaps protected configuration/, path.join(h.root, 'repo')],
      [path.join(h.root, 'site.'), /ends in a dot/, path.join(h.root, 'site.')],
      [path.join(h.root, 'site ', 'x'), /ends in a space/, path.join(h.root, 'site ')],
      [path.join(h.root, 'si<te'), /character Windows does not allow/, path.join(h.root, 'si<te')],
      [`\\\\?\\${path.join(h.config.dataDir, 'inside')}`, /starting at a drive/, path.join(h.config.dataDir, 'inside')],
      [path.join(junction, 'inside'), /cannot be used: .*(overlaps|missing|inaccessible)/, path.join(h.config.dataDir, 'inside')],
      [path.parse(h.root).root, /is a whole drive/, path.join(path.parse(h.root).root, 'README.md')],
      [os.homedir(), /your home folder/, path.join(os.homedir(), 'README.md')],
    ];
    const readmesBefore = cases.map(([, , watch]) => fs.existsSync(watch));
    for (const [i, [folder, why]] of cases.entries()) {
      const r = await create(h, { key: `starter-pre-000${i}`, starter: s.id, name: 'Refused', folder, members: members(s, ['claude', 'codex']) });
      expect(r.status, `${folder}: ${JSON.stringify(r.json)}`).toBeGreaterThanOrEqual(400);
      expect(r.json.error, folder).toMatch(why);
      expect(r.json.error, folder).toMatch(/Nothing was made\.$/);
    }
    expect(cases.map(([, , watch]) => fs.existsSync(watch))).toEqual(readmesBefore);
    expect(h.ctx.store.state.projects).toEqual([]);
    expect(h.ctx.agents.managed!.list()).toEqual([]);
    expect(fs.existsSync(path.join(h.config.dataDir, 'inside'))).toBe(false);
  });

  it('refuses before any write what the team service would refuse (here: a team limit), so no agent is made for it', async () => {
    const h = testApp(), folder = path.join(h.root, 'limit');
    withRuntimes(h);
    const teams = h.ctx.rooms.teams as unknown as { checkCreate: (i: unknown) => void };
    const real = teams.checkCreate.bind(teams);
    teams.checkCreate = () => { throw Object.assign(new Error('You’ve reached the team limit. Archive a team first.'), { code: 'TOO_LARGE' }); };
    try {
      const r = await create(h, { key: 'starter-limit-01', starter: 'web-app', name: 'Limit', folder, members: members(STARTERS[0]!, ['claude', 'codex']) });
      expect(r.status).toBe(413);
      expect(r.json.error).toBe('You’ve reached the team limit. Archive a team first. Nothing was made.');
    } finally { teams.checkCreate = real; }
    expect(leftovers(h, folder)).toEqual({ folder: false, projects: 0, agents: 0, teams: 0, root: false });
  });

  it('a step that fails part-way takes back what that attempt made (folder, README, project, agents) and says so; a retry, or a changed form, then works', async () => {
    const h = testApp(), folder = path.join(h.root, 'deep', 'partway');
    const started = withRuntimes(h);
    const teams = h.ctx.rooms.teams as unknown as { create: (i: unknown) => unknown };
    const real = teams.create.bind(teams);
    teams.create = () => { throw Object.assign(new Error('The team store could not be written.'), { code: 'UNAVAILABLE' }); };
    const input = { key: 'starter-partway-01', starter: 'web-app', name: 'Part way', folder, members: members(STARTERS[0]!, ['claude', 'codex']) };
    try {
      const r = await create(h, input);
      expect(r.status).toBe(503);
      expect(r.json.error).toBe('The team store could not be written. What this attempt had made was taken back; nothing is left behind.');
    } finally { teams.create = real; }
    expect(leftovers(h, folder)).toEqual({ folder: false, projects: 0, agents: 0, teams: 0, root: false });
    expect(fs.existsSync(path.join(h.root, 'deep'))).toBe(false);
    // the same attempt again (same key) now completes; nothing was left to collide with
    const again = await create(h, input);
    expect(again.status, JSON.stringify(again.json)).toBe(200);
    // a changed form (another tool for the reviewer) gets a new key and also works, beside it
    const changed = await create(h, { ...input, key: 'starter-partway-02', name: 'Part way two', folder: path.join(h.root, 'partway-two'), members: members(STARTERS[0]!, ['claude', 'grok']) });
    expect(changed.status, JSON.stringify(changed.json)).toBe(200);
    expect(started).toEqual([]);
  });

  it('a part-way failure in a folder that was there leaves the folder, its files and the project it already was', async () => {
    const h = testApp(), folder = path.join(h.root, 'theirs');
    withRuntimes(h);
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, 'notes.txt'), 'mine\n');
    expect((await call(h.app, 'POST', '/api/projects', { name: 'Theirs', rootPath: folder })).status).toBe(201);
    const teams = h.ctx.rooms.teams as unknown as { create: (i: unknown) => unknown };
    const real = teams.create.bind(teams);
    teams.create = () => { throw Object.assign(new Error('No room.'), { code: 'UNAVAILABLE' }); };
    try {
      const r = await create(h, { key: 'starter-theirs-01', starter: 'web-app', name: 'Ignored', folder, members: members(STARTERS[0]!, ['claude', 'codex']) });
      expect(r.json.error).toMatch(/^No room\. What this attempt had made was taken back; nothing is left behind\.$/);
    } finally { teams.create = real; }
    expect(fs.readdirSync(folder)).toEqual(['notes.txt']);
    expect(h.ctx.store.state.projects.map((p) => p.name)).toEqual(['Theirs']);
    expect(h.ctx.agents.managed!.list()).toEqual([]);
  });

  it('two Creates at once on one new folder: one project, one README never overwritten, the second adds its team to the first’s project and says so', async () => {
    const h = testApp(), folder = path.join(h.root, 'shared-folder');
    withRuntimes(h);
    const [a, b] = await Promise.all([
      create(h, { key: 'starter-race-0001', starter: 'web-app', name: 'First name', folder, members: members(STARTERS[0]!, ['claude', 'codex']) }),
      create(h, { key: 'starter-race-0002', starter: 'writing', name: 'Second name', folder, members: members(STARTERS[2]!, ['codex', 'claude']) }),
    ]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(a.json.folder).toMatchObject({ made: true, readme: 'written' });
    expect(b.json.folder).toMatchObject({ made: false, readme: 'existed' });
    expect(b.json.project).toMatchObject({ id: a.json.project.id, name: 'First name', made: false });
    expect(b.json.message).toMatch(/used the project First name, which it already was/);
    expect(fs.readFileSync(path.join(folder, 'README.md'), 'utf8')).toMatch(/^# First name/);
    expect(h.ctx.store.state.projects).toHaveLength(1);
    expect(h.ctx.rooms.teams.list({ archived: false })).toHaveLength(2);
  });

  it('a write that fails inside a step is taken back too: the event line refused after the project is stored (a full disk), and again after the team is made', async () => {
    for (const at of ['project.created', 'starter.created'] as const) {
      const h = testApp(), folder = path.join(h.root, `log-${at}`);
      withRuntimes(h);
      const store = h.ctx.store as unknown as { appendEvent: (e: { type: string }) => unknown };
      const real = store.appendEvent.bind(store);
      store.appendEvent = (e) => { if (e.type === at) throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }); return real(e); };
      try {
        const r = await create(h, { key: `starter-log-${at.replace('.', '-')}`, starter: 'web-app', name: 'Full disk', folder, members: members(STARTERS[0]!, ['claude', 'codex']) });
        expect(r.status, at).toBe(503);
        expect(r.json.error, at).toBe('ENOSPC: no space left on device, write What this attempt had made was taken back; nothing is left behind.');
      } finally { store.appendEvent = real; }
      // the project createProject had stored before its line failed, the team made before the last line: all gone, and true
      expect(leftovers(h, folder), at).toEqual({ folder: false, projects: 0, agents: 0, teams: 0, root: false });
      expect(h.ctx.rooms.teams.keyed(`starter:starter-log-${at.replace('.', '-')}`), at).toBeUndefined();
    }
  });

  it('withdrawing an agent refuses one that is a teammate in a team, so no team is left pointing at nothing', async () => {
    const h = testApp(), folder = path.join(h.root, 'teamed');
    withRuntimes(h);
    const r = await create(h, { key: 'starter-teamed-01', starter: 'web-app', name: 'Teamed', folder, members: members(STARTERS[0]!, ['claude', 'codex']) });
    expect(r.status).toBe(200);
    const inTeams = new Set(h.ctx.rooms.teams.members().map((m) => m.sessionId));
    expect(() => h.ctx.agents.managed!.withdraw(r.json.team.members[0].sessionId, inTeams)).toThrow('You can’t undo creating this conversation while it belongs to a team.');
    expect(h.ctx.agents.managed!.list()).toHaveLength(2);
  });

  it('says what is still there when someone else changed the folder or its README during the attempt, from what is there afterwards', async () => {
    for (const change of ['file', 'readme'] as const) {
      const h = testApp(), folder = path.join(h.root, `theirs-meanwhile-${change}`);
      withRuntimes(h);
      const teams = h.ctx.rooms.teams as unknown as { create: (i: unknown) => unknown };
      const real = teams.create.bind(teams);
      teams.create = () => {
        if (change === 'file') fs.writeFileSync(path.join(folder, 'mine.txt'), 'written meanwhile\n');
        else fs.appendFileSync(path.join(folder, 'README.md'), '\nA line someone added.\n');
        throw Object.assign(new Error('No room.'), { code: 'UNAVAILABLE' });
      };
      try {
        const r = await create(h, { key: `starter-meanwhile-${change}`, starter: 'web-app', name: 'Meanwhile', folder, members: members(STARTERS[0]!, ['claude', 'codex']) });
        if (change === 'file') expect(r.json.error).toBe(`No room. What this attempt made was taken back except the folder ${folder} (it holds mine.txt), which is still there.`);
        else expect(r.json.error).toBe(`No room. What this attempt made was taken back except the folder ${folder} (it holds README.md) and its README (changed while this attempt ran), which are still there.`);
      } finally { teams.create = real; }
      expect(fs.existsSync(folder)).toBe(true);
      expect(h.ctx.store.state.projects).toEqual([]);
      expect(h.ctx.agents.managed!.list()).toEqual([]);
    }
  });

  it('a folder reached through a link is registered at its real path, so its team is made, and the dialog says where the path leads', async () => {
    const h = testApp(), real = path.join(h.root, 'real'), link = path.join(h.root, 'olink');
    withRuntimes(h);
    fs.mkdirSync(real);
    fs.symlinkSync(real, link, 'junction');
    const state = (await call(h.app, 'GET', `/api/starters/folder?starter=web-app&path=${encodeURIComponent(path.join(link, 'site'))}`)).json;
    const site = path.join(fs.realpathSync.native(real), 'site');
    expect(state).toMatchObject({ state: 'missing', path: site, typed: path.join(link, 'site') });
    const r = await create(h, { key: 'starter-link-0001', starter: 'web-app', name: 'Through a link', folder: path.join(link, 'site'), members: members(STARTERS[0]!, ['claude', 'codex']) });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.project.rootPath).toBe(site);
    for (const m of r.json.team.members) expect(h.ctx.agents.managed!.get(m.sessionId).cwd.toLowerCase()).toBe(site.toLowerCase());
  });

  it('checks a role’s policy as it will be stored, a model against the list the runtime gave, a Local server that is set up, and says how old the detection is', async () => {
    const h = testApp();
    const started = withRuntimes(h, ['claude', 'codex', 'local-strata']);
    const s = STARTERS[0]!;
    // a Reviewer whose role field would make it a writer once stored
    const writerReviewer = await create(h, { key: 'starter-stamp-01', starter: s.id, name: 'X', folder: path.join(h.root, 'stamp'), members: [{ role: 'builder', runtime: 'claude', config: config('claude', 'edit') }, { role: 'reviewer', runtime: 'codex', config: { ...config('codex', 'review'), role: 'edit' } }] });
    expect(writerReviewer.json.error).toMatch(/Reviewer only reviews, so its settings must say so\. Nothing was made\./);
    // once Claude has listed its models (a dialog opened), a model it did not list is refused; a listed one is taken
    const deps = (h.ctx.agents.managed as unknown as { deps: { adapters: Record<string, RuntimeAdapter> } }).deps;
    deps.adapters.claude = { ...deps.adapters.claude!, models: async () => [{ id: 'claude-stub', label: 'Stub', efforts: ['low'], images: false }] } as RuntimeAdapter;
    await h.ctx.agents.managed!.catalog('claude');
    await new Promise((r) => setTimeout(r, 0));
    const unknownModel = await create(h, { key: 'starter-model-01', starter: s.id, name: 'X', folder: path.join(h.root, 'model'), members: [{ role: 'builder', runtime: 'claude', config: { ...config('claude', 'edit'), model: 'no-such-model' } }] });
    expect(unknownModel.json.error).toMatch(/Claude does not list the model “no-such-model” for Builder\. Choose one from its list\. Nothing was made\./);
    // a Local · Strata server that is not set up
    serveStrata(h, 'strata-one');
    const noServer = await create(h, { key: 'starter-strata-01', starter: s.id, name: 'X', folder: path.join(h.root, 'strata'), members: [{ role: 'builder', runtime: 'local-strata', config: { ...config('local-strata', 'edit'), localEndpoint: 'not-configured' } }] });
    expect(noServer.json.error).toMatch(/The Local server “not-configured” chosen for Builder is not set up on this PC\./);
    // detection three hours old: a tool it did not find is refused with its age
    const old = new Date(Date.now() - 3 * 3600_000).toISOString();
    Object.assign(runtimeDetector(h.ctx), { kept: { at: Date.now(), report: { checkedAt: old, freshUntil: old, runtimes: RUNTIME_KEYS.map((key) => ({ key, label: key, installed: key === 'claude', accepts: 'any', signedIn: 'unknown', reason: '', checkedAt: old })) } } });
    const gone = await create(h, { key: 'starter-old-0001', starter: s.id, name: 'X', folder: path.join(h.root, 'old'), members: members(s, ['codex']) });
    expect(gone.json.error).toMatch(/Codex was not found on this PC when Lattice Aspect last looked \(3 hours ago\)/);
    const made = await create(h, { key: 'starter-old-0002', starter: s.id, name: 'Old look', folder: path.join(h.root, 'old-ok'), members: [{ role: 'builder', runtime: 'claude', config: config('claude', 'edit') }] });
    expect(made.status, JSON.stringify(made.json)).toBe(200);
    expect(made.json.message).toMatch(/Lattice Aspect last looked for AI tools 3 hours ago/);
    expect(started.filter((x) => !x.endsWith(':models'))).toEqual([]);
  });

  it('asks the drive first, off the event loop: a network drive or one that does not answer is refused before anything on it is looked at', async () => {
    if (process.platform !== 'win32') return;
    const h = testApp();
    const was = { resolve: starterDrives.resolve, limitMs: starterDrives.limitMs };
    const asked: string[] = [];
    try {
      starterDrives.kept.clear();
      starterDrives.resolve = async (root) => { asked.push(root); return root.toUpperCase().startsWith('Q:') ? '\\\\server\\share\\' : root.toUpperCase().startsWith('R:') ? new Promise<string>(() => undefined) : root; };
      starterDrives.limitMs = 50;
      const state = async (p: string) => (await call(h.app, 'GET', `/api/starters/folder?starter=web-app&path=${encodeURIComponent(p)}`)).json;
      expect(await state('Q:\\work\\site')).toMatchObject({ state: 'refused', reason: 'Q: is a network drive, not a drive of this PC. Choose a folder on a local drive.' });
      expect(await state('R:\\work\\site')).toMatchObject({ state: 'refused', reason: expect.stringMatching(/^R: did not answer in time/) });
      // asked once each, then the answer is kept
      expect(await state('Q:\\other')).toMatchObject({ state: 'refused' });
      expect(asked.filter((x) => x.toUpperCase().startsWith('Q:'))).toHaveLength(1);
    } finally {
      starterDrives.resolve = was.resolve; starterDrives.limitMs = was.limitMs; starterDrives.kept.clear();
    }
  });

  it('a retry with the same key makes nothing twice', async () => {
    const h = testApp(), folder = path.join(h.root, 'again');
    withRuntimes(h);
    const input = { key: 'starter-again-0001', starter: 'writing', name: 'Guide', folder, members: members(STARTERS[2]!, ['grok', 'claude']) };
    const a = await create(h, input), b = await create(h, input);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(b.json.project).toMatchObject({ id: a.json.project.id, made: false });
    expect(b.json.team.id).toBe(a.json.team.id);
    expect(h.ctx.rooms.teams.list({ archived: false })).toHaveLength(1);
    expect(fs.readdirSync(folder)).toEqual(['README.md']);
  });
});
