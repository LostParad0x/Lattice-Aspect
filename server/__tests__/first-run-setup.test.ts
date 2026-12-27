import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { call, NO_PAGE_KEY, testApp, tmpDir } from './helpers.js';
import { managedScratch } from '../agents/managed/scratch.js';
import { SETUP_GIT_MISSING } from '../../shared/setup.js';
import { loadConfig } from '../config.js';
import { STARTER_NOTES, starterAreas } from '../vault/starter.js';

/**
 * The first-run setup's service side (upgrade plan 5.3, 2026-11-10): when it is due, the notes step's two ways and its
 * refusals, the ending remembered in workspace.json, and the first project through the existing route. A change holds
 * the page key, the app's own Origin and this start's approval token.
 */

const ORIGIN = 'http://127.0.0.1:4871';
const page = (h: ReturnType<typeof testApp>) => ({ origin: ORIGIN, 'x-agentic-os-approval': h.ctx.orchestration.approvalToken });
const configOf = (h: ReturnType<typeof testApp>) => JSON.parse(fs.readFileSync(path.join(h.config.dataDir, 'config.json'), 'utf8'));

// a vault named in this PC's environment would make every start look configured; the tests name their own
let envVault: string | undefined;
beforeAll(() => { envVault = process.env.AGENTIC_OS_VAULT; delete process.env.AGENTIC_OS_VAULT; });
afterAll(() => { if (envVault !== undefined) process.env.AGENTIC_OS_VAULT = envVault; });

describe('when the setup shows', () => {
  it('requests consent before changing an existing workspace or bringing back the beginner view', async () => {
    const route = '/api/setup/enable-guide';
    for (const existing of [true, false]) {
      const h = testApp({ vault: existing });
      if (!existing) h.ctx.workspaces.patchPrefs({ beginner: { on: false } });
      const before = h.ctx.workspaces.state.prefs.beginner;
      expect((await call(h.app, 'POST', route, { confirm: true })).status).toBe(403);
      expect((await call(h.app, 'POST', route, { confirm: 'yes' }, page(h))).status).toBe(400);
      const prompt = await call(h.app, 'POST', route, {}, page(h));
      expect(prompt.json).toEqual({ needsConfirmation: true });
      expect(h.ctx.workspaces.state.prefs.beginner).toEqual(before);
      const accepted = await call(h.app, 'POST', route, { confirm: true }, page(h));
      expect(accepted.json).toMatchObject({ on: true });
      expect(h.ctx.workspaces.state.prefs.beginner).toEqual(accepted.json);
      expect((await call(h.app, 'POST', route, {}, page(h))).json).toEqual(accepted.json);
    }
  });

  it('lets a fresh setup start the guide straight away', async () => {
    const h = testApp();
    const started = await call(h.app, 'POST', '/api/setup/enable-guide', {}, page(h));
    expect(started.json).toMatchObject({ on: true });
  });

  it('reports a missing Git before setup and refuses scratch creation before writing an intent', async () => {
    const h = testApp(), data = tmpDir('aos-missing-git-');
    vi.stubEnv('AGENTIC_OS_GIT_BIN', path.join(data, 'absent', 'git.exe'));
    try {
      expect((await call(h.app, 'GET', '/api/setup')).json.gitAvailable).toBe(false);
      expect(() => managedScratch(data, 'a'.repeat(32), 'fixture', [])).toThrow(SETUP_GIT_MISSING);
      expect(fs.existsSync(path.join(data, 'managed-create-intents'))).toBe(false);
    } finally { vi.unstubAllEnvs(); }
  });

  it('is due on a truly fresh start: no vault configured and no project registered', async () => {
    const h = testApp();
    const r = await call(h.app, 'GET', '/api/setup');
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ due: true, projects: 0, vault: { path: null, available: false } });
    expect(r.json.state).toBeUndefined();
  });

  it('explains a present but unusable Git and reports the same reason on Check again', async () => {
    const h = testApp(), binary = path.join(tmpDir('aos-broken-git-'), 'git.exe');
    fs.writeFileSync(binary, 'invalid fixture executable');
    vi.stubEnv('AGENTIC_OS_GIT_BIN', binary);
    try {
      const expected = { gitAvailable: false, gitProblem: expect.stringContaining('could not report its version') };
      expect((await call(h.app, 'GET', '/api/setup')).json).toMatchObject(expected);
      expect((await call(h.app, 'POST', '/api/setup/check-git', {}, page(h))).json).toMatchObject(expected);
    } finally { vi.unstubAllEnvs(); }
  });

  it('is never due for a config with a vault, with a project, or with both (the owner’s install)', async () => {
    const vault = testApp({ vault: true });
    expect((await call(vault.app, 'GET', '/api/setup')).json).toMatchObject({ due: false, reason: expect.stringMatching(/notes folder is already configured/) });
    const project = testApp();
    project.ctx.store.mutate((s) => { s.projects.push({ id: 'proj_a', name: 'A', kind: 'code', description: '', tags: [], archived: true, createdAt: '2026-11-10T00:00:00Z', updatedAt: '2026-11-10T00:00:00Z' }); });
    expect((await call(project.app, 'GET', '/api/setup')).json).toMatchObject({ due: false, projects: 1, reason: expect.stringMatching(/project is already registered/) });
    const owner = testApp({ vault: true });
    expect((await call(owner.app, 'POST', '/api/projects', { name: 'Owner project', rootPath: owner.root })).status).toBe(201);
    expect((await call(owner.app, 'GET', '/api/setup')).json.due).toBe(false);
  });

  it('is not due once a vault is saved in config.json, before a restart reads it, and says it is saved', async () => {
    const h = testApp(), folder = tmpDir('aos-setup-notes-');
    fs.writeFileSync(path.join(h.config.dataDir, 'config.json'), JSON.stringify({ configVersion: 1, vaultPath: folder }));
    expect((await call(h.app, 'GET', '/api/setup')).json).toMatchObject({ due: false, vault: { path: null, saved: folder } });
  });
});

describe('the notes step', () => {
  it('refuses without the page key or without the approval token, and writes nothing', async () => {
    const h = testApp(), folder = tmpDir('aos-setup-notes-');
    expect((await call(h.app, 'POST', '/api/setup/vault', { kind: 'existing', folder }, { ...page(h), ...NO_PAGE_KEY })).status).toBe(403);
    const stale = await call(h.app, 'POST', '/api/setup/vault', { kind: 'existing', folder }, { origin: ORIGIN, 'x-agentic-os-approval': 'stale' });
    expect(stale.status).toBe(403);
    expect(stale.json.error).toMatch(/current Lattice Aspect page/);
    expect((await call(h.app, 'POST', '/api/setup/vault', { kind: 'existing', folder })).status).toBe(403);
    expect(fs.existsSync(path.join(h.config.dataDir, 'config.json'))).toBe(false);
  });

  it('saves an existing folder as vaultPath, says it is read from the next start, and backs the file up when it changes it', async () => {
    const h = testApp(), folder = tmpDir('aos-setup-notes-'), other = tmpDir('aos-setup-notes-');
    const r = await call(h.app, 'POST', '/api/setup/vault', { kind: 'existing', folder }, page(h));
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json).toMatchObject({ path: path.resolve(folder), kind: 'existing', message: expect.stringMatching(/next start/) });
    expect(r.json.backup).toBeUndefined();
    expect(configOf(h)).toMatchObject({ vaultPath: path.resolve(folder) });
    // a second save replaces it and keeps the old file beside it
    const again = await call(h.app, 'POST', '/api/setup/vault', { kind: 'existing', folder: other }, page(h));
    expect(again.status).toBe(200);
    expect(fs.existsSync(again.json.backup)).toBe(true);
    expect(JSON.parse(fs.readFileSync(again.json.backup, 'utf8')).vaultPath).toBe(path.resolve(folder));
    expect(configOf(h).vaultPath).toBe(path.resolve(other));
    // the next start reads it
    expect(loadConfig({ dataDir: h.config.dataDir }).vaultPath).toBe(path.resolve(other));
  });

  it('refuses a folder that does not exist, a file and a relative path, each plainly', async () => {
    const h = testApp(), dir = tmpDir('aos-setup-notes-'), file = path.join(dir, 'a.txt');
    fs.writeFileSync(file, 'x');
    const missing = await call(h.app, 'POST', '/api/setup/vault', { kind: 'existing', folder: path.join(dir, 'nope') }, page(h));
    expect(missing).toMatchObject({ status: 400, json: { error: expect.stringMatching(/was not found on this PC.*Nothing was saved/) } });
    expect((await call(h.app, 'POST', '/api/setup/vault', { kind: 'existing', folder: file }, page(h))).json.error).toMatch(/is a file, not a folder/);
    expect((await call(h.app, 'POST', '/api/setup/vault', { kind: 'existing', folder: 'Notes' }, page(h))).json.error).toMatch(/full path/);
    expect(fs.existsSync(path.join(h.config.dataDir, 'config.json'))).toBe(false);
  });

  it('makes a starter vault in an empty folder and saves it with the layout that reads it', async () => {
    const h = testApp(), folder = path.join(tmpDir('aos-setup-starter-'), 'My notes');
    const r = await call(h.app, 'POST', '/api/setup/vault', { kind: 'starter', folder }, page(h));
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.created).toEqual(STARTER_NOTES.map((n) => n.path));
    for (const n of STARTER_NOTES) expect(fs.existsSync(path.join(folder, n.path))).toBe(true);
    // with the areas that read it too (upgrade plan 2.6): its start-here note is an essential, Projects holds project notes
    expect(configOf(h)).toMatchObject({ vaultPath: path.resolve(folder), vault: { layout: { projects: 'Projects', decisions: 'Decisions', timeline: 'Timeline', essentials: ['Start Here.md'] } }, vaultLayout: starterAreas() });
    const next = loadConfig({ dataDir: h.config.dataDir });
    expect(next.vaultPath).toBe(path.resolve(folder));
    expect(next.vault?.layout).toMatchObject({ projects: 'Projects' });
    expect(next.vaultLayout).toEqual(starterAreas());
  });

  it('refuses a starter vault in a folder that is not empty, writing nothing there or in config.json', async () => {
    const h = testApp(), folder = tmpDir('aos-setup-starter-');
    fs.writeFileSync(path.join(folder, 'mine.md'), 'keep me');
    const r = await call(h.app, 'POST', '/api/setup/vault', { kind: 'starter', folder }, page(h));
    expect(r.status).toBe(409);
    expect(r.json.error).toMatch(/is not empty.*nothing was written/);
    expect(fs.readdirSync(folder)).toEqual(['mine.md']);
    expect(fs.existsSync(path.join(h.config.dataDir, 'config.json'))).toBe(false);
  });

  it('never overwrites a config.json it cannot read: the refusal says why', async () => {
    const h = testApp(), folder = tmpDir('aos-setup-notes-'), file = path.join(h.config.dataDir, 'config.json');
    fs.writeFileSync(file, '{ "vaultPath": ');
    const r = await call(h.app, 'POST', '/api/setup/vault', { kind: 'existing', folder }, page(h));
    expect(r.status).toBe(409);
    expect(r.json.error).toMatch(/not valid JSON.*Nothing was changed/);
    expect(fs.readFileSync(file, 'utf8')).toBe('{ "vaultPath": ');
  });
});

describe('the first project and the ending', () => {
  it('registers the first project through the existing route, which refuses a missing folder plainly', async () => {
    const h = testApp(), folder = tmpDir('aos-setup-project-');
    const missing = await call(h.app, 'POST', '/api/projects', { name: 'Site', rootPath: path.join(folder, 'nope') });
    expect(missing).toMatchObject({ status: 400, json: { error: expect.stringMatching(/Folder not found/) } });
    expect((await call(h.app, 'POST', '/api/projects', { name: 'Site', rootPath: folder }, NO_PAGE_KEY)).status).toBe(403);
    const ok = await call(h.app, 'POST', '/api/projects', { name: 'Site', rootPath: folder });
    expect(ok.status).toBe(201);
    expect((await call(h.app, 'GET', '/api/setup')).json).toMatchObject({ projects: 1 });
  });

  it('remembers finishing in workspace.json, and refuses an ending without the approval token', async () => {
    const h = testApp();
    expect((await call(h.app, 'POST', '/api/setup/state', { outcome: 'finished' })).status).toBe(403);
    expect(h.ctx.store.state.preferences.setup).toBeUndefined();
    const r = await call(h.app, 'POST', '/api/setup/state', { outcome: 'finished' }, page(h));
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ due: false, state: { outcome: 'finished' } });
    const saved = JSON.parse(fs.readFileSync(path.join(h.config.dataDir, 'workspace.json'), 'utf8'));
    expect(saved.preferences.setup.outcome).toBe('finished');
    expect((await call(h.app, 'GET', '/api/setup')).json).toMatchObject({ due: false, reason: expect.stringMatching(/was finished/) });
  });

  it('remembers dismissing, and refuses an outcome it does not know', async () => {
    const h = testApp();
    expect((await call(h.app, 'POST', '/api/setup/state', { outcome: 'later' }, page(h))).status).toBe(400);
    const r = await call(h.app, 'POST', '/api/setup/state', { outcome: 'dismissed' }, page(h));
    expect(r.json).toMatchObject({ due: false, state: { outcome: 'dismissed' }, reason: expect.stringMatching(/was dismissed/) });
  });
});
