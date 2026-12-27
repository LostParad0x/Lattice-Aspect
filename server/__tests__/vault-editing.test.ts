import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { call, testApp } from './helpers.js';

/**
 * Vault editing (2026-10-22, the owner’s daily-driver plan, gap 3): the vault stays read-only except the folders he chooses;
 * notes there are edited and created with the editor's explicit save and version check; the setting and every vault
 * write are accepted only from his own page (the app's Origin and this start's approval token); Obsidian's folders,
 * credentials-like files, other kinds of file and links out of a chosen folder stay refused.
 */
const ORIGIN = 'http://127.0.0.1:4871';
function fixture() {
  const f = testApp({ vault: true, vaultFiles: { 'Home.md': '# Home\n', '03 - Projects/Lattice Aspect.md': '# Lattice Aspect\n', '03 - Projects/sub/Deep.md': 'deep\n', '05 - Timeline/2026-10.md': '- Oct\n', '.obsidian/app.json': '{}', '03 - Projects/data.json': '{}' } });
  const vault = f.config.vaultPath!;
  const page = { origin: ORIGIN, 'x-agentic-os-approval': f.ctx.orchestration.approvalToken };
  const q = (o: Record<string, string>) => new URLSearchParams(o).toString();
  const read = (p: string) => call(f.app, 'GET', `/api/files/read?${q({ root: 'vault', path: p })}`);
  const write = (p: string, text: string, baseVersion: string | null, headers: Record<string, string> = page, extra: Record<string, unknown> = {}) => call(f.app, 'PUT', '/api/files/write', { root: 'vault', path: p, text, encoding: 'utf-8', eol: 'lf', baseVersion, ...extra }, headers);
  const setWritable = (folders: string[], headers: Record<string, string> = page) => call(f.app, 'PUT', '/api/files/vault-writable', { folders }, headers);
  return { ...f, vault, page, read, write, setWritable };
}

describe('vault editing', () => {
  it('is off by default: the vault is read-only and says where to change it', async () => {
    const f = fixture();
    const roots = (await call(f.app, 'GET', '/api/files/roots')).json.roots;
    expect(roots.find((r: any) => r.kind === 'vault')).toMatchObject({ label: 'Vault (read-only)', readOnly: true });
    expect((await f.read('03 - Projects/Lattice Aspect.md')).json).toMatchObject({ readOnly: true, readOnlyReason: expect.stringMatching(/Choose the folders/) });
    const r = await f.write('03 - Projects/Lattice Aspect.md', 'x', (await f.read('03 - Projects/Lattice Aspect.md')).json.version);
    expect(r.status).toBe(403);
    expect(r.json.error ?? r.json.message).toMatch(/read-only/);
    expect((await call(f.app, 'GET', '/api/files/vault-writable')).json).toEqual({ folders: [] });
  });

  it('accepts the setting only from the page, and only real folders inside the vault', async () => {
    const f = fixture();
    expect((await f.setWritable(['03 - Projects'], {})).status).toBe(403); // no Origin is not proof
    expect((await f.setWritable(['03 - Projects'], { origin: ORIGIN })).status).toBe(403); // no token
    expect((await f.setWritable(['03 - Projects'], { origin: 'http://evil.example', 'x-agentic-os-approval': f.page['x-agentic-os-approval'] })).status).toBe(403);
    expect((await f.setWritable([''])).status).toBe(400); // never the whole vault
    expect((await f.setWritable(['.obsidian'])).status).toBe(400);
    expect((await f.setWritable(['Home.md'])).status).toBe(404);
    expect((await f.setWritable(['Nope'])).status).toBe(404);
    expect((await f.setWritable(['../outside'])).status).toBe(400); // out of scope
    expect(f.ctx.store.state.preferences.vaultWritable).toBeUndefined();
    const ok = await f.setWritable(['05 - Timeline', '03 - projects', '03 - Projects']);
    expect(ok.status).toBe(200);
    expect(ok.json.folders).toEqual(['03 - Projects', '05 - Timeline']); // canonical, once each, sorted
    const roots = (await call(f.app, 'GET', '/api/files/roots')).json.roots;
    expect(roots.find((r: any) => r.kind === 'vault')).toMatchObject({ label: 'Vault', readOnly: false, writable: ['03 - Projects', '05 - Timeline'] });
    expect((await f.setWritable([])).json.folders).toEqual([]);
    expect(f.ctx.store.state.preferences.vaultWritable).toBeUndefined();
    expect((await call(f.app, 'GET', '/api/files/roots')).json.roots.find((r: any) => r.kind === 'vault')).toMatchObject({ readOnly: true });
  });

  it('edits and creates notes in a chosen folder with the version check; everything else stays read-only', async () => {
    const f = fixture();
    await f.setWritable(['03 - Projects']);
    const note = await f.read('03 - Projects/Lattice Aspect.md');
    expect(note.json).toMatchObject({ readOnly: false });
    expect((await f.read('03 - Projects/sub/Deep.md')).json.readOnly).toBe(false);
    expect((await f.read('05 - Timeline/2026-10.md')).json).toMatchObject({ readOnly: true, readOnlyReason: expect.stringMatching(/folder is read-only/) });
    expect((await f.read('Home.md')).json.readOnly).toBe(true);
    expect((await f.read('03 - Projects/data.json')).json).toMatchObject({ readOnly: true, readOnlyReason: expect.stringMatching(/Only notes/) });
    // a save from the page with the version it was loaded from
    expect((await f.write('03 - Projects/Lattice Aspect.md', '# Lattice Aspect\nedited\n', note.json.version, {})).status).toBe(403); // not from the page
    const saved = await f.write('03 - Projects/Lattice Aspect.md', '# Lattice Aspect\nedited\n', note.json.version);
    expect(saved.status).toBe(200);
    expect(fs.readFileSync(path.join(f.vault, '03 - Projects', 'Lattice Aspect.md'), 'utf8')).toBe('# Lattice Aspect\nedited\n');
    // changed on disk since it was opened (another agent, Obsidian): nothing written
    fs.writeFileSync(path.join(f.vault, '03 - Projects', 'Lattice Aspect.md'), 'changed elsewhere\n');
    expect((await f.write('03 - Projects/Lattice Aspect.md', 'mine', saved.json.version)).status).toBe(409);
    expect(fs.readFileSync(path.join(f.vault, '03 - Projects', 'Lattice Aspect.md'), 'utf8')).toBe('changed elsewhere\n');
    // new notes, and folders for them, inside the chosen folder only
    expect((await f.write('03 - Projects/New note.md', '# New\n', null)).status).toBe(200);
    expect((await f.write('03 - Projects/Later/Plan.md', 'p', null, f.page, { makeParents: true })).status).toBe(200);
    expect((await call(f.app, 'POST', '/api/files/mkdir', { root: 'vault', path: '03 - Projects/Ideas' }, f.page)).status).toBe(200);
    expect((await call(f.app, 'POST', '/api/files/mkdir', { root: 'vault', path: '03 - Projects/Ideas2' }, {})).status).toBe(403);
    expect((await call(f.app, 'POST', '/api/files/mkdir', { root: 'vault', path: '05 - Timeline/x' }, f.page)).status).toBe(403);
    expect((await f.write('05 - Timeline/2026-10.md', 'x', (await f.read('05 - Timeline/2026-10.md')).json.version)).status).toBe(403);
    expect((await f.write('Root note.md', 'x', null)).status).toBe(403);
    expect((await f.write('03 - Projects/script.js', 'x', null)).status).toBe(403);
    expect((await f.write('03 - Projects/.obsidian/workspace.md', 'x', null, f.page, { makeParents: true })).status).toBe(403);
    expect((await f.write('.obsidian/app.md', 'x', null)).status).toBe(403);
    expect((await f.write('03 - Projects/token.json', 'x', null)).status).toBe(403); // credentials-like: refused before anything else
    expect((await f.write('03 - Projects/notes.env', 'x', null)).status).toBe(403);
    expect(fs.existsSync(path.join(f.vault, '03 - Projects', 'script.js'))).toBe(false);
    expect(fs.existsSync(path.join(f.vault, 'Root note.md'))).toBe(false);
  });

  it('judges the real path: a link inside a chosen folder cannot lead to a read-only folder or out of the vault', async () => {
    const f = fixture();
    await f.setWritable(['03 - Projects']);
    const outside = path.join(f.root, 'outside'); fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, 'x.md'), 'outside\n');
    fs.symlinkSync(path.join(f.vault, '05 - Timeline'), path.join(f.vault, '03 - Projects', 'to-timeline'), 'junction');
    fs.symlinkSync(outside, path.join(f.vault, '03 - Projects', 'to-outside'), 'junction');
    const viaLink = await f.read('03 - Projects/to-timeline/2026-10.md');
    expect(viaLink.json).toMatchObject({ readOnly: true, path: '05 - Timeline/2026-10.md' });
    expect((await f.write('03 - Projects/to-timeline/2026-10.md', 'x', viaLink.json.version)).status).toBe(403);
    expect((await f.write('03 - Projects/to-timeline/new.md', 'x', null)).status).toBe(403);
    expect((await f.write('03 - Projects/to-outside/x.md', 'x', null)).status).toBe(400); // leaves the vault
    expect(fs.readFileSync(path.join(f.vault, '05 - Timeline', '2026-10.md'), 'utf8')).toBe('- Oct\n');
    expect(fs.readFileSync(path.join(outside, 'x.md'), 'utf8')).toBe('outside\n');
    // and a chosen folder that is itself a link out of the vault is refused
    fs.symlinkSync(outside, path.join(f.vault, 'Linked'), 'junction');
    expect((await f.setWritable(['Linked'])).status).toBe(400); // leaves the vault
  });

  it('project roots are unchanged: no approval needed and nothing vault-specific applies', async () => {
    const f = fixture();
    const dir = path.join(f.root, 'proj'); fs.mkdirSync(dir);
    f.ctx.store.state.projects.push({ id: 'p1', name: 'P', rootPath: dir, archived: false } as any);
    const r = await call(f.app, 'PUT', '/api/files/write', { root: 'project:p1', path: 'a.js', text: 'x', encoding: 'utf-8', eol: 'lf', baseVersion: null });
    expect(r.status).toBe(200);
  });
});
