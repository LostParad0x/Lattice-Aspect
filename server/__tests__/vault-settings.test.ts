import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { call, NO_PAGE_KEY, testApp, tmpDir } from './helpers.js';
import { loadConfig } from '../config.js';
import type * as starter from '../vault/starter.js';
import { createStarterVault, STARTER_LAYOUT, STARTER_NOTES, starterAreas } from '../vault/starter.js';
import { DEFAULT_VAULT_LAYOUT as DEFAULT_READING } from '../vault/layout.js';
import { DEFAULT_VAULT_LAYOUT as DEFAULT_AREAS, classifyVaultPath } from '../../shared/vault-areas.js';
import { VAULT_WHO } from '../vault/types.js';

/**
 * Vault settings' service side (upgrade plan 2.6, 2026-11-10): GET /api/vault/setup says which vault is in use, what is
 * saved for the next start, both layouts in force and the vault's top level with a guess; POST saves a vault folder
 * (through the first-run setup's code) and the layouts, owner only, checked before anything is written. A saved layout
 * is what the vault service and the trust model read on the next start: a second app on the same data folder proves it.
 */

// the starter vault is made by the first-run setup's own code: the real function, watched
vi.mock('../vault/starter.js', async (importOriginal) => {
  const real = await importOriginal<typeof starter>();
  return { ...real, createStarterVault: vi.fn(real.createStarterVault) };
});

const ORIGIN = 'http://127.0.0.1:4871';
const page = (h: ReturnType<typeof testApp>) => ({ origin: ORIGIN, 'x-agentic-os-approval': h.ctx.orchestration.approvalToken });
const configFile = (h: ReturnType<typeof testApp>) => path.join(h.config.dataDir, 'config.json');
const configOf = (h: ReturnType<typeof testApp>) => JSON.parse(fs.readFileSync(configFile(h), 'utf8'));
const backups = (h: ReturnType<typeof testApp>) => fs.readdirSync(h.config.dataDir).filter((f) => f.endsWith('.bak'));

const OWNER_FILES = { '00 - Start Here/Home.md': '# Home', '00 - Start Here/Current Context.md': '# Now', '01 - Personal/Working Style.md': '# Style', '03 - Projects/Alpha.md': '# Alpha', '04 - Decisions/Global Decisions.md': '# G', '05 - Timeline/2026-11.md': '# Nov', '.obsidian/app.json': '{}' };
const OTHER_FILES = { 'Home.md': '# Home', 'Work/Website.md': '# Website', 'Work/Website/plan.md': '# Plan', 'Journal/2026-11-10.md': '# Today', 'Decision Log/Website Decisions.md': '# D', 'Me/About.md': '# Me', 'Recipes/Soup.md': '# Soup' };
const READING = { projects: 'Work', decisions: 'Decision Log', timeline: 'Journal', essentials: ['Home.md'] };
const AREAS = { essentials: [{ path: 'Home.md', part: 'shared' }, { path: 'Me', part: 'personal' }], projects: [{ folder: 'Work' }, { folder: 'Decision Log', suffix: ' Decisions' }] };

let envVault: string | undefined;
beforeAll(() => { envVault = process.env.AGENTIC_OS_VAULT; delete process.env.AGENTIC_OS_VAULT; });
afterAll(() => { if (envVault !== undefined) process.env.AGENTIC_OS_VAULT = envVault; });
beforeEach(() => { vi.mocked(createStarterVault).mockClear(); });

describe('what GET says', () => {
  it('with no vault: none in use, nothing to edit a layout for, and the defaults in force; changes apply from the next start', async () => {
    const h = testApp();
    const r = await call(h.app, 'GET', '/api/vault/setup');
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ vault: { path: null, available: false }, target: { path: null, exists: false, folders: [], warnings: [] }, inForce: { reading: DEFAULT_READING, areas: DEFAULT_AREAS, problems: { reading: [], areas: [] } }, starter: { reading: STARTER_LAYOUT, areas: starterAreas() } });
    expect(r.json.guess).toBeUndefined();
    expect(r.json.next).toBeUndefined();
    expect(r.json.applies).toMatch(/next start/);
  });

  it('with a vault laid out the default way: its top-level folders (never hidden ones), no warnings, and a guess that matches', async () => {
    const h = testApp({ vault: true, vaultFiles: OWNER_FILES });
    const r = (await call(h.app, 'GET', '/api/vault/setup')).json;
    expect(r.vault).toMatchObject({ path: h.config.vaultPath, available: true });
    expect(r.target).toMatchObject({ path: h.config.vaultPath, exists: true, folders: ['00 - Start Here', '01 - Personal', '03 - Projects', '04 - Decisions', '05 - Timeline'], notes: [], truncated: false });
    expect(r.target.warnings).toEqual(['What every agent may read, “02 - AI and Agents” is not in this vault yet; it reads as missing until it is there.']);
    expect(r.guess.layouts.reading).toEqual({ ...DEFAULT_READING, essentials: ['00 - Start Here/Home.md', '00 - Start Here/Current Context.md'] });
  });

  it('with a vault of other names: what the default layout names that it lacks, and a guess from its own names', async () => {
    const h = testApp({ vault: true, vaultFiles: OTHER_FILES });
    const r = (await call(h.app, 'GET', '/api/vault/setup')).json;
    expect(r.target.folders).toEqual(['Decision Log', 'Journal', 'Me', 'Recipes', 'Work']);
    expect(r.target.notes).toEqual(['Home.md']);
    expect(r.target.warnings).toContain('The projects folder “03 - Projects” is not in this vault yet; it reads as missing until it is there.');
    expect(r.guess.layouts.reading).toEqual({ projects: null, decisions: 'Decision Log', timeline: 'Journal', essentials: ['Home.md'] });
    expect(r.guess.layouts.areas.essentials).toEqual([{ path: 'Me', part: 'personal' }, { path: 'Home.md', part: 'shared' }]);
    // offered only: nothing was written
    expect(fs.existsSync(configFile(h))).toBe(false);
  });
});

describe('the refusals, which write nothing', () => {
  const save = (h: ReturnType<typeof testApp>, body: unknown, headers?: Record<string, string>) => call(h.app, 'POST', '/api/vault/setup', body, headers ?? page(h));
  const untouched = (h: ReturnType<typeof testApp>, before: string | null) => {
    if (before === null) expect(fs.existsSync(configFile(h))).toBe(false);
    else expect(fs.readFileSync(configFile(h), 'utf8')).toBe(before);
    expect(backups(h)).toEqual([]);
  };

  it('without the owner’s proof: no page key, no approval token, a stale token or another origin', async () => {
    const h = testApp({ vault: true, vaultFiles: OTHER_FILES });
    const body = { reading: READING };
    expect((await save(h, body, { ...page(h), ...NO_PAGE_KEY })).status).toBe(403);
    expect((await save(h, body, {})).status).toBe(403);
    const stale = await save(h, body, { origin: ORIGIN, 'x-agentic-os-approval': 'stale' });
    expect(stale).toMatchObject({ status: 403, json: { error: expect.stringMatching(/current Lattice Aspect page/) } });
    expect((await save(h, body, { origin: 'http://evil.example', 'x-agentic-os-approval': h.ctx.orchestration.approvalToken })).status).toBe(403);
    untouched(h, null);
  });

  it('a folder outside the vault: a full path elsewhere, "..", or a link that leads out; each in words', async () => {
    const h = testApp({ vault: true, vaultFiles: OTHER_FILES });
    fs.writeFileSync(configFile(h), JSON.stringify({ configVersion: 1, ownerName: 'Pat' }));
    const before = fs.readFileSync(configFile(h), 'utf8');
    const elsewhere = tmpDir('aos-vs-elsewhere-');
    const full = await save(h, { reading: { ...READING, projects: elsewhere } });
    expect(full).toMatchObject({ status: 400, json: { error: expect.stringMatching(/The projects folder “.*” is outside the vault\. Name a folder inside it.*Nothing was saved\./) } });
    const up = await save(h, { areas: { ...AREAS, projects: [{ folder: '../Other' }] } });
    expect(up.json.error).toMatch(/The project notes folder “\.\.\/Other” leads outside the vault \(“\.\.”\)/);
    // a junction inside the vault whose target is outside it
    fs.symlinkSync(elsewhere, path.join(h.config.vaultPath!, 'Linked'), 'junction');
    const linked = await save(h, { reading: { ...READING, timeline: 'Linked' } });
    expect(linked.json.error).toMatch(/The timeline folder “Linked” leads outside the vault, through a link or junction\./);
    untouched(h, before);
  });

  it('a file named as a folder, a folder named as a note, and a vault path that is a file', async () => {
    const h = testApp({ vault: true, vaultFiles: OTHER_FILES });
    expect((await save(h, { reading: { ...READING, projects: 'Home.md' } })).json.error).toMatch(/The projects folder “Home\.md” is a file in the vault, not a folder\./);
    expect((await save(h, { reading: { ...READING, essentials: ['Journal'] } })).json.error).toMatch(/The essential note “Journal” is a folder, not a note\./);
    const file = path.join(tmpDir('aos-vs-file-'), 'notes.md');
    fs.writeFileSync(file, 'x');
    expect((await save(h, { vault: { kind: 'existing', folder: file } })).json.error).toMatch(/is a file, not a folder\. Nothing was saved\./);
    untouched(h, null);
  });

  it('a bad layout: a part that is not personal or shared, an ending with a slash, the wrong kind of value, too many notes', async () => {
    const h = testApp({ vault: true, vaultFiles: OTHER_FILES });
    expect((await save(h, { areas: { ...AREAS, essentials: [{ path: 'Me', part: 'secret' }] } })).json.error).toMatch(/“Me” must be personal or shared\./);
    expect((await save(h, { areas: { ...AREAS, projects: [{ folder: 'Work', suffix: '/x' }] } })).json.error).toMatch(/The ending “\/x” must be at most 60 characters, without slashes\./);
    const kind = await save(h, { reading: { ...READING, projects: 5 } });
    expect(kind).toMatchObject({ status: 400, json: { error: expect.stringMatching(/The settings could not be read \(reading\.projects: .*\)\. Nothing was saved\./) } });
    expect((await save(h, { reading: { ...READING, essentials: Array.from({ length: 41 }, (_, i) => `n${i}.md`) } })).json.error).toMatch(/41 essential notes were named; at most 40/);
    expect((await save(h, {})).json.error).toMatch(/Nothing to save/);
    expect((await save(h, { vault: { kind: 'starter', folder: tmpDir('aos-vs-st-') }, reading: READING })).json.error).toMatch(/A starter vault is saved with its own layout/);
    untouched(h, null);
    expect(createStarterVault).not.toHaveBeenCalled();
  });
});

describe('a saved layout', () => {
  it('round-trips through data/config.json and is what the vault service and the areas read on the next start', async () => {
    const h = testApp({ vault: true, vaultFiles: OTHER_FILES });
    fs.writeFileSync(configFile(h), JSON.stringify({ configVersion: 1, ownerName: 'Pat' }));
    // a full path inside the vault is taken from the vault's top
    const r = await call(h.app, 'POST', '/api/vault/setup', { reading: { ...READING, timeline: path.join(h.config.vaultPath!, 'Journal') }, areas: AREAS }, page(h));
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json).toMatchObject({ saved: ['reading', 'areas'], warnings: [], message: expect.stringMatching(/next start/) });
    expect(fs.existsSync(r.json.backup)).toBe(true);
    expect(JSON.parse(fs.readFileSync(r.json.backup, 'utf8'))).toEqual({ configVersion: 1, ownerName: 'Pat' });
    expect(configOf(h)).toEqual({ configVersion: 1, ownerName: 'Pat', vault: { layout: READING }, vaultLayout: AREAS });
    // this start still reads the old layout; the answer shows what the next start reads
    expect(h.ctx.vault.layout).toEqual(DEFAULT_READING);
    expect(r.json.status.next).toMatchObject({ reading: READING, areas: AREAS, problems: { reading: [], areas: [] } });
    expect(r.json.status.target.warnings).toEqual([]);
    expect(h.ctx.store.readEvents().at(-1)).toMatchObject({ type: 'vault.layout', summary: expect.stringMatching(/^Vault layout saved for the next start: projects “Work”/) });

    // the next start: a second app on the same data folder
    const next = testApp({ dataDir: h.config.dataDir, vaultPath: h.config.vaultPath });
    expect(next.ctx.vault.layout).toEqual(READING);
    expect(next.ctx.trust.layout).toEqual(AREAS);
    expect(next.config.configFile?.problems).toEqual([]);
    expect(next.ctx.vault.layoutFolder(VAULT_WHO.app('test'), 'projects')).toMatchObject({ status: 'ok', folder: 'Work' });
    expect(next.ctx.trust.area('Work/Website/plan.md')).toEqual({ kind: 'project', key: 'website' });
    expect(next.ctx.trust.area('Decision Log/Website Decisions.md')).toEqual({ kind: 'project', key: 'website' });
    expect(next.ctx.trust.area('Me/About.md')).toEqual({ kind: 'essentials', part: 'personal' });
    expect(next.ctx.trust.area('Recipes/Soup.md')).toEqual({ kind: 'other' });
    expect(classifyVaultPath('Home.md', next.ctx.trust.layout)).toEqual({ kind: 'essentials', part: 'shared' });
    const after = (await call(next.app, 'GET', '/api/vault/setup')).json;
    expect(after.next).toBeUndefined();
    expect(after.inForce).toMatchObject({ reading: READING, areas: AREAS });
  });

  it('saves a folder the vault does not have yet with a warning: it reads as missing until it is there; nothing is made', async () => {
    const h = testApp({ vault: true, vaultFiles: OTHER_FILES });
    const r = await call(h.app, 'POST', '/api/vault/setup', { reading: { ...READING, decisions: 'Decisions' } }, page(h));
    expect(r.status).toBe(200);
    expect(r.json.warnings).toEqual(['The decisions folder “Decisions” is not in this vault yet; it reads as missing until it is there.']);
    expect(fs.existsSync(path.join(h.config.vaultPath!, 'Decisions'))).toBe(false);
    expect(configOf(h).vault.layout.decisions).toBe('Decisions');
  });
});

describe('the vault folder', () => {
  it('saves an existing folder with its layout in one change, checked against that folder, through the first-run setup’s code', async () => {
    const h = testApp({ vault: true, vaultFiles: OWNER_FILES });
    const other = tmpDir('aos-vs-other-');
    for (const [rel, text] of Object.entries(OTHER_FILES)) { fs.mkdirSync(path.dirname(path.join(other, rel)), { recursive: true }); fs.writeFileSync(path.join(other, rel), text); }
    const listing = fs.readdirSync(other).sort();
    // checked against the new folder, not the one in use: "03 - Projects" is in the old vault only
    const wrong = await call(h.app, 'POST', '/api/vault/setup', { vault: { kind: 'existing', folder: other }, reading: { ...READING, projects: '00 - Start Here' } }, page(h));
    expect(wrong.status).toBe(200);
    expect(wrong.json.warnings).toEqual(['The projects folder “00 - Start Here” is not in this vault yet; it reads as missing until it is there.']);
    const r = await call(h.app, 'POST', '/api/vault/setup', { vault: { kind: 'existing', folder: other }, reading: READING, areas: AREAS }, page(h));
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json).toMatchObject({ saved: ['vault', 'reading', 'areas'], vault: { path: path.resolve(other), kind: 'existing', message: expect.stringMatching(/next start/) } });
    expect(configOf(h)).toMatchObject({ vaultPath: path.resolve(other), vault: { layout: READING }, vaultLayout: AREAS });
    expect(fs.readdirSync(other).sort()).toEqual(listing);
    expect(h.ctx.store.readEvents().some((e) => e.type === 'setup.vault' && e.summary === `Notes folder saved as the vault: ${path.resolve(other)}`)).toBe(true);
    // the next start reads the folder from the file; the page sees it saved, with its own folders to lay out
    expect(loadConfig({ dataDir: h.config.dataDir }).vaultPath).toBe(path.resolve(other));
    expect(r.json.status.vault).toMatchObject({ path: h.config.vaultPath, saved: path.resolve(other), savedExists: true });
    expect(r.json.status.target).toMatchObject({ path: path.resolve(other), folders: ['Decision Log', 'Journal', 'Me', 'Recipes', 'Work'] });
  });

  it('makes a starter vault through the first-run setup’s code, saved with both layouts that read it', async () => {
    const h = testApp({ vault: true, vaultFiles: OWNER_FILES });
    const folder = path.join(tmpDir('aos-vs-starter-'), 'My vault');
    const r = await call(h.app, 'POST', '/api/vault/setup', { vault: { kind: 'starter', folder } }, page(h));
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(createStarterVault).toHaveBeenCalledTimes(1);
    expect(vi.mocked(createStarterVault).mock.calls[0]![0]).toBe(path.resolve(folder));
    expect(vi.mocked(createStarterVault).mock.calls[0]![1]).toMatchObject({ who: VAULT_WHO.app('vault-settings') });
    expect(r.json).toMatchObject({ saved: ['vault'], vault: { path: path.resolve(folder), kind: 'starter', created: STARTER_NOTES.map((n) => n.path) }, message: expect.stringMatching(/its starter layout/) });
    expect(configOf(h)).toMatchObject({ vaultPath: path.resolve(folder), vault: { layout: STARTER_LAYOUT }, vaultLayout: starterAreas() });
    // the next start reads the starter vault with its own layouts: its start-here note is an essential
    const next = testApp({ dataDir: h.config.dataDir, vaultPath: path.resolve(folder) });
    expect(next.ctx.vault.layout).toEqual(STARTER_LAYOUT);
    expect(next.ctx.trust.area('Start Here.md')).toEqual({ kind: 'essentials', part: 'shared' });
    expect(next.ctx.trust.area('Projects/My site.md')).toEqual({ kind: 'project', key: 'my site' });
    expect((await call(next.app, 'GET', '/api/vault/setup')).json.target.warnings).toEqual([]);
  });

  it('the first-run setup and Vault settings refuse a full folder alike, through the one function', async () => {
    const h = testApp();
    const folder = tmpDir('aos-vs-full-');
    fs.writeFileSync(path.join(folder, 'mine.md'), 'keep me');
    const a = await call(h.app, 'POST', '/api/setup/vault', { kind: 'starter', folder }, page(h));
    const b = await call(h.app, 'POST', '/api/vault/setup', { vault: { kind: 'starter', folder } }, page(h));
    expect(a.status).toBe(409);
    expect(b).toEqual(a);
    expect(createStarterVault).toHaveBeenCalledTimes(2);
    expect(vi.mocked(createStarterVault).mock.calls.map((c) => c[1].who)).toEqual([VAULT_WHO.app('first-run-setup'), VAULT_WHO.app('vault-settings')]);
    expect(fs.readdirSync(folder)).toEqual(['mine.md']);
    expect(fs.existsSync(configFile(h))).toBe(false);
  });
});
