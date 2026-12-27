import { execFileSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { waitFor } from './helpers.js';
import { buildNow, calls, distLabel, endStages, health, loadedBuilds, makeStage, nextBuild, openApp, restartArgs, runRelease, snapshots, type Stage } from './release-standin.js';
import { listBuildManifests, listInstallReceipts, readInstance } from '../system/build-records.js';
import type { BuildReceipt } from '../../shared/build-identity.js';
// @ts-expect-error plain JavaScript script, not part of the server build
import { buildIdOf, sourceFingerprint } from '../../scripts/build-identity.mjs';
// @ts-expect-error plain JavaScript script, not part of the server build
import { pageCookie, readPageKey } from '../../scripts/service-proof.mjs';
// @ts-expect-error plain JavaScript script, not part of the server build
import { distFingerprint } from '../../scripts/release-prune.mjs';

/**
 * Build identity in the installer (Issues and Releases A2, 2026-11-19): `release.mjs install`, `install --restart`,
 * `rollback` and their receipts, rehearsed on stages of the test's own (release-standin.ts): a stand-in app on a port of
 * its own, a temporary repository whose build is a small script, a data folder, a backups folder and a lease folder. The
 * builds are real runs of release.mjs's frozen-source path with the stand-in's build script in place of npm run build;
 * nothing reaches the real app, its port, its build, its data or its backups. The rows of the assignment's section 12
 * each test answers are named in its title and in docs/issues/notes/A2.md.
 */
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
  await endStages();
});
const json = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));
const manifestIn = (dist: string) => json(path.join(dist, 'build-manifest.json'));
const distManifest = (stage: Stage) => manifestIn(path.join(stage.repo, 'dist'));
const receipts = (stage: Stage): BuildReceipt[] => listInstallReceipts({ backups: stage.backups, limit: 500 }).items;
const ofAttempt = (stage: Stage, attemptId: string) => receipts(stage).filter((r) => r.attemptId === attemptId);
const named = (list: BuildReceipt[]) => list.map((r) => `${r.phase ?? '-'}:${r.stage}`);
const short = (id: string) => id.slice(0, 12);
/** Every file under a folder by its bytes, to show nothing in it changed. */
const contents = (dir: string): Record<string, string> => {
  const out: Record<string, string> = {};
  const walk = (d: string) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const full = path.join(d, e.name); if (e.isDirectory()) walk(full); else out[path.relative(dir, full)] = fs.readFileSync(full, 'base64'); } };
  walk(dir);
  return out;
};
/** The stand-in's health as the page reads it, with the stage's own page key (a stand-in's key, never a real one). */
async function keyedHealth(stage: Stage): Promise<{ build?: { buildId?: string; bootId?: string } }> {
  const r = await fetch(`http://127.0.0.1:${stage.port}/api/health`, { headers: { cookie: pageCookie(stage.port, readPageKey(stage.data)) }, signal: AbortSignal.timeout(3000) });
  return r.json() as Promise<{ build?: { buildId?: string; bootId?: string } }>;
}
const gitIn = (repo: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@localhost', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 30_000 }).trim();

/**
 * An old process on the stage's port: it proves the data folder's page key (it is that folder's service, from before the
 * install) and reports the build it loaded, which is not the new one. It leaves when the install asks the rejected app to
 * quit the forced way, as a process that does quit would.
 */
async function oldProcess(stage: Stage, build: { buildId: string; stamp: string }, version = 'v1'): Promise<void> {
  const key = readPageKey(stage.data) as string;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1'), send = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (url.pathname === '/api/page/proof') return send(200, { proof: createHmac('sha256', key).update(`agentic-os page proof 1\n127.0.0.1:${stage.port}\n${url.searchParams.get('nonce') ?? ''}`).digest('base64url') });
    if (url.pathname !== '/api/health') return send(404, { error: 'not found' });
    const keyed = (req.headers.cookie ?? '').split(';').some((p) => p.trim() === pageCookie(stage.port, key));
    return send(200, keyed ? { ok: true, name: 'agentic-os', version, build: { identityVersion: 1, known: true, buildId: build.buildId, stamp: build.stamp, bootId: 'old-process', startedAt: new Date(Date.now() - 3600_000).toISOString() } } : { ok: true, name: 'agentic-os', version });
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(stage.port, '127.0.0.1', resolve); });
  const close = () => new Promise<void>((resolve) => { clearInterval(watch); server.closeAllConnections(); server.close(() => resolve()); if (!server.listening) resolve(); });
  const watch = setInterval(() => { if (calls(stage).some((c) => c.helper === 'close' && c.force)) void close(); }, 50);
  cleanups.push(close);
}

describe('install --restart confirms the build only when the service reports it (section 12: old process answers health)', () => {
  it('records the expected build, confirms it from the service that proved the key, and a manifest changed on disk changes nothing it reports', async () => {
    const stage = await makeStage('good');
    await openApp(stage);
    nextBuild(stage, 'good', 'v2');
    const run = runRelease(stage, restartArgs(stage, { gatewayPort: 0 }));
    expect(await run.done, run.out()).toBe(0);
    const out = run.out(), m = distManifest(stage), [snap] = snapshots(stage);
    expect(buildIdOf(m)).toBe(m.buildId);
    expect(out).toContain('Froze the source to build from');
    expect(out).toContain(`  build identity: ${short(m.buildId)}…, confirmed: the service proved this data folder's key and reports exactly that build`);
    expect(out).toContain('The MCP gateway runs from the checkout\'s source and is not part of this confirmation');
    // the stamp fixed before compiling is the one compiled into the page (the stand-in's dist/client/stamp.txt)
    expect(fs.readFileSync(path.join(stage.repo, 'dist', 'client', 'stamp.txt'), 'utf8').trim()).toBe(m.stamp);
    // one attempt, each stage once, in order, for this data folder's instance
    const list = receipts(stage), instance = readInstance(stage.data)!;
    expect(named(list)).toEqual(['install:artifact-produced', 'install:install-delivered', 'install:restart-attempted', 'install:health-observed', 'install:identity-confirmed']);
    expect(new Set(list.map((r) => r.attemptId)).size).toBe(1);
    expect(list.every((r) => r.via === 'install-restart' && r.instance?.id === instance.id && r.instance.label === 'desktop-local' && 'buildId' in r.expected! && r.expected.buildId === m.buildId)).toBe(true);
    const produced = list[0]!.expected as { artifactSha256: string; manifestSha256: string; sourceFingerprint: string };
    expect(produced.artifactSha256).toBe(json(path.join(snap!, 'delivered.json')).dist);
    expect(produced.artifactSha256).toBe(distFingerprint(path.join(stage.repo, 'dist')));
    expect(produced.sourceFingerprint).toBe(m.source.fingerprint);
    expect(list[1]!.observed?.artifactSha256).toBe(produced.artifactSha256);
    const seen = list[3]!.observed!, started = loadedBuilds(stage).at(-1)!;
    expect(seen).toMatchObject({ health: 'answered', proven: true, version: 'v2', identity: 'matched', build: { known: true, buildId: m.buildId, stamp: m.stamp, bootId: started.build!.bootId } });
    expect(json(path.join(snap!, 'restart.json'))).toMatchObject({ outcome: 'installed', attemptId: list[0]!.attemptId, identity: { verdict: 'matched' } });
    // the build is recorded once, byte for byte the manifest in dist
    expect(listBuildManifests({ backups: stage.backups }).items.map((b) => b.buildId)).toEqual([m.buildId]);
    expect(fs.readFileSync(path.join(stage.backups, 'records', 'builds', `${m.buildId}.json`), 'utf8')).toBe(fs.readFileSync(path.join(stage.repo, 'dist', 'build-manifest.json'), 'utf8'));
    expect(fs.existsSync(path.join(stage.backups, 'staging', list[0]!.attemptId))).toBe(false);
    // another valid manifest lands in dist under the running process: what it reports is still what it loaded
    const body = { ...m, builtAt: '2030-01-01T00:00:00.000Z' };
    delete (body as { buildId?: string }).buildId;
    fs.writeFileSync(path.join(stage.repo, 'dist', 'build-manifest.json'), JSON.stringify({ ...body, buildId: buildIdOf(body) }));
    expect((await keyedHealth(stage)).build).toMatchObject({ buildId: m.buildId, bootId: started.build!.bootId });
  }, 90_000);

  it('an old process answering 200 with its own build fails it: the attempt is kept, and the last good build comes back confirmed (section 12: install failure and rollback)', async () => {
    const stage = await makeStage('good');
    // the last good build carries a manifest: installed through release.mjs, with the app closed
    nextBuild(stage, 'good', 'v1b');
    const first = runRelease(stage, ['install']);
    expect(await first.done, first.out()).toBe(0);
    const v1 = distManifest(stage), firstAttempt = receipts(stage)[0]!.attemptId;
    expect(named(ofAttempt(stage, firstAttempt))).toEqual(['-:artifact-produced', '-:install-delivered']);
    await openApp(stage);
    nextBuild(stage, 'good', 'v2', true);
    // the new build is never started on its first open, so what answers then is the old process
    fs.writeFileSync(path.join(stage.ctl, 'open-mode'), 'later');
    const run = runRelease(stage, restartArgs(stage, { gatewayPort: 0 }));
    await waitFor(() => fs.existsSync(path.join(stage.ctl, 'build-waiting')) || undefined, 30_000);
    await oldProcess(stage, v1, 'v1b');
    fs.writeFileSync(path.join(stage.ctl, 'build-go'), '');
    expect(await run.done, run.out()).toBe(4);
    const out = run.out(), [point] = snapshots(stage, 'rollback-restore-point'), v2 = manifestIn(path.join(point!, 'dist'));
    expect(v2.buildId).not.toBe(v1.buildId);
    expect(out).toContain(`The new build is rejected: it was installed, but it answered /api/health on port ${stage.port}, but not as the build in dist: it reports build ${short(v1.buildId)}, not ${short(v2.buildId)}.`);
    expect(out).toContain('The new build was rejected, and the last good build is back and healthy.');
    expect(out).toContain(`  its identity: ${short(v1.buildId)}…, confirmed`);
    const attempt = receipts(stage).find((r) => r.via === 'install-restart')!.attemptId, list = ofAttempt(stage, attempt);
    expect(named(list)).toEqual(['install:artifact-produced', 'install:install-delivered', 'install:restart-attempted', 'install:health-observed', 'install:failed', 'rollback:rolled-back', 'rollback:restart-attempted', 'rollback:health-observed', 'rollback:identity-confirmed']);
    // the old process's answer, kept in the failed attempt
    expect(list[3]!.observed).toMatchObject({ proven: true, identity: 'mismatched', build: { buildId: v1.buildId, bootId: 'old-process' } });
    expect(list[4]!.reason).toContain(`it reports build ${short(v1.buildId)}, not ${short(v2.buildId)}`);
    // the build put back, confirmed from the process that started for it
    // the snapshot this install took (the newer of the two: the first plain install took the other)
    expect(list[5]!).toMatchObject({ expected: { buildId: v1.buildId }, snapshot: path.basename(snapshots(stage).sort().at(-1)!), restorePoint: path.basename(point!) });
    expect(list[8]!.observed).toMatchObject({ identity: 'matched', build: { buildId: v1.buildId, bootId: loadedBuilds(stage).at(-1)!.build!.bootId } });
    expect(await health(stage)).toMatchObject({ version: 'v1b' });
    // the newer build's history stays: its record, and its dist in the restore point
    expect(listBuildManifests({ backups: stage.backups }).items.map((b) => b.buildId).sort()).toEqual([v1.buildId, v2.buildId].sort());
    expect(named(ofAttempt(stage, firstAttempt))).toEqual(['-:artifact-produced', '-:install-delivered']);
  }, 120_000);

  it('a failed install that goes back to a build from before identity reporting: health comes back, its identity stays unknown, and the two are recorded apart', async () => {
    const stage = await makeStage('good');
    // v1 reports no build at all, as a build from before this change
    nextBuild(stage, 'good', 'v1', false, false, false);
    buildNow(stage);
    await openApp(stage);
    nextBuild(stage, 'never-listens', 'v2');
    const run = runRelease(stage, restartArgs(stage, { gatewayPort: 0 }));
    expect(await run.done, run.out()).toBe(4);
    const out = run.out(), list = receipts(stage);
    expect(named(list)).toEqual(['install:artifact-produced', 'install:install-delivered', 'install:restart-attempted', 'install:failed', 'rollback:rolled-back', 'rollback:restart-attempted', 'rollback:health-observed']);
    expect(list[3]!).toMatchObject({ observed: { health: 'no-answer' } });
    expect(list[4]!.expected).toMatchObject({ unknown: true, reason: expect.stringContaining('from before identity reporting') });
    // operational health observed; identity explicitly unknown, never inferred from its version label
    expect(list[6]!.observed).toMatchObject({ health: 'answered', identity: 'unknown', version: 'v1' });
    expect(list[6]!.observed).not.toHaveProperty('build');
    expect(list.some((r) => r.stage === 'identity-confirmed')).toBe(false);
    expect(out).toContain('  its identity: not known: the build in dist has no build manifest (it is from before identity reporting), so which build loaded is not verified. Health answers; which build loaded is unverified');
    expect(loadedBuilds(stage).at(-1)).toMatchObject({ label: 'v1', build: null });
    expect(await health(stage)).toMatchObject({ version: 'v1' });
  }, 90_000);
});

describe('rollback refuses an incompatible target before any data changes (section 12: incompatible rollback target)', () => {
  const schema = (stage: Stage, value: Record<string, unknown>) => { fs.mkdirSync(path.join(stage.data, 'issues'), { recursive: true }); fs.writeFileSync(path.join(stage.data, 'issues', 'schema.json'), JSON.stringify(value)); };
  /** A snapshot of the stage's dist as it is, optionally with a manifest that names what it reads. */
  const snapshotOf = (stage: Stage, name: string, dataSchemas?: Record<string, { reads: number }>) => {
    const dir = path.join(stage.backups, name);
    fs.cpSync(path.join(stage.repo, 'dist'), path.join(dir, 'dist-before'), { recursive: true });
    if (dataSchemas) {
      const body = { manifestVersion: 1, project: 'stand-in', stamp: 'a'.repeat(64), builtAt: '2026-11-01T00:00:00.000Z', dataSchemas };
      fs.writeFileSync(path.join(dir, 'dist-before', 'build-manifest.json'), JSON.stringify({ ...body, buildId: buildIdOf(body) }));
    }
    return dir;
  };

  it('by hand: a store the target cannot read refuses it with nothing changed, --downgrade-data included; one older builds may ignore does not', async () => {
    const stage = await makeStage('good');
    const legacy = snapshotOf(stage, '20261101-000000-pre-install'), reads1 = snapshotOf(stage, '20261101-000100-pre-install', { issues: { reads: 1 } }), reads2 = snapshotOf(stage, '20261101-000200-pre-install', { issues: { reads: 2 } });
    schema(stage, { store: 'issues', version: 2, minReader: 2, ignoredByOlder: false });
    const data = contents(stage.data), dist = contents(path.join(stage.repo, 'dist')), entries = fs.readdirSync(stage.backups).sort();
    for (const [target, why] of [[legacy, 'the target build has no build manifest'], [reads1, 'the target build reads 1']] as const) {
      for (const extra of [[], ['--downgrade-data']]) {
        const r = runRelease(stage, ['rollback', '--to', target, ...extra]);
        expect(await r.done, r.out()).toBe(2);
        expect(r.out()).toContain(`Refused: the build in ${target} cannot read this data, so nothing was changed:`);
        expect(r.out()).toContain(why);
        expect(r.out()).toContain('No data is rewritten, discarded or restored to make a rollback fit.');
      }
    }
    // nothing changed: the data, the build in dist, and no restore point was made
    expect(contents(stage.data)).toEqual(data);
    expect(contents(path.join(stage.repo, 'dist'))).toEqual(dist);
    expect(fs.readdirSync(stage.backups).filter((n) => n !== 'records').sort()).toEqual(entries);
    // each refusal is a receipt of its own, and none says rolled back
    const refused = receipts(stage);
    expect(refused).toHaveLength(4);
    expect(refused.every((r) => r.via === 'rollback' && r.stage === 'failed' && r.reason?.startsWith('refused before anything changed'))).toBe(true);
    // a dry run says it would be refused, and changes nothing
    const dry = runRelease(stage, ['rollback', '--to', legacy, '--dry-run']);
    expect(await dry.done, dry.out()).toBe(0);
    expect(dry.out()).toContain(`A rollback to the build in ${legacy} would be refused: it cannot read this data.`);
    expect(dry.out()).toContain('Dry run: nothing was changed. The rollback itself would be refused (above).');
    // a target that reads the store, or a store older builds may ignore, rolls back
    const ok = runRelease(stage, ['rollback', '--to', reads2]);
    expect(await ok.done, ok.out()).toBe(0);
    expect(ok.out()).toContain('data it reads: issues: version 2, which needs a reader of 2 or later; the target reads 2.');
    schema(stage, { store: 'issues', version: 2, minReader: 2, ignoredByOlder: true });
    // a restore point is named by the second it is made: a second rollback in the same second would find the first's
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const ignored = runRelease(stage, ['rollback', '--to', legacy]);
    expect(await ignored.done, ignored.out()).toBe(0);
    expect(receipts(stage).filter((r) => r.stage === 'rolled-back')).toHaveLength(2);
    expect(json(path.join(stage.data, 'issues', 'schema.json'))).toMatchObject({ version: 2, minReader: 2 });
  }, 90_000);

  it('on the way back from a rejected build: a store the new build left that the last good one cannot read stops the return, with nothing changed', async () => {
    const stage = await makeStage('good');
    await openApp(stage);
    nextBuild(stage, 'unhealthy', 'v2', true);
    const run = runRelease(stage, restartArgs(stage, { gatewayPort: 0, healthWait: 2 }));
    await waitFor(() => fs.existsSync(path.join(stage.ctl, 'build-waiting')) || undefined, 30_000);
    // as the new build would migrate it: a store at a version the last good build (which names no stores) may not ignore
    schema(stage, { store: 'issues', version: 1, minReader: 1, ignoredByOlder: false });
    const store = fs.readFileSync(path.join(stage.data, 'issues', 'schema.json'));
    fs.writeFileSync(path.join(stage.ctl, 'build-go'), '');
    expect(await run.done, run.out()).toBe(5);
    const out = run.out(), [snap] = snapshots(stage);
    expect(out).toContain(`and the return to the last good build did not finish: the build in ${snap} cannot read this data, so nothing was changed:`);
    expect(out).toContain('issues (version 1) needs a build that reads it');
    // the rollback changed nothing: dist still holds the rejected build, the store is as it was, and no restore point
    expect(distLabel(stage)).toBe('v2');
    expect(fs.readFileSync(path.join(stage.data, 'issues', 'schema.json')).equals(store)).toBe(true);
    expect(snapshots(stage, 'rollback-restore-point')).toEqual([]);
    const list = receipts(stage);
    expect(named(list)).toEqual(['install:artifact-produced', 'install:install-delivered', 'install:restart-attempted', 'install:failed', 'rollback:failed']);
    expect(list[4]!.reason).toContain('refused before anything changed');
  }, 90_000);
});

describe('receipts while the service is down (section 12: service offline during install; offline or stale target)', () => {
  it('a plain install with the app closed leaves its receipts, and a run killed after writing some leaves each one once', async () => {
    const stage = await makeStage('good');
    nextBuild(stage, 'good', 'v2');
    const plain = runRelease(stage, ['install']);
    expect(await plain.done, plain.out()).toBe(0);
    expect(plain.out()).toContain('Not confirmed: this install does not open the app');
    expect(await health(stage)).toBeUndefined();
    const first = receipts(stage);
    expect(named(first)).toEqual(['-:artifact-produced', '-:install-delivered']);
    expect(first.every((r) => r.via === 'install')).toBe(true);
    // read twice: the same ids, so taking them in twice records them once
    expect(receipts(stage).map((r) => r.id)).toEqual(first.map((r) => r.id));
    const kept = Object.fromEntries(fs.readdirSync(path.join(stage.backups, 'records', 'receipts')).map((n) => [n, fs.readFileSync(path.join(stage.backups, 'records', 'receipts', n), 'utf8')]));
    // an install that is killed while it waits for an app nobody starts: what it wrote before is whole and readable
    nextBuild(stage, 'good', 'v3');
    fs.writeFileSync(path.join(stage.ctl, 'open-mode'), 'nothing');
    const killed = runRelease(stage, restartArgs(stage, { gatewayPort: 0, healthWait: 30 }));
    await waitFor(() => killed.out().includes('Waiting up to 30 s for /api/health') || undefined, 30_000);
    killed.child.kill();
    await killed.done;
    const after = receipts(stage), attempt = after.find((r) => r.via === 'install-restart')!.attemptId;
    expect(named(ofAttempt(stage, attempt))).toEqual(['install:artifact-produced', 'install:install-delivered', 'install:restart-attempted']);
    expect(listInstallReceipts({ backups: stage.backups })).toMatchObject({ skipped: 0, total: 5 });
    for (const [name, text] of Object.entries(kept)) expect(fs.readFileSync(path.join(stage.backups, 'records', 'receipts', name), 'utf8')).toBe(text);
  }, 90_000);

  it('an app that never answers, before and after the return: each attempt is dated, and nothing is confirmed', async () => {
    const stage = await makeStage('good');
    await openApp(stage);
    nextBuild(stage, 'never-listens', 'v2');
    fs.writeFileSync(path.join(stage.ctl, 'open-mode'), 'once');
    const run = runRelease(stage, restartArgs(stage, { gatewayPort: 0, healthWait: 2 }));
    expect(await run.done, run.out()).toBe(5);
    const list = receipts(stage);
    expect(named(list)).toEqual(['install:artifact-produced', 'install:install-delivered', 'install:restart-attempted', 'install:failed', 'rollback:rolled-back', 'rollback:restart-attempted', 'rollback:failed']);
    expect(list.filter((r) => r.stage === 'failed').every((r) => r.observed?.health === 'no-answer')).toBe(true);
    expect(list.some((r) => r.stage === 'health-observed' || r.stage === 'identity-confirmed')).toBe(false);
    const times = list.map((r) => Date.parse(r.at));
    expect(times.every((t, i) => Number.isFinite(t) && (i === 0 || t >= times[i - 1]!))).toBe(true);
  }, 90_000);
});

describe('the frozen source through release.mjs (section 12: two dirty builds at one HEAD; concurrent source edits during build)', () => {
  it('two dirty builds of one HEAD get distinct identities, and a later commit relabels neither', async () => {
    const stage = await makeStage('good');
    gitIn(stage.repo, 'add', '-A');
    gitIn(stage.repo, 'commit', '-q', '-m', 'the stand-in source');
    const head = gitIn(stage.repo, 'rev-parse', 'HEAD');
    // a snapshot is named by the second it is taken, so two installs never start within one second of each other
    const install = async (label: string) => { await new Promise((resolve) => setTimeout(resolve, 1100)); nextBuild(stage, 'good', label); const r = runRelease(stage, ['install']); expect(await r.done, r.out()).toBe(0); return distManifest(stage); };
    fs.appendFileSync(path.join(stage.repo, 'app.template.mjs'), '\n// uncommitted one\n');
    const a = await install('v2');
    fs.appendFileSync(path.join(stage.repo, 'app.template.mjs'), '// uncommitted two\n');
    const b = await install('v3');
    expect([a.source.commit, b.source.commit]).toEqual([head, head]);
    expect([a.source.clean, b.source.clean]).toEqual([false, false]);
    expect(a.source.fingerprint).not.toBe(b.source.fingerprint);
    expect(a.buildId).not.toBe(b.buildId);
    expect(b.previousBuild).toEqual({ buildId: a.buildId, commit: head });
    const records = (id: string) => fs.readFileSync(path.join(stage.backups, 'records', 'builds', `${id}.json`));
    const kept = [records(a.buildId), records(b.buildId)];
    // the uncommitted work is committed and built again: a clean build of the same bytes, a build of its own
    gitIn(stage.repo, 'commit', '-q', '-am', 'commit the work');
    const c = await install('v4');
    expect(c.source).toMatchObject({ commit: gitIn(stage.repo, 'rev-parse', 'HEAD'), clean: true, fingerprint: b.source.fingerprint });
    expect(c.buildId).not.toBe(b.buildId);
    expect(c.commits.from).toBe(head);
    expect(c.commits.list.map((x: { sha: string }) => x.sha)).toEqual([c.source.commit]);
    // the earlier builds' records are byte for byte as they were, and still name the commit they were built from
    expect(records(a.buildId).equals(kept[0]!)).toBe(true);
    expect(records(b.buildId).equals(kept[1]!)).toBe(true);
    expect(listBuildManifests({ backups: stage.backups }).items.map((x) => [x.buildId, x.source.commit, x.source.clean])).toEqual([[c.buildId, c.source.commit, true], [b.buildId, head, false], [a.buildId, head, false]]);
  }, 120_000);

  it('edits to the checkout while the build runs change neither the build nor the identity it records', async () => {
    const stage = await makeStage('good');
    const before = sourceFingerprint(stage.repo);
    nextBuild(stage, 'good', 'v2', true);
    const run = runRelease(stage, ['install']);
    await waitFor(() => fs.existsSync(path.join(stage.ctl, 'build-waiting')) || undefined, 30_000);
    fs.appendFileSync(path.join(stage.repo, 'app.template.mjs'), '\nexport const EDITED_DURING_BUILD = true;\n');
    fs.writeFileSync(path.join(stage.repo, 'late.txt'), 'added during the build');
    fs.writeFileSync(path.join(stage.ctl, 'build-go'), '');
    expect(await run.done, run.out()).toBe(0);
    const m = distManifest(stage);
    expect(m.source).toMatchObject({ fingerprint: before.fingerprint, files: before.files });
    expect(fs.readFileSync(path.join(stage.repo, 'dist', 'app.mjs'), 'utf8')).not.toContain('EDITED_DURING_BUILD');
    expect(sourceFingerprint(stage.repo).fingerprint).not.toBe(m.source.fingerprint);
    const attempt = receipts(stage)[0]!.attemptId;
    expect(fs.existsSync(path.join(stage.backups, 'staging', attempt))).toBe(false);
  }, 90_000);
});
