import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { NO_PAGE_KEY, call, testApp, tmpDir } from './helpers.js';
import { BUILD_MANIFEST_FILE, buildManifestSchema, buildReceiptSchema, canonicalJson as sharedCanonical, checkReceiptSchema, loadedIdentitySchema } from '../../shared/build-identity.js';
import { buildFacts, buildIdOf as serviceBuildId, captureLoadedIdentity, compiledManifestFile, ensureInstance as serviceInstance, listBuildManifests, listCheckReceipts, listInstallReceipts, loadedIdentity, readInstance, readLoadedIdentity, readManifestFile } from '../system/build-records.js';
import { healthChecks, type HealthSources } from '../health/checks.js';
import { codeStamp } from '../mcp-gateway/status.js';
import { buildStamp as viteStamp } from '../../client/vite.config.js';
// @ts-expect-error plain JavaScript script, not part of the server build
import * as identity from '../../scripts/build-identity.mjs';
// @ts-expect-error plain JavaScript script, not part of the server build
import { identityVerdict, observedBuild } from '../../scripts/release-restart.mjs';

/**
 * Build identity (Issues and Releases A2, 2026-11-19): the two-stage hashing, the canonical JSON both sides share, the
 * frozen source, the records and receipts, the instance, rollback compatibility, the identity a service loads once, and
 * the Build check. Everything runs on folders and repositories of this file's own; no real data folder, backups folder or
 * build is touched, and the builds here are a fixture build function (a few files copied into dist), not npm run build.
 */
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@localhost', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 30_000 }).trim();
const sha = (text: string) => identity.sha256(text) as string;
const hex = (c: string) => c.repeat(64);

/** A small repository: CRLF text in a checkout that converts line endings, as on Windows, an ignored folder and one commit. */
function repoFixture(): string {
  const repo = tmpDir('aos-bi-repo-');
  git(repo, 'init', '-q');
  git(repo, 'config', 'core.autocrlf', 'true');
  fs.writeFileSync(path.join(repo, '.gitignore'), 'dist/\nignored/\n');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'app.txt'), 'line one\r\nline two\r\n');
  fs.writeFileSync(path.join(repo, 'src', 'gone.txt'), 'to be deleted\r\n');
  fs.writeFileSync(path.join(repo, 'src', 'keep.txt'), 'kept as it is\r\n');
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'fixture-app', version: '1.0.0' }));
  fs.mkdirSync(path.join(repo, 'shared'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'shared', 'data-schemas.json'), JSON.stringify({ about: 'x', stores: { issues: 2, Bad: 1, notes: 0 } }));
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'first: names AOS-142, UTF-8 and GPT-5');
  return repo;
}
/** The fixture build: what the source holds, copied into dist as a build would compile it, with the stamp in the page. */
function fixtureBuild(stage: { dir: string; stamp: string }): void {
  const dist = path.join(stage.dir, 'dist');
  fs.mkdirSync(path.join(dist, 'client'), { recursive: true });
  fs.mkdirSync(path.join(dist, 'server'), { recursive: true });
  fs.writeFileSync(path.join(dist, 'client', 'index.html'), `<meta name="stamp" content="${stage.stamp}">`);
  fs.copyFileSync(path.join(stage.dir, 'src', 'app.txt'), path.join(dist, 'server', 'app.txt'));
}

describe('canonical JSON and the two hashes', () => {
  const samples: unknown[] = [{ b: 1, a: [3, { d: undefined, c: 'é\u2028"' }], z: null }, [1, 'x', true, { y: [{}] }], 'plain', 0, { nested: { deeper: { k: [1, 2, { m: 'n' }] } } }];
  it('sorts keys, drops undefined members, and is the same text in the controller and in shared', () => {
    expect(identity.canonicalJson({ b: 1, a: 2, c: undefined })).toBe('{"a":2,"b":1}');
    for (const v of samples) expect(identity.canonicalJson(v)).toBe(sharedCanonical(v));
    expect(() => identity.canonicalJson({ n: Number.NaN })).toThrow();
    expect(() => sharedCanonical({ n: Number.POSITIVE_INFINITY })).toThrow();
  });

  it('a build id is the hash of the manifest without its own id, in both places, whatever the key order or formatting', () => {
    const body = { manifestVersion: 1, project: 'p', stamp: hex('a'), z: [1, 2] };
    const id = identity.buildIdOf(body);
    expect(id).toBe(sha(identity.canonicalJson(body)));
    expect(identity.buildIdOf({ ...body, buildId: 'anything' })).toBe(id);
    expect(serviceBuildId({ z: [1, 2], stamp: hex('a'), buildId: id, project: 'p', manifestVersion: 1 })).toBe(id);
  });

  it('the stamp is fixed by the source, the toolchain and the time, and changes with each', () => {
    const base = { fingerprint: hex('1'), toolchain: { node: 'v22', platform: 'win32', arch: 'x64' }, builtAt: '2026-11-19T10:00:00.000Z' };
    const s = identity.stampOf(base);
    expect(s).toMatch(/^[0-9a-f]{64}$/);
    expect(identity.stampOf({ ...base })).toBe(s);
    expect(identity.stampOf({ ...base, fingerprint: hex('2') })).not.toBe(s);
    expect(identity.stampOf({ ...base, toolchain: { ...base.toolchain, node: 'v26' } })).not.toBe(s);
    expect(identity.stampOf({ ...base, builtAt: '2026-11-19T10:00:01.000Z' })).not.toBe(s);
  });

  it('reads what a commit message says: the commit it reverts, and issue keys, never words like UTF-8', () => {
    expect(identity.parseCommitMessage('Revert "x"\n\nThis reverts commit ABCDEF1234567.\nFixes AOS-142 and aos-9, see AOS-142 again; UTF-8, SHA-256, GPT-5, CVE-2024-1, X-1, B105')).toEqual({ reverts: 'abcdef1234567', issues: ['AOS-142'] });
    expect(identity.parseCommitMessage('plain')).toEqual({ issues: [] });
  });

  it('leaves out of the source what is not source: data, QA, builds, tool folders, nested repositories and credential names', () => {
    for (const rel of ['data/config.json', 'qa/fake-server.mjs', 'node_modules/x/index.js', 'dist/client/index.html', 'app-dist/main.js', 'release/setup.exe', '.claude/settings.json', 'src/node_modules/y.js', 'nested/', 'keys/server.key', 'a/.env', '.npmrc', 'b/auth.json']) expect(identity.excludedSource(rel), rel).toBe(true);
    for (const rel of ['server/app.ts', 'docs/x.md', 'shared/data-schemas.json', 'package-lock.json', 'scripts/release.mjs']) expect(identity.excludedSource(rel), rel).toBe(false);
  });

  it('compiles into the page only a stamp release.mjs fixed: anything else in AOS_BUILD_STAMP is no stamp', () => {
    expect(viteStamp({ AOS_BUILD_STAMP: hex('d') })).toBe(hex('d'));
    expect(viteStamp({ AOS_BUILD_STAMP: 'not-a-stamp' })).toBe('');
    expect(viteStamp({})).toBe('');
  });

  it('the gateway\'s code stamp at build time is the one the gateway computes for its own folder', () => {
    const dir = path.resolve('server', 'mcp-gateway');
    expect(identity.gatewayCodeStamp(dir)).toBe(codeStamp(dir));
  });
});

describe('the frozen source', () => {
  it('is git\'s view, written as git stores it, and its fingerprint is the same whether frozen or only read', () => {
    const repo = repoFixture();
    // changed, new, deleted, ignored and credential-named files
    fs.writeFileSync(path.join(repo, 'src', 'app.txt'), 'line one\r\nline two changed\r\n');
    fs.writeFileSync(path.join(repo, 'src', 'new.txt'), 'brand new\r\n');
    fs.rmSync(path.join(repo, 'src', 'gone.txt'));
    fs.mkdirSync(path.join(repo, 'ignored'));
    fs.writeFileSync(path.join(repo, 'ignored', 'x.txt'), 'never');
    fs.writeFileSync(path.join(repo, 'src', 'secret.pem'), 'never');
    const read = identity.sourceFingerprint(repo);
    const into = path.join(tmpDir('aos-bi-into-'), 'frozen');
    const frozen = identity.freezeSource({ repo, into });
    expect(frozen.fingerprint).toBe(read.fingerprint);
    expect(frozen).toMatchObject({ capture: 'git', commit: git(repo, 'rev-parse', 'HEAD'), clean: false, untracked: 1 });
    expect(Object.keys(frozen.list).sort()).toEqual(['.gitignore', 'package.json', 'shared/data-schemas.json', 'src/app.txt', 'src/keep.txt', 'src/new.txt']);
    // the changed and new files as they are in the checkout; an unchanged one as git stores it (no CR)
    expect(fs.readFileSync(path.join(into, 'src', 'app.txt'), 'utf8')).toBe('line one\r\nline two changed\r\n');
    expect(fs.readFileSync(path.join(into, 'src', 'keep.txt'), 'utf8')).toBe('kept as it is\n');
    expect(fs.existsSync(path.join(into, 'src', 'secret.pem'))).toBe(false);
    // a clean checkout is clean, and its fingerprint differs from the dirty one's
    fs.rmSync(path.join(repo, 'src', 'secret.pem'));
    git(repo, 'add', '-A'); git(repo, 'commit', '-q', '-m', 'second');
    const clean = identity.sourceFingerprint(repo);
    expect(clean).toMatchObject({ clean: true, untracked: 0 });
    expect(clean.fingerprint).not.toBe(read.fingerprint);
  });

  it('two dirty builds of one HEAD have distinct source fingerprints and build ids; the same bytes at another time a distinct build id', () => {
    const repo = repoFixture(), backups = tmpDir('aos-bi-backups-');
    const build = (attemptId: string, now: Date) => {
      const stage = identity.stageBuild({ repo, backups, attemptId, now });
      fixtureBuild(stage);
      const made = identity.finishBuild(stage, { repo });
      expect(identity.removeStaging(stage.dir)).toBe(true);
      return made.manifest;
    };
    fs.writeFileSync(path.join(repo, 'src', 'app.txt'), 'dirty one\r\n');
    const a = build('20261119-100000-aaaaaa', new Date('2026-11-19T10:00:00Z'));
    fs.writeFileSync(path.join(repo, 'src', 'app.txt'), 'dirty two\r\n');
    const b = build('20261119-100100-bbbbbb', new Date('2026-11-19T10:01:00Z'));
    const c = build('20261119-100200-cccccc', new Date('2026-11-19T10:02:00Z'));
    expect(a.source.commit).toBe(b.source.commit);
    expect([a.source.clean, b.source.clean]).toEqual([false, false]);
    expect(a.source.fingerprint).not.toBe(b.source.fingerprint);
    expect(a.buildId).not.toBe(b.buildId);
    // the same bytes again: the same source, but a build of its own
    expect(c.source.fingerprint).toBe(b.source.fingerprint);
    expect(c.stamp).not.toBe(b.stamp);
    expect(c.buildId).not.toBe(b.buildId);
    for (const m of [a, b, c]) {
      expect(buildManifestSchema.safeParse(m).success).toBe(true);
      expect(identity.buildIdOf(m)).toBe(m.buildId);
    }
  });

  it('edits to the checkout while the build runs change neither the build nor its recorded identity', () => {
    const repo = repoFixture(), backups = tmpDir('aos-bi-backups-');
    const before = identity.sourceFingerprint(repo);
    const stage = identity.stageBuild({ repo, backups, attemptId: '20261119-110000-dddddd' });
    // the checkout changes in the middle of the build
    fs.writeFileSync(path.join(repo, 'src', 'app.txt'), 'edited during the build\r\n');
    fs.writeFileSync(path.join(repo, 'src', 'late.txt'), 'added during the build');
    fixtureBuild(stage);
    const made = identity.finishBuild(stage, { repo });
    expect(made.manifest.source.fingerprint).toBe(before.fingerprint);
    expect(made.manifest.source.files).toBe(before.files);
    expect(fs.readFileSync(path.join(stage.dir, 'dist', 'server', 'app.txt'), 'utf8')).toBe('line one\nline two\n');
    expect(fs.existsSync(path.join(stage.dir, 'src', 'late.txt'))).toBe(false);
    // the stamp fixed before compiling is the one compiled into the page, and the manifest's
    expect(fs.readFileSync(path.join(stage.dir, 'dist', 'client', 'index.html'), 'utf8')).toContain(made.manifest.stamp);
    identity.removeStaging(stage.dir);
  });

  it('the manifest: component hashes over every file but itself, the artifact, the commits since the previous build and what it reads', () => {
    const repo = repoFixture(), backups = tmpDir('aos-bi-backups-');
    const first = git(repo, 'rev-parse', 'HEAD');
    fs.writeFileSync(path.join(repo, 'src', 'app.txt'), 'two\r\n'); git(repo, 'commit', '-q', '-am', 'fix AOS-7');
    const fixed = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'revert', '--no-edit', 'HEAD');
    const stage = identity.stageBuild({ repo, backups, attemptId: '20261119-120000-eeeeee' });
    fixtureBuild(stage);
    const made = identity.finishBuild(stage, { repo, previousBuild: { buildId: hex('9'), commit: first } });
    const m = made.manifest, dist = path.join(stage.dir, 'dist');
    expect(m.commits.from).toBe(first);
    expect(m.commits.list.map((c: { sha: string }) => c.sha)).toHaveLength(2);
    // the revert names the issue too ("Revert "fix AOS-7""): a candidate signal only, for the issues store to weigh
    expect(m.commits.list[0]).toMatchObject({ reverts: fixed, issues: ['AOS-7'] });
    expect(m.commits.list[1]).toMatchObject({ sha: fixed, issues: ['AOS-7'] });
    expect(m.previousBuild).toEqual({ buildId: hex('9'), commit: first });
    expect(m.dataSchemas).toEqual({ issues: { reads: 2 } });
    expect(m.project).toBe('fixture-app');
    expect(m.components.gateway).toEqual({ verified: false });
    // the page is dist/client; the service everything else; neither counts the manifest
    expect(m.components.page.files).toBe(1);
    expect(m.components.service.files).toBe(1);
    expect(m.artifacts[0]).toMatchObject({ name: 'dist', sha256: identity.treeHash(dist, (rel: string) => rel === BUILD_MANIFEST_FILE).hash });
    // the receipt's two hashes: the manifest file's, and the whole dist's with the manifest in it
    expect(made.manifestSha256).toBe(sha(fs.readFileSync(path.join(dist, BUILD_MANIFEST_FILE), 'utf8')));
    expect(made.artifactSha256).not.toBe(m.artifacts[0].sha256);
    // a manifest edited by hand is no longer its own
    const tampered = { ...m, source: { ...m.source, clean: !m.source.clean } };
    fs.writeFileSync(path.join(dist, BUILD_MANIFEST_FILE), JSON.stringify(tampered));
    expect(identity.readManifest(path.join(dist, BUILD_MANIFEST_FILE))).toEqual({ problem: 'invalid' });
    expect(readManifestFile(path.join(dist, BUILD_MANIFEST_FILE))).toEqual({ problem: 'invalid' });
    fs.writeFileSync(path.join(dist, BUILD_MANIFEST_FILE), JSON.stringify({ ...m, manifestVersion: 2 }));
    expect(readManifestFile(path.join(dist, BUILD_MANIFEST_FILE))).toEqual({ problem: 'newer' });
    expect(readManifestFile(path.join(dist, 'none.json'))).toEqual({ problem: 'missing' });
    identity.removeStaging(stage.dir);
  });

  it('removes a staging folder by its node_modules link first, and never deletes through the link', () => {
    const outside = tmpDir('aos-bi-modules-'), keep = path.join(outside, 'keep.txt');
    fs.writeFileSync(keep, 'still here');
    const dir = path.join(tmpDir('aos-bi-staging-'), '20261119-130000-ffffff');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'file.txt'), 'x');
    fs.symlinkSync(outside, path.join(dir, 'node_modules'), 'junction');
    expect(identity.removeStaging(dir)).toBe(true);
    expect(fs.existsSync(dir)).toBe(false);
    expect(fs.readFileSync(keep, 'utf8')).toBe('still here');
  });
});

describe('records and receipts', () => {
  it('a completed build\'s record is written once and never rewritten; a later commit cannot relabel it', () => {
    const repo = repoFixture(), backups = tmpDir('aos-bi-backups-');
    fs.writeFileSync(path.join(repo, 'src', 'app.txt'), 'dirty\r\n');
    const stage = identity.stageBuild({ repo, backups, attemptId: '20261119-140000-aaaaab' });
    fixtureBuild(stage);
    const { manifest } = identity.finishBuild(stage, { repo });
    identity.removeStaging(stage.dir);
    const file = identity.recordBuild(backups, manifest), bytes = fs.readFileSync(file);
    // the same build again changes nothing; a different manifest under its id is refused
    expect(identity.recordBuild(backups, manifest)).toBe(file);
    expect(() => identity.recordBuild(backups, { ...manifest, source: { ...manifest.source, commit: 'f'.repeat(40) } })).toThrow(/never rewritten/);
    // the dirty work is committed: the record still names the commit it was built from
    git(repo, 'commit', '-q', '-am', 'commit the dirty work');
    expect(fs.readFileSync(file).equals(bytes)).toBe(true);
    const listed = listBuildManifests({ backups });
    expect(listed).toMatchObject({ total: 1, skipped: 0, truncated: false });
    expect(listed.items[0]!.source.commit).toBe(manifest.source.commit);
    expect(listed.items[0]!.source.commit).not.toBe(git(repo, 'rev-parse', 'HEAD'));
  });

  it('install receipts have stable ids, are written once each, and the reader takes them in order, skipping what it cannot use', () => {
    const backups = tmpDir('aos-bi-backups-'), instance = { id: 'abcdef12-3456', label: 'desktop-local' };
    const r = identity.installReceipts({ backups, attemptId: '20261119-150000-abcdef', instance, via: 'install-restart' });
    const expected = { buildId: hex('b'), stamp: hex('c') };
    r.write('artifact-produced', { phase: 'install', expected: { ...expected, manifestSha256: hex('d'), artifactSha256: hex('e'), dirty: true, sourceFingerprint: hex('f') } });
    r.write('install-delivered', { phase: 'install', expected, observed: { artifactSha256: hex('e') } });
    r.write('restart-attempted', { phase: 'install', expected });
    r.write('health-observed', { phase: 'install', expected, observed: { health: 'answered', ms: 120, proven: true, version: '0.2.0', build: { known: true, ...expected, bootId: 'boot-1' }, identity: 'matched' } });
    r.write('identity-confirmed', { phase: 'install', expected, observed: { identity: 'matched' } });
    expect(r.written.map((x: { id: string }) => x.id)).toEqual(['01-artifact-produced', '02-install-delivered', '03-restart-attempted', '04-health-observed', '05-identity-confirmed'].map((s) => `ir-20261119-150000-abcdef-${s}`));
    const dir = path.join(backups, 'records', 'receipts'), first = path.join(dir, 'ir-20261119-150000-abcdef-01-artifact-produced.json'), bytes = fs.readFileSync(first);
    // a second write under an id that exists changes nothing
    expect(identity.writeOnce(first, '{"replaced":true}')).toBe(false);
    expect(fs.readFileSync(first).equals(bytes)).toBe(true);
    // a newer controller's extra field still reads; a newer version, a broken file and a foreign shape are skipped and counted
    const extra = { ...JSON.parse(fs.readFileSync(path.join(dir, 'ir-20261119-150000-abcdef-02-install-delivered.json'), 'utf8')), addedLater: { x: 1 } };
    fs.writeFileSync(path.join(dir, 'ir-20261119-150000-abcdef-02-install-delivered.json'), JSON.stringify(extra));
    fs.writeFileSync(path.join(dir, 'ir-20261119-140000-aaaaaa-01-failed.json'), JSON.stringify({ ...extra, id: 'ir-20261119-140000-aaaaaa-01-failed', receiptVersion: 2 }));
    fs.writeFileSync(path.join(dir, 'ir-20261119-130000-aaaaaa-01-failed.json'), '{ torn');
    fs.writeFileSync(path.join(dir, 'ir-20261119-120000-aaaaaa-01-failed.json'), JSON.stringify({ hello: 'world' }));
    const listed = listInstallReceipts({ backups });
    expect(listed).toMatchObject({ total: 8, skipped: 3, newer: 1, truncated: false });
    expect(listed.items.map((x) => x.stage)).toEqual(['artifact-produced', 'install-delivered', 'restart-attempted', 'health-observed', 'identity-confirmed']);
    expect(listed.items.every((x) => buildReceiptSchema.safeParse(x).success && x.instance?.id === instance.id)).toBe(true);
    expect(listed.items[1]).not.toHaveProperty('addedLater');
    // reading again records nothing and returns the same ids: one effect per id, however often it is read
    expect(listInstallReceipts({ backups }).items.map((x) => x.id)).toEqual(listed.items.map((x) => x.id));
    expect(listInstallReceipts({ backups, limit: 2 })).toMatchObject({ truncated: true });
  });

  it('a check receipt names exactly the tree checked, and a checkout that changed while it ran gets no fingerprint', () => {
    const repo = repoFixture(), backups = tmpDir('aos-bi-backups-');
    const before = identity.sourceFingerprint(repo);
    expect(identity.checkSource(repo, before, identity.sourceFingerprint(repo))).toMatchObject({ clean: true, fingerprint: before.fingerprint, commit: before.commit });
    fs.writeFileSync(path.join(repo, 'src', 'app.txt'), 'changed while it ran\r\n');
    const changed = identity.checkSource(repo, before, identity.sourceFingerprint(repo));
    expect(changed).toMatchObject({ clean: false, problem: expect.stringContaining('changed while the check ran') });
    expect(changed).not.toHaveProperty('fingerprint');
    const long = Array.from({ length: 80 }, (_, i) => `line ${i} ${'x'.repeat(400)}`).join('\n');
    const summary = identity.boundedSummary(`\u001b[32mok\u001b[0m\n${long}`);
    expect(summary).toHaveLength(30);
    expect(summary.every((l: string) => l.length <= 300)).toBe(true);
    const written = identity.writeCheckReceipt(backups, { collector: 'check-fast', command: 'node scripts/check-fast.mjs', startedAt: '2026-11-19T10:00:00.000Z', endedAt: '2026-11-19T10:03:00.000Z', exitCode: 0, result: 'passed', source: identity.checkSource(repo, before, before), tests: { files: 3, tests: 10, passed: 10, failed: 0, skipped: 0 }, summary });
    expect(written.id).toMatch(/^cr-check-fast-20261119-100000-[0-9a-f]{6}$/);
    // a receipt never throws, even where it cannot be written
    expect(identity.writeCheckReceipt(path.join(repo, 'package.json'), { collector: 'check-fast', startedAt: '2026-11-19T10:00:00.000Z' })).toHaveProperty('error');
    const listed = listCheckReceipts({ backups });
    expect(listed).toMatchObject({ total: 1, skipped: 0 });
    expect(checkReceiptSchema.safeParse(listed.items[0]).success).toBe(true);
    expect(listed.items[0]).toMatchObject({ collector: 'check-fast', result: 'passed', source: { fingerprint: before.fingerprint, clean: true } });
  });

  it('a data folder gets one instance, made once by either side, and an unreadable one is never replaced', () => {
    const data = tmpDir('aos-bi-data-');
    const made = identity.ensureInstance(data);
    expect(made).toMatchObject({ label: 'desktop-local', id: expect.stringMatching(/^[0-9a-f-]{36}$/) });
    expect(serviceInstance(data)).toEqual(made);
    expect(readInstance(data)).toEqual(made);
    const other = tmpDir('aos-bi-data-');
    expect(identity.ensureInstance(other, { create: false })).toBeUndefined();
    expect(serviceInstance(other)).toEqual(identity.ensureInstance(other));
    const broken = tmpDir('aos-bi-data-');
    fs.writeFileSync(path.join(broken, 'instance.json'), '{ not json');
    expect(identity.ensureInstance(broken)).toBeUndefined();
    expect(serviceInstance(broken)).toBeUndefined();
    expect(fs.readFileSync(path.join(broken, 'instance.json'), 'utf8')).toBe('{ not json');
  });
});

describe('rollback compatibility is decided by the controller', () => {
  const schema = (data: string, store: string, v: Record<string, unknown> | string) => { fs.mkdirSync(path.join(data, store), { recursive: true }); fs.writeFileSync(path.join(data, store, 'schema.json'), typeof v === 'string' ? v : JSON.stringify(v)); };
  it('a store the target names must be read at its minReader; one it does not name only when older builds may ignore it', () => {
    const data = tmpDir('aos-bi-data-');
    schema(data, 'issues', { store: 'issues', version: 3, minReader: 2, ignoredByOlder: false });
    schema(data, 'notes2', { store: 'notes2', version: 1, minReader: 1, ignoredByOlder: true });
    const states = identity.readSchemaStates(data);
    expect(states).toEqual([{ store: 'issues', version: 3, minReader: 2, ignoredByOlder: false }, { store: 'notes2', version: 1, minReader: 1, ignoredByOlder: true }]);
    expect(identity.rollbackCompat(states, { dataSchemas: { issues: { reads: 2 } } })).toMatchObject({ ok: true, problems: [] });
    expect(identity.rollbackCompat(states, { dataSchemas: { issues: { reads: 3 }, notes2: { reads: 1 } } }).ok).toBe(true);
    const low = identity.rollbackCompat(states, { dataSchemas: { issues: { reads: 1 } } });
    expect(low.ok).toBe(false);
    expect(low.problems[0]).toContain('issues is at version 3 and needs a reader of 2 or later; the target build reads 1');
    expect(identity.rollbackCompat(states, { dataSchemas: {} }).problems[0]).toContain('does not name it');
    // a target with no manifest (a build from before identity reporting): only what older builds may ignore
    const none = identity.rollbackCompat(states, undefined);
    expect(none.ok).toBe(false);
    expect(none.problems).toHaveLength(1);
    expect(none.problems[0]).toContain('has no build manifest');
    expect(identity.rollbackCompat(identity.readSchemaStates(tmpDir('aos-bi-empty-')), undefined)).toEqual({ ok: true, problems: [], fine: [] });
  });

  it('a schema file that cannot be read, or names another store, is a refusal', () => {
    const data = tmpDir('aos-bi-data-');
    schema(data, 'issues', '{ torn');
    schema(data, 'other', { store: 'issues', version: 1, minReader: 1, ignoredByOlder: true });
    schema(data, 'bad', { store: 'bad', version: 1, minReader: 2, ignoredByOlder: true });
    const r = identity.rollbackCompat(identity.readSchemaStates(data), { dataSchemas: { issues: { reads: 9 }, other: { reads: 9 }, bad: { reads: 9 } } });
    expect(r.ok).toBe(false);
    expect(r.problems).toHaveLength(3);
  });

  it('preserves sqliteOnlyFeatures on readSchemaStates and names them when refusing rollback to older v2 (reads < minReader) or v1 (no lattice entry)', () => {
    const data = tmpDir('aos-bi-data-');
    schema(data, 'lattice', {
      store: 'lattice',
      version: 5,
      minReader: 5,
      ignoredByOlder: false,
      sqliteOnlyFeatures: ['revision_annotations', 'rooms_sqlite'],
    });
    const states = identity.readSchemaStates(data);
    expect(states).toEqual([
      {
        store: 'lattice',
        version: 5,
        minReader: 5,
        ignoredByOlder: false,
        sqliteOnlyFeatures: ['revision_annotations', 'rooms_sqlite'],
      },
    ]);
    const olderV2 = identity.rollbackCompat(states, { dataSchemas: { issues: { reads: 1 }, collab: { reads: 1 }, lattice: { reads: 4 } } });
    expect(olderV2.ok).toBe(false);
    expect(olderV2.problems[0]).toContain('needs a reader of 5 or later');
    expect(olderV2.problems[0]).toContain('revision_annotations, rooms_sqlite');

    const v1 = identity.rollbackCompat(states, { dataSchemas: { issues: { reads: 1 }, collab: { reads: 1 } } });
    expect(v1.ok).toBe(false);
    expect(v1.problems[0]).toContain('does not name it');
    expect(v1.problems[0]).toContain('revision_annotations, rooms_sqlite');

    const currentV2 = identity.rollbackCompat(states, { dataSchemas: { issues: { reads: 1 }, collab: { reads: 1 }, lattice: { reads: 5 } } });
    expect(currentV2.ok).toBe(true);
  });
});

describe('the identity a service loads, once', () => {
  it('knows where the compiled code keeps its manifest, and that source has none', () => {
    const root = path.resolve('C:\\Apps\\Agentic-OS');
    expect(compiledManifestFile(path.join(root, 'dist', 'server', 'server', 'system'))).toBe(path.join(root, 'dist', BUILD_MANIFEST_FILE));
    expect(compiledManifestFile(path.join(root, 'server', 'system'))).toBeUndefined();
    expect(readLoadedIdentity({})).toMatchObject({ known: false, reason: 'source' });
  });

  it('reads the manifest at start, keeps it for the life of the process, and a manifest changed on disk changes nothing it reports', async () => {
    const repo = repoFixture(), backups = tmpDir('aos-bi-backups-'), data = tmpDir('aos-bi-data-');
    const stage = identity.stageBuild({ repo, backups, attemptId: '20261119-160000-aaaaac' });
    fixtureBuild(stage);
    const { manifest } = identity.finishBuild(stage, { repo });
    const file = path.join(stage.dir, 'dist', BUILD_MANIFEST_FILE);
    serviceInstance(data);
    const first = captureLoadedIdentity({ manifestFile: file, dataDir: data });
    expect(loadedIdentitySchema.safeParse(first).success).toBe(true);
    expect(first).toMatchObject({ known: true, buildId: manifest.buildId, stamp: manifest.stamp, source: { fingerprint: manifest.source.fingerprint }, instance: readInstance(data) });
    // another build lands on disk under the running process
    fs.writeFileSync(path.join(repo, 'src', 'app.txt'), 'the next build\r\n');
    const next = identity.stageBuild({ repo, backups, attemptId: '20261119-160100-aaaaad' });
    fixtureBuild(next);
    const newer = identity.finishBuild(next, { repo }).manifest;
    fs.copyFileSync(path.join(next.dir, 'dist', BUILD_MANIFEST_FILE), file);
    expect(readManifestFile(file).manifest?.buildId).toBe(newer.buildId);
    // what the process reports is still what it loaded: the same build, the same boot id
    expect(captureLoadedIdentity({ manifestFile: file })).toBe(first);
    expect(loadedIdentity()).toEqual(first);
    expect(() => { (loadedIdentity() as { buildId?: string }).buildId = 'x'; }).toThrow();
    // the health route says it to the page and the installer, behind the key; the bare health is as before
    const t = testApp();
    const page = await call(t.app, 'GET', '/api/health');
    expect(page.json.build).toEqual(JSON.parse(JSON.stringify(first)));
    expect(page.json.build.buildId).not.toBe(newer.buildId);
    expect(JSON.stringify(page.json.build)).not.toContain(repo);
    const bare = await call(t.app, 'GET', '/api/health', undefined, NO_PAGE_KEY);
    expect(Object.keys(bare.json).sort()).toEqual(['name', 'ok', 'version']);
    // the Build check sees dist hold another build than the one running
    const facts = buildFacts(file);
    expect(facts).toMatchObject({ loaded: { buildId: manifest.buildId }, onDisk: { buildId: newer.buildId } });
    identity.removeStaging(stage.dir);
    identity.removeStaging(next.dir);
  });
});

describe('the Build check and the installer\'s verdict', () => {
  const at = '2026-11-19T12:00:00.000Z', now = Date.parse(at);
  const runBuild = async (facts: ReturnType<typeof buildFacts>, newInstall?: boolean) => {
    const check = healthChecks({ now: () => now, build: () => facts, ...(newInstall === undefined ? {} : { newInstall: () => newInstall }) } as unknown as HealthSources).find((c) => c.id === 'build');
    return check!.run();
  };
  const loaded = { identityVersion: 1 as const, known: true, buildId: hex('a'), stamp: hex('b'), builtAt: at, source: { commit: 'c'.repeat(40), clean: false, fingerprint: hex('d') }, bootId: 'boot', startedAt: new Date(now - 3600_000).toISOString() };
  it('is fine while dist holds the build that runs, warns when dist holds another, and says when the build is not known', async () => {
    expect(await runBuild({ loaded, onDisk: { buildId: hex('a') } })).toEqual([expect.objectContaining({ state: 'ok', sentence: expect.stringContaining(`Build ${'a'.repeat(12)}, commit cccccccc with uncommitted changes`) })]);
    expect((await runBuild({ loaded, onDisk: { buildId: hex('a') } }))[0]!.sentence).toContain('The MCP gateway runs from the source folder and isn’t part of this check.');
    const stale = (await runBuild({ loaded, onDisk: { buildId: hex('e'), builtAt: at } }))[0]!;
    expect(stale).toMatchObject({ state: 'warning', fix: 'Quit Lattice Aspect and open it again to run the new build.' });
    expect(stale.sentence).toContain(`still running build ${'a'.repeat(12)}`);
    expect((await runBuild({ loaded, onDisk: { problem: 'invalid' } }))[0]!.state).toBe('warning');
    // a new install's build with no manifest (a copy's installer) is no fault and sends nobody to the release tool
    // (2026-11-26); an earlier install's (an npm run build over the owner's dist/) is still flagged with the hint (F4)
    const unstamped = { loaded: { identityVersion: 1 as const, known: false, reason: 'missing' as const, bootId: 'b', startedAt: at } };
    const bare = (await runBuild(unstamped, true))[0]!;
    expect(bare).toMatchObject({ state: 'ok', sentence: expect.stringContaining('built without a build record') });
    expect(bare.fix).toBeUndefined();
    expect((await runBuild(unstamped, false))[0]).toMatchObject({ state: 'unknown', fix: expect.stringContaining('install --restart') });
    expect((await runBuild(unstamped))[0]).toMatchObject({ state: 'unknown', fix: expect.stringContaining('install --restart') });
    expect((await runBuild({ loaded: { identityVersion: 1, known: false, reason: 'invalid', bootId: 'b', startedAt: at } }))[0]).toMatchObject({ state: 'unknown', fix: expect.stringContaining('install --restart') });
    expect((await runBuild({ loaded: { identityVersion: 1, known: false, reason: 'source', bootId: 'b', startedAt: at } }))[0]).toMatchObject({ state: 'ok', sentence: expect.stringContaining('running from its source folder') });
    expect(healthChecks({ now: () => now } as unknown as HealthSources).some((c) => c.id === 'build')).toBe(false);
  });

  it('confirms only the expected build from a service that proved the key, and says a build with no manifest is unknown', () => {
    const expected = { buildId: hex('1'), stamp: hex('2') };
    const build = (b: Record<string, unknown>) => observedBuild(b);
    expect(identityVerdict(expected, { answered: true, proven: true, build: build({ known: true, ...expected, bootId: 'b' }) }).identity).toBe('matched');
    // an old process answering 200 with its own build
    expect(identityVerdict(expected, { answered: true, proven: true, build: build({ known: true, buildId: hex('3'), stamp: hex('4') }) })).toMatchObject({ identity: 'mismatched', why: `it reports build ${'3'.repeat(12)}, not ${'1'.repeat(12)}` });
    expect(identityVerdict(expected, { answered: true, proven: true, build: build({ known: true, buildId: hex('1'), stamp: hex('4') }) }).identity).toBe('mismatched');
    expect(identityVerdict(expected, { answered: true, proven: false }).why).toContain('did not prove');
    expect(identityVerdict(expected, { answered: true, proven: true }).why).toContain('no build identity at all');
    expect(identityVerdict(expected, { answered: true, proven: true, build: build({ known: false, reason: 'missing' }) }).why).toContain('no build manifest of its own');
    expect(identityVerdict(expected, { answered: false }).identity).toBe('mismatched');
    // a target with no manifest: health may come back, its identity stays unknown, whatever answers
    expect(identityVerdict(undefined, { answered: true, proven: true, build: build({ known: true, ...expected }) }).identity).toBe('unknown');
    // what is kept of a health answer's build is only its known fields
    expect(observedBuild({ known: true, buildId: hex('1'), stamp: hex('2'), bootId: 'b', startedAt: at, components: { x: 1 }, path: 'C:\\secret' })).toEqual({ known: true, buildId: hex('1'), stamp: hex('2'), bootId: 'b', startedAt: at });
    expect(observedBuild({ known: true, buildId: 'short' })).toEqual({ known: false });
  });
});
