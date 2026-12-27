import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { call, testApp, tmpDir } from './helpers.js';
import { issuesApp, key, owner, restartService } from './issues-fixture.js';
import { IssuesWiring, type IssuesWiringDeps } from '../issues/wiring.js';
import { IssuesStore } from '../issues/store.js';
import type { IssueService } from '../issues/service.js';
import type { IssueTeamsPort } from '../issues/teams-port.js';
import { ensureInstance, readLoadedIdentity, readBuildSources } from '../system/build-records.js';
import { ISSUES_MIN_READER, ISSUES_SCHEMA_VERSION, RUNTIME_FRESH_MS, deriveInstances, type InstallReceipt, type RuntimeObservation } from '../../shared/issues.js';
import { INGEST_FOLLOW_UP_MS, SELF_OBSERVE_MS } from '../../shared/issues-ingest.js';
import type { BuildManifest } from '../../shared/build-identity.js';
// @ts-expect-error plain JavaScript script, not part of the server build
import * as identity from '../../scripts/build-identity.mjs';

/**
 * The release-record wiring (Issues and Releases A3, 2026-11-19; docs/issues/notes/A3.md): the release controller's own
 * records, made here by its own code (scripts/build-identity.mjs: a frozen-source build with a fixture build step, its
 * manifest and content ids recorded, install receipts, check receipts) in a backups folder of the test's own, read into
 * the domain service through server/issues/wiring.ts. No real build, install, app, data or backups folder is touched.
 */
const ORIGIN = 'https://github.com/example/fixture-app.git';
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@localhost', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 30_000 }).trim();
const sha = (data: string | Buffer) => identity.sha256(data) as string;

/** A repository with an origin (never fetched: only its URL is read) and one commit; autocrlf as given. */
function repoFixture(opts: { autocrlf?: boolean; origin?: string | null } = {}): string {
  const repo = tmpDir('aos-a3-repo-');
  git(repo, 'init', '-q');
  git(repo, 'config', 'core.autocrlf', opts.autocrlf ? 'true' : 'false');
  if (opts.origin !== null) git(repo, 'remote', 'add', 'origin', opts.origin ?? ORIGIN);
  fs.writeFileSync(path.join(repo, '.gitignore'), 'dist/\n');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'fix.txt'), opts.autocrlf ? 'broken\r\n' : 'broken\n');
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'fixture-app', version: '1.0.0' }));
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'first');
  return repo;
}
/** One build through the controller's own build path (stage, a fixture compile, finish, record, content ids). */
function build(repo: string, backups: string, previous?: BuildManifest): BuildManifest {
  const stage = identity.stageBuild({ repo, backups, attemptId: identity.newAttemptId() });
  fs.mkdirSync(path.join(stage.dir, 'dist', 'client'), { recursive: true });
  fs.mkdirSync(path.join(stage.dir, 'dist', 'server'), { recursive: true });
  fs.writeFileSync(path.join(stage.dir, 'dist', 'client', 'index.html'), stage.stamp);
  fs.copyFileSync(path.join(stage.dir, 'src', 'fix.txt'), path.join(stage.dir, 'dist', 'server', 'fix.txt'));
  const made = identity.finishBuild(stage, { repo, ...(previous ? { previousBuild: { buildId: previous.buildId, commit: previous.source.commit } } : {}) });
  identity.recordBuild(backups, made.manifest);
  identity.recordBuildSources(backups, made.manifest, stage.sources);
  identity.removeStaging(stage.dir);
  return made.manifest;
}
/** The receipts of one install --restart that came up confirmed, as release.mjs writes them. */
function confirmedInstall(backups: string, dataDir: string, m: BuildManifest, bootId = 'boot-0001'): string {
  const rc = identity.installReceipts({ backups, instance: identity.ensureInstance(dataDir), via: 'install-restart' });
  const expected = { buildId: m.buildId, stamp: m.stamp };
  const seen = { health: 'answered', ms: 120, proven: true, version: 'v2', build: { known: true, buildId: m.buildId, stamp: m.stamp, bootId, startedAt: new Date().toISOString() }, identity: 'matched' };
  rc.write('artifact-produced', { phase: 'install', expected: { ...expected, manifestSha256: 'a'.repeat(64), artifactSha256: 'b'.repeat(64), ...(m.source.commit ? { sourceCommit: m.source.commit } : {}), dirty: !m.source.clean, sourceFingerprint: m.source.fingerprint } });
  rc.write('install-delivered', { phase: 'install', expected: { ...expected, artifactSha256: 'b'.repeat(64) }, observed: { artifactSha256: 'b'.repeat(64) } });
  rc.write('restart-attempted', { phase: 'install', expected });
  rc.write('health-observed', { phase: 'install', expected, observed: seen });
  rc.write('identity-confirmed', { phase: 'install', expected, observed: seen });
  return rc.attemptId;
}
/** A check receipt as check-fast writes it, on the checkout as it is now. */
function check(backups: string, repo: string, result: 'passed' | 'failed' = 'passed', source?: unknown) {
  const before = source ? undefined : identity.trySourceFingerprint(repo), at = new Date().toISOString();
  return identity.writeCheckReceipt(backups, { collector: 'check-fast', command: 'node scripts/check-fast.mjs', label: 'the fast check', startedAt: at, endedAt: new Date().toISOString(), exitCode: result === 'passed' ? 0 : 1, result, source: source ?? identity.checkSource(repo, before, identity.trySourceFingerprint(repo)), tests: { files: 3, tests: 12, passed: result === 'passed' ? 12 : 11, failed: result === 'passed' ? 0 : 1, skipped: 0 }, summary: ['ok  typecheck', 'ok  tests'] }).receipt;
}
/** The app with the fixture repository as project aos's checkout, and a wiring on the given backups folder. */
function setup(extra: Partial<IssuesWiringDeps> = {}) {
  const f = issuesApp(), backups = tmpDir('aos-a3-backups-');
  const aos = f.h.ctx.store.state.projects.find((p) => p.id === 'aos')!;
  aos.repo = { rootPath: f.cwd, remoteUrl: ORIGIN };
  const wiring = (svc: IssueService = f.h.ctx.issues!, more: Partial<IssuesWiringDeps> = {}) => new IssuesWiring({ issues: svc, dataDir: f.h.config.dataDir, backups: () => backups, projects: () => f.h.ctx.store.state.projects, appRoot: f.h.root, identity: () => readLoadedIdentity({ dataDir: f.h.config.dataDir, bootId: 'test-boot' }), originOf: () => undefined, ...extra, ...more });
  return { f, backups, wiring };
}
const runtimeOf = (svc: IssueService, projectId = 'aos') => svc.store.runtime(projectId);

describe('a pass maps the controller\'s records into the domain, by the repository they name', () => {
  it('builds with their content ids, receipts and checks; once each, across a second pass and a restart', async () => {
    const { f, backups, wiring } = setup();
    const repo = repoFixture(), data = f.h.config.dataDir;
    const m = build(repo, backups), attemptId = confirmedInstall(backups, data, m), c = check(backups, repo);
    const pass = await wiring().run();
    expect(pass).toMatchObject({ trigger: 'request', recordsFound: true, builds: { read: 1, recorded: 1, skipped: 0 }, receipts: { read: 5, recorded: 5 }, checks: { read: 1, recorded: 1 }, unassigned: [], problems: [] });
    const svc = f.h.ctx.issues!, b = svc.listBuilds('aos')[0]!;
    // the build: identity, source (dirty is not clean), components, artifacts, the commits since the previous build
    expect(b).toMatchObject({ buildId: m.buildId, label: 'B1', builtAt: m.builtAt, provenance: 'observed', repository: 'github.com/example/fixture-app', source: { commit: m.source.commit, dirty: false, fingerprint: m.source.fingerprint } });
    expect(b.components.map((x) => [x.name, x.verified])).toEqual([['service', true], ['page', true], ['gateway', false]]);
    expect(b.artifacts).toEqual(m.artifacts);
    expect(b.ancestry.map((x) => x.sha)).toEqual(m.commits.list.map((x) => x.sha));
    // the receipts: stages in order, the observed identity only where the service answered with one
    const rs = runtimeOf(svc).receipts;
    expect(rs.map((r) => [r.stage, r.expectedBuildId === m.buildId, r.observed?.buildId ?? null])).toEqual([['artifact-produced', true, null], ['install-delivered', true, null], ['restart-attempted', true, null], ['health-observed', true, m.buildId], ['identity-confirmed', true, m.buildId]]);
    expect(rs.every((r) => r.attemptId === attemptId && r.provenance === 'observed' && r.instance.label === 'desktop-local')).toBe(true);
    expect(rs[3]).toMatchObject({ observed: { stamp: m.stamp, bootId: 'boot-0001' } });
    expect(rs[3]!.detail).toContain('install-restart (install); identity matched; the service proved this data folder\'s key');
    expect(svc.runtime('aos').instances[0]).toMatchObject({ current: { buildId: m.buildId }, install: { outcome: 'confirmed' } });
    // the check: bound to the exact source it ran on
    expect(svc.store.checks()).toEqual([expect.objectContaining({ checkId: c.id, collector: 'check-fast', result: 'passed', exitCode: 0, source: { commit: m.source.commit, dirty: false, fingerprint: m.source.fingerprint } })]);
    expect(svc.store.checks()[0]!.summary).toContain('12 of 12 tests passed');
    // a second pass reads nothing new; a restarted service reading everything again records nothing more
    expect(await wiring().run()).toMatchObject({ builds: { read: 0, recorded: 0 }, receipts: { read: 0 }, checks: { read: 0 } });
    const again = restartService(f.h);
    expect(await wiring(again, { skipKnown: false }).run()).toMatchObject({ builds: { read: 1, recorded: 0, already: 1 }, receipts: { read: 5, recorded: 0, already: 5 }, checks: { read: 1, recorded: 0, already: 1 } });
    expect(again.listBuilds('aos')).toHaveLength(1);
    expect(runtimeOf(again).receipts).toHaveLength(5);
    expect(again.store.checks()).toHaveLength(1);
    expect(again.activity('aos', { limit: 200 }).events.filter((e) => e.op === 'build.record')).toHaveLength(1);
    // the last pass is kept, so it is reported after a restart too
    expect(new IssuesWiring({ issues: again, dataDir: data, backups: () => backups, projects: () => [], appRoot: f.h.root }).status().lastPass).toMatchObject({ builds: { already: 1 } });
  });

  it('a crash after a domain write and before anything else was kept records each one once on the next start', async () => {
    const { f, backups, wiring } = setup();
    const repo = repoFixture(), m = build(repo, backups);
    confirmedInstall(backups, f.h.config.dataDir, m);
    let writes = 0;
    const crashing = wiring(undefined, { faults: { afterRecord: (kind) => { if (kind === 'receipt' && ++writes === 2) throw new Error('the service stopped here'); } } });
    await expect(crashing.run()).rejects.toThrow('the service stopped here');
    // the pass was never acknowledged: no record of it was kept
    expect(fs.existsSync(path.join(f.h.config.dataDir, 'issues', 'ingest.json'))).toBe(false);
    expect(runtimeOf(f.h.ctx.issues!).receipts).toHaveLength(2);
    // the next start: the build and the two receipts already in are not taken in twice, the rest are
    const svc = restartService(f.h);
    expect(await wiring(svc).run()).toMatchObject({ builds: { recorded: 0 }, receipts: { recorded: 3 } });
    expect(await wiring(restartService(f.h), { skipKnown: false }).run()).toMatchObject({ builds: { recorded: 0, already: 1 }, receipts: { recorded: 0, already: 5 } });
    expect(runtimeOf(svc).receipts.map((r) => r.receiptId)).toEqual([...new Set(runtimeOf(svc).receipts.map((r) => r.receiptId))]);
    expect(runtimeOf(svc).receipts).toHaveLength(5);
    expect(svc.activity('aos', { limit: 200 }).events.filter((e) => e.op === 'runtime.receipt')).toHaveLength(5);
  });

  it('unreadable, newer and unmatched records are skipped or left unassigned and reported; nothing is guessed', async () => {
    const { f, backups, wiring } = setup();
    const data = f.h.config.dataDir;
    const other = build(repoFixture({ origin: 'https://example.com/someone/another-app.git' }), backups);
    const none = build(repoFixture({ origin: null }), backups);
    confirmedInstall(backups, data, other);
    const dir = path.join(backups, 'records', 'receipts');
    fs.writeFileSync(path.join(dir, 'ir-20261119-000000-abcdef-01-failed.json'), '{ not json');
    fs.writeFileSync(path.join(dir, 'ir-20261119-000001-abcdef-01-failed.json'), JSON.stringify({ receiptVersion: 2, kind: 'install', id: 'ir-20261119-000001-abcdef-01-failed' }));
    const pass = await wiring().run();
    expect(pass.builds).toMatchObject({ read: 2, recorded: 0, unassigned: 2 });
    expect(pass.receipts).toMatchObject({ read: 7, recorded: 0, unassigned: 5, skipped: 2, newer: 1 });
    expect(pass.unassigned.filter((u) => u.kind === 'build').map((u) => [u.id, u.why])).toEqual(expect.arrayContaining([
      [other.buildId, expect.stringContaining('no registered project\'s checkout has the repository example.com/someone/another-app')],
      [none.buildId, expect.stringContaining('names no repository')],
    ]));
    expect(f.h.ctx.issues!.listBuilds('aos')).toEqual([]);
    // two registered projects of one repository: the one that is the checkout this app runs from takes it; else neither
    const projects = f.h.ctx.store.state.projects;
    projects.find((p) => p.id === 'lod')!.repo = { rootPath: f.cwd, remoteUrl: 'git@example.com:someone/another-app.git' };
    projects.find((p) => p.id === 'aos')!.repo = { rootPath: f.cwd, remoteUrl: 'https://example.com/someone/another-app' };
    expect((await wiring().run()).unassigned.find((u) => u.id === other.buildId)?.why).toContain('several registered projects have the repository example.com/someone/another-app');
    projects.find((p) => p.id === 'lod')!.rootPath = f.h.root;
    expect(await wiring().run()).toMatchObject({ builds: { recorded: 1, unassigned: 1 }, receipts: { recorded: 5 } });
    expect(f.h.ctx.issues!.listBuilds('lod').map((b) => b.buildId)).toEqual([other.buildId]);
    expect(f.h.ctx.issues!.listBuilds('aos')).toEqual([]);
  });

  it('a pass stops at its cap and the rest waits for the next one, in pages', async () => {
    const { backups, wiring } = setup();
    const repo = repoFixture();
    const source = identity.checkSource(repo, identity.sourceFingerprint(repo));
    for (let i = 0; i < 5; i++) check(backups, repo, i % 2 ? 'failed' : 'passed', source);
    const w = wiring(undefined, { limits: { caps: { checks: 3 }, page: 2 } });
    expect((await w.run()).checks).toMatchObject({ read: 3, recorded: 3, truncated: true });
    expect((await w.run()).checks).toMatchObject({ read: 2, recorded: 2, truncated: false });
    expect((await w.run()).checks).toMatchObject({ read: 0, recorded: 0, truncated: false });
  });
});

describe('membership through the frozen files\' content ids', () => {
  it('an integration that landed is confirmed, committed in a checkout that converts line endings too; reverted or partly there is uncertain', async () => {
    const { f, backups, wiring } = setup();
    const repo = repoFixture({ autocrlf: true });
    // what the team's integration wrote into the project: CRLF bytes, as a Windows checkout holds them
    const fixed = Buffer.from('fixed line one\r\nfixed line two\r\n');
    fs.writeFileSync(path.join(repo, 'src', 'fix.txt'), fixed);
    const at = new Date(Date.now() - 60_000).toISOString();
    const integrations: Record<string, Array<{ path: string; after: string }>> = { whole: [{ path: 'src/fix.txt', after: sha(fixed) }], part: [{ path: 'src/fix.txt', after: sha(fixed) }, { path: 'src/other.txt', after: 'c'.repeat(64) }] };
    const port: IssueTeamsPort = {
      teams: () => [], team: () => undefined, taskByKey: () => undefined, createTask: () => { throw new Error('no'); }, linkIssue: () => undefined,
      task: (teamId, taskId) => ({ teamId, teamName: 'Builders', teamArchived: false, taskId, number: 1, title: 'Fix it', status: 'done', kind: 'implement', issues: [], integrations: [{ id: `int-${taskId}`, at, by: 'user', integrated: integrations[taskId]!.map((x) => ({ ...x, status: 'modified', outcome: 'applied' })), left: [] }] }),
    };
    const svc = restartService(f.h, { teams: port });
    const issue = (title: string, taskId: string) => {
      const i = svc.create({ idempotencyKey: key(), projectId: 'aos', title, description: '', type: 'bug', priority: 'none', labels: [], status: 'ready', acceptance: [] }, owner).issue;
      svc.link('aos', i.id, { kind: 'task', expectedRevision: i.revision, teamId: 'team-x', taskId }, owner);
      return i.id;
    };
    const whole = issue('Landed whole', 'whole'), part = issue('Landed in part', 'part');
    const w = wiring(svc);
    const member = (label: string, id: string) => svc.build('aos', label).membership.find((x) => x.issueId === id);
    // uncommitted: the frozen file is the working tree's bytes
    const b1 = build(repo, backups);
    expect(readBuildSources({ backups, manifest: b1 }).sources?.files['src/fix.txt']).toBe(sha(fixed));
    await w.run();
    expect(member('B1', whole)).toMatchObject({ certainty: 'confirmed', basis: 'integration', why: expect.stringContaining('all 1 file match') });
    expect(member('B1', part)).toMatchObject({ certainty: 'uncertain', why: expect.stringContaining('only 1 of 2 integrated files') });
    // committed: git stores LF, the frozen tree holds LF, and the CRLF form is what the integration wrote
    git(repo, 'commit', '-q', '-am', 'the fix, AOS-1');
    const b2 = build(repo, backups, b1);
    const s2 = readBuildSources({ backups, manifest: b2 }).sources!;
    expect(s2.files['src/fix.txt']).toBe(sha('fixed line one\nfixed line two\n'));
    expect(s2.eol?.['src/fix.txt']).toBe(sha(fixed));
    await w.run();
    expect(member('B2', whole)).toMatchObject({ certainty: 'confirmed', basis: 'integration' });
    // changed again (or reverted): the integrated bytes are gone, which does not prove the fix is
    fs.writeFileSync(path.join(repo, 'src', 'fix.txt'), 'something else\r\n');
    git(repo, 'commit', '-q', '-am', 'later work');
    const b3 = build(repo, backups, b2);
    await w.run();
    expect(member('B3', whole)).toMatchObject({ certainty: 'uncertain', why: expect.stringContaining('(it was confirmed in B2): reverted, or changed again since') });
    expect(svc.detail('aos', whole).labels).toContain('Included in build B2');
    // The owner excludes it from B3; the next build without those bytes keeps it excluded
    svc.reconcileBuild('aos', 'B3', { issueId: whole, certainty: 'excluded', note: 'The later work replaced the fix.' }, owner);
    fs.appendFileSync(path.join(repo, 'src', 'fix.txt'), 'more\r\n');
    git(repo, 'commit', '-q', '-am', 'more');
    build(repo, backups, b3);
    await w.run();
    expect(member('B4', whole)).toMatchObject({ certainty: 'excluded' });
  });
});

describe('observed checks are bound to the exact source', () => {
  it('a check on the attempt\'s source verifies it; the source moving on makes it stale; check-isolated\'s copy fingerprints as a build does', async () => {
    const { f, backups, wiring } = setup();
    const repo = repoFixture({ autocrlf: true });
    fs.writeFileSync(path.join(repo, 'src', 'fix.txt'), 'fixed\r\n');
    fs.writeFileSync(path.join(repo, 'src', 'new.txt'), 'new\r\n');
    const svc = f.h.ctx.issues!;
    const src = identity.sourceFingerprint(repo);
    // the same value three ways: the attempt's source (what a reporter is given), check-fast's, and check-isolated's copy
    const copy = path.join(tmpDir('aos-a3-copy-'), 'copy');
    fs.mkdirSync(copy);
    execFileSync('git', ['-c', 'core.autocrlf=false', 'checkout-index', '-a', '-f', `--prefix=${copy.replace(/\\/g, '/')}/`], { cwd: repo, stdio: 'ignore', windowsHide: true, timeout: 30_000 });
    for (const rel of git(repo, 'ls-files', '-m', '-o', '--exclude-standard', '-z').split('\0').filter(Boolean)) { fs.mkdirSync(path.dirname(path.join(copy, rel)), { recursive: true }); fs.copyFileSync(path.join(repo, rel), path.join(copy, rel)); }
    expect(identity.fingerprintOf(identity.treeFiles(copy, (rel: string) => identity.excludedSource(rel)).files)).toBe(src.fingerprint);
    const i = svc.create({ idempotencyKey: key(), projectId: 'aos', title: 'Checked on its source', description: '', type: 'bug', priority: 'none', labels: [], status: 'ready', acceptance: [] }, owner).issue;
    svc.reportFix('aos', i.id, { expectedRevision: i.revision, idempotencyKey: key(), changes: [], source: { commit: src.commit, dirty: !src.clean, fingerprint: src.fingerprint }, checks: [], taskIds: [] }, owner);
    check(backups, repo);
    await wiring().run();
    let d = svc.detail('aos', i.id);
    expect(d.verification).toMatchObject({ state: 'passed', provenance: 'observed-check' });
    expect(d.labels).toContain('Verified by an observed check');
    // more edits: a new source for the attempt; the check stays with the identity it ran on, and is stale
    fs.appendFileSync(path.join(repo, 'src', 'fix.txt'), 'and more\r\n');
    const next = identity.sourceFingerprint(repo);
    svc.setAttemptSource('aos', i.id, d.issue.currentAttemptId!, { expectedRevision: d.issue.revision, source: { commit: next.commit, dirty: true, fingerprint: next.fingerprint } }, owner);
    d = svc.detail('aos', i.id);
    expect(d.verification.state).toBe('stale');
    expect(d.verification.stale[0]).toMatchObject({ provenance: 'observed-check', source: { fingerprint: src.fingerprint } });
  });
});

describe('the service observes itself', () => {
  it('an unstamped run is an unverified identity, never a build; a stamped one is its build; refreshed in place; nothing without an instance or a project', async () => {
    const { f, backups, wiring } = setup();
    const data = f.h.config.dataDir;
    let now = Date.parse('2026-11-19T10:00:00.000Z');
    // no instance yet: nothing recorded, and why
    // the checkout this service runs from has the fixture's origin; no other folder has one
    const originOf = (dir: string) => (dir === f.h.root ? ORIGIN : undefined);
    const first = wiring(undefined, { now: () => now, originOf }).observeSelf();
    expect(first).toMatchObject({ recorded: false, known: false, why: expect.stringContaining('no instance identity') });
    ensureInstance(data);
    const w = wiring(undefined, { now: () => now, originOf });
    expect(w.observeSelf()).toMatchObject({ recorded: true, known: false, projectId: 'aos', instanceLabel: 'desktop-local' });
    const obs = (): RuntimeObservation[] => runtimeOf(f.h.ctx.issues!).observations;
    expect(obs()).toEqual([expect.objectContaining({ observationId: 'self-test-boot', component: 'service', source: 'self', provenance: 'observed', identity: { verified: false } })]);
    expect(obs()[0]!.identity.buildId).toBeUndefined();
    // every five minutes the same observation moves on: fresh, and one record
    for (let k = 1; k <= 3; k++) { now += SELF_OBSERVE_MS; expect(w.observeSelf()).toMatchObject({ recorded: true, refreshed: true }); }
    expect(obs()).toHaveLength(1);
    expect(obs()[0]).toMatchObject({ at: new Date(now).toISOString(), firstAt: '2026-11-19T10:00:00.000Z' });
    expect(deriveInstances([], obs(), now + RUNTIME_FRESH_MS - 1000)[0]!.freshness).toBe('fresh');
    expect(deriveInstances([], obs(), now + RUNTIME_FRESH_MS + 1000)[0]!.freshness).toBe('stale');
    // a stamped build: its manifest beside the code, its build recorded in the project
    const repo = repoFixture(), m = build(repo, backups);
    const dist = tmpDir('aos-a3-dist-');
    fs.writeFileSync(path.join(dist, 'build-manifest.json'), JSON.stringify(m));
    now += 1000;
    const stamped = wiring(undefined, { now: () => now, identity: () => readLoadedIdentity({ manifestFile: path.join(dist, 'build-manifest.json'), dataDir: data, bootId: 'stamped-boot' }) });
    const pass = await stamped.run();
    expect(pass.self).toMatchObject({ recorded: true, known: true, buildId: m.buildId, projectId: 'aos' });
    expect(obs().find((o) => o.observationId === 'self-stamped-boot')).toMatchObject({ identity: { buildId: m.buildId, stamp: m.stamp, verified: true }, bootId: 'stamped-boot' });
    expect(deriveInstances(runtimeOf(f.h.ctx.issues!).receipts, obs(), now)[0]).toMatchObject({ current: { buildId: m.buildId } });
    // a service of no registered project records nothing
    const stranger = new IssuesWiring({ issues: f.h.ctx.issues!, dataDir: data, backups: () => backups, projects: () => [], appRoot: f.h.root, identity: () => readLoadedIdentity({ dataDir: data }), originOf: () => undefined });
    expect(stranger.observeSelf()).toMatchObject({ recorded: false, why: expect.stringContaining('no registered project is the checkout this service runs from') });
    // the timer runs only once started, and stops with the service
    stamped.start();
    expect((await stamped.run()).trigger).toBe('start');
    expect(stamped.status().selfEveryMs).toBe(SELF_OBSERVE_MS);
    stamped.stop();
    expect(stamped.status().selfEveryMs).toBeNull();
    await expect(stamped.run()).rejects.toThrow('stopping');
  });

  it('install --restart confirms a start only once it answers: the follow-up pass takes the confirmation in, and the five-minute pass what comes later', async () => {
    // package G's rehearsal (2026-11-20): on the first real install the start pass took in three of the attempt's five
    // receipts, and with only the self-observation on the timer the attempt read "in progress" until the next start
    vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'Date'] });
    try {
      const { f, backups, wiring } = setup();
      const repo = repoFixture(), data = f.h.config.dataDir, m = build(repo, backups);
      const dist = tmpDir('aos-g-dist-');
      fs.writeFileSync(path.join(dist, 'build-manifest.json'), JSON.stringify(m));
      // what release.mjs writes before it opens the app
      const rc = identity.installReceipts({ backups, instance: identity.ensureInstance(data), via: 'install-restart' });
      const expected = { buildId: m.buildId, stamp: m.stamp };
      rc.write('artifact-produced', { phase: 'install', expected: { ...expected, manifestSha256: 'a'.repeat(64), artifactSha256: 'b'.repeat(64), sourceCommit: m.source.commit, dirty: false, sourceFingerprint: m.source.fingerprint } });
      rc.write('install-delivered', { phase: 'install', expected: { ...expected, artifactSha256: 'b'.repeat(64) }, observed: { artifactSha256: 'b'.repeat(64) } });
      rc.write('restart-attempted', { phase: 'install', expected });
      const w = wiring(undefined, { identity: () => readLoadedIdentity({ manifestFile: path.join(dist, 'build-manifest.json'), dataDir: data, bootId: 'new-boot' }) });
      const svc = f.h.ctx.issues!;
      w.start();
      await vi.waitFor(() => expect(w.status().lastPass?.trigger).toBe('start'));
      expect(w.status().lastPass).toMatchObject({ receipts: { recorded: 3 }, self: { recorded: true, buildId: m.buildId } });
      expect(svc.runtime('aos').instances[0]).toMatchObject({ current: { buildId: m.buildId }, install: { outcome: 'in-progress' } });
      // the service answers; the controller reads its identity and writes the two receipts that confirm it
      const seen = { health: 'answered', ms: 900, proven: true, version: 'v2', build: { known: true, buildId: m.buildId, stamp: m.stamp, bootId: 'new-boot', startedAt: new Date().toISOString() }, identity: 'matched' };
      rc.write('health-observed', { phase: 'install', expected, observed: seen });
      rc.write('identity-confirmed', { phase: 'install', expected, observed: seen });
      // nothing reads them before the follow-up
      await vi.advanceTimersByTimeAsync(INGEST_FOLLOW_UP_MS - 5000);
      expect(svc.store.runtime('aos').receipts).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(5000);
      await vi.waitFor(() => expect(svc.store.runtime('aos').receipts).toHaveLength(5));
      await vi.waitFor(() => expect(w.status().running).toBe(false));
      expect(w.status().lastPass).toMatchObject({ trigger: 'timer', receipts: { read: 2, recorded: 2 } });
      expect(svc.runtime('aos').instances[0]).toMatchObject({ current: { buildId: m.buildId }, install: { outcome: 'confirmed' } });
      // a record written later still arrives, on the five-minute pass, which also keeps the self-observation fresh
      const later = identity.installReceipts({ backups, instance: identity.ensureInstance(data), via: 'restore' });
      later.write('install-delivered', { expected, observed: { artifactSha256: 'b'.repeat(64) } });
      await vi.advanceTimersByTimeAsync(SELF_OBSERVE_MS);
      await vi.waitFor(() => expect(svc.store.runtime('aos').receipts).toHaveLength(6));
      await vi.waitFor(() => expect(w.status().running).toBe(false));
      expect(w.status().lastPass).toMatchObject({ trigger: 'timer', receipts: { recorded: 1 }, self: { recorded: true, refreshed: true } });
      // a quiet pass reads no file
      await vi.advanceTimersByTimeAsync(SELF_OBSERVE_MS);
      await vi.waitFor(() => expect(w.status().running).toBe(false));
      expect(w.status().lastPass).toMatchObject({ trigger: 'timer', builds: { read: 0 }, receipts: { read: 0 }, checks: { read: 0 } });
      w.stop();
      const passes = w.status().lastPass!.id;
      await vi.advanceTimersByTimeAsync(SELF_OBSERVE_MS * 2);
      expect(w.status().lastPass!.id).toBe(passes);
    } finally { vi.useRealTimers(); }
  });

  it('a receipt that replaced or restarted what runs withholds the current build until something is observed again', () => {
    const at = (s: number) => new Date(Date.parse('2026-11-19T10:00:00.000Z') + s * 1000).toISOString();
    const actor = { kind: 'collector' as const, id: 'c', label: 'c', via: 'release-controller' as const };
    const o = (id: string, buildId: string, s: number): RuntimeObservation => ({ observationId: id, projectId: 'aos', instanceId: 'desk', component: 'service', identity: { buildId, verified: true }, source: 'self', at: at(s), recordedAt: at(s), provenance: 'observed', recordedBy: actor });
    const r = (id: string, stage: InstallReceipt['stage'], s: number, observed?: string): InstallReceipt => ({ receiptId: id, projectId: 'aos', attemptId: 'a1', stage, instance: { id: 'desk', label: 'desk' }, expectedBuildId: 'b104', ...(observed ? { observed: { buildId: observed } } : {}), at: at(s), recordedAt: at(s), provenance: 'observed', recordedBy: actor });
    const now = Date.parse(at(60));
    expect(deriveInstances([], [o('o1', 'b105', 0)], now)[0]).toMatchObject({ current: { buildId: 'b105' } });
    const rolled = deriveInstances([r('r1', 'rolled-back', 10)], [o('o1', 'b105', 0)], now)[0]!;
    expect(rolled.current).toBeUndefined();
    expect(rolled).toMatchObject({ pending: { stage: 'rolled-back' }, last: { buildId: 'b105' }, freshness: 'fresh' });
    // a refused rollback (failed) changes nothing that runs
    expect(deriveInstances([r('r2', 'failed', 10)], [o('o1', 'b105', 0)], now)[0]).toMatchObject({ current: { buildId: 'b105' } });
    // the service observed again after it
    expect(deriveInstances([r('r1', 'rolled-back', 10)], [o('o1', 'b105', 0), o('o2', 'b104', 20)], now)[0]).toMatchObject({ current: { buildId: 'b104' } });
  });
});

describe('the routes and the module', () => {
  it('POST asks for a pass and takes no facts; GET reports the last pass; the page\'s guards hold', async () => {
    const { f, backups } = setup();
    const repo = repoFixture(), m = build(repo, backups);
    f.h.ctx.issuesWiring = new IssuesWiring({ issues: f.h.ctx.issues!, dataDir: f.h.config.dataDir, backups: () => backups, projects: () => f.h.ctx.store.state.projects, appRoot: f.h.root, originOf: () => undefined });
    expect((await f.req('GET', '/api/issues/release-records')).json).toMatchObject({ running: false, selfEveryMs: null });
    expect((await f.req('POST', '/api/issues/release-records', { builds: [{ buildId: m.buildId }] })).status).toBe(400);
    expect((await call(f.h.app, 'POST', '/api/issues/release-records', {}, { origin: 'http://127.0.0.1:4871' })).status).toBe(403);
    expect((await call(f.h.app, 'GET', '/api/issues/release-records', undefined, { cookie: '' })).status).toBe(403);
    expect(f.h.ctx.issues!.listBuilds('aos')).toEqual([]);
    const done = await f.req('POST', '/api/issues/release-records', {});
    expect(done.status, JSON.stringify(done.json)).toBe(200);
    expect(done.json.pass).toMatchObject({ trigger: 'request', builds: { recorded: 1 } });
    expect((await f.req('GET', '/api/issues/release-records')).json.lastPass).toMatchObject({ id: done.json.pass.id, builds: { recorded: 1 } });
  });

  it('with the module off there is no wiring, its routes say so, and nothing is read or recorded', async () => {
    const { ctx, app } = testApp({ modulesOff: ['issues'] });
    expect(ctx.issuesWiring).toBeUndefined();
    const off = await call(app, 'POST', '/api/issues/release-records', {}, { origin: 'http://127.0.0.1:4871', 'x-agentic-os-approval': ctx.orchestration.approvalToken });
    expect([off.status, off.json.code]).toEqual([404, 'MODULE_OFF']);
    expect((await call(app, 'GET', '/api/issues/release-records')).json.code).toBe('MODULE_OFF');
    expect(fs.existsSync(path.join(ctx.config.dataDir, 'issues'))).toBe(false);
  });
});

describe('the issues store\'s schema and the controller\'s rollback check', () => {
  it('a build names issues at the version the store writes, and rollback compatibility reads A1\'s schema.json', () => {
    const declared = JSON.parse(fs.readFileSync(path.resolve('shared', 'data-schemas.json'), 'utf8')).stores;
    expect(declared.issues).toBe(ISSUES_SCHEMA_VERSION);
    expect(declared.issues).toBeGreaterThanOrEqual(ISSUES_MIN_READER);
    const reads = identity.dataSchemasOf(path.resolve('.'));
    expect(reads.issues).toEqual({ reads: ISSUES_SCHEMA_VERSION });
    // the store as A1 writes it, read by the controller
    const data = tmpDir('aos-a3-data-');
    expect(new IssuesStore(data).tooNew).toBeUndefined();
    const states = identity.readSchemaStates(data);
    expect(states).toEqual([{ store: 'issues', version: ISSUES_SCHEMA_VERSION, minReader: ISSUES_MIN_READER, ignoredByOlder: true }]);
    // a build of this source reads it; a build from before identity reporting may leave it alone
    expect(identity.rollbackCompat(states, { dataSchemas: reads })).toMatchObject({ ok: true });
    expect(identity.rollbackCompat(states, undefined)).toMatchObject({ ok: true });
    // a newer store that older readers may not ignore refuses a target that reads this version
    fs.writeFileSync(path.join(data, 'issues', 'schema.json'), JSON.stringify({ store: 'issues', version: ISSUES_SCHEMA_VERSION + 1, minReader: ISSUES_SCHEMA_VERSION + 1, ignoredByOlder: false }));
    expect(identity.rollbackCompat(identity.readSchemaStates(data), { dataSchemas: reads }).ok).toBe(false);
  });
});
