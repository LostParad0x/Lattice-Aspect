import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { VaultService } from '../vault.js';
import { VaultHistory, writeFileAtomic } from '../vault/history.js';
import { SimulatedCrash, TEMP_RE } from '../vault/write.js';
import { VAULT_WHO } from '../vault/types.js';
import { runHistoryCli } from '../vault/history-cli.js';
import { sha256Buffer } from '../lib/hash.js';
import { call, testApp, tmpDir } from './helpers.js';

/**
 * Upgrade plan 2.0 (2026-11-10): backup and a tested restore before anything writes to the vault. Every write keeps the
 * note's previous version in the app's own history store (never in the vault), replaces the note atomically, refuses a
 * note that changed since it was read, and can be undone; the store is bounded. Everything here runs on temporary vaults.
 */

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const OWNER = VAULT_WHO.ownerPage('test');
const hash = (s: string | Buffer) => sha256Buffer(Buffer.isBuffer(s) ? s : Buffer.from(s, 'utf8'));

function vaultWith(files: Record<string, string | Buffer>): { root: string; vault: string; history: string } {
  const root = tmpDir('aos-vh-');
  const vault = path.join(root, 'vault'), history = path.join(root, 'data', 'vault-history');
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(vault, rel)), { recursive: true });
    fs.writeFileSync(path.join(vault, rel), body);
  }
  fs.mkdirSync(vault, { recursive: true });
  return { root, vault, history };
}

/** Every file and folder under a folder, with its bytes. */
function snapshot(dir: string): { files: Map<string, Buffer>; dirs: string[] } {
  const files = new Map<string, Buffer>(), dirs: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const abs = path.join(d, e.name), rel = path.relative(dir, abs).split(path.sep).join('/');
      if (e.isDirectory()) {
        dirs.push(rel);
        walk(abs);
      } else files.set(rel, fs.readFileSync(abs));
    }
  };
  walk(dir);
  return { files, dirs: dirs.sort() };
}

function expectSame(a: ReturnType<typeof snapshot>, b: ReturnType<typeof snapshot>): void {
  expect([...b.files.keys()].sort()).toEqual([...a.files.keys()].sort());
  expect(b.dirs).toEqual(a.dirs);
  for (const [rel, bytes] of a.files) expect(Buffer.compare(b.files.get(rel)!, bytes), rel).toBe(0);
}

describe('the one write keeps the previous version first', () => {
  it('keeps path, content, hash, when, who and why in the app-owned store, outside the vault', () => {
    const v = vaultWith({ 'Notes/A.md': '# A\nfirst\n' });
    const svc = new VaultService(v.vault, { historyDir: v.history });
    const before = Date.now();
    const r = svc.write(OWNER, { path: 'Notes/A.md', content: '# A\nsecond\n', baseHash: hash('# A\nfirst\n'), why: 'testing' });
    expect(r).toMatchObject({ ok: true, path: 'Notes/A.md', hash: hash('# A\nsecond\n'), created: false });
    expect(fs.readFileSync(path.join(v.vault, 'Notes/A.md'), 'utf8')).toBe('# A\nsecond\n');
    const [kept] = svc.versions(OWNER, 'Notes/A.md');
    expect(kept).toMatchObject({ path: 'Notes/A.md', existed: true, hash: hash('# A\nfirst\n'), size: 10, who: { kind: 'owner', via: 'test' }, why: 'testing', op: 'write', replacedBy: hash('# A\nsecond\n') });
    expect(Date.parse(kept!.at)).toBeGreaterThanOrEqual(before - 1);
    expect(svc.history!.content(kept!)!.toString('utf8')).toBe('# A\nfirst\n');
    // the store is the app's, not the vault's: the vault holds only its notes
    expect(svc.history!.dir.startsWith(v.history)).toBe(true);
    expect(snapshot(v.vault).files.size).toBe(1);
  });

  it('records a new note as one that did not exist, and creates its folders only when asked', () => {
    const v = vaultWith({});
    const svc = new VaultService(v.vault, { historyDir: v.history });
    expect(svc.write(OWNER, { path: 'New/Deep/B.md', content: 'b', baseHash: null, why: 'new' })).toMatchObject({ ok: false, kind: 'refused', code: 'NOT_FOUND' });
    expect(svc.write(OWNER, { path: 'New/Deep/B.md', content: 'b', baseHash: null, why: 'new', makeParents: true })).toMatchObject({ ok: true, created: true });
    expect(svc.versions(OWNER, 'New/Deep/B.md')[0]).toMatchObject({ existed: false, hash: null, size: 0, createdDirs: ['New', 'New/Deep'] });
  });

  it('refuses what is not a note in the vault: dot-folders, other kinds of file, paths that leave it', () => {
    const v = vaultWith({ 'A.md': 'a' });
    const svc = new VaultService(v.vault, { historyDir: v.history });
    expect(svc.write(OWNER, { path: '.obsidian/app.md', content: 'x', baseHash: null, why: '' })).toMatchObject({ ok: false, code: 'PATH_OUT_OF_SCOPE' });
    expect(svc.write(OWNER, { path: 'data.json', content: 'x', baseHash: null, why: '' })).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
    expect(svc.write(OWNER, { path: '../outside.md', content: 'x', baseHash: null, why: '' })).toMatchObject({ ok: false, code: 'PATH_OUT_OF_SCOPE' });
    expect(fs.existsSync(path.join(v.root, 'outside.md'))).toBe(false);
  });

  it('writes nothing without a history store to keep versions in', () => {
    const v = vaultWith({ 'A.md': 'a' });
    expect(new VaultService(v.vault).write(OWNER, { path: 'A.md', content: 'b', baseHash: hash('a'), why: '' })).toMatchObject({ ok: false, code: 'UNAVAILABLE', message: expect.stringMatching(/history store/) });
    expect(fs.readFileSync(path.join(v.vault, 'A.md'), 'utf8')).toBe('a');
  });
});

describe('atomic writes and conflicts', () => {
  it('a crash before the rename leaves the old note whole; half a temporary file never reaches the note', () => {
    for (const crashAt of ['before-rename', 'temp-half'] as const) {
      const v = vaultWith({ 'A.md': 'old content\n' });
      const crashing = new VaultService(v.vault, { historyDir: v.history, faults: { crashAt } });
      expect(() => crashing.write(OWNER, { path: 'A.md', content: 'new content, longer than the old\n', baseHash: hash('old content\n'), why: 'crash' })).toThrow(SimulatedCrash);
      expect(fs.readFileSync(path.join(v.vault, 'A.md'), 'utf8')).toBe('old content\n');
      const temps = fs.readdirSync(v.vault).filter((n) => TEMP_RE.test(n));
      expect(temps).toHaveLength(1);
      // recovery: the temporary file goes, the note is the old one, the version kept for a write that never happened goes too
      const svc = new VaultService(v.vault, { historyDir: v.history });
      const report = svc.recover(OWNER);
      expect(report).toMatchObject({ removedTemps: temps, notApplied: ['A.md'], completed: [], suspect: [] });
      expect(fs.readdirSync(v.vault)).toEqual(['A.md']);
      expect(svc.versions(OWNER, 'A.md')).toEqual([]);
      // and the note can be written again (the crashed writer's lock is taken over)
      expect(svc.write(OWNER, { path: 'A.md', content: 'next\n', baseHash: hash('old content\n'), why: 'after' })).toMatchObject({ ok: true });
    }
  });

  it('refuses a note that changed on disk since it was read, one that exists when none was expected, and one that is gone', () => {
    const v = vaultWith({ 'A.md': 'a1' });
    const svc = new VaultService(v.vault, { historyDir: v.history });
    fs.writeFileSync(path.join(v.vault, 'A.md'), 'edited in Obsidian');
    expect(svc.write(OWNER, { path: 'A.md', content: 'mine', baseHash: hash('a1'), why: '' })).toMatchObject({ ok: false, kind: 'conflict', conflict: 'changed', current: { exists: true, hash: hash('edited in Obsidian') } });
    expect(svc.write(OWNER, { path: 'A.md', content: 'mine', baseHash: null, why: '' })).toMatchObject({ ok: false, conflict: 'exists' });
    expect(svc.write(OWNER, { path: 'Gone.md', content: 'mine', baseHash: hash('x'), why: '' })).toMatchObject({ ok: false, conflict: 'missing', current: { exists: false } });
    expect(fs.readFileSync(path.join(v.vault, 'A.md'), 'utf8')).toBe('edited in Obsidian');
    expect(svc.versions(OWNER, 'A.md')).toEqual([]);
  });

  it('two writers from the same version: one wins, the other gets the conflict', () => {
    const v = vaultWith({ 'A.md': 'base' });
    const one = new VaultService(v.vault, { historyDir: v.history }), two = new VaultService(v.vault, { historyDir: v.history });
    const base = hash('base');
    expect(one.write(VAULT_WHO.app('one'), { path: 'A.md', content: 'from one', baseHash: base, why: '' })).toMatchObject({ ok: true });
    expect(two.write(VAULT_WHO.app('two'), { path: 'A.md', content: 'from two', baseHash: base, why: '' })).toMatchObject({ ok: false, conflict: 'changed' });
    expect(fs.readFileSync(path.join(v.vault, 'A.md'), 'utf8')).toBe('from one');
  });

  it('a note another live process is writing is refused as busy', () => {
    const v = vaultWith({ 'A.md': 'a' });
    const svc = new VaultService(v.vault, { historyDir: v.history });
    svc.write(OWNER, { path: 'A.md', content: 'b', baseHash: hash('a'), why: '' });
    const notes = path.join(svc.history!.dir, 'notes');
    const lock = path.join(notes, fs.readdirSync(notes)[0]!, '.lock');
    fs.writeFileSync(lock, JSON.stringify({ pid: process.ppid, at: Date.now() }));
    expect(svc.write(OWNER, { path: 'A.md', content: 'c', baseHash: hash('b'), why: '' })).toMatchObject({ ok: false, conflict: 'busy' });
    // a lock left by a process that is gone is taken over
    fs.writeFileSync(lock, JSON.stringify({ pid: 999_999_99, at: Date.now() }));
    expect(svc.write(OWNER, { path: 'A.md', content: 'c', baseHash: hash('b'), why: '' })).toMatchObject({ ok: true });
  });

  it('two processes writing the same note at once: exactly one wins', async () => {
    const v = vaultWith({ 'A.md': 'base' });
    const worker = path.join(v.root, 'writer.mts');
    fs.writeFileSync(worker, [
      `import fs from 'node:fs';`,
      `import { VaultService } from ${JSON.stringify(pathToFileURL(path.join(REPO, 'server', 'vault.ts')).href)};`,
      `const [vault, history, go, name, base] = process.argv.slice(2);`,
      `const t0 = Date.now(); while (!fs.existsSync(go) && Date.now() - t0 < 30000) await new Promise((r) => setTimeout(r, 5));`,
      `const r = new VaultService(vault, { historyDir: history }).write({ kind: 'app', id: name }, { path: 'A.md', content: 'from ' + name, baseHash: base, why: 'race' });`,
      `process.stdout.write(JSON.stringify(r));`,
    ].join('\n'));
    const go = path.join(v.root, 'go');
    const run = (name: string) => new Promise<{ ok: boolean; conflict?: string }>((resolve, reject) => {
      const child = spawn(process.execPath, ['--import', 'tsx', worker, v.vault, v.history, go, name, hash('base')], { cwd: REPO, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '', err = '';
      const timer = setTimeout(() => { child.kill(); reject(new Error(`writer ${name} timed out: ${err}`)); }, 60_000);
      child.stdout.on('data', (d) => (out += d));
      child.stderr.on('data', (d) => (err += d));
      child.on('exit', () => { clearTimeout(timer); try { resolve(JSON.parse(out)); } catch { reject(new Error(`writer ${name}: ${err || out}`)); } });
    });
    const runs = [run('one'), run('two')];
    await new Promise((r) => setTimeout(r, 2500));
    fs.writeFileSync(go, '');
    const results = await Promise.all(runs);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok).map((r) => r.conflict)).toEqual([expect.stringMatching(/^(changed|busy)$/)]);
    const winner = results[0]!.ok ? 'one' : 'two';
    expect(fs.readFileSync(path.join(v.vault, 'A.md'), 'utf8')).toBe(`from ${winner}`);
    expect(fs.readdirSync(v.vault)).toEqual(['A.md']);
  }, 90_000);

  // 2026-11-11: the test above failed once beside other suites. Both processes made the new store's vault.json, and Windows
  // refused the second rename (EPERM). Windows's moment of refusal is now waited out, and a vault.json the other process
  // placed for this same vault is taken as the store's own.
  const eperm = () => Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' });
  it.skipIf(process.platform !== 'win32')('a rename Windows refuses for a moment is tried again, a few times, briefly', () => {
    const dir = tmpDir('aos-vh-rename-'), file = path.join(dir, 'f.json'), real = fs.renameSync.bind(fs);
    let refused = 0;
    const spy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => { if (refused < 2) { refused++; throw eperm(); } return real(from, to); });
    try { writeFileAtomic(file, '{"ok":true}'); } finally { spy.mockRestore(); }
    expect(refused).toBe(2);
    expect(fs.readFileSync(file, 'utf8')).toBe('{"ok":true}');
    expect(fs.readdirSync(dir)).toEqual(['f.json']);
    // refused for good: the error stands and no temporary file is left
    const stuck = vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw eperm(); });
    try { expect(() => writeFileAtomic(path.join(dir, 'g.json'), 'x')).toThrow(/EPERM/); } finally { stuck.mockRestore(); }
    expect(fs.readdirSync(dir)).toEqual(['f.json']);
    // a thread that does not allow Atomics.wait (second review of 2026-11-11): the retries still happen, and a rename refused
    // for good still says EPERM, never the wait's own TypeError
    const atomics = vi.spyOn(Atomics, 'wait').mockImplementation(() => { throw new TypeError('Atomics.wait cannot be called in this context'); });
    try {
      refused = 0;
      const brief = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => { if (refused < 2) { refused++; throw eperm(); } return real(from, to); });
      try { writeFileAtomic(path.join(dir, 'h.json'), '{"ok":true}'); } finally { brief.mockRestore(); }
      expect(refused).toBe(2);
      const refusedForGood = vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw eperm(); });
      try { expect(() => writeFileAtomic(path.join(dir, 'i.json'), 'x')).toThrow(/EPERM/); } finally { refusedForGood.mockRestore(); }
      expect(atomics).toHaveBeenCalled();
    } finally { atomics.mockRestore(); }
    expect(fs.readdirSync(dir).sort()).toEqual(['f.json', 'h.json']);
  });
  it.skipIf(process.platform !== 'win32')('a vault.json another process placed meanwhile is taken when it names this vault, and refused when it names another', () => {
    for (const ours of [true, false]) {
      const v = vaultWith({ 'A.md': 'base' }), real = fs.renameSync.bind(fs);
      const root = ours ? fs.realpathSync.native(v.vault) : path.join(v.root, 'another-vault');
      const spy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        if (String(to).endsWith('vault.json')) { fs.writeFileSync(to, JSON.stringify({ root, created: new Date().toISOString() })); throw eperm(); }
        return real(from, to);
      });
      try {
        const history = new VaultHistory(v.history, v.vault);
        if (ours) { const release = history.lock('A.md'); expect(release).toBeTypeOf('function'); release!(); }
        else expect(() => history.lock('A.md')).toThrow(/EPERM/);
      } finally { spy.mockRestore(); }
    }
  });
});

describe('bounds', () => {
  it('keeps the newest versions of each note up to the limit, oldest dropped first', () => {
    const v = vaultWith({ 'A.md': 'v0' });
    const svc = new VaultService(v.vault, { historyDir: v.history, history: { maxVersions: 3 } });
    for (let i = 1; i <= 6; i++) expect(svc.write(OWNER, { path: 'A.md', content: `v${i}`, baseHash: hash(`v${i - 1}`), why: `write ${i}` }).ok).toBe(true);
    expect(svc.versions(OWNER, 'A.md').map((x) => x.why)).toEqual(['write 6', 'write 5', 'write 4']);
    expect(svc.history!.usage().versions).toBe(3);
  });

  it('holds the total size by dropping the oldest across notes, but never the only version of a changed note', () => {
    const big = (c: string) => c.repeat(400 * 1024);
    const v = vaultWith({ 'A.md': big('a'), 'B.md': big('b'), 'C.md': big('c') });
    const svc = new VaultService(v.vault, { historyDir: v.history, history: { maxBytes: 1024 * 1024 } });
    for (const n of ['A', 'B', 'C']) svc.write(OWNER, { path: `${n}.md`, content: big(n.toLowerCase() + '2'), baseHash: hash(big(n.toLowerCase())), why: `${n} 1` });
    // 1.2 MB kept, over the 1 MiB cap, because each note has only its one version
    expect(svc.history!.usage()).toMatchObject({ notes: 3, versions: 3, bytes: 3 * 400 * 1024 });
    svc.write(OWNER, { path: 'A.md', content: big('a3'), baseHash: hash(big('a2')), why: 'A 2' });
    // A's older version goes first; every note keeps one
    expect(svc.versions(OWNER, 'A.md').map((x) => x.why)).toEqual(['A 2']);
    expect(svc.versions(OWNER, 'B.md')).toHaveLength(1);
    expect(svc.versions(OWNER, 'C.md')).toHaveLength(1);
  });
});

describe('restore', () => {
  it('lists versions, restores one atomically, and the restore can itself be undone', () => {
    const v = vaultWith({ 'A.md': 'one' });
    const svc = new VaultService(v.vault, { historyDir: v.history });
    svc.write(OWNER, { path: 'A.md', content: 'two', baseHash: hash('one'), why: 'w1' });
    svc.write(OWNER, { path: 'A.md', content: 'three', baseHash: hash('two'), why: 'w2' });
    const [w2, w1] = svc.versions(OWNER, 'A.md');
    expect([w1!.why, w2!.why]).toEqual(['w1', 'w2']);
    expect(svc.restore(OWNER, 'A.md', w1!.id, 'back to one', { dryRun: true })).toMatchObject({ action: 'restore', from: hash('three'), to: hash('one') });
    expect(fs.readFileSync(path.join(v.vault, 'A.md'), 'utf8')).toBe('three');
    const done = svc.restore(OWNER, 'A.md', w1!.id, 'back to one');
    expect(done).toMatchObject({ action: 'restore', result: { ok: true } });
    expect(fs.readFileSync(path.join(v.vault, 'A.md'), 'utf8')).toBe('one');
    const undo = (done as { result: { versionId: string } }).result.versionId;
    expect(svc.versions(OWNER, 'A.md')[0]).toMatchObject({ id: undo, op: 'restore', hash: hash('three') });
    expect(svc.restore(OWNER, 'A.md', undo, 'undo')).toMatchObject({ result: { ok: true } });
    expect(fs.readFileSync(path.join(v.vault, 'A.md'), 'utf8')).toBe('three');
    expect(svc.restore(OWNER, 'A.md', 'nope', '')).toMatchObject({ ok: false, code: 'NOT_FOUND' });
  });

  it('refuses a kept copy that does not match its hash', () => {
    const v = vaultWith({ 'A.md': 'one' });
    const svc = new VaultService(v.vault, { historyDir: v.history });
    svc.write(OWNER, { path: 'A.md', content: 'two', baseHash: hash('one'), why: '' });
    const [kept] = svc.versions(OWNER, 'A.md');
    const notes = path.join(svc.history!.dir, 'notes');
    fs.writeFileSync(path.join(notes, fs.readdirSync(notes)[0]!, `${kept!.id}.bin`), 'tampered');
    expect(svc.restore(OWNER, 'A.md', kept!.id, '')).toMatchObject({ ok: false, code: 'CORRUPT' });
    expect(fs.readFileSync(path.join(v.vault, 'A.md'), 'utf8')).toBe('two');
  });

  it('the restore drill: writes, an interrupted write, a half-written note, recovery, then the vault byte for byte as it was', () => {
    const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('# Windows note\r\nwith CRLF\r\n', 'utf8')]);
    const v = vaultWith({
      'Home.md': '# Home\n',
      'Projects/Alpha.md': '---\nstatus: active\n---\n# Alpha\n',
      'Projects/Beta.md': bom,
      'Journal/2026-11.md': '- untouched\n',
      '.obsidian/app.json': '{"theme":"dark"}',
      'attachment.png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]),
    });
    const untouched = ['Home.md', 'Journal/2026-11.md', '.obsidian/app.json', 'attachment.png'];
    const mtimes = Object.fromEntries(untouched.map((rel) => [rel, fs.statSync(path.join(v.vault, rel)).mtimeMs]));
    const t0 = snapshot(v.vault);
    const chosen = new Date().toISOString();
    const svc = new VaultService(v.vault, { historyDir: v.history });
    // a series of writes: edits, a new note in a new folder, then edits on top
    const w = (rel: string, content: string | Buffer, base: string | Buffer | null, extra: object = {}) => {
      const r = svc.write(OWNER, { path: rel, content, baseHash: base === null ? null : hash(base), why: 'drill', ...extra });
      expect(r.ok, rel).toBe(true);
    };
    w('Projects/Alpha.md', '# Alpha\nrewritten\n', '---\nstatus: active\n---\n# Alpha\n');
    w('Projects/Beta.md', '# Windows note\nnow LF\n', bom);
    w('Ideas/New/Gamma.md', '# Gamma\n', null, { makeParents: true });
    w('Projects/Alpha.md', '# Alpha\nrewritten twice\n', '# Alpha\nrewritten\n');
    w('Ideas/New/Gamma.md', '# Gamma\nmore\n', '# Gamma\n');
    // an interrupted write: the crash leaves a temporary file beside the note
    const crashing = new VaultService(v.vault, { historyDir: v.history, faults: { crashAt: 'before-rename' } });
    expect(() => crashing.write(OWNER, { path: 'Projects/Alpha.md', content: '# Alpha\nnever lands\n', baseHash: hash('# Alpha\nrewritten twice\n'), why: 'crash' })).toThrow(SimulatedCrash);
    // a half-written note: a write that stopped mid-file (what a non-atomic writer leaves), with its journal in place
    expect(() => crashing.write(OWNER, { path: 'Projects/Beta.md', content: '# Windows note\nnow LF, and a long tail\n', baseHash: hash('# Windows note\nnow LF\n'), why: 'crash' })).toThrow(SimulatedCrash);
    fs.writeFileSync(path.join(v.vault, 'Projects/Beta.md'), '# Windows no');
    expect(fs.readdirSync(path.join(v.vault, 'Projects')).filter((n) => TEMP_RE.test(n))).toHaveLength(2);

    const report = svc.recover(OWNER);
    expect(report.removedTemps).toHaveLength(2);
    expect(report.notApplied).toEqual(['Projects/Alpha.md']);
    expect(report.suspect).toEqual([expect.objectContaining({ path: 'Projects/Beta.md', current: hash('# Windows no') })]);
    expect(fs.readdirSync(path.join(v.vault, 'Projects')).sort()).toEqual(['Alpha.md', 'Beta.md']);

    const plan = svc.restoreSince(OWNER, chosen, 'the drill', { dryRun: true });
    expect('items' in plan && plan.items.map((i) => ('action' in i ? `${i.path}:${i.action}` : 'refused')).sort()).toEqual(['Ideas/New/Gamma.md:remove', 'Projects/Alpha.md:restore', 'Projects/Beta.md:restore']);
    expect(snapshot(v.vault).files.get('Projects/Alpha.md')!.toString()).toBe('# Alpha\nrewritten twice\n'); // a dry run changes nothing

    const done = svc.restoreSince(OWNER, chosen, 'the drill');
    expect('items' in done && done.items.every((i) => 'result' in i && i.result?.ok)).toBe(true);
    // byte for byte as it was at the chosen time: the notes, the BOM and CRLF, no new folder, no temporary file
    expectSame(t0, snapshot(v.vault));
    // and nothing the app did not write was touched
    for (const rel of untouched) expect(fs.statSync(path.join(v.vault, rel)).mtimeMs, rel).toBe(mtimes[rel]);
    // a second run finds nothing left to do
    const again = svc.restoreSince(OWNER, chosen, 'again');
    expect('items' in again && again.items.every((i) => 'action' in i && i.action === 'unchanged')).toBe(true);
  });
});

describe('the command line', () => {
  it('refuses without --vault, lists and shows versions, and restores only with --apply', () => {
    const v = vaultWith({ 'A.md': 'one' });
    const svc = new VaultService(v.vault, { historyDir: v.history });
    svc.write(OWNER, { path: 'A.md', content: 'two', baseHash: hash('one'), why: 'cli' });
    const [kept] = svc.versions(OWNER, 'A.md');
    const io = () => {
      const out: string[] = [], err: string[] = [];
      return { out, err, io: { out: (l: string) => out.push(l), err: (l: string) => err.push(l) } };
    };
    const a = io();
    expect(runHistoryCli(['list'], a.io)).toBe(2);
    expect(a.err.join('\n')).toMatch(/Refused: name the vault/);
    const b = io();
    expect(runHistoryCli(['list', '--vault', v.vault, '--history', v.history], b.io)).toBe(0);
    expect(b.out.join('\n')).toMatch(/A\.md\s+1 version/);
    const c = io();
    expect(runHistoryCli(['show', '--vault', v.vault, '--history', v.history, '--note', 'A.md', '--version', kept!.id], c.io)).toBe(0);
    expect(c.out.join('\n')).toMatch(/why cli[\s\S]*---\none$/);
    const d = io();
    expect(runHistoryCli(['restore', '--vault', v.vault, '--history', v.history, '--note', 'A.md', '--version', kept!.id], d.io)).toBe(0);
    expect(d.out.join('\n')).toMatch(/Dry run/);
    expect(fs.readFileSync(path.join(v.vault, 'A.md'), 'utf8')).toBe('two');
    const e = io();
    expect(runHistoryCli(['restore', '--vault', v.vault, '--history', v.history, '--since', '2000-01-01T00:00:00Z', '--apply'], e.io)).toBe(0);
    expect(e.out.join('\n')).toMatch(/restore\s+A\.md .* done; undo with --version/);
    expect(fs.readFileSync(path.join(v.vault, 'A.md'), 'utf8')).toBe('one');
  });

  it('scripts/vault-history.mjs refuses without --vault and runs with one', () => {
    const v = vaultWith({ 'A.md': 'one' });
    const refused = spawnSync(process.execPath, [path.join(REPO, 'scripts', 'vault-history.mjs'), 'list'], { cwd: REPO, encoding: 'utf8', timeout: 30_000, windowsHide: true });
    expect(refused.status).toBe(2);
    expect(refused.stderr).toMatch(/Refused: name the vault/);
    const ran = spawnSync(process.execPath, [path.join(REPO, 'scripts', 'vault-history.mjs'), 'list', '--vault', v.vault, '--history', v.history], { cwd: REPO, encoding: 'utf8', timeout: 60_000, windowsHide: true });
    expect(ran.status, ran.stderr).toBe(0);
    expect(ran.stdout).toMatch(/changed no note/);
  }, 90_000);
});

describe('the editor saves through it', () => {
  it('a save in a writable vault folder keeps the previous version; answers are as before', async () => {
    const f = testApp({ vault: true, vaultFiles: { '03 - Projects/Lattice Aspect.md': '# Lattice Aspect\n' } });
    const page = { origin: 'http://127.0.0.1:4871', 'x-agentic-os-approval': f.ctx.orchestration.approvalToken };
    expect((await call(f.app, 'PUT', '/api/files/vault-writable', { folders: ['03 - Projects'] }, page)).status).toBe(200);
    const base = hash('# Lattice Aspect\n');
    const saved = await call(f.app, 'PUT', '/api/files/write', { root: 'vault', path: '03 - Projects/Lattice Aspect.md', text: '# Lattice Aspect\nsaved\n', encoding: 'utf-8', eol: 'lf', baseVersion: base }, page);
    expect(saved.status).toBe(200);
    expect(saved.json).toMatchObject({ version: hash('# Lattice Aspect\nsaved\n'), path: '03 - Projects/Lattice Aspect.md' });
    expect(f.ctx.vault.versions(OWNER, '03 - Projects/Lattice Aspect.md')[0]).toMatchObject({ hash: base, who: { kind: 'owner', via: 'editor' }, why: 'Saved in the editor' });
    // the history store is under the data folder, not in the vault
    expect(f.ctx.vault.history!.dir.startsWith(path.join(f.config.dataDir, 'vault-history'))).toBe(true);
    const stale = await call(f.app, 'PUT', '/api/files/write', { root: 'vault', path: '03 - Projects/Lattice Aspect.md', text: 'x', encoding: 'utf-8', eol: 'lf', baseVersion: base }, page);
    expect(stale.status).toBe(409);
    expect(stale.json.current).toMatchObject({ exists: true, version: hash('# Lattice Aspect\nsaved\n') });
  });
});
