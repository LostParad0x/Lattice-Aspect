import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { VaultService, MAX_NOTE_BYTES } from '../vault.js';
import { DEFAULT_VAULT_LAYOUT, resolveVaultLayout, type VaultLayout } from '../vault/layout.js';
import { createStarterVault, STARTER_LAYOUT } from '../vault/starter.js';
import { VAULT_WHO, type VaultOp, type VaultWho } from '../vault/types.js';
import { discoverVaultProjects, ensureVaultProjects } from '../projects/discover.js';
import { createContext } from '../app.js';
import { loadConfig } from '../config.js';
import { sha256Buffer } from '../lib/hash.js';
import { call, createApp, testApp, testConfig, tmpDir } from './helpers.js';

/**
 * Upgrade plan 2.1 (2026-11-10): one vault service every caller uses. Search, read and list work on any vault; the
 * shaped reads (a project's context, the decisions, the timeline, the essentials) follow a configurable layout whose
 * default is today's folder names, and say "not configured" or "missing" rather than coming back empty. Every read and
 * write takes `who`, passed to the trust model's attachment point. All on temporary vaults.
 */

const WHO = VAULT_WHO.app('test');
const hash = (s: string | Buffer) => sha256Buffer(Buffer.isBuffer(s) ? s : Buffer.from(s, 'utf8'));
afterEach(() => vi.restoreAllMocks());

function vaultOf(files: Record<string, string | Buffer>): string {
  const vault = path.join(tmpDir('aos-vs-'), 'vault');
  fs.mkdirSync(vault, { recursive: true });
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(vault, rel)), { recursive: true });
    fs.writeFileSync(path.join(vault, rel), body);
  }
  return vault;
}

const TODAY: Record<string, string> = {
  '00 - Start Here/Home.md': '# Home\nStart with the current context.\n',
  '00 - Start Here/Current Context.md': '---\nupdated: 2026-11-10\n---\n# Current context\nShipping the vault service.\n',
  '03 - Projects/Alpha.md': '---\ntype: project\nstatus: active\n---\n# Alpha\nThe first project.\n',
  '03 - Projects/Alpha/Design.md': '# Alpha design\nDeep context for Alpha.\n',
  '03 - Projects/Beta.md': '# Beta\nAnother project.\n',
  '04 - Decisions/Global Decisions.md': '# Global decisions\n- Use plain markdown.\n',
  '04 - Decisions/Alpha Decisions.md': '# Alpha decisions\n- Ship it.\n',
  '04 - Decisions/Alphabet soup.md': '# Not Alpha\n',
  '04 - Decisions/Alpha/2026-11 storage.md': '# Storage\n',
  '04 - Decisions/Misc.md': '---\nproject: Alpha\n---\n# Misc\nSays it belongs to Alpha.\n',
  '05 - Timeline/2026-10.md': '- Oct: started\n',
  '05 - Timeline/2026-11.md': '- Nov: the vault service\n',
  '.obsidian/app.json': '{}',
};

describe('search, read and list', () => {
  it('search gives path, title, line and a short snippet, with where and when', () => {
    const v = new VaultService(vaultOf(TODAY));
    const r = v.search(WHO, 'vault service');
    expect(r.results).toEqual(expect.arrayContaining([
      { path: '00 - Start Here/Current Context.md', title: 'Current Context', snippet: 'Shipping the vault service.', line: 5 },
      { path: '05 - Timeline/2026-11.md', title: '2026-11', snippet: '- Nov: the vault service', line: 1 },
    ]));
    expect(r).toMatchObject({ truncated: false, source: { vault: v.root, paths: expect.arrayContaining(['05 - Timeline/2026-11.md']) }, readAt: expect.any(String) });
    expect(v.search(WHO, 'alpha', { limit: 2 })).toMatchObject({ truncated: true, results: [expect.anything(), expect.anything()] });
    expect(v.search(WHO, '   ').results).toEqual([]);
  });

  it('a note comes with its frontmatter parsed, the hash of its bytes, its modified time, source and read time', () => {
    const root = vaultOf(TODAY);
    const v = new VaultService(root);
    const n = v.readNote(WHO, '03 - Projects/Alpha.md');
    expect(n).toMatchObject({ path: '03 - Projects/Alpha.md', title: 'Alpha', folder: '03 - Projects', type: 'project', status: 'active', frontmatter: { type: 'project', status: 'active' }, body: '# Alpha\nThe first project.\n', hash: hash(TODAY['03 - Projects/Alpha.md']!), source: { vault: root, paths: ['03 - Projects/Alpha.md'] } });
    expect(n.mtime).toBe(fs.statSync(path.join(root, '03 - Projects/Alpha.md')).mtime.toISOString());
    expect(Date.parse(n.readAt)).not.toBeNaN();
    expect(() => v.readNote(WHO, 'nope.md')).toThrow(/not found/);
    expect(() => v.readNote(WHO, '../outside.md')).toThrow();
  });

  it('lists one folder: notes, sub-folders and other files, without dot-folders', () => {
    const v = new VaultService(vaultOf({ ...TODAY, 'pic.png': 'x' }));
    const top = v.list(WHO);
    expect(top.entries.map((e) => `${e.kind}:${e.name}`)).toEqual(['folder:00 - Start Here', 'folder:03 - Projects', 'folder:04 - Decisions', 'folder:05 - Timeline', 'file:pic.png']);
    expect(v.list(WHO, '03 - Projects').entries.map((e) => `${e.kind}:${e.path}`)).toEqual(['folder:03 - Projects/Alpha', 'note:03 - Projects/Alpha.md', 'note:03 - Projects/Beta.md']);
    expect(() => v.list(WHO, 'Nope')).toThrow(/No folder/);
  });

  it('notes with odd frontmatter still read, list and search', () => {
    const odd: Record<string, string | Buffer> = {
      'bad-yaml.md': '---\ntitle: [unclosed\n---\n# Bad YAML\nbody one\n',
      'a-list.md': '---\n- one\n- two\n---\n# A list\nbody two\n',
      'bare.md': '---\njust words\n---\n# Bare\nbody three\n',
      'unclosed.md': '---\ntype: project\n# Never closed\nbody four\n',
      'bom.md': Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('---\ntype: guide\n---\n# BOM\nbody five\n')]),
      'dated.md': '---\nupdated: 2026-11-10\ntags: [a, b]\n---\n# Dated\n',
    };
    const v = new VaultService(vaultOf(odd));
    for (const rel of Object.keys(odd)) {
      const n = v.readNote(WHO, rel);
      expect(n.frontmatter, rel).toEqual(expect.any(Object));
      expect(Array.isArray(n.frontmatter), rel).toBe(false);
    }
    expect(v.readNote(WHO, 'bad-yaml.md')).toMatchObject({ frontmatter: {}, raw: odd['bad-yaml.md'] });
    expect(v.readNote(WHO, 'a-list.md').frontmatter).toEqual({});
    expect(v.readNote(WHO, 'bom.md').frontmatter).toEqual({ type: 'guide' });
    const listed = Object.fromEntries(v.listNotes(WHO).map((n) => [n.path, n]));
    expect(listed['bom.md']).toMatchObject({ type: 'guide' });
    expect(listed['dated.md']!.updated).toBeDefined();
    expect(listed['bad-yaml.md']!.type).toBeUndefined();
    expect(v.search(WHO, 'body four').results).toEqual([{ path: 'unclosed.md', title: 'unclosed', snippet: 'body four', line: 4 }]);
  });

  it('a very large note is never read whole: refused, or read up to the bound and marked truncated', () => {
    const big = Buffer.alloc(MAX_NOTE_BYTES + 1024 * 1024, 'é'); // two bytes a character; the bound falls mid-character
    const root = vaultOf({ 'big.md': big, 'small.md': '# Small\nneedle\n' });
    const v = new VaultService(root);
    expect(() => v.readNote(WHO, 'big.md')).toThrow(/too large/);
    const part = v.readNote(WHO, 'big.md', { partial: true, maxBytes: 1001 });
    expect(part).toMatchObject({ truncated: true, hash: sha256Buffer(fs.readFileSync(path.join(root, 'big.md'))) });
    expect(Buffer.byteLength(part.raw)).toBeLessThanOrEqual(1001);
    expect(part.raw.endsWith('\uFFFD')).toBe(false);
    expect(v.search(WHO, 'needle').results.map((r) => r.path)).toEqual(['small.md']);
    expect(v.listNotes(WHO).find((n) => n.path === 'big.md')!.size).toBe(big.length);
  });

  it('caches reads by path and modified time: an unchanged note is not read again, a changed one is', () => {
    const root = vaultOf({ 'A.md': '# A\none\n' });
    const v = new VaultService(root, { historyDir: path.join(path.dirname(root), 'history') });
    const spy = vi.spyOn(fs, 'readFileSync');
    const reads = () => spy.mock.calls.filter(([p]) => String(p).endsWith('A.md')).length;
    v.readNote(WHO, 'A.md');
    v.readNote(WHO, 'A.md');
    v.search(WHO, 'one');
    expect(reads()).toBe(1);
    fs.writeFileSync(path.join(root, 'A.md'), '# A\ntwo, longer\n');
    expect(v.readNote(WHO, 'A.md').raw).toBe('# A\ntwo, longer\n');
    expect(reads()).toBe(2);
    // a write through the service is seen at once
    expect(v.write(WHO, { path: 'A.md', content: '# A\nthree\n', baseHash: hash('# A\ntwo, longer\n'), why: 'cache' }).ok).toBe(true);
    expect(v.readNote(WHO, 'A.md').raw).toBe('# A\nthree\n');
  });
});

describe('shaped reads follow the layout', () => {
  it('the default is today\'s folder names, declared once', () => {
    expect(DEFAULT_VAULT_LAYOUT).toEqual({ projects: '03 - Projects', decisions: '04 - Decisions', timeline: '05 - Timeline', essentials: ['00 - Start Here/Home.md', '00 - Start Here/Current Context.md', '01 - Personal/Working Style.md'] });
    expect(new VaultService(null).layout).toEqual(DEFAULT_VAULT_LAYOUT);
  });

  it('a project\'s context: its note, its sub-folder and its decisions (by name, sub-folder or frontmatter)', () => {
    const v = new VaultService(vaultOf(TODAY));
    const ctx = v.projectContext(WHO, 'alpha');
    expect(ctx.status).toBe('ok');
    if (ctx.status !== 'ok') return;
    expect(ctx.data.note).toMatchObject({ path: '03 - Projects/Alpha.md', body: '# Alpha\nThe first project.\n' });
    expect(ctx.data.deep.map((n) => n.path)).toEqual(['03 - Projects/Alpha/Design.md']);
    expect(ctx.data.decisions.map((n) => n.path).sort()).toEqual(['04 - Decisions/Alpha Decisions.md', '04 - Decisions/Alpha/2026-11 storage.md', '04 - Decisions/Misc.md']);
    expect(ctx).toMatchObject({ folder: '03 - Projects', source: { folder: '03 - Projects', paths: expect.arrayContaining(['03 - Projects/Alpha.md', '04 - Decisions/Misc.md']) }, readAt: expect.any(String) });
    expect(v.projectContext(WHO, '03 - Projects/Beta.md')).toMatchObject({ status: 'ok', data: { project: 'Beta', decisions: [] } });
    expect(v.projectContext(WHO, 'Design')).toMatchObject({ status: 'not-found', message: expect.stringMatching(/No project note "Design"/) });
  });

  it('the decisions, the timeline newest first with the newest read, and the essentials with a missing one said', () => {
    const v = new VaultService(vaultOf(TODAY));
    const d = v.decisions(WHO);
    expect(d).toMatchObject({ status: 'ok', folder: '04 - Decisions' });
    expect(d.status === 'ok' && d.data.length).toBe(5);
    const t = v.timeline(WHO);
    expect(t.status === 'ok' && t.data.notes.map((n) => n.title)).toEqual(['2026-11', '2026-10']);
    expect(t.status === 'ok' && t.data.latest?.raw).toBe('- Nov: the vault service\n');
    const e = v.essentials(WHO);
    expect(e.status === 'ok' && e.data.map((x) => [x.path, !!x.note, !!x.missing])).toEqual([['00 - Start Here/Home.md', true, false], ['00 - Start Here/Current Context.md', true, false], ['01 - Personal/Working Style.md', false, true]]);
  });

  it('a vault with a different layout works once the layout names its folders, and says "missing" until then', () => {
    const files = { 'README.md': '# Read me\n', 'Work/Gamma.md': '# Gamma\nA client job.\n', 'Choices/Gamma decisions.md': '# Gamma decisions\n', 'Log/2026-11-09.md': '- log\n' };
    const root = vaultOf(files);
    const plain = new VaultService(root);
    for (const r of [plain.projectContext(WHO, 'Gamma'), plain.decisions(WHO), plain.timeline(WHO)]) expect(r).toMatchObject({ status: 'missing', message: expect.stringMatching(/is not in this vault/) });
    expect(plain.essentials(WHO)).toMatchObject({ status: 'missing' });
    expect(plain.search(WHO, 'client job').results).toHaveLength(1);
    const layout: VaultLayout = { projects: 'Work', decisions: 'Choices', timeline: 'Log', essentials: ['README.md'] };
    const v = new VaultService(root, { layout });
    expect(v.projectContext(WHO, 'Gamma')).toMatchObject({ status: 'ok', data: { note: { path: 'Work/Gamma.md' }, decisions: [{ path: 'Choices/Gamma decisions.md' }] } });
    expect(v.timeline(WHO)).toMatchObject({ status: 'ok', data: { notes: [{ path: 'Log/2026-11-09.md' }] } });
    expect(v.essentials(WHO)).toMatchObject({ status: 'ok', data: [{ path: 'README.md' }] });
  });

  it('a flat vault: search, read and list work; shaped reads say "not configured" when the layout names nothing', () => {
    const root = vaultOf({ 'one.md': '# One\nflat\n', 'two.md': '# Two\nflat too\n' });
    const v = new VaultService(root, { layout: { projects: null, decisions: null, timeline: null, essentials: [] } });
    expect(v.search(WHO, 'flat').results.map((r) => r.path)).toEqual(['one.md', 'two.md']);
    expect(v.readNote(WHO, 'two.md').body).toBe('# Two\nflat too\n');
    expect(v.list(WHO).entries.map((e) => e.name)).toEqual(['one.md', 'two.md']);
    for (const r of [v.projectContext(WHO, 'one'), v.decisions(WHO), v.timeline(WHO), v.essentials(WHO)]) expect(r).toMatchObject({ status: 'not-configured', message: expect.stringMatching(/layout names no/) });
    expect(new VaultService(null).decisions(WHO)).toMatchObject({ status: 'unavailable' });
  });

  it('the layout comes from data/config.json, defaults kept, bad paths said once', () => {
    expect(resolveVaultLayout(undefined)).toEqual({ layout: DEFAULT_VAULT_LAYOUT, problems: [] });
    expect(resolveVaultLayout({ projects: 'Work\\', timeline: null, essentials: ['README.md', '../x.md', 7] })).toEqual({
      layout: { projects: 'Work', decisions: '04 - Decisions', timeline: null, essentials: ['README.md'] },
      problems: ['"vault.layout.essentials.1" must be a note inside the vault, such as "Start Here.md"; it was left out.', '"vault.layout.essentials.2" must be a note inside the vault, such as "Start Here.md"; it was left out.'],
    });
    expect(resolveVaultLayout({ decisions: 'C:\\elsewhere' }).problems).toEqual(['"vault.layout.decisions" must be a folder inside the vault, such as "Projects"; it reads as not configured.']);
    const { config, root } = testConfig({ vault: true, vaultFiles: { 'Work/Delta.md': '# Delta\n' } });
    fs.writeFileSync(path.join(config.dataDir, 'config.json'), JSON.stringify({ configVersion: 1, vault: { layout: { projects: 'Work' }, history: { maxVersions: 7 } } }));
    const again = loadConfig({ repoRoot: root, dataDir: config.dataDir, vaultPath: config.vaultPath });
    expect(again.vault).toMatchObject({ layout: { projects: 'Work', decisions: '04 - Decisions' }, history: { maxVersions: 7 } });
    expect(again.configFile?.problems).toEqual([]);
  });
});

describe('who is passed to the trust model\'s attachment point', () => {
  it('every read and write calls the check with who, the operation and the target; a check that throws refuses', () => {
    const seen: Array<[VaultWho, VaultOp, string]> = [];
    const root = vaultOf(TODAY);
    const v = new VaultService(root, { historyDir: path.join(path.dirname(root), 'history'), check: (who, op, target) => { seen.push([who, op, target]); } });
    const who = { kind: 'agent', id: 'nova' };
    v.search(who, 'alpha');
    v.readNote(who, '03 - Projects/Beta.md');
    v.list(who, '03 - Projects');
    v.listNotes(who, '05 - Timeline');
    v.projectContext(who, 'Alpha');
    v.write(who, { path: '03 - Projects/Beta.md', content: 'x', baseHash: hash(TODAY['03 - Projects/Beta.md']!), why: 'check' });
    v.versions(who, '03 - Projects/Beta.md');
    const ops = new Set(seen.map(([, op]) => op));
    expect([...ops].sort()).toEqual(['history', 'list', 'read', 'search', 'write']);
    expect(seen.every(([w]) => w === who)).toBe(true);
    expect(seen).toContainEqual([who, 'write', '03 - Projects/Beta.md']);
    const closed = new VaultService(root, { check: () => { throw Object.assign(new Error('not for you'), { code: 'FORBIDDEN' }); } });
    expect(() => closed.readNote(who, '03 - Projects/Beta.md')).toThrow('not for you');
    expect(() => closed.search(who, 'alpha')).toThrow('not for you');
  });
});

describe('project discovery says plainly when the projects folder is missing', () => {
  it('reports the configured folder as missing, warns once, and adds nothing', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { ctx, app } = testApp({ vault: true, discoverVault: true, vaultFiles: { 'Home.md': '# Home\n' } });
    expect(ctx.projects.vaultDiscovery()).toMatchObject({ status: 'missing', folder: '03 - Projects', added: 0, message: expect.stringMatching(/"03 - Projects" is not in this vault/) });
    expect(warn.mock.calls.filter(([m]) => /03 - Projects/.test(String(m)))).toHaveLength(1);
    ctx.projects.discover(true);
    expect(warn.mock.calls.filter(([m]) => /03 - Projects/.test(String(m)))).toHaveLength(1); // said once, not on every look
    expect(ensureVaultProjects(ctx.store, ctx.vault)).toEqual([]);
    return call(app, 'GET', '/api/health').then((h) => expect(h.json.vault.projects).toMatchObject({ status: 'missing', folder: '03 - Projects' }));
  });

  it('uses the layout\'s projects folder, and says "not configured" when there is none', () => {
    const { config } = testConfig({ vault: true, vaultFiles: { 'Work/Delta.md': '---\ntype: project\n---\n# Delta\nA project in another layout.\n' } });
    config.vault = { ...config.vault!, layout: { ...DEFAULT_VAULT_LAYOUT, projects: 'Work' } };
    const ctx = createContext(config, { seedReal: false, discoverVault: false });
    createApp(ctx);
    expect(ctx.vault.layout.projects).toBe('Work');
    const found = discoverVaultProjects(ctx.store, ctx.vault);
    expect(found).toMatchObject({ status: 'ok', folder: 'Work' });
    expect(found.added.map((p) => [p.name, p.vaultNotePath])).toEqual([['Delta', 'Work/Delta.md']]);
    const none = new VaultService(config.vaultPath, { layout: { ...DEFAULT_VAULT_LAYOUT, projects: null } });
    expect(discoverVaultProjects(ctx.store, none)).toMatchObject({ status: 'not-configured', added: [] });
  });
});

describe('the starter vault', () => {
  it('creates a small neutral skeleton in an empty folder, refuses one that is not empty, and the service reads it', () => {
    const base = tmpDir('aos-starter-');
    const history = path.join(base, 'history');
    const made = createStarterVault(path.join(base, 'My vault'), { historyDir: history });
    expect(made.created.sort()).toEqual(['Decisions/About decisions.md', 'Projects/About projects.md', 'Start Here.md', 'Timeline/About the timeline.md']);
    expect(made.layout).toEqual(STARTER_LAYOUT);
    expect(JSON.stringify(fs.readdirSync(made.root))).not.toMatch(/Robin|03 - Projects|Agentic/);
    expect(() => createStarterVault(made.root, { historyDir: history })).toThrow(/not empty/);
    fs.writeFileSync(path.join(base, 'a-file'), 'x');
    expect(() => createStarterVault(path.join(base, 'a-file'), { historyDir: history })).toThrow(/is a file/);
    const v = new VaultService(made.root, { layout: made.layout, historyDir: history });
    expect(v.essentials(WHO)).toMatchObject({ status: 'ok', data: [{ path: 'Start Here.md', note: { title: 'Start Here' } }] });
    expect(v.decisions(WHO)).toMatchObject({ status: 'ok', data: [{ path: 'Decisions/About decisions.md', type: 'guide' }] });
    expect(v.timeline(WHO)).toMatchObject({ status: 'ok', folder: 'Timeline' });
    expect(v.search(WHO, 'shared memory').results.map((r) => r.path)).toEqual(['Start Here.md']);
    // its creation is in the history store like any other write, and its guide is not taken for a project
    expect(v.versions(WHO, 'Start Here.md')[0]).toMatchObject({ existed: false, why: 'Starter vault' });
    const { ctx } = testApp({});
    expect(discoverVaultProjects(ctx.store, v)).toMatchObject({ status: 'ok', folder: 'Projects', added: [] });
  });
});

describe('existing callers return what they returned before', () => {
  it('the vault routes and the search route keep their shapes', async () => {
    const { app } = testApp({ vault: true, vaultFiles: { '03 - Projects/Alpha.md': '---\nstatus: active\n---\n# Alpha\nneedle here\n' } });
    const notes = await call(app, 'GET', '/api/vault/notes');
    expect(notes.json).toEqual({ available: true, notes: [expect.objectContaining({ path: '03 - Projects/Alpha.md', title: 'Alpha', folder: '03 - Projects', status: 'active' })] });
    const note = await call(app, 'GET', `/api/vault/note?path=${encodeURIComponent('03 - Projects/Alpha.md')}`);
    expect(note.json).toMatchObject({ path: '03 - Projects/Alpha.md', frontmatter: { status: 'active' }, body: '# Alpha\nneedle here\n', sha256: expect.stringMatching(/^[0-9a-f]{64}$/), headings: [{ level: 1, text: 'Alpha', line: 4 }] });
    const found = await call(app, 'GET', '/api/vault/search?q=needle');
    expect(found.json).toEqual([{ path: '03 - Projects/Alpha.md', title: 'Alpha', snippet: 'needle here', line: 5 }]);
    const all = await call(app, 'GET', '/api/search?q=needle');
    expect(all.json.notes).toEqual([{ path: '03 - Projects/Alpha.md', title: 'Alpha', snippet: 'needle here', line: 5 }]);
    const off = testApp({});
    expect((await call(off.app, 'GET', '/api/vault/search?q=x')).json).toEqual([]);
    expect((await call(off.app, 'GET', '/api/vault/notes')).json).toEqual({ available: false, notes: [] });
  });
});
