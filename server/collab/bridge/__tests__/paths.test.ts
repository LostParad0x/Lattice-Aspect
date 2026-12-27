import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { PathRefusal } from '../../../../shared/collab/bridge.js';
import { checkProjectPath, detectCaseInsensitive, mappingCollisions, resolveInRoot, type ResolveContext } from '../paths.js';
import { nodeFs } from '../ports.js';
import { docId, lines, rig, stateOf, until, type Rig } from './fixtures.js';

/**
 * Paths at the execution boundary (BRIEF 8.3, A10): the text rules with the Windows cases, links and junctions that
 * escape, case and normalisation collisions, and a root that disappears or is replaced.
 */

let r: Rig;
afterEach(async () => { await r?.stopAll(); });

const refused: [string, PathRefusal][] = [
  ['', 'empty'],
  ['/etc/passwd', 'absolute'],
  ['\\Windows\\win.ini', 'absolute'],
  ['C:\\Windows\\win.ini', 'drive'],
  ['c:relative.txt', 'drive'],
  ['C:/x.txt', 'drive'],
  ['\\\\server\\share\\x.txt', 'unc-or-device'],
  ['//server/share/x.txt', 'unc-or-device'],
  ['\\\\?\\C:\\x.txt', 'unc-or-device'],
  ['\\\\.\\PhysicalDrive0', 'unc-or-device'],
  ['src\\main.ts', 'backslash'],
  ['../outside.txt', 'traversal'],
  ['a/../../outside.txt', 'traversal'],
  ['a/..', 'traversal'],
  ['a//b.txt', 'invalid-name'],
  ['./a.txt', 'invalid-name'],
  ['a/', 'invalid-name'],
  ['CON', 'reserved-name'],
  ['nul.txt', 'reserved-name'],
  ['docs/Com1.log', 'reserved-name'],
  ['LPT9', 'reserved-name'],
  ['a/aux/b.txt', 'reserved-name'],
  ['COM¹.txt', 'reserved-name'],
  ['CONIN$', 'reserved-name'],
  ['clock$.txt', 'reserved-name'],
  ['notes.', 'trailing-dot-or-space'],
  ['notes ', 'trailing-dot-or-space'],
  ['dir./a.txt', 'trailing-dot-or-space'],
  ['a.txt:stream', 'invalid-character'],
  ['report.pdf:Zone.Identifier', 'invalid-character'],
  ['a\u0001b.txt', 'invalid-character'],
  ['line\nbreak.txt', 'invalid-character'],
  ['what?.txt', 'invalid-character'],
  ['a<b>.txt', 'invalid-character'],
  ['pipe|.txt', 'invalid-character'],
  ['quote".txt', 'invalid-character'],
  ['star*.txt', 'invalid-character'],
  [`${'x'.repeat(256)}.txt`, 'too-long'],
  ['a/'.repeat(520) + 'b', 'too-long'],
  ['.git/config', 'git-internals'],
  ['sub/.GIT/HEAD', 'git-internals'],
  ['.env', 'credentials'],
  ['config/.env.local', 'credentials'],
  ['keys/id_rsa', 'credentials'],
  ['certs/server.pem', 'credentials'],
  ['deploy/credentials.json', 'credentials'],
  ['home/.ssh/known_hosts', 'credentials'],
];

const allowed = ['README.md', 'src/main.ts', 'docs/notes/plan.md', '..hidden/x.txt', 'a..b.txt', '.gitignore', 'src/.github/workflow.yml', 'café.md', 'with space/inner name.txt', 'CONSOLE.md', 'com10.txt'];

describe('the text rules', () => {
  it.each(refused)('refuses %j as %s', (rel, reason) => {
    expect(checkProjectPath(rel)).toEqual({ ok: false, reason });
  });

  it.each(allowed)('allows %j', (rel) => {
    expect(checkProjectPath(rel)).toEqual({ ok: true, path: rel, segments: rel.split('/') });
  });

  it('refuses anything that is not a string', () => {
    expect(checkProjectPath(undefined)).toEqual({ ok: false, reason: 'empty' });
    expect(checkProjectPath(42)).toEqual({ ok: false, reason: 'empty' });
  });
});

describe('collisions in the mapping', () => {
  it('names that differ by case collide on a case-insensitive file system only', () => {
    expect(mappingCollisions(['README.md', 'readme.md', 'other.md'], true).map((c) => c.path).sort()).toEqual(['README.md', 'readme.md']);
    expect(mappingCollisions(['README.md', 'readme.md'], false)).toEqual([]);
  });

  it('names that differ by Unicode normalisation collide either way', () => {
    const nfc = 'caf\u00e9.md', nfd = 'cafe\u0301.md';
    expect(mappingCollisions([nfc, nfd], false)).toHaveLength(2);
    expect(mappingCollisions([nfc, nfd], true)).toHaveLength(2);
  });

  it('folders spelled two ways collide', () => {
    expect(mappingCollisions(['Docs/a.md', 'docs/b.md'], true).map((c) => c.path).sort()).toEqual(['Docs/a.md', 'docs/b.md']);
  });
});

describe('walking a path inside the root', () => {
  const ctx = (root: string, caseInsensitive = true): ResolveContext => ({ fsp: nodeFs, rootReal: fs.realpathSync.native(root), caseInsensitive, excluded: [] });

  it('refuses a directory junction that leads out of the root, and allows one that stays inside', async () => {
    r = rig();
    const outside = path.join(r.dir, 'outside');
    fs.mkdirSync(outside);
    fs.mkdirSync(path.join(r.root, 'inner'));
    fs.symlinkSync(outside, path.join(r.root, 'escape'), 'junction');
    fs.symlinkSync(path.join(r.root, 'inner'), path.join(r.root, 'alias'), 'junction');
    expect(await resolveInRoot(ctx(r.root), ['escape', 'x.txt'])).toMatchObject({ ok: false, reason: 'escapes-root' });
    expect(await resolveInRoot(ctx(r.root), ['alias', 'x.txt'])).toMatchObject({ ok: true, exists: false });
    // A junction whose target is gone leads nowhere: refused rather than written through.
    const gone = path.join(r.dir, 'gone');
    fs.mkdirSync(gone);
    fs.symlinkSync(gone, path.join(r.root, 'dangling'), 'junction');
    fs.rmdirSync(gone);
    expect(await resolveInRoot(ctx(r.root), ['dangling', 'x.txt'])).toMatchObject({ ok: false, reason: 'escapes-root' });
  }, 30_000);

  it('refuses a file where a folder should be, a folder where a file should be, and another spelling on disk', async () => {
    r = rig();
    r.write('plain.txt', 'x');
    fs.mkdirSync(path.join(r.root, 'folder'));
    r.write('README.md', 'x');
    expect(await resolveInRoot(ctx(r.root), ['plain.txt', 'x.txt'])).toMatchObject({ ok: false, reason: 'not-a-directory' });
    expect(await resolveInRoot(ctx(r.root), ['folder'])).toMatchObject({ ok: false, reason: 'is-a-directory' });
    expect(await resolveInRoot(ctx(r.root), ['readme.md'])).toMatchObject({ ok: false, reason: 'case-collision', detail: 'README.md' });
    expect(await resolveInRoot(ctx(r.root), ['README.md'])).toMatchObject({ ok: true, exists: true });
    // The same name decomposed on disk and composed in the project: two files to the eye, one would shadow the other.
    r.write('cafe\u0301.md', 'x');
    expect(await resolveInRoot(ctx(r.root), ['caf\u00e9.md'])).toMatchObject({ ok: false, reason: 'case-collision', detail: 'cafe\u0301.md' });
  }, 30_000);

  it('knows whether the folder ignores case', async () => {
    r = rig();
    const insensitive = await detectCaseInsensitive(nodeFs, fs.realpathSync.native(r.root));
    if (process.platform === 'win32') expect(insensitive).toBe(true);
    else expect(typeof insensitive).toBe('boolean');
  });
});

describe('the bridge at its boundary (A10)', () => {
  it('writes valid mappings and nothing for refused, escaping or colliding ones', async () => {
    r = rig();
    const outside = path.join(r.dir, 'outside');
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, path.join(r.root, 'escape'), 'junction');
    r.write('Notes.md', 'local\n');
    const ids = [1, 2, 3, 4, 5, 6].map(docId);
    for (const id of ids) r.docs.add(id, 'project text\n');
    const b = r.make({ mapping: { 'ok/a.md': ids[0]!, '../evil.md': ids[1]!, 'escape/b.md': ids[2]!, 'notes.md': ids[3]!, 'X.md': ids[4]!, 'x.md': ids[5]! } });
    const snap = await b.start();
    expect(r.read('ok/a.md')).toBe('project text\n');
    expect(fs.readdirSync(outside)).toEqual([]);
    expect(stateOf(b, '../evil.md')).toMatchObject({ state: 'refused', refusal: 'traversal' });
    expect(stateOf(b, 'escape/b.md')).toMatchObject({ state: 'refused', refusal: 'escapes-root' });
    expect(snap.collisions.map((c) => c.path).sort()).toEqual(snap.caseInsensitive ? ['X.md', 'x.md'] : []);
    if (snap.caseInsensitive) {
      expect(stateOf(b, 'X.md')).toMatchObject({ state: 'refused', refusal: 'case-collision' });
      expect(fs.existsSync(r.file('x.md'))).toBe(false);
      // The project's "notes.md" and the folder's "Notes.md" are one file here: reported, and the local file kept.
      expect(stateOf(b, 'notes.md')).toMatchObject({ state: 'refused', refusal: 'case-collision', detail: 'Notes.md' });
      expect(r.read('Notes.md')).toBe('local\n');
    }
    expect(fs.existsSync(path.join(r.dir, 'evil.md'))).toBe(false);
  }, 30_000);

  it('pauses when the root disappears or is replaced, and writes nothing into a replacement until it is confirmed', async () => {
    r = rig();
    const id = docId(1);
    r.docs.add(id, lines('one'));
    const b = r.make({ mapping: { 'a.md': id }, timing: { tickMs: 50 } });
    await b.start();
    expect(b.snapshot().status).toBe('running');
    const aside = path.join(r.dir, 'aside');
    fs.renameSync(r.root, aside);
    await until(() => expect(b.snapshot().pause?.reason).toBe('root-missing'));
    // A change arriving while paused is not written, and the missing root is not recreated by a write.
    r.docs.set(id, lines('two'));
    await new Promise((res) => setTimeout(res, 200));
    expect(fs.existsSync(r.root)).toBe(false);
    // Another folder with the same name is not the checkout until the person confirms it.
    fs.mkdirSync(r.root);
    await b.resume();
    expect(b.snapshot().pause?.reason).toBe('root-changed');
    expect(fs.readdirSync(r.root)).toEqual([]);
    await b.resume({ acceptRoot: true });
    expect(b.snapshot().status).toBe('running');
    expect(r.read('a.md')).toBe(lines('two'));
    expect(fs.readFileSync(path.join(aside, 'a.md'), 'utf8')).toBe(lines('one'));
  }, 30_000);

  it('a root missing at start is a paused state, not an error', async () => {
    r = rig();
    fs.rmSync(r.root, { recursive: true });
    r.docs.add(docId(1), 'x\n');
    const b = r.make({ mapping: { 'a.md': docId(1) } });
    const snap = await b.start();
    expect(snap).toMatchObject({ status: 'paused', pause: { reason: 'root-missing', options: ['resume', 'choose-folder'] } });
    expect(fs.existsSync(r.root)).toBe(false);
  });
});
