import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { tmpDir } from './helpers.js';
import { freePort, RELEASE, repoRoot } from './release-standin.js';
import { snapshotReporter } from '../system/snapshots.js';
// @ts-expect-error plain JavaScript script, not part of the server build
import { applyPrune, defaultBackups, dirtyPaths, distFingerprint, measure, pinSnapshot, prunePlan, pruneReport } from '../../scripts/release-prune.mjs';

/**
 * Pruning install snapshots (upgrade plan 1.6, 2026-11-10): scripts/release-prune.mjs, `release.mjs prune` and `pin`, and
 * the app's reading of what a prune would free. Every backups folder here is one the test made in its own TEMP, with
 * snapshot folders written by hand; the real backups folder is never named, read or touched, and every command the test
 * runs has a time limit.
 */
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8', windowsHide: true, timeout: 30_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }).trim();
const write = (file: string, text: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const sha = (text: string) => crypto.createHash('sha256').update(text).digest('hex');
/** Every file under a folder, with its size: what must be unchanged when nothing was deleted. Links are named, never followed. */
function census(dir: string, base = dir, out: Record<string, number | 'link'> = {}): Record<string, number | 'link'> {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name), rel = path.relative(base, full).replace(/\\/g, '/');
    if (e.isSymbolicLink()) out[rel] = 'link';
    else if (e.isDirectory()) census(full, base, out);
    else out[rel] = fs.statSync(full).size;
  }
  return out;
}

interface Stage { root: string; repo: string; backups: string; outside: string; current: string; names: Record<string, string> }
interface Snap { label?: string; from?: string; status?: string; source?: Record<string, string>; delivered?: string | true; pin?: string | true; manifest?: boolean }

function snapshot(stage: Stage, name: string, s: Snap = {}): string {
  const dir = path.join(stage.backups, name), label = s.label ?? name.replace(/^\d{8}-\d{6}-/, '');
  const source = s.source ?? { 'tracked.txt': 'current\n' };
  for (const [rel, text] of Object.entries(source)) write(path.join(dir, 'source', rel), text);
  write(path.join(dir, 'dist-before', 'server', 'app.js'), `// the build before ${name}\n${'x'.repeat(2000)}\n`);
  write(path.join(dir, 'git-status.txt'), s.status ?? '');
  if (s.manifest !== false) write(path.join(dir, 'manifest.json'), JSON.stringify({ at: new Date().toISOString(), label, repo: s.from ?? stage.repo, data: path.join(stage.repo, 'data'), source: Object.fromEntries(Object.entries(source).map(([rel, text]) => [rel, sha(text)])) }));
  if (s.delivered) write(path.join(dir, 'delivered.json'), JSON.stringify({ at: new Date().toISOString(), dist: s.delivered === true ? 'f'.repeat(64) : s.delivered }));
  if (s.pin) write(path.join(dir, 'pinned.json'), JSON.stringify({ at: new Date().toISOString(), ...(s.pin === true ? {} : { note: s.pin }) }));
  return dir;
}

/**
 * A checkout and a backups folder with one snapshot for each rule. With --keep 2 and --pin <named>, exactly three are
 * to go: the plain old one, the one whose uncommitted file is still in the checkout, and the one whose uncommitted file
 * was committed since.
 */
function makeStage(): Stage {
  const root = tmpDir('aos-prune-'), repo = path.join(root, 'checkout'), backups = path.join(root, 'backups'), outside = path.join(root, 'outside');
  fs.mkdirSync(repo, { recursive: true }); fs.mkdirSync(backups); write(path.join(outside, 'precious.txt'), 'not a snapshot\'s to delete\n');
  git(repo, 'init', '-q', '-b', 'main');
  write(path.join(repo, '.gitignore'), 'dist/\ndata/\n');
  write(path.join(repo, 'tracked.txt'), 'line one\nline two\n');
  git(repo, 'add', '.'); git(repo, 'commit', '-q', '-m', 'first');
  write(path.join(repo, 'tracked.txt'), 'current\n');
  git(repo, 'add', '.'); git(repo, 'commit', '-q', '-m', 'second');
  write(path.join(repo, 'notes.md'), 'still here, never committed\n');
  write(path.join(repo, 'dist', 'server', 'app.js'), '// the build installed now\n');
  write(path.join(repo, 'dist', 'client', 'index.html'), '<title>now</title>\n');
  const stage: Stage = { root, repo, backups, outside, current: distFingerprint(path.join(repo, 'dist')) as string, names: {} };
  const n = stage.names;
  n.plain = '20260101-000001-pre-install'; snapshot(stage, n.plain);
  n.pinned = '20260102-000001-pre-install'; snapshot(stage, n.pinned, { pin: 'the build before the big change' });
  n.named = '20260103-000001-pre-install'; snapshot(stage, n.named);
  n.current = '20260104-000001-pre-install'; snapshot(stage, n.current, { delivered: stage.current });
  // changed when the snapshot was taken, and those bytes are in no commit and not in the checkout now
  n.unique = '20260105-000001-pre-install'; snapshot(stage, n.unique, { status: ' M tracked.txt\n', source: { 'tracked.txt': 'work that was never committed\n' } });
  // untracked then, and the checkout still has the same bytes
  n.inCheckout = '20260106-000001-pre-install'; snapshot(stage, n.inCheckout, { status: '?? notes.md\n', source: { 'tracked.txt': 'current\n', 'notes.md': 'still here, never committed\n' } });
  // changed then, committed since: the snapshot has the checkout's CRLF, the commit has LF
  n.committed = '20260107-000001-pre-install'; snapshot(stage, n.committed, { status: ' M tracked.txt\n D gone.txt\n', source: { 'tracked.txt': 'line one\r\nline two\r\n' } });
  n.elsewhere = '20260108-000001-pre-install'; snapshot(stage, n.elsewhere, { from: path.join(root, 'another-checkout') });
  n.lastDelivered = '20260109-000001-pre-install'; snapshot(stage, n.lastDelivered, { delivered: true });
  n.newer = '20260110-000001-pre-install'; snapshot(stage, n.newer);
  n.newest = '20260111-000001-pre-install'; snapshot(stage, n.newest);
  n.label = '20260101-000002-before-the-redesign'; snapshot(stage, n.label);
  // an old automatic one with a junction in it: never deleted, so nothing is ever deleted through the link
  n.linked = '20260101-000003-pre-install';
  fs.symlinkSync(outside, path.join(snapshot(stage, n.linked), 'source', 'linked'), 'junction');
  // not snapshots: a restore point, a folder kept by hand, a bundle, and a folder that only has a snapshot's name
  write(path.join(backups, '20260101-000004-rollback-restore-point', 'rollback.json'), '{}');
  write(path.join(backups, '_kept-by-hand', 'share.zip'), 'zip');
  write(path.join(backups, '20260101-main.bundle'), 'bundle');
  n.noManifest = '20260101-000005-pre-install'; snapshot(stage, n.noManifest, { manifest: false });
  return stage;
}

type Ran = { code: number | null; out: string };
function release(stage: Stage, args: string[], opts: { repo?: string; backups?: string | null } = {}): Ran {
  const backups = opts.backups === null ? [] : ['--backups', opts.backups ?? stage.backups];
  const r = spawnSync(process.execPath, [RELEASE, ...args, ...backups, '--repo', opts.repo ?? stage.repo, '--data', path.join(stage.repo, 'data'), '--no-shell', '--lease-wait', '0'], { cwd: stage.root, encoding: 'utf8', timeout: 90_000, windowsHide: true, env: { ...process.env, NODE_NO_WARNINGS: '1', LOCALAPPDATA: path.join(stage.root, 'localappdata') } }); // LOCALAPPDATA: release.mjs reads the installed app's folder from it; a stage has none
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}
const present = (stage: Stage) => fs.readdirSync(stage.backups).sort();
const toGo = (stage: Stage) => [stage.names.plain!, stage.names.inCheckout!, stage.names.committed!].sort();

describe('release.mjs prune', () => {
  it('lists what it would delete and keeps what the rules keep, each with why; without --apply nothing is deleted', () => {
    const stage = makeStage(), n = stage.names, before = census(stage.backups);
    const ran = release(stage, ['prune', '--keep', '2', '--pin', n.named!]);
    expect(ran.code).toBe(0);
    expect(ran.out).toContain(`Snapshots in ${stage.backups}: 13 (12 automatic install snapshots, 1 named)`);
    expect(ran.out).toMatch(/4 other entries are not snapshots and are never touched \([^)]+\): /);
    for (const [name, why] of [
      [n.newest, 'one of the newest 2'], [n.newer, 'one of the newest 2'],
      [n.lastDelivered, 'the last install that completed rolls back to it'],
      [n.current, 'the build now in dist was installed after it, and rolls back to it'],
      [n.pinned, 'pinned: the build before the big change'],
      [n.named, 'named with --pin'],
      [n.elsewhere, `taken from another checkout (${path.join(stage.root, 'another-checkout')})`],
      [n.unique, 'holds uncommitted work that is in no commit and not in the checkout now: tracked.txt'],
      [n.linked, 'holds a link (source\\linked): nothing is deleted through one'],
    ] as const) expect(ran.out).toMatch(new RegExp(`^  ${name}\\s+\\S+ \\S+\\s+${why.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm'));
    expect(ran.out).toContain('Automatic snapshots kept: 9');
    // exactly the three, in the order of their names (newest first), and nothing else below that line
    const would = ran.out.slice(ran.out.indexOf('Would delete: 3 ('));
    expect(would.split('\n').filter((l) => /^ {2}\d{8}-/.test(l)).map((l) => l.trim().split(/\s+/)[0])).toEqual(toGo(stage).reverse());
    expect(ran.out).toContain('Dry run: nothing was deleted.');
    expect(ran.out).toContain(`To delete these 3: node scripts/release.mjs prune --keep 2 --pin ${n.named} --repo "${stage.repo}" --data "${path.join(stage.repo, 'data')}" --backups "${stage.backups}" --no-shell --apply`);
    // not a file is gone or changed, no record was written, and no lease was taken
    expect(census(stage.backups)).toEqual(before);
    expect(fs.existsSync(path.join(process.env.AOS_LEASES_DIR!, 'log.jsonl'))).toBe(false);
  }, 120_000);

  it('--apply deletes exactly what the dry run listed, under the exclusive lease, and leaves the rest whole', () => {
    const stage = makeStage(), n = stage.names, before = census(stage.backups);
    const ran = release(stage, ['prune', '--keep', '2', '--pin', n.named!, '--apply']);
    expect(ran.code).toBe(0);
    expect(ran.out).toContain('Lease taken: exclusive.');
    expect(ran.out).toMatch(/Deleted 3 snapshots, [\d.]+ kB\./);
    expect(present(stage)).toEqual([...Object.values(n).filter((name) => !toGo(stage).includes(name)), '20260101-000004-rollback-restore-point', '_kept-by-hand', '20260101-main.bundle', 'prune-log.jsonl'].sort());
    // every file that was not in one of the three is byte-for-byte where it was
    const after = census(stage.backups), expected = Object.fromEntries(Object.entries(before).filter(([rel]) => !toGo(stage).some((name) => rel.startsWith(`${name}/`))));
    delete after['prune-log.jsonl'];
    expect(after).toEqual(expected);
    // the junction in a kept snapshot is still a link, and what it points at was never entered
    expect(fs.lstatSync(path.join(stage.backups, n.linked!, 'source', 'linked')).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(path.join(stage.outside, 'precious.txt'), 'utf8')).toBe('not a snapshot\'s to delete\n');
    const log = fs.readFileSync(path.join(stage.backups, 'prune-log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(log).toHaveLength(1);
    expect(log[0].deleted.map((d: { name: string }) => d.name).sort()).toEqual(toGo(stage));
    expect(log[0]).toMatchObject({ keep: 2, left: [] });
    const lease = fs.readFileSync(path.join(process.env.AOS_LEASES_DIR!, 'log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((e) => e.label === 'prune install snapshots');
    expect(lease.map((e) => [e.event, e.class])).toEqual([['granted', 'exclusive'], ['released', 'exclusive']]);
    // a second run has nothing left to delete
    const again = release(stage, ['prune', '--keep', '2', '--pin', n.named!, '--apply']);
    expect(again.code).toBe(0);
    expect(again.out).toContain('Nothing to delete.');
  }, 120_000);

  it('refuses a --keep that is no count, and an --apply whose --pin names no snapshot; a missing folder deletes nothing', () => {
    const stage = makeStage(), before = census(stage.backups);
    for (const keep of ['0', '-3', 'many', '2.5']) {
      const ran = release(stage, ['prune', '--keep', keep, '--apply']);
      expect([ran.code, ran.out.includes('--keep must be a whole number of snapshots to keep, 1 or more. Nothing was deleted.')]).toEqual([2, true]);
    }
    const typo = release(stage, ['prune', '--keep', '2', '--pin', '20260103-000001-pre-instal', '--apply']);
    expect(typo.code).toBe(2);
    expect(typo.out).toContain('--pin names no snapshot');
    expect(typo.out).toContain('Refused: a --pin names no snapshot, so nothing was deleted.');
    // the same typing error in a dry run is said, and is no refusal
    const dry = release(stage, ['prune', '--keep', '2', '--pin', '20260103-000001-pre-instal']);
    expect([dry.code, dry.out.includes('--pin names no snapshot'), dry.out.includes('Dry run: nothing was deleted.')]).toEqual([0, true, true]);
    const nowhere = release(stage, ['prune', '--apply'], { backups: path.join(stage.root, 'no-such-folder') });
    expect(nowhere.code).toBe(2);
    expect(nowhere.out).toMatch(/Refused: The backups folder .*no-such-folder cannot be read \(ENOENT\)\. Nothing was deleted\./);
    expect(census(stage.backups)).toEqual(before);
  }, 120_000);

  it('run for another checkout than the snapshots were taken from, it deletes none; without --backups it looks where the environment says', () => {
    const stage = makeStage(), n = stage.names, before = census(stage.backups), other = path.join(stage.root, 'a-worktree');
    fs.mkdirSync(other);
    const ran = release(stage, ['prune', '--keep', '1', '--apply'], { repo: other });
    expect(ran.code).toBe(0);
    expect(ran.out).toContain('Nothing to delete.');
    expect(ran.out).toContain(`${n.plain}`);
    expect(ran.out).toContain(`taken from another checkout (${stage.repo})`);
    expect(census(stage.backups)).toEqual(before);
    // every test file has a backups folder of its own in the environment, which is where a run without --backups looks
    expect(defaultBackups()).toBe(process.env.AGENTIC_OS_BACKUPS);
    expect(process.env.AGENTIC_OS_BACKUPS).toContain('aos-vt-');
    const bare = release(stage, ['prune', '--apply'], { backups: null });
    expect(bare.code).toBe(2);
    expect(bare.out).toMatch(/Refused: The backups folder .*aos-vt-.*backups cannot be read \(ENOENT\)\. Nothing was deleted\./);
    expect(fs.readFileSync(RELEASE, 'utf8')).toContain("const backups = path.resolve(opt('backups', defaultBackups()));");
  }, 120_000);

  it('looks beside the main checkout when nothing names the backups folder, with no folder of one PC written in (upgrade plan 5.1)', () => {
    const plain = path.join(tmpDir('aos-prune-default-'), 'my-checkout');
    fs.mkdirSync(plain);
    expect(defaultBackups({}, plain)).toBe(path.join(path.dirname(plain), 'my-checkout-Backups'));
    const main = path.join(tmpDir('aos-prune-main-'), 'tools-aos'), wt = path.join(path.dirname(main), 'wt');
    fs.mkdirSync(main);
    const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd, stdio: 'ignore', timeout: 30_000, windowsHide: true });
    git(main, 'init', '-q');
    git(main, 'commit', '-q', '--allow-empty', '-m', 'x');
    git(main, 'worktree', 'add', '-q', wt);
    // a worktree's run finds the same folder as its main checkout's
    expect(path.resolve(defaultBackups({}, wt)).toLowerCase()).toBe(path.resolve(path.dirname(main), 'tools-aos-Backups').toLowerCase());
    expect(defaultBackups({ AGENTIC_OS_BACKUPS: 'X:\\named' }, wt)).toBe('X:\\named');
    expect(fs.readFileSync(path.join(repoRoot, 'scripts', 'release-prune.mjs'), 'utf8')).not.toMatch(/Agentic-OS-Backups'/);
  });

  it('pin writes the pin file, which keeps a snapshot out of every prune; it pins nothing that is not a snapshot', () => {
    const stage = makeStage(), n = stage.names;
    const ran = release(stage, ['pin', n.plain!, '--note', 'the last build with the old outbox']);
    expect(ran.code).toBe(0);
    expect(ran.out).toContain(`Pinned: ${path.join(stage.backups, n.plain!)}`);
    expect(JSON.parse(fs.readFileSync(path.join(stage.backups, n.plain!, 'pinned.json'), 'utf8'))).toMatchObject({ at: expect.any(String), note: 'the last build with the old outbox' });
    // by its path as well as its name
    expect(release(stage, ['pin', path.join(stage.backups, n.inCheckout!)]).code).toBe(0);
    const pruned = release(stage, ['prune', '--keep', '2', '--pin', n.named!, '--apply']);
    expect(pruned.out).toMatch(new RegExp(`^  ${n.plain}\\s+\\S+ \\S+\\s+pinned: the last build with the old outbox$`, 'm'));
    expect(pruned.out).toMatch(/Deleted 1 snapshot, /);
    expect(fs.existsSync(path.join(stage.backups, n.plain!, 'manifest.json'))).toBe(true);
    expect(fs.existsSync(path.join(stage.backups, n.inCheckout!, 'manifest.json'))).toBe(true);
    expect(fs.existsSync(path.join(stage.backups, n.committed!))).toBe(false);
    for (const bad of ['_kept-by-hand', '20260101-000004-rollback-restore-point', n.noManifest!, '20991231-000000-pre-install', path.join(stage.outside, n.newest!), '..']) {
      const refused = release(stage, ['pin', bad]);
      expect([refused.code, /Nothing was written\./.test(refused.out)]).toEqual([2, true]);
    }
    expect(fs.existsSync(path.join(stage.backups, '_kept-by-hand', 'pinned.json'))).toBe(false);
    expect(fs.readdirSync(stage.outside)).toEqual(['precious.txt']);
  }, 120_000);
});

describe('the plan itself', () => {
  it('the module and the command agree, and its build fingerprint is the one release.mjs status prints', async () => {
    const stage = makeStage(), n = stage.names;
    const plan = prunePlan({ backups: stage.backups, repo: stage.repo, keep: 2, pins: [n.named], currentDist: stage.current });
    expect(plan.snapshots.filter((s: { keep: boolean }) => !s.keep).map((s: { name: string }) => s.name).sort()).toEqual(toGo(stage));
    expect(plan.other.map((o: { name: string; kind: string }) => [o.name, o.kind]).sort()).toEqual([['20260101-000004-rollback-restore-point', 'restore point'], ['20260101-000005-pre-install', 'folder'], ['20260101-main.bundle', 'file'], ['_kept-by-hand', 'folder']]);
    expect(plan.totals).toMatchObject({ snapshots: 13, automatic: 12, named: 1, keepCount: 10, deleteCount: 3, measured: true });
    // a size is the sum of the files, counted without following the junction
    const one = measure(path.join(stage.backups, n.linked));
    expect(one).toMatchObject({ complete: true, links: [path.join('source', 'linked')], files: 4 });
    expect(one.bytes).toBe(Object.values(census(path.join(stage.backups, n.linked))).reduce<number>((sum, v) => sum + (v === 'link' ? 0 : v), 0));
    expect(plan.totals.deleteBytes).toBe(toGo(stage).reduce((sum, name) => sum + measure(path.join(stage.backups, name)).bytes, 0));
    // with no checkout named there is nothing to compare a snapshot with, so none is to go
    const blind = prunePlan({ backups: stage.backups, keep: 2, pins: [n.named], currentDist: stage.current });
    expect(blind.snapshots.filter((s: { keep: boolean }) => !s.keep)).toEqual([]);
    expect(blind.snapshots.find((s: { name: string }) => s.name === n.plain).reasons).toEqual(['no checkout was named to compare it with']);
    const status = release(stage, ['status', '--port', String(await freePort())]);
    expect(status.out).toContain(`dist ${stage.current.slice(0, 16)}…`);
  }, 120_000);

  it('reads the paths git status names: quoted ones, the new side of a rename, and no deletions or ignored entries', () => {
    expect(dirtyPaths(' M a.txt\n?? new file.md\nR  old.txt -> moved/new.txt\n D gone.txt\nD  staged-gone.txt\n!! dist/\nA  "caf\\303\\251 \\"x\\".txt"\n\nMM both.ts\n')).toEqual(['a.txt', 'new file.md', 'moved/new.txt', 'café "x".txt', 'both.ts']);
  });

  it('checks each folder again before it deletes: one pinned after the plan, one whose manifest is gone and every one the plan never measured are left', () => {
    const stage = makeStage(), n = stage.names;
    const plan = prunePlan({ backups: stage.backups, repo: stage.repo, keep: 2, pins: [n.named], currentDist: stage.current });
    pinSnapshot({ backups: stage.backups, snapshot: n.plain });
    fs.rmSync(path.join(stage.backups, n.inCheckout, 'manifest.json'));
    const done = applyPrune(plan);
    expect(done.deleted.map((d: { name: string }) => d.name)).toEqual([n.committed]);
    expect(done.left).toEqual([{ name: n.inCheckout, why: 'its manifest no longer says it is an automatic snapshot' }, { name: n.plain, why: 'it was pinned meanwhile' }]);
    expect(fs.existsSync(path.join(stage.backups, n.plain, 'source', 'tracked.txt'))).toBe(true);
    // a plan made without sizes knows of no link, so it deletes nothing at all
    const unmeasured = makeStage(), quick = prunePlan({ backups: unmeasured.backups, repo: unmeasured.repo, keep: 2, sizes: false, currentDist: unmeasured.current }), before = census(unmeasured.backups);
    // (five: without a look inside, the old one that holds a junction reads as one to go)
    expect(quick.totals).toMatchObject({ deleteCount: 5, measured: false });
    const none = applyPrune(quick);
    expect(none.deleted).toEqual([]);
    expect(none.left.map((l: { why: string }) => l.why)).toEqual(Array(5).fill('it was not measured whole, so it is not known to hold no link'));
    expect(fs.readFileSync(path.join(unmeasured.outside, 'precious.txt'), 'utf8')).toBe('not a snapshot\'s to delete\n');
    const after = census(unmeasured.backups);
    delete after['prune-log.jsonl'];
    expect(after).toEqual(before);
  }, 120_000);
});

describe('what the app says about the snapshots', () => {
  it('counts and sizes them and says what a prune to the newest 10 would free, from the same plan the command makes; it changes nothing', async () => {
    const stage = makeStage(), before = census(stage.backups);
    const report = snapshotReporter({ module: path.join(repoRoot, 'scripts', 'release-prune.mjs'), repo: stage.repo, backups: stage.backups, keep: 2 });
    let r = await report();
    for (const t0 = Date.now(); r.measuring && Date.now() - t0 < 30_000;) { await new Promise((resolve) => setTimeout(resolve, 100)); r = await report(); }
    const plan = prunePlan({ backups: stage.backups, repo: stage.repo, keep: 2, currentDist: stage.current });
    // without a --pin the snapshot that was only named in one is to go as well
    expect(plan.totals.deleteCount).toBe(4);
    expect(r).toMatchObject({ available: true, dir: stage.backups, keep: 2, snapshots: 13, automatic: 12, named: 1, measured: true, otherEntries: 4, bytes: plan.totals.bytes, otherBytes: plan.totals.otherBytes, prune: { count: 4, bytes: plan.totals.deleteBytes }, kept: { newest: 2, named: 1, pinned: 1, rollback: 2, uncommitted: 1, otherCheckout: 1, link: 1 }, command: 'node scripts/release.mjs prune --keep 2' });
    expect(pruneReport({ backups: stage.backups, repo: stage.repo, keep: 2 })).toMatchObject({ deleteCount: 4, deleteBytes: plan.totals.deleteBytes });
    // the answer is kept: a second ask within its time is the same object's worth, with no new walk needed
    expect(await report()).toEqual(r);
    expect(census(stage.backups)).toEqual(before);
  }, 120_000);
});
