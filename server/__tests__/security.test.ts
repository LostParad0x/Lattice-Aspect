import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { climbsOut, isInside, realpathLenient, resolveInRoots, resolveUnderRoot, PathScopeError, looksLikeSecretPath, walkFiles } from '../lib/paths.js';
import { VAULT_WHO } from '../vault/types.js';
import { tmpDir, testApp, call } from './helpers.js';
import { loadConfig } from '../config.js';
import { allowedHosts, loopbackOrigins } from '../app.js';

describe('path scoping', () => {
  it('allows paths inside roots and rejects traversal', () => {
    const root = tmpDir();
    fs.writeFileSync(path.join(root, 'ok.txt'), 'x');
    expect(resolveInRoots(path.join(root, 'ok.txt'), [root]).toLowerCase()).toBe(fs.realpathSync.native(path.join(root, 'ok.txt')).toLowerCase());
    expect(() => resolveInRoots(path.join(root, '..', 'escape.txt'), [root])).toThrow(PathScopeError);
    expect(() => resolveUnderRoot(root, '../x.md')).toThrow(PathScopeError);
    expect(() => resolveUnderRoot(root, 'C:\\Windows\\x.md')).toThrow(PathScopeError);
    expect(() => resolveUnderRoot(root, 'a\0b')).toThrow(PathScopeError);
  });

  it('rejects symlink escapes when a link can be created', () => {
    const root = tmpDir();
    const outside = tmpDir();
    fs.writeFileSync(path.join(outside, 'secret.txt'), 's');
    const link = path.join(root, 'link.txt');
    try {
      fs.symlinkSync(path.join(outside, 'secret.txt'), link, 'file');
    } catch {
      return; // symlink creation needs privileges on some Windows setups; nothing to assert
    }
    expect(() => resolveInRoots(link, [root])).toThrow(PathScopeError);
    // symlinked directories are not followed by the walker
    const dlink = path.join(root, 'dir');
    try {
      fs.symlinkSync(outside, dlink, 'junction');
      expect(walkFiles(root).some((f) => f.includes('secret'))).toBe(false);
    } catch {
      // ignore
    }
  });

  it('flags secret-looking paths', () => {
    expect(looksLikeSecretPath('.env')).toBe(true);
    expect(looksLikeSecretPath('config/.env.local')).toBe(true);
    expect(looksLikeSecretPath('keys/server.pem')).toBe(true);
    expect(looksLikeSecretPath('src/index.ts')).toBe(false);
  });

  it('a drive root holds everything on its drive, and nothing on another (S1, 2026-11-20)', () => {
    // before: "C:\" was cut to "C:", which Node reads as the working folder on drive C, so the root held only what is
    // under the working folder: a place elsewhere on the drive (never looked up) read as outside its own root
    const here = path.join(process.cwd(), 'x'), root = path.parse(here).root, elsewhere = path.join(root, 'aos-s1-not-under-the-working-folder', 'x');
    expect(isInside(root, elsewhere)).toBe(true);
    expect(isInside(root, here)).toBe(true);
    expect(isInside(root, root)).toBe(true);
    if (process.platform !== 'win32') return;
    const other = root[0]!.toUpperCase() === 'Q' ? 'R:\\' : 'Q:\\';
    expect(isInside(other, `${other}a\\b`)).toBe(true);
    expect(isInside(other, here)).toBe(false);
    expect(isInside(root, `${other}a`)).toBe(false);
    expect(isInside(root.toLowerCase(), elsewhere.toUpperCase())).toBe(true);
    // a share's root, with or without its separator, compared as spelled and never looked up
    expect(isInside('\\\\host\\share\\', '\\\\host\\share\\dir\\x')).toBe(true);
    expect(isInside('\\\\host\\share', '\\\\host\\share\\dir')).toBe(true);
    expect(isInside('\\\\host\\share\\', '\\\\host\\share')).toBe(true);
    expect(isInside('\\\\host\\share\\', '\\\\host\\other\\x')).toBe(false);
    expect(isInside('\\\\host\\share\\', '\\\\other\\share\\x')).toBe(false);
  });

  it('a child whose name starts with two dots is inside; ".." and what is under it are not (S2, 2026-11-20)', () => {
    const root = tmpDir();
    for (const name of ['..foo', path.join('..foo', 'child'), '..']) expect(isInside(root, path.join(root, name)), name).toBe(name !== '..');
    expect(isInside(root, path.join(root, '..', 'x'))).toBe(false);
    expect(isInside(root, path.join(root, '..', '..foo'))).toBe(false);
    fs.mkdirSync(path.join(root, '..foo'));
    fs.writeFileSync(path.join(root, '..foo', 'note.md'), 'x');
    expect(resolveUnderRoot(root, '..foo/note.md').toLowerCase()).toBe(fs.realpathSync.native(path.join(root, '..foo', 'note.md')).toLowerCase());
    expect(resolveInRoots(path.join(root, '..foo', 'note.md'), [root]).toLowerCase()).toBe(fs.realpathSync.native(path.join(root, '..foo', 'note.md')).toLowerCase());
    expect(() => resolveUnderRoot(root, '../x.md')).toThrow(PathScopeError);
    // the shared test the hand-written checks now use
    expect([climbsOut('..'), climbsOut(`..${path.sep}x`), climbsOut('..foo'), climbsOut(`..foo${path.sep}x`), climbsOut('')]).toEqual([true, true, false, false, false]);
    expect([climbsOut('..\\x', true), climbsOut('../x', true), climbsOut('..\\x', false), climbsOut('../x', false)]).toEqual([true, true, false, true]);
  });

  it('a dangling link or junction is judged by where it points, not by where it sits (S3, 2026-11-20)', () => {
    const root = fs.realpathSync.native(tmpDir()), outside = fs.realpathSync.native(tmpDir());
    // a junction (no privilege needed on Windows; a directory link elsewhere) to a folder that is then removed
    const target = path.join(outside, 'gone'), link = path.join(root, 'link');
    fs.mkdirSync(target);
    fs.symlinkSync(target, link, 'junction');
    fs.rmdirSync(target);
    // existsSync follows the link and calls it missing: realpathLenient used to answer with the link's own place, inside
    expect(fs.existsSync(link)).toBe(false);
    expect(realpathLenient(link).toLowerCase()).toBe(target.toLowerCase());
    expect(realpathLenient(path.join(link, 'new.md')).toLowerCase()).toBe(path.join(target, 'new.md').toLowerCase());
    expect(() => resolveInRoots(path.join(link, 'new.md'), [root])).toThrow(PathScopeError);
    expect(() => resolveUnderRoot(root, 'link/new.md')).toThrow(PathScopeError);
    // a dangling one that points inside the root resolves to its target there
    const inner = path.join(root, 'inner'), back = path.join(root, 'back');
    fs.mkdirSync(inner);
    fs.symlinkSync(inner, back, 'junction');
    fs.rmdirSync(inner);
    expect(resolveUnderRoot(root, 'back/x.md').toLowerCase()).toBe(path.join(inner, 'x.md').toLowerCase());
    // an ordinary missing path is answered as before: its deepest real ancestor, then the rest as written
    expect(realpathLenient(path.join(root, 'a', 'b.md')).toLowerCase()).toBe(path.join(root, 'a', 'b.md').toLowerCase());
    // a link whose target is there resolves as before (and is still refused for leading out of its root)
    fs.mkdirSync(target);
    expect(realpathLenient(path.join(link, 'new.md')).toLowerCase()).toBe(path.join(target, 'new.md').toLowerCase());
    expect(() => resolveInRoots(path.join(link, 'new.md'), [root])).toThrow(PathScopeError);
  });
});

describe('HTTP guards', () => {
  it('rejects mutations from a foreign origin and accepts the app origin', async () => {
    const { app, ctx } = testApp();
    const bad = await call(app, 'POST', '/api/projects', { name: 'x' }, { origin: 'http://evil.example' });
    expect(bad.status).toBe(403);
    const ok = await call(app, 'POST', '/api/projects', { name: 'x' }, { origin: `http://127.0.0.1:${ctx.config.port}` });
    expect(ok.status).toBe(201);
    const cross = await call(app, 'POST', '/api/projects', { name: 'x' }, { 'sec-fetch-site': 'cross-site' });
    expect(cross.status).toBe(403);
  });

  it('validates input and refuses vault paths that leave the vault', async () => {
    const { app } = testApp({ vault: true, vaultFiles: { '03 - Projects/Note.md': '# Note' } });
    const bad = await call(app, 'POST', '/api/projects', { name: '' });
    expect(bad.status).toBe(400);
    expect(bad.json.issues.length).toBeGreaterThan(0);
    const note = (p: string) => call(app, 'GET', `/api/vault/note?path=${encodeURIComponent(p)}`);
    expect((await note('03 - Projects/Note.md')).status).toBe(200);
    for (const p of ['../outside.md', '..\\..\\Windows\\win.ini', 'C:\\Windows\\win.ini']) expect((await note(p)).status).toBe(400);
  });

  it('the owner\'s note route answers a .git or credential-like path as it answers a missing note (S15, 2026-11-20)', async () => {
    const { app, ctx } = testApp({ vault: true, vaultFiles: { '03 - Projects/Note.md': '# Note', '.git/config': '[core]\n', '.git/notes.md': '# inside git', 'keys/server.pem': 'stand-in', 'Ops/.env.md': '# env', 'Ops/secrets.json': '{}' } });
    const note = (p: string) => call(app, 'GET', `/api/vault/note?path=${encodeURIComponent(p)}`);
    const missing = await note('03 - Projects/Gone.md');
    expect(missing.status).toBe(404);
    for (const p of ['.git/config', '.git/notes.md', '.GIT/notes.md', '.git./notes.md', 'sub/../.git/notes.md', '.git\\notes.md', 'keys/server.pem', 'Ops/.env.md', 'Ops/secrets.json']) {
      const r = await note(p);
      expect([p, r.status, r.json]).toEqual([p, 404, { ...missing.json, error: `Note not found: ${p}` }]);
    }
    expect((await note('03 - Projects/Note.md')).status).toBe(200);
    // the vault service itself is unchanged: its other callers (and the agents' tools, through FileService) decide for themselves
    expect(ctx.vault.readNote(VAULT_WHO.request('/api/vault/note', false), '.git/notes.md').raw).toContain('inside git');
  });

  it('admits the dev page (port 4870) only for a service started for it (security review 6.3, M2)', async () => {
    // npm start and the desktop app: nothing of the app's is on 4870, so a page another program serves there is not the app's
    const { app, config } = testApp();
    expect(config.devClient).toBe(false);
    expect((await call(app, 'POST', '/api/projects', { name: 'x' }, { origin: `http://127.0.0.1:${config.clientDevPort}` })).status).toBe(403);
    expect((await call(app, 'GET', '/api/health', undefined, { host: `127.0.0.1:${config.clientDevPort}` })).status).toBe(403);
    expect(allowedHosts(config).some((h) => h.endsWith(`:${config.clientDevPort}`))).toBe(false);
    // npm run dev (server/index.ts --dev-client): the Vite page on 4870 is the app's own
    const dev = { ...config, devClient: true };
    expect(allowedHosts(dev)).toEqual(expect.arrayContaining([`127.0.0.1:${config.clientDevPort}`, `localhost:${config.clientDevPort}`]));
    expect(loopbackOrigins(dev)).toContain(`http://127.0.0.1:${config.clientDevPort}`);
    const prior = process.env.AGENTIC_OS_DEV_CLIENT;
    process.env.AGENTIC_OS_DEV_CLIENT = '1';
    try { expect(loadConfig({ dataDir: tmpDir() }).devClient).toBe(true); } finally { if (prior === undefined) delete process.env.AGENTIC_OS_DEV_CLIENT; else process.env.AGENTIC_OS_DEV_CLIENT = prior; }
  });

  it('rejects foreign Host headers (DNS rebinding) on reads and writes', async () => {
    const { app } = testApp();
    const read = await call(app, 'GET', '/api/workspace', undefined, { host: 'evil.example:4871' });
    expect(read.status).toBe(403);
    const ok = await call(app, 'GET', '/api/health', undefined, { host: 'localhost:4871' });
    expect(ok.status).toBe(200);
  });

  it('unknown or malformed ids are not found, and bundles cannot carry files into the data folder', async () => {
    const { app, ctx } = testApp();
    for (const url of ['/api/projects/nope/page', '/api/projects/..%2F..%2Fworkspace/page', '/api/agents/claude/..%2F..%2Fsecrets', '/api/agents/gemini/abc12345/transcript']) expect((await call(app, 'GET', url)).status).toBe(404);
    expect((await call(app, 'POST', '/api/projects/nope/summary', {})).status).toBe(404);
    const bundle = (await call(app, 'GET', '/api/export')).json;
    const imp = await call(app, 'POST', '/api/import', { ...bundle, checkpoints: [{ id: '../../escaped', taskId: 't' }] }, { origin: `http://127.0.0.1:${ctx.config.port}`, 'x-agentic-os-approval': ctx.orchestration.approvalToken });
    expect(imp.status).toBe(200);
    expect(fs.existsSync(path.join(ctx.config.dataDir, '..', 'escaped.json'))).toBe(false);
    expect(fs.existsSync(path.join(ctx.config.dataDir, 'checkpoints'))).toBe(false);
  });
});

describe('canonical vault writes', () => {
  it('stay disabled even when a config file asks for them', () => {
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ memory: { canonicalWritesEnabled: true } }));
    const config = loadConfig({ dataDir: dir, repoRoot: dir, vaultPath: undefined });
    expect(config.memory.canonicalWritesEnabled).toBe(false);
    expect(config.memory.scratchVaultDir.startsWith(dir)).toBe(true);
  });
});
