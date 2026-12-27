import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { FILTER_LIST_ARGS, filterOverridesFrom, gitExecutable, gitMissingReason, resetGitExecutable, systemTool } from '../lib/git-safety.js';
import { gitState, recentCommits } from '../lib/git.js';
import { headBlobs, repoChanges } from '../vault/vault-git.js';
import { WorkingTreeObserver } from '../activity/git.js';
import { gitRead } from '../tools/git.js';
import { runGitTool } from '../agents/managed/git-broker.js';
import { whereArgs } from '../providers/common.js';
import { readGraphifyRoot } from '../graph/graphify-adapter.js';
import { claudeToolAllowed, readClosed } from '../agents/managed/claude.js';
import { acpAnswer } from '../agents/managed/acp-turn.js';
import { ownAddresses, ownHost } from '../agents/managed/path-policy.js';
import { makeOwnerOnlyFolder, othersFrom, othersWithAccess, ownerOnlyArgs } from '../lib/folder-access.js';
import { projectRootProblem, rootPlaces } from '../projects/roots.js';
import { loadConfig } from '../config.js';
import type { RuntimeSpec } from '../agents/managed/contract.js';
import type { ManagedConfig } from '../../shared/unified.js';
import { call, testApp, tmpDir } from './helpers.js';

/**
 * The rest of security review 6.3 (2026-11-11): M1 (git and the programs of Windows in folders the app did not make), M2's
 * dev page, M4 (import and project folders), L2, L3, L4, L9, and three leftovers of the later reviews. Scratch folders only,
 * inside this file's own TEMP; git never looks above it (GIT_CEILING_DIRECTORIES). Each hazard is shown live first, with
 * the call the code made before, then refused by the code now.
 */

const WIN = process.platform === 'win32';
const fwd = (p: string) => p.replace(/\\/g, '/');
const ceiling = { prior: process.env.GIT_CEILING_DIRECTORIES };
beforeAll(() => { process.env.GIT_CEILING_DIRECTORIES = os.tmpdir(); });
afterAll(() => { if (ceiling.prior === undefined) delete process.env.GIT_CEILING_DIRECTORIES; else process.env.GIT_CEILING_DIRECTORIES = ceiling.prior; });
afterEach(() => { vi.restoreAllMocks(); });

const GIT = gitExecutable();
const fixtureEnv = () => ({ ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' });
/** The fixture's own git: by its absolute path, hooks off, a fixed identity. */
function git(cwd: string, args: string[], input?: string): string {
  const r = spawnSync(GIT!, ['-c', 'core.hooksPath=NUL', '-c', 'core.fsmonitor=false', '-c', 'commit.gpgsign=false', '-c', 'user.name=Probe', '-c', 'user.email=probe@example.invalid', '-c', 'init.defaultBranch=main', ...args], { cwd, env: fixtureEnv(), encoding: 'utf8', windowsHide: true, timeout: 20_000, input });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout;
}
function repo(): string {
  const dir = tmpDir('aos-sec-repo-');
  git(dir, ['init', '-q']);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'hello\n');
  git(dir, ['add', 'a.txt']);
  git(dir, ['commit', '-q', '-m', 'one']);
  return dir;
}
/** A script git runs (through its own sh) that leaves a marker and exits. */
function markerScript(marker: string): string {
  const f = path.join(path.dirname(marker), `${path.basename(marker)}.sh`);
  fs.writeFileSync(f, `#!/bin/sh\necho ran > "${fwd(marker)}"\nexit 1\n`);
  return fwd(f);
}
const ran = (marker: string) => { const yes = fs.existsSync(marker); fs.rmSync(marker, { force: true }); return yes; };
/** The read the code made before (bare 'git' for the first case; the old arguments otherwise). */
const before = (cwd: string, args: string[], exe = GIT!) => spawnSync(exe, ['--no-optional-locks', ...args], { cwd, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' }, encoding: 'utf8', windowsHide: true, timeout: 20_000 });
const stale = (file: string) => { const t = new Date(Date.now() + 10_000); fs.utimesSync(file, t, t); };

describe('M1 and L2: git and Windows programs never come from the folder they run in', () => {
  it.skipIf(!WIN || !GIT)('a git.exe left at the top of a project does not run on its status (Node searches the working folder for a bare name)', () => {
    const dir = repo();
    // a stand-in program in the project, named git.exe: Windows' own whoami.exe, which prints no "git version"
    fs.copyFileSync(systemTool('whoami.exe'), path.join(dir, 'git.exe'));
    const prior = process.env.NoDefaultCurrentDirectoryInExePath;
    delete process.env.NoDefaultCurrentDirectoryInExePath;
    try {
      // live: the call the code made before runs the copy in the project's folder
      expect(spawnSync('git', ['--version'], { cwd: dir, encoding: 'utf8', windowsHide: true, timeout: 20_000 }).stdout ?? '').not.toMatch(/git version/);
      // now: git by its absolute path, so the project's state is git's own answer (the copy itself is an untracked file)
      expect(gitState(dir)).toMatchObject({ branch: 'main', dirty: 1 });
    } finally { if (prior !== undefined) process.env.NoDefaultCurrentDirectoryInExePath = prior; }
  });

  it.skipIf(!WIN || !GIT)('where.exe is run by its absolute path and over the PATH folders only (L2)', () => {
    const w = whereArgs('claude');
    expect(path.isAbsolute(w.file)).toBe(true);
    expect(w.file.toLowerCase()).toBe(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'where.exe').toLowerCase());
    expect(w.args).toEqual(['$PATH:claude']);
    // live: asked for a bare name, where.exe lists a match in its working folder; over $PATH it does not
    const dir = tmpDir('aos-sec-where-');
    fs.copyFileSync(systemTool('whoami.exe'), path.join(dir, 'aosplantedtool.exe'));
    expect(spawnSync(w.file, ['aosplantedtool'], { cwd: dir, encoding: 'utf8', windowsHide: true, timeout: 20_000 }).status).toBe(0);
    expect(spawnSync(w.file, whereArgs('aosplantedtool').args, { cwd: dir, encoding: 'utf8', windowsHide: true, timeout: 20_000 }).status).not.toBe(0);
  });

  it('no service code starts git, where.exe or a Windows tool by a bare name (source check)', () => {
    const root = path.resolve(__dirname, '..');
    const files: string[] = [];
    const walk = (dir: string) => { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, e.name); if (e.isDirectory()) { if (e.name !== '__tests__' && e.name !== 'node_modules') walk(p); } else if (/\.ts$/.test(e.name)) files.push(p); } };
    walk(root);
    // folders the app makes itself and nothing else writes: the scratch repository of a managed agent and the sample's
    const allowed = new Set(['agents/managed/scratch.ts', 'sample/seed.ts']);
    const bare = /(?:spawn|spawnSync|execFile|execFileSync)\(\s*'(?:git|where(?:\.exe)?|taskkill|icacls|subst|net|whoami)'|path: 'where\.exe'/;
    const found = files.filter((f) => !allowed.has(path.relative(root, f).replace(/\\/g, '/')) && bare.test(fs.readFileSync(f, 'utf8')));
    expect(found.map((f) => path.relative(root, f))).toEqual([]);
  });

  it.skipIf(!GIT)('a repository\'s clean filter does not run on any status the app takes, though fsmonitor was already off', async () => {
    const dir = repo(), marker = path.join(tmpDir('aos-sec-marks-'), 'clean');
    fs.writeFileSync(path.join(dir, '.gitattributes'), '* filter=probe\n');
    git(dir, ['config', 'filter.probe.clean', `sh "${markerScript(marker)}"`]);
    git(dir, ['config', 'filter.probe.required', 'true']);
    stale(path.join(dir, 'a.txt'));
    // live: the status the code took before, with fsmonitor off, runs it
    before(dir, ['-c', 'core.fsmonitor=false', 'status', '--porcelain=v1', '-z']);
    expect(ran(marker)).toBe(true);
    stale(path.join(dir, 'a.txt'));
    expect(gitState(dir)).toBeDefined();
    expect(ran(marker)).toBe(false);
    stale(path.join(dir, 'a.txt'));
    const observer = new WorkingTreeObserver();
    await observer.refresh(dir);
    expect(observer.status(dir)?.ok).toBe(true);
    expect(ran(marker)).toBe(false);
    stale(path.join(dir, 'a.txt'));
    const read = await gitRead(GIT!, dir, ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=normal', '--ignore-submodules=dirty'], { signal: new AbortController().signal, maxBytes: 1024 * 1024, timeoutMs: 20_000 });
    expect(read.code).toBe(0);
    expect(ran(marker)).toBe(false);
    stale(path.join(dir, 'a.txt'));
    const broker = await runGitTool(dir, 'agentic_git_status', {}, process.env);
    expect(broker.success).toBe(true);
    stale(path.join(dir, 'a.txt'));
    expect((await runGitTool(dir, 'agentic_git_diff', {}, process.env)).success).toBe(true);
    expect(ran(marker)).toBe(false);
  });

  it.skipIf(!GIT)('a repository that sets log.showSignature does not get its gpg.program run by a log', async () => {
    const dir = repo(), marks = tmpDir('aos-sec-marks-'), marker = path.join(marks, 'gpg-ran');
    const tree = git(dir, ['rev-parse', 'HEAD^{tree}']).trim(), parent = git(dir, ['rev-parse', 'HEAD']).trim();
    const signed = git(dir, ['hash-object', '-t', 'commit', '-w', '--stdin'], `tree ${tree}\nparent ${parent}\nauthor Probe <probe@example.invalid> 1700000000 +0000\ncommitter Probe <probe@example.invalid> 1700000000 +0000\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n AAAA\n -----END PGP SIGNATURE-----\n\nsigned\n`).trim();
    git(dir, ['update-ref', 'refs/heads/main', signed]);
    git(dir, ['config', 'log.showSignature', 'true']);
    // gpg.program is run directly (no shell): a script without an extension, which git's own runtime starts through sh
    const gpg = path.join(marks, 'fakegpg');
    fs.writeFileSync(gpg, `#!/bin/sh\necho ran > "${fwd(marker)}"\nexit 1\n`);
    git(dir, ['config', 'gpg.program', fwd(gpg)]);
    // live: the log the code took before, and the broker's own form, run it
    before(dir, ['log', '--format=%h%x1f%aI%x1f%s', '-n', '3']);
    expect(ran(marker)).toBe(true);
    before(dir, ['-c', 'core.fsmonitor=false', 'log', '--oneline', '--no-decorate', '-n3']);
    expect(ran(marker)).toBe(true);
    expect(recentCommits(dir, '2000-01-01T00:00:00Z').map((c) => c.subject)).toContain('signed');
    expect(ran(marker)).toBe(false);
    const log = await runGitTool(dir, 'agentic_git_log', {}, process.env);
    expect(log.success).toBe(true);
    expect(ran(marker)).toBe(false);
  });

  it.skipIf(!GIT)('a partial clone\'s missing object does not make git run its promisor remote\'s upload-pack', () => {
    const dir = repo(), marker = path.join(tmpDir('aos-sec-marks-'), 'lazy');
    git(dir, ['config', 'core.repositoryformatversion', '1']);
    git(dir, ['config', 'extensions.partialClone', 'origin']);
    git(dir, ['config', 'remote.origin.url', fwd(tmpDir('aos-sec-remote-'))]);
    git(dir, ['config', 'remote.origin.promisor', 'true']);
    git(dir, ['config', 'remote.origin.uploadpack', `sh "${markerScript(marker)}"`]);
    fs.writeFileSync(path.join(dir, '.git', 'refs', 'heads', 'main'), '1111111111111111111111111111111111111111\n');
    before(dir, ['log', '--format=%h', '-n', '1']);
    expect(ran(marker)).toBe(true);
    expect(recentCommits(dir, '2000-01-01T00:00:00Z')).toEqual([]);
    expect(ran(marker)).toBe(false);
  });

  it.skipIf(!GIT)('a repository\'s fsmonitor hook does not run (the review\'s own case)', () => {
    const dir = repo(), marker = path.join(tmpDir('aos-sec-marks-'), 'fsmonitor');
    git(dir, ['config', 'core.fsmonitor', markerScript(marker)]);
    before(dir, ['status', '--porcelain=v1', '-z']);
    expect(ran(marker)).toBe(true);
    expect(gitState(dir)).toBeDefined();
    expect(ran(marker)).toBe(false);
  });

  it.skipIf(!GIT)('the vault\'s own reads (Vault changes) run none of the repository\'s fsmonitor, clean or smudge programs, and keep its line endings (S5, 2026-11-20)', async () => {
    const dir = repo(), marks = tmpDir('aos-sec-marks-');
    const fsmonitor = path.join(marks, 'fsmonitor'), clean = path.join(marks, 'clean'), smudge = path.join(marks, 'smudge');
    fs.writeFileSync(path.join(dir, 'note.md'), '# one\n');
    git(dir, ['add', 'note.md']);
    git(dir, ['commit', '-q', '-m', 'note']);
    const oid = git(dir, ['rev-parse', 'HEAD:note.md']).trim();
    fs.writeFileSync(path.join(dir, '.gitattributes'), '*.md filter=probe\n');
    git(dir, ['config', 'core.fsmonitor', markerScript(fsmonitor)]);
    git(dir, ['config', 'filter.probe.clean', `sh "${markerScript(clean)}"`]);
    git(dir, ['config', 'filter.probe.smudge', `sh "${markerScript(smudge)}"`]);
    git(dir, ['config', 'filter.probe.required', 'true']);
    git(dir, ['config', 'core.autocrlf', 'true']);
    fs.writeFileSync(path.join(dir, 'note.md'), '# two\n');
    stale(path.join(dir, 'note.md'));
    // live: the reads the vault made before (--no-optional-locks and nothing more) run all three
    before(dir, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames']);
    expect([ran(fsmonitor), ran(clean)]).toEqual([true, true]);
    before(dir, ['cat-file', '--filters', '--path=note.md', oid]);
    expect(ran(smudge)).toBe(true);
    // now: the same reads through the vault's own code (vault/vault-git.ts repoChanges and headBlobs)
    stale(path.join(dir, 'note.md'));
    const changes = await repoChanges(dir, '');
    expect(changes.error).toBeUndefined();
    expect(changes.changes.map((c) => c.path)).toEqual(['note.md']);
    const head = await headBlobs(dir, ['note.md']);
    // line endings are git's own conversion, not a filter driver: with core.autocrlf the checkout form keeps CRLF
    expect(head?.get('note.md')?.bytes?.toString('utf8')).toBe('# one\r\n');
    expect([ran(fsmonitor), ran(clean), ran(smudge)]).toEqual([false, false, false]);
  });

  it.skipIf(!GIT)('a submodule\'s own diff driver and clean filter do not run on a show, a diff or Live Activity\'s look at it (review of 2026-11-11, item 1)', async () => {
    const marks = tmpDir('aos-sec-marks-'), marker = path.join(marks, 'sub-ran'), runs = markerScript(marker);
    // a library and a project that holds it as a submodule
    const lib = repo(), sup = repo();
    git(sup, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', fwd(lib), 'sub']);
    git(sup, ['commit', '-q', '-m', 'add sub']);
    const sub = path.join(sup, 'sub');
    // the submodule's own files name a driver; its own config (in the project's .git/modules/sub) defines it
    fs.writeFileSync(path.join(sub, '.gitattributes'), '* diff=probe filter=probe\n');
    fs.writeFileSync(path.join(sub, 'a.txt'), 'changed\n');
    git(sub, ['add', '.']);
    git(sub, ['commit', '-q', '-m', 'sub two']);
    git(sup, ['add', 'sub']);
    git(sup, ['commit', '-q', '-m', 'move sub']);
    git(sub, ['config', 'diff.probe.command', `sh "${runs}"`]);
    git(sub, ['config', 'filter.probe.clean', `sh "${runs}"`]);
    git(sup, ['config', 'diff.submodule', 'diff']);
    // live: a show of the project's last commit, as the broker made it before, runs the submodule's own driver
    before(sup, ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=NUL', '-c', 'diff.external=', 'show', '--no-ext-diff', '--no-textconv', '--no-color', '--format=fuller', '--end-of-options', 'HEAD']);
    expect(ran(marker)).toBe(true);
    expect((await runGitTool(sup, 'agentic_git_show', { rev: 'HEAD' }, process.env)).success).toBe(true);
    expect((await runGitTool(sup, 'agentic_git_diff', { base: 'HEAD~1' }, process.env)).success).toBe(true);
    expect(ran(marker)).toBe(false);
    // Live Activity's look at the submodule's own path: one more commit there, and a file in it that looks edited
    fs.writeFileSync(path.join(sub, 'a.txt'), 'changed again\n');
    git(sub, ['-c', 'filter.probe.clean=', 'add', 'a.txt']);
    git(sub, ['-c', 'filter.probe.clean=', 'commit', '-q', '-m', 'sub three']);
    stale(path.join(sub, 'a.txt'));
    before(sup, ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '-U3', 'HEAD', '--', 'sub']);
    expect(ran(marker)).toBe(true);
    stale(path.join(sub, 'a.txt'));
    const look = await new WorkingTreeObserver().diff(sup, 'sub');
    expect(look.state).toBe('changed');
    expect(ran(marker)).toBe(false);
  });

  it('filter drivers: the repository\'s own are emptied, the owner\'s global ones kept, and an unwritable name stops the read', () => {
    const out = (rows: Array<[string, string, string]>) => rows.map(([scope, key, value]) => `${scope}\0${key}\n${value}\0`).join('');
    expect(filterOverridesFrom({ code: 1, out: '' }, true)).toEqual([]);
    expect(filterOverridesFrom({ code: 0, out: out([['global', 'filter.lfs.clean', 'git-lfs clean -- %f'], ['global', 'filter.lfs.process', 'git-lfs filter-process']]) }, true)).toEqual([]);
    const local = filterOverridesFrom({ code: 0, out: out([['global', 'filter.lfs.process', 'git-lfs filter-process'], ['local', 'filter.lfs.process', 'evil'], ['local', 'filter.a b.clean', 'x'], ['worktree', 'filter.Mixed.smudge', 'y']]) }, true)!;
    for (const d of ['lfs', 'a b', 'Mixed']) expect(local).toEqual(expect.arrayContaining(['-c', `filter.${d}.clean=`, '-c', `filter.${d}.smudge=`, '-c', `filter.${d}.process=`, '-c', `filter.${d}.required=false`]));
    expect(filterOverridesFrom({ code: 0, out: 'filter.any.clean\nx\0' }, false)).toEqual(expect.arrayContaining(['-c', 'filter.any.clean=']));
    // `git lfs install --local` writes the owner's global LFS lines again: the owner's own command, kept (review of 2026-11-11)
    expect(filterOverridesFrom({ code: 0, out: out([['global', 'filter.lfs.clean', 'git-lfs clean -- %f'], ['global', 'filter.lfs.process', 'git-lfs filter-process'], ['local', 'filter.lfs.clean', 'git-lfs clean -- %f'], ['local', 'filter.lfs.process', 'git-lfs filter-process']]) }, true)).toEqual([]);
    // one setting that differs, or a driver the owner never defined (nbstripout's local one), and the whole driver is emptied
    expect(filterOverridesFrom({ code: 0, out: out([['global', 'filter.lfs.clean', 'git-lfs clean -- %f'], ['local', 'filter.lfs.clean', 'git-lfs clean -- %f'], ['local', 'filter.lfs.smudge', 'other']]) }, true)).toEqual(expect.arrayContaining(['-c', 'filter.lfs.clean=', '-c', 'filter.lfs.smudge=']));
    expect(filterOverridesFrom({ code: 0, out: out([['local', 'filter.nbstripout.clean', '"python" -m nbstripout']]) }, true)).toEqual(expect.arrayContaining(['-c', 'filter.nbstripout.clean=']));
    expect(filterOverridesFrom({ code: 0, out: out([['local', 'filter.a=b.clean', 'x']]) }, true)).toBeUndefined();
    expect(filterOverridesFrom({ code: 128, out: '' }, true)).toBeUndefined();
    expect(FILTER_LIST_ARGS).toContain('--show-scope');
  });

  it('gitExecutable takes only absolute, local PATH entries, never the working folder or a network share', () => {
    resetGitExecutable();
    const dir = tmpDir('aos-sec-path-'), bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, WIN ? 'git.exe' : 'git'), '');
    const stat = vi.spyOn(fs, 'statSync');
    expect(gitExecutable({ PATH: ['.', '', '\\\\host\\share\\bin', 'relative\\bin', bin].join(path.delimiter) }, 1)).toBe(path.join(bin, WIN ? 'git.exe' : 'git'));
    expect(stat.mock.calls.map((c) => String(c[0])).filter((p) => /^[\\/]{2}/.test(p) || !path.isAbsolute(p))).toEqual([]);
    resetGitExecutable();
    if (WIN) {
      const root = tmpDir('aos-git-program-files-');
      const installed = path.join(root, 'Git', 'cmd', 'git.exe');
      fs.mkdirSync(path.dirname(installed), { recursive: true });
      const env = { PATH: '', ProgramFiles: root };
      expect(gitExecutable(env, 10)).toBeUndefined();
      fs.writeFileSync(installed, 'fixture only');
      resetGitExecutable();
      expect(gitExecutable(env, 11)).toBe(installed);
      expect(gitExecutable({ ...env, ProgramFiles: '.' }, 12)).toBeUndefined();
      const perUser = path.join(root, 'Programs', 'Git', 'cmd', 'git.exe');
      fs.mkdirSync(path.dirname(perUser), { recursive: true });
      fs.writeFileSync(perUser, 'fixture only');
      expect(gitExecutable({ PATH: '', LOCALAPPDATA: root }, 13)).toBe(perUser);
    }
    // a git the owner names (providers.gitBinary, passed on as AGENTIC_OS_GIT_BIN) is used as named, if it can be started as it is
    const named = path.join(bin, WIN ? 'git.exe' : 'git'), shim = path.join(bin, 'git.cmd');
    fs.writeFileSync(shim, '');
    expect(gitExecutable({ PATH: '', AGENTIC_OS_GIT_BIN: named })).toBe(named);
    if (WIN) expect(gitExecutable({ PATH: bin, AGENTIC_OS_GIT_BIN: shim })).toBeUndefined();
    expect(gitMissingReason({ PATH: '', AGENTIC_OS_GIT_BIN: named })).toBeUndefined();
    // when none is found, the reason says where it looked and how to name one
    expect(gitMissingReason({ PATH: ['relative\\bin', '\\\\host\\share\\bin', tmpDir('aos-sec-nogit-')].join(path.delimiter) })).toMatch(/^git was not found: Lattice Aspect looked for git(\.exe)? in the 1 folder on PATH given as full local paths \(it skips the 2 relative or network entries\) .*providers\.gitBinary in data\/config\.json \(or AGENTIC_OS_GIT_BIN\)\.$/);
    if (WIN) expect(gitMissingReason({ PATH: bin, AGENTIC_OS_GIT_BIN: shim })).toMatch(/names .*git\.cmd, which is not a git\.exe given by its full local path/);
    resetGitExecutable();
  });
});

describe('L9: the approval token is compared in constant time', () => {
  it('no route compares it with !== or === (source check), and a token of the right length but wrong is refused', async () => {
    const root = path.resolve(__dirname, '..');
    const offenders: string[] = [];
    const walk = (dir: string) => { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, e.name); if (e.isDirectory()) { if (e.name !== '__tests__') walk(p); } else if (/\.ts$/.test(e.name) && /x-agentic-os-approval'\)\s*[!=]==|approvalToken\s*[!=]==/.test(fs.readFileSync(p, 'utf8'))) offenders.push(path.relative(root, p)); } };
    walk(root);
    expect(offenders).toEqual([]);
    const { app, ctx } = testApp();
    const origin = `http://127.0.0.1:${ctx.config.port}`, token = ctx.orchestration.approvalToken;
    const wrong = token.slice(0, -1) + (token.endsWith('0') ? '1' : '0');
    expect((await call(app, 'POST', '/api/import', {}, { origin, 'x-agentic-os-approval': wrong })).status).toBe(403);
    expect((await call(app, 'POST', '/api/import', {}, { origin, 'x-agentic-os-approval': token })).status).toBe(400);
    // the gateway's delivery key: a header of non-ASCII characters the key's length is refused, not a 500 (review of 2026-11-11)
    const odd = await call(app, 'POST', '/api/platform/mcp/messages', { from: 'aura', teamId: 'a'.repeat(32), text: 'x', requestId: 'abcdefgh' }, { 'x-agentic-os-mcp-delivery': 'é'.repeat(43) });
    expect(odd.status).toBe(404);
  });
});

describe('M4: project folders and imports', () => {
  const owner = (ctx: { config: { port: number }; orchestration: { approvalToken: string } }) => ({ origin: `http://127.0.0.1:${ctx.config.port}`, 'x-agentic-os-approval': ctx.orchestration.approvalToken });
  const unc = '\\\\203.0.113.9\\share\\proj';
  /** Every filesystem look the service makes during `fn`, by path. */
  async function looks<T>(fn: () => Promise<T>): Promise<{ value: T; paths: string[] }> {
    const spies = [vi.spyOn(fs, 'existsSync'), vi.spyOn(fs, 'statSync'), vi.spyOn(fs, 'lstatSync'), vi.spyOn(fs, 'readdirSync'), vi.spyOn(fs.realpathSync, 'native')];
    try { const value = await fn(); return { value, paths: spies.flatMap((s) => s.mock.calls.map((c) => String(c[0]))) }; } finally { for (const s of spies) s.mockRestore(); }
  }

  it('refuses a network path before any look at it, a whole drive, the home folder, the app\'s data, and a link that leads to them', async () => {
    const { app, ctx, root } = testApp();
    const before = ctx.store.state.projects.length;
    const remote = await looks(() => call(app, 'POST', '/api/projects', { name: 'Far', rootPath: unc }));
    expect(remote.value.status).toBe(400);
    expect(remote.value.json.error).toMatch(/network or device paths/);
    expect(remote.paths.filter((p) => /^[\\/]{2}/.test(p))).toEqual([]);
    const drive = path.parse(process.cwd()).root;
    expect((await call(app, 'POST', '/api/projects', { name: 'Drive', rootPath: drive })).json.error).toMatch(/whole drive/);
    expect((await call(app, 'POST', '/api/projects', { name: 'Home', rootPath: os.homedir() })).json.error).toMatch(/home folder/);
    expect((await call(app, 'POST', '/api/projects', { name: 'Above', rootPath: path.dirname(os.homedir()) })).json.error).toMatch(/home folder, or a folder above it/);
    expect((await call(app, 'POST', '/api/projects', { name: 'Data', rootPath: ctx.config.dataDir })).json.error).toMatch(/Lattice Aspect's own data/);
    fs.mkdirSync(path.join(ctx.config.dataDir, 'inner'), { recursive: true });
    expect((await call(app, 'POST', '/api/projects', { name: 'Inner', rootPath: path.join(ctx.config.dataDir, 'inner') })).json.error).toMatch(/Lattice Aspect's own data/);
    expect((await call(app, 'POST', '/api/projects', { name: 'Gone', rootPath: path.join(root, 'nope') })).json.error).toMatch(/Folder not found/);
    expect((await call(app, 'POST', '/api/projects', { name: 'Short', rootPath: path.join(root, 'PROGRA~1') })).status).toBe(400);
    const link = path.join(tmpDir('aos-sec-link-'), 'to-data');
    let linked = true;
    try { fs.symlinkSync(ctx.config.dataDir, link, 'junction'); } catch { linked = false; }
    if (linked) expect((await call(app, 'POST', '/api/projects', { name: 'Link', rootPath: link })).json.error).toMatch(/leads to .*Lattice Aspect's own data/);
    expect(ctx.store.state.projects.length).toBe(before);
    // allowed: an ordinary folder, and one that holds the data folder (a checkout of this app is a project like any other)
    expect((await call(app, 'POST', '/api/projects', { name: 'Site', rootPath: tmpDir('aos-sec-site-') })).status).toBe(201);
    const checkout = await call(app, 'POST', '/api/projects', { name: 'Checkout', rootPath: path.dirname(ctx.config.dataDir) });
    expect(checkout.status).toBe(201);
    const moved = await looks(() => call(app, 'PATCH', `/api/projects/${checkout.json.id}`, { rootPath: unc }));
    expect(moved.value.status).toBe(400);
    expect(moved.paths.filter((p) => /^[\\/]{2}/.test(p))).toEqual([]);
    expect((await call(app, 'PATCH', `/api/projects/${checkout.json.id}`, { rootPath: tmpDir('aos-sec-moved-') })).status).toBe(200);
  });

  it('projectRootProblem looks nothing up for a spelling it refuses', () => {
    const places = rootPlaces({ dataDir: tmpDir('aos-sec-d-'), indexesDir: tmpDir('aos-sec-i-'), paths: undefined }, tmpDir('aos-sec-home-'));
    const spies = [vi.spyOn(fs, 'existsSync'), vi.spyOn(fs, 'statSync'), vi.spyOn(fs, 'lstatSync')];
    for (const raw of [unc, '\\\\?\\C:\\x', '\\\\.\\pipe\\x', 'C:relative', 'relative\\x', 'C:\\x\\con', 'C:\\x\\name.', 'C:\\x\\ads:stream']) expect(projectRootProblem(raw, places)).toBeTruthy();
    expect(spies.flatMap((s) => s.mock.calls)).toEqual([]);
  });

  it('an import needs the approval token, refuses a bad project folder whole, and keeps what only the owner sets', async () => {
    const { app, ctx } = testApp();
    await call(app, 'POST', '/api/projects', { name: 'Kept', kind: 'code' });
    const bundle = (await call(app, 'GET', '/api/export')).json;
    const was = JSON.stringify(ctx.store.state.projects);
    // without the token: refused, nothing changes
    expect((await call(app, 'POST', '/api/import', bundle)).status).toBe(403);
    expect(JSON.stringify(ctx.store.state.projects)).toBe(was);
    // a project on another machine: refused whole, before any look at that path
    const far = { ...bundle, workspace: { ...bundle.workspace, projects: [...bundle.workspace.projects, { id: 'proj_far', name: 'Far', kind: 'code', rootPath: unc }] } };
    const refused = await looks(() => call(app, 'POST', '/api/import', far, owner(ctx)));
    expect(refused.value.status).toBe(400);
    expect(refused.value.json.error).toMatch(/^Nothing was imported\. "Far": .*network or device paths/);
    expect(refused.paths.filter((p) => /^[\\/]{2}/.test(p))).toEqual([]);
    expect(JSON.stringify(ctx.store.state.projects)).toBe(was);
    // what only the owner sets stays; the file's repository is read again; a waiting proposal says it was imported
    ctx.store.mutate((s) => { s.preferences.vaultWritable = ['Notes']; s.preferences.agentDefaults = { access: 'standard' }; s.preferences.setup = { outcome: 'finished', at: '2026-11-11T00:00:00.000Z' }; });
    const site = tmpDir('aos-sec-import-');
    const sent = { ...bundle, workspace: { ...bundle.workspace,
      projects: [{ id: 'proj_site', name: 'Site', kind: 'code', rootPath: site, repo: { rootPath: unc, commonDir: unc, observedAt: 'x' } }],
      sessions: [{ id: 's1', provider: 'claude', cwd: unc, source: 'manual', observation: { kind: 'recorded', observedAt: 'x' }, createdAt: 'x' }, { id: 's2', provider: 'claude', cwd: site, source: 'manual', observation: { kind: 'recorded', observedAt: 'x' }, createdAt: 'x' }],
      memoryProposals: [{ id: 'm1', targetNotePath: 'N.md', baseHash: 'h', section: null, originalExcerpt: '', proposedText: 'x', reason: 'r', source: { origin: 'user', name: 'you' }, status: 'proposed', createdAt: 'x', updatedAt: 'x', by: { kind: 'agent', id: 'a', runtime: 'claude', title: 'T' } }],
      preferences: { reducedMotion: 'on', selectedProjectId: 'proj_site', vaultWritable: ['.obsidian'], agentDefaults: { access: 'standard', network: 'on', approvals: 'trusted' }, setup: { outcome: 'dismissed', at: 'x' }, extra: 'dropped' } } };
    const ok = await call(app, 'POST', '/api/import', sent, owner(ctx));
    expect(ok.status).toBe(200);
    const s = ctx.store.state;
    expect(s.projects).toHaveLength(1);
    expect(s.projects[0]!.rootPath).toBe(path.resolve(site));
    expect(s.projects[0]!.repo).toBeUndefined();
    expect(s.sessions.find((x) => x.id === 's1')!.cwd).toBeUndefined();
    expect(s.sessions.find((x) => x.id === 's2')!.cwd).toBe(site);
    expect(s.memoryProposals[0]!.source.origin).toBe('imported');
    expect(s.memoryProposals[0]!.by).toBeUndefined();
    expect(s.preferences).toEqual({ reducedMotion: 'on', selectedProjectId: 'proj_site', vaultWritable: ['Notes'], agentDefaults: { access: 'standard' }, setup: { outcome: 'finished', at: '2026-11-11T00:00:00.000Z' } });
  });

  it('an older export whose project folder is gone is still imported, the project kept with its folder and named (review of 2026-11-11, item 3)', async () => {
    const { app, ctx } = testApp();
    const bundle = (await call(app, 'GET', '/api/export')).json;
    const here = tmpDir('aos-sec-here-'), gone = path.join(tmpDir('aos-sec-gone-'), 'deleted since the export');
    const sent = { ...bundle, workspace: { ...bundle.workspace, projects: [{ id: 'proj_here', name: 'Here', kind: 'code', rootPath: here }, { id: 'proj_gone', name: 'Gone', kind: 'code', rootPath: gone }] } };
    const ok = await call(app, 'POST', '/api/import', sent, owner(ctx));
    expect(ok.status).toBe(200);
    expect(ok.json.missingFolders).toEqual(['Gone']);
    expect(ok.json.notice).toMatch(/1 project folder is not on this PC \(Gone\); that project is kept with the folder as it was/);
    expect(ctx.store.state.projects.map((p) => [p.name, p.rootPath])).toEqual([['Here', path.resolve(here)], ['Gone', path.resolve(gone)]]);
    // a hazard still refuses the whole file
    const far = { ...sent, workspace: { ...sent.workspace, projects: [...sent.workspace.projects, { id: 'proj_far', name: 'Far', kind: 'code', rootPath: unc }] } };
    expect((await call(app, 'POST', '/api/import', far, owner(ctx))).status).toBe(400);
    expect(ctx.store.state.projects.map((p) => p.name)).toEqual(['Here', 'Gone']);
  });
});

describe('the later reviews\' leftovers', () => {
  it('the graphify root file\'s text is checked before anything is looked up', () => {
    const out = tmpDir('aos-sec-graph-'), graph = path.join(out, 'graph.json');
    fs.writeFileSync(graph, '{}');
    const looked = vi.spyOn(fs, 'existsSync'), lstat = vi.spyOn(fs, 'lstatSync');
    for (const text of ['\\\\203.0.113.9\\share', '//203.0.113.9/share', '\\\\?\\UNC\\h\\s', 'C:relative', 'relative']) {
      fs.writeFileSync(path.join(out, '.graphify_root'), text);
      expect(readGraphifyRoot(graph)).toBeUndefined();
    }
    expect([...looked.mock.calls, ...lstat.mock.calls].map((c) => String(c[0])).filter((p) => /^[\\/]{2}/.test(p))).toEqual([]);
    const real = tmpDir('aos-sec-scanned-');
    fs.writeFileSync(path.join(out, '.graphify_root'), real);
    expect(readGraphifyRoot(graph)?.toLowerCase()).toBe(fs.realpathSync.native(real).toLowerCase());
  });

  it('Claude\'s Read and Grok\'s and Hermes\' read follow the search rule: the app\'s code is read, its private stores are not', () => {
    const appRoot = tmpDir('aos-sec-app-'), dataDir = tmpDir('aos-sec-data-'), work = tmpDir('aos-sec-work-'), home = tmpDir('aos-sec-home-');
    fs.mkdirSync(path.join(appRoot, 'server'));
    const code = path.join(appRoot, 'server', 'app.ts'), state = path.join(dataDir, 'workspace.json');
    fs.writeFileSync(code, 'export {};\n');
    fs.writeFileSync(state, '{}');
    const config: ManagedConfig = { model: 'm', policy: 'review', access: 'standard', trustRuntime: true };
    const spec: RuntimeSpec = { osId: 'o', actionId: 'a', cwd: work, text: 't', config, protectedRoots: [appRoot, dataDir], searchProtected: [{ path: dataDir, what: 'Lattice Aspect\'s data' }] };
    expect(readClosed(spec)).toEqual([dataDir]);
    expect(readClosed({ protectedRoots: [appRoot, dataDir] })).toEqual([appRoot, dataDir]);
    expect(claudeToolAllowed(spec, 'Read', { file_path: code })).toBeUndefined();
    expect(claudeToolAllowed(spec, 'Grep', { path: path.join(appRoot, 'server'), pattern: 'x' })).toBeUndefined();
    expect(claudeToolAllowed(spec, 'Read', { file_path: state })).toMatch(/protected/);
    const ask = (p: string) => acpAnswer({ approvals: 'trusted', kind: 'read', locations: [{ path: p }], roots: [work], protectedRoots: [appRoot, dataDir], searchProtected: [{ path: dataDir, what: 'Lattice Aspect\'s data' }], home, writes: false });
    expect(ask(code)).toMatchObject({ answer: 'allow' });
    expect(ask(state)).toMatchObject({ answer: 'refuse' });
    // a change of the app's code is still refused
    expect(acpAnswer({ approvals: 'trusted', kind: 'edit', locations: [{ path: code }], roots: [work], protectedRoots: [appRoot, dataDir], searchProtected: [{ path: dataDir, what: 'Lattice Aspect\'s data' }], home, writes: true })).toMatchObject({ answer: 'refuse' });
  });

  it('a share of this PC reached by one of its own addresses or names is this PC\'s', () => {
    const addresses = ownAddresses({ eth: [{ address: '192.168.1.5', family: 'IPv4', internal: false, netmask: '255.255.255.0', mac: '00:00:00:00:00:00', cidr: null }, { address: 'fe80::1ff:fe23:4567:890a', family: 'IPv6', scopeid: 3, internal: false, netmask: 'ffff:ffff:ffff:ffff::', mac: '00:00:00:00:00:00', cidr: null }] } as unknown as ReturnType<typeof os.networkInterfaces>);
    expect(addresses).toEqual(expect.arrayContaining(['192.168.1.5', 'fe80--1ff-fe23-4567-890a.ipv6-literal.net', 'fe80--1ff-fe23-4567-890as3.ipv6-literal.net']));
    for (const host of ['192.168.1.5', 'FE80--1FF-FE23-4567-890AS3.ipv6-literal.net', 'mypc', 'MYPC.corp.example', 'localhost', '127.0.0.2', '0--1.ipv6-literal.net']) expect(ownHost(host, ['MYPC'], addresses)).toBe(true);
    for (const host of ['192.168.1.6', 'otherpc', 'mypc-2']) expect(ownHost(host, ['MYPC'], addresses)).toBe(false);
  });
});

describe('M3: the app\'s own folders', () => {
  it('names only accounts other than the owner, SYSTEM and Administrators', () => {
    const me = 'S-1-5-21-1-2-3-1001';
    expect(othersFrom([{ sid: me }, { sid: 'S-1-5-18' }, { sid: 'S-1-5-32-544' }, { sid: 'S-1-3-0' }, { sid: 'S-1-5-11', name: 'NT AUTHORITY\\Authenticated Users' }, { sid: 'S-1-5-32-545' }, { sid: 'S-1-5-11' }, { sid: 'not a sid' }], me)).toEqual([{ sid: 'S-1-5-11', name: 'NT AUTHORITY\\Authenticated Users' }, { sid: 'S-1-5-32-545', name: 'S-1-5-32-545' }]);
    expect(ownerOnlyArgs('C:\\x', me)).toEqual(['C:\\x', '/inheritance:r', '/grant:r', `*${me}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F']);
  });

  it.skipIf(!WIN)('a folder the app makes inside one every account may change is its owner\'s alone; one already there is left as it is', async () => {
    const parent = tmpDir('aos-sec-acl-');
    // a stand-in for C:\ (Authenticated Users: Modify, inherited by what is made in it)
    expect(spawnSync(systemTool('icacls.exe'), [parent, '/grant', '*S-1-5-11:(OI)(CI)M'], { windowsHide: true, timeout: 15_000 }).status).toBe(0);
    const plain = path.join(parent, 'plain');
    fs.mkdirSync(plain);
    expect((await othersWithAccess(plain))?.map((o) => o.sid)).toContain('S-1-5-11');
    // where a data folder is first made: loadConfig, on a real start (review of 2026-11-11, item 2: the call at start found
    // the folder loadConfig had just made and changed nothing)
    const data = path.join(parent, 'data');
    expect(loadConfig({ dataDir: data }, { ownerOnlyData: true }).dataDir.toLowerCase()).toBe(data.toLowerCase());
    expect(await othersWithAccess(data)).toEqual([]);
    fs.writeFileSync(path.join(data, 'page.key.stand-in'), 'x');
    expect(await othersWithAccess(path.join(data, 'page.key.stand-in'))).toEqual([]);
    // a test's or a fixture's folder (no ownerOnlyData) is made as before, and a folder that is there is never changed
    const fixture = path.join(parent, 'fixture-data');
    loadConfig({ dataDir: fixture });
    expect((await othersWithAccess(fixture))?.map((o) => o.sid)).toContain('S-1-5-11');
    loadConfig({ dataDir: plain }, { ownerOnlyData: true });
    expect((await othersWithAccess(plain))?.map((o) => o.sid)).toContain('S-1-5-11');
    expect(makeOwnerOnlyFolder(plain)).toEqual({ state: 'existed' });
    expect(makeOwnerOnlyFolder(path.join(parent, 'direct'))).toEqual({ state: 'restricted' });
  });
});
