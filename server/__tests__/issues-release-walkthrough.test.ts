import { execFileSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { waitFor } from './helpers.js';
import { appPid, endStages, loadedBuilds, makeStage, nextBuild, openApp, restartArgs, runRelease, snapshots, standInAlive, type Stage } from './release-standin.js';
import { PNG, agent, issuesApp, key, makeTeam, owner } from './issues-fixture.js';
import { IssueService } from '../issues/service.js';
import { teamsPort, type IssueTeamsPort } from '../issues/teams-port.js';
import { IssuesWiring } from '../issues/wiring.js';
import { listInstallReceipts, readInstance } from '../system/build-records.js';
import { manualBuildSchema, manualObservationSchema, manualReceiptSchema } from '../../shared/issues.js';
import type { BuildManifest, BuildReceipt, LoadedIdentity } from '../../shared/build-identity.js';
import type { IntegrationRecord } from '../../shared/teams.js';
// @ts-expect-error plain JavaScript script, not part of the server build
import * as identity from '../../scripts/build-identity.mjs';
// @ts-expect-error plain JavaScript script, not part of the server build
import { pageCookie, readPageKey } from '../../scripts/service-proof.mjs';

/**
 * The assignment's walkthrough end to end (Issues and Releases A3, 2026-11-19; docs/issues/notes/A3.md): the real release
 * controller (scripts/release.mjs, its frozen-source builds, receipts, identity confirmation and rollback) run against
 * the stand-ins of release-standin.ts (a temporary repository whose build is the stand-in's build script, not npm run
 * build; a stand-in app on a port of its own; its own data, backups and lease folders), with the issues domain service on
 * the stand-in's data folder and the A3 wiring reading the controller's records into it. Nothing reaches the real app,
 * its ports, its build, its data or its backups.
 *
 *  1. AOS-142 is captured with a screenshot while desktop-local runs B104 (a plain install made with no service running,
 *     whose receipts the service takes in once when it starts);
 *  2. a team task is linked, a fix reported, the team's integration recorded, and the full check's receipt for exactly
 *     the fix's source taken in as an observed check;
 *  3. B105 is built by install --restart from the frozen source, its membership traced to the attempt and integration;
 *  4. verified and included in B105 while desktop-local still reports B104 (an old B104 process holds the port);
 *  5. that old process answering health with its own identity does not confirm; B105 is confirmed once the service that
 *     loaded it answers;
 *  6. a rollback to B104 by hand: B105's record and membership and the confirmed attempt are kept, and what runs changes;
 *  7. a regression reopened as a new attempt, nothing rewritten.
 * A second registered project records a manual build and deployment and stays apart.
 */
const ORIGIN = 'https://github.com/example/aos-standin.git';
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
  await endStages();
});
const gitIn = (repo: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@localhost', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 30_000 }).trim();
const distManifest = (stage: Stage): BuildManifest => JSON.parse(fs.readFileSync(path.join(stage.repo, 'dist', 'build-manifest.json'), 'utf8'));
const receipts = (stage: Stage): BuildReceipt[] => listInstallReceipts({ backups: stage.backups, limit: 500 }).items;
const named = (list: BuildReceipt[]) => list.map((r) => `${r.phase ?? '-'}:${r.stage}`);
const sha = (data: string | Buffer) => identity.sha256(data) as string;

/** What the stand-in app that started last reported loading at its start, as the service's loadedIdentity() says it. */
function loadedBy(stage: Stage): LoadedIdentity {
  const entry = loadedBuilds(stage).at(-1)!, b = entry.build as (LoadedIdentity & { known: boolean }) | null, instance = readInstance(stage.data);
  return { identityVersion: 1, known: !!b?.known, ...(b?.known ? { buildId: b.buildId!, stamp: b.stamp!, ...(b.builtAt ? { builtAt: b.builtAt } : {}) } : { reason: 'missing' as const }), bootId: b?.bootId ?? `legacy-${entry.pid}`, startedAt: b?.startedAt ?? new Date().toISOString(), ...(instance ? { instance } : {}) };
}

/** An old process on the stage's port: it proves the data folder's page key and answers as the build it loaded, B104. */
async function oldProcess(stage: Stage, build: BuildManifest): Promise<{ asked: () => number; close: () => Promise<void> }> {
  const pageKey = readPageKey(stage.data) as string;
  let asked = 0;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1'), send = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (url.pathname === '/api/page/proof') return send(200, { proof: createHmac('sha256', pageKey).update(`agentic-os page proof 1\n127.0.0.1:${stage.port}\n${url.searchParams.get('nonce') ?? ''}`).digest('base64url') });
    if (url.pathname !== '/api/health') return send(404, { error: 'not found' });
    const keyed = (req.headers.cookie ?? '').split(';').some((p) => p.trim() === pageCookie(stage.port, pageKey));
    if (keyed) asked++;
    return send(200, keyed ? { ok: true, name: 'agentic-os', version: 'v104', build: { identityVersion: 1, known: true, buildId: build.buildId, stamp: build.stamp, bootId: 'old-process', startedAt: new Date(Date.now() - 3600_000).toISOString() } } : { ok: true, name: 'agentic-os', version: 'v104' });
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(stage.port, '127.0.0.1', resolve); });
  let closed: Promise<void> | undefined;
  const close = () => (closed ??= new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  cleanups.push(close);
  return { asked: () => asked, close };
}

describe('walkthrough through the release controller: capture, fix, B105, an install confirmed only by its identity, a rollback and a regression', () => {
  it('keeps the six facts apart at every step, from the controller\'s own records', async () => {
    // ---------------------------------------------------------------- the stand-ins and the app
    const stage = await makeStage('good');
    gitIn(stage.repo, 'config', 'core.autocrlf', 'false');
    // an origin (only its URL is read, never fetched), the stores this build reads, and the source the fix goes into
    gitIn(stage.repo, 'remote', 'add', 'origin', ORIGIN);
    fs.mkdirSync(path.join(stage.repo, 'shared'), { recursive: true });
    fs.writeFileSync(path.join(stage.repo, 'shared', 'data-schemas.json'), JSON.stringify({ stores: { issues: 1 } }));
    fs.mkdirSync(path.join(stage.repo, 'src'), { recursive: true });
    const broken = 'export const opens = false;\n';
    fs.writeFileSync(path.join(stage.repo, 'src', 'dropdown.mjs'), broken);
    gitIn(stage.repo, 'add', '-A');
    gitIn(stage.repo, 'commit', '-q', '-m', 'the stand-in source');
    // the app's projects and teams (a test app of its own); the issues domain service on the stand-in's data folder
    const f = issuesApp();
    const aos = f.h.ctx.store.state.projects.find((p) => p.id === 'aos')!;
    aos.rootPath = stage.repo;
    aos.repo = { rootPath: stage.repo, remoteUrl: ORIGIN };
    const team = makeTeam(f.h, 'aos', 'Lattice Aspect builders');
    // the team's own integration record for the task, as the team service keeps it after integrating (a fixture: no worktree)
    const real = teamsPort(() => f.h.ctx.rooms.teams), integrated: { taskId?: string; record?: IntegrationRecord } = {};
    const port: IssueTeamsPort = { ...real, task: (teamId, taskId) => { const s = real.task(teamId, taskId); return s && taskId === integrated.taskId && integrated.record ? { ...s, integrations: [integrated.record] } : s; } };
    const service = () => new IssueService({ dataDir: stage.data, attachmentsRoot: path.join(stage.root, 'attachments'), projects: () => f.h.ctx.store.state.projects, teams: port });
    const wiringOf = (svc: IssueService, extra: { skipKnown?: boolean } = {}) => new IssuesWiring({ issues: svc, dataDir: stage.data, backups: () => stage.backups, projects: () => f.h.ctx.store.state.projects, appRoot: stage.repo, identity: () => loadedBy(stage), ...extra });
    let svc = service();
    // fixture: the project already numbers its issues to 141 and its builds to 103
    svc.projects();
    const at0 = new Date().toISOString();
    svc.store.writeMeta({ projectId: 'aos', prefix: 'AOS', aliases: [], nextNumber: 142, nextBuildNumber: 104, revision: 1, createdAt: at0, updatedAt: at0 });

    // ---------------------------------------------------------------- 1. B104, installed while no service runs; AOS-142 captured
    nextBuild(stage, 'good', 'v104');
    const first = runRelease(stage, ['install']);
    expect(await first.done, first.out()).toBe(0);
    const m104 = distManifest(stage);
    expect(named(receipts(stage))).toEqual(['-:artifact-produced', '-:install-delivered']);
    await openApp(stage);
    // the service starts: what the controller recorded while it was down is taken in, and the service observes itself
    let wiring = wiringOf(svc);
    let pass = await wiring.run('start');
    expect(pass, JSON.stringify(pass)).toMatchObject({ builds: { recorded: 1 }, receipts: { recorded: 2 }, unassigned: [], problems: [], self: { recorded: true, known: true, buildId: m104.buildId, projectId: 'aos', instanceLabel: 'desktop-local' } });
    expect(svc.build('aos', 'B104')).toMatchObject({ buildId: m104.buildId, provenance: 'observed', source: { commit: m104.source.commit, dirty: false, fingerprint: m104.source.fingerprint } });
    // received once: a restarted service reading every record again records nothing more
    expect(await wiringOf(service(), { skipKnown: false }).run('start')).toMatchObject({ builds: { recorded: 0, already: 1 }, receipts: { recorded: 0, already: 2 } });
    const instance = readInstance(stage.data)!;
    const captured = svc.create({ idempotencyKey: key(), projectId: 'aos', title: 'The voice drop-down does not open', description: 'Clicking the voice menu does nothing.', type: 'bug', priority: 'high', labels: ['voice'], status: 'inbox', affected: { buildId: m104.buildId, buildLabel: 'B104', instanceId: instance.id }, acceptance: ['The drop-down opens on the first click'], releaseNote: 'The voice drop-down opens again.' }, owner).issue;
    const id = captured.id, rev = () => svc.get('aos', id).revision;
    expect(svc.keyOf(captured)).toBe('AOS-142');
    expect((await svc.addEvidenceUpload('aos', id, { name: 'dropdown.png', body: new Uint8Array(PNG), idempotencyKey: key() }, owner)).evidence.kind).toBe('screenshot');
    expect(svc.detail('aos', id).labels).toEqual(['desktop-local reports B104']);

    // ---------------------------------------------------------------- 2. the team's fix: linked, integrated, reported, checked on its exact source
    const task = f.h.ctx.rooms.teams.createTask(team, { key: key(), title: 'Fix the voice drop-down', kind: 'implement' });
    svc.link('aos', id, { kind: 'task', expectedRevision: rev(), teamId: team, taskId: task.id }, owner);
    // the integration writes the fix into the project's checkout; its record keeps each file's content id
    const fixed = Buffer.from('export const opens = true;\n');
    fs.writeFileSync(path.join(stage.repo, 'src', 'dropdown.mjs'), fixed);
    integrated.taskId = task.id;
    integrated.record = { id: 'int-aos-142', at: new Date().toISOString(), by: 'user', integrated: [{ path: 'src/dropdown.mjs', status: 'modified', outcome: 'applied', before: sha(broken), after: sha(fixed) }], left: [] };
    gitIn(stage.repo, 'commit', '-q', '-am', 'Voice drop-down opens on the first click (AOS-142)');
    // the exact source the fix is on, as the check scripts and the build take it
    const fix = identity.sourceFingerprint(stage.repo);
    svc.reportFix('aos', id, { expectedRevision: rev(), idempotencyKey: key(), cause: 'The top bar\'s drag region swallowed the click.', changes: [{ kind: 'commit', sha: fix.commit }], source: { commit: fix.commit, dirty: !fix.clean, fingerprint: fix.fingerprint }, checks: [{ command: 'npx vitest run dropdown', result: '4 passed', passed: true }], taskIds: [] }, agent());
    expect(svc.get('aos', id).attempts[0]!.changes.find((c) => c.kind === 'integration')).toMatchObject({ observed: true, integrationId: 'int-aos-142' });
    expect(svc.detail('aos', id).labels).toEqual(['Fix reported', 'Agent says checks passed. Needs verifying', 'desktop-local reports B104; the fix is not in it']);
    // the full check on that source, its receipt written by the check scripts' own code into the controller's folder
    const ran = new Date().toISOString();
    identity.writeCheckReceipt(stage.backups, { collector: 'check-isolated', command: 'node scripts/check-isolated.mjs', label: 'the full check', startedAt: ran, endedAt: new Date().toISOString(), exitCode: 0, result: 'passed', source: identity.checkSource(stage.repo, fix, identity.trySourceFingerprint(stage.repo)), summary: ['The full check passed.'] });
    pass = await wiring.run();
    expect(pass).toMatchObject({ checks: { recorded: 1 }, builds: { recorded: 0 } });
    expect(svc.detail('aos', id).labels).toEqual(['Fix reported', 'Verified by an observed check', 'Verified, waiting for a build', 'desktop-local reports B104; the fix is not in it']);

    // ---------------------------------------------------------------- 3 and 4. B105 from the frozen source; an old B104 process still holds the port
    fs.writeFileSync(path.join(stage.ctl, 'open-mode'), 'later');
    nextBuild(stage, 'good', 'v105', true);
    const install = runRelease(stage, restartArgs(stage, { gatewayPort: 0, healthWait: 45 }));
    await waitFor(() => fs.existsSync(path.join(stage.ctl, 'build-waiting')) || undefined, 30_000);
    const old = await oldProcess(stage, m104);
    fs.writeFileSync(path.join(stage.ctl, 'build-go'), '');
    // the installer asks the service that proves the key which build it loaded; the old process answers B104, again and again
    await waitFor(() => (receipts(stage).some((r) => r.via === 'install-restart' && r.stage === 'restart-attempted') && old.asked() >= 2) || undefined, 40_000);
    const m105 = distManifest(stage);
    expect(m105.buildId).not.toBe(m104.buildId);
    expect(m105.commits.list).toEqual([expect.objectContaining({ sha: fix.commit, issues: ['AOS-142'] })]);
    expect(fs.existsSync(path.join(stage.backups, 'records', 'sources', `${m105.buildId}.json`))).toBe(true);
    // the old B104 process takes in what was recorded so far and still observes itself
    pass = await wiring.run();
    expect(pass).toMatchObject({ builds: { recorded: 1 }, receipts: { recorded: 3 }, self: { recorded: true, buildId: m104.buildId } });
    const b105 = svc.build('aos', 'B105');
    expect(b105.buildId).toBe(m105.buildId);
    expect(b105.membership).toEqual([expect.objectContaining({ issueKey: 'AOS-142', attemptNumber: 1, basis: 'integration', certainty: 'confirmed', change: expect.objectContaining({ integrationId: 'int-aos-142', observed: true }) })]);
    expect(b105.verification).toEqual([{ issueId: id, attemptId: svc.get('aos', id).attempts[0]!.id, state: 'passed', provenance: 'observed-check' }]);
    const release = svc.createRelease('aos', { idempotencyKey: key(), label: '0.2.1', channel: 'desktop', buildIds: ['B105'], notesDraft: `- ${svc.get('aos', id).releaseNote}` }, owner).release;
    let d = svc.detail('aos', id);
    expect(d.labels).toEqual(['Fix reported', 'Verified by an observed check', 'Included in build B105', 'desktop-local reports B104; the fix is not in it']);
    expect(d.availability.instances[0]).toMatchObject({ runningFix: 'no', last: { buildLabel: 'B104' } });
    expect(svc.runtime('aos').instances[0]).toMatchObject({ install: { outcome: 'in-progress', expectedBuildId: m105.buildId }, current: { buildId: m104.buildId } });

    // ---------------------------------------------------------------- 5. confirmed only once the service that loaded B105 answers
    await old.close();
    fs.rmSync(path.join(stage.ctl, 'open-mode'), { force: true });
    await openApp(stage);
    expect(await install.done, install.out()).toBe(0);
    const attempt = receipts(stage).filter((r) => r.via === 'install-restart');
    expect(named(attempt)).toEqual(['install:artifact-produced', 'install:install-delivered', 'install:restart-attempted', 'install:health-observed', 'install:identity-confirmed']);
    expect(attempt[3]!.observed).toMatchObject({ proven: true, identity: 'matched', build: { buildId: m105.buildId, bootId: loadedBuilds(stage).at(-1)!.build!.bootId } });
    expect(old.asked()).toBeGreaterThanOrEqual(2);
    // the new service starts, takes in the rest and observes itself
    svc = service();
    wiring = wiringOf(svc);
    pass = await wiring.run('start');
    expect(pass).toMatchObject({ receipts: { recorded: 2 }, self: { recorded: true, known: true, buildId: m105.buildId } });
    expect(svc.runtime('aos').instances[0]).toMatchObject({ current: { buildId: m105.buildId }, install: { outcome: 'confirmed', stages: [{ stage: 'artifact-produced' }, { stage: 'install-delivered' }, { stage: 'restart-attempted' }, { stage: 'health-observed' }, { stage: 'identity-confirmed' }] } });
    expect(svc.detail('aos', id).labels).toEqual(['Fix reported', 'Verified by an observed check', 'Included in build B105', 'Running on desktop-local (B105)']);
    svc.transition('aos', id, { expectedRevision: rev(), to: 'closed', resolution: 'resolved', reason: 'Verified and running.' }, owner);

    // ---------------------------------------------------------------- 6. a rollback to B104 by hand
    const b105Before = JSON.stringify(svc.build('aos', 'B105'));
    const pid = appPid(stage);
    if (pid) { fs.writeFileSync(path.join(stage.ctl, `quit-${pid}`), ''); await waitFor(() => !standInAlive(stage, pid) || undefined, 15_000); }
    // a restore point is named by the second it is made
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const snap = snapshots(stage).sort().at(-1)!;
    const back = runRelease(stage, ['rollback', '--to', snap]);
    expect(await back.done, back.out()).toBe(0);
    // the controller read the issues store's schema.json against B104's manifest before changing anything
    expect(back.out()).toContain('issues: version 1, which needs a reader of 1 or later; the target reads 1.');
    expect(distManifest(stage).buildId).toBe(m104.buildId);
    await openApp(stage);
    svc = service();
    wiring = wiringOf(svc);
    pass = await wiring.run('start');
    expect(pass).toMatchObject({ receipts: { recorded: 1 }, self: { recorded: true, buildId: m104.buildId } });
    const inst = svc.runtime('aos').instances[0]!;
    expect(inst).toMatchObject({ current: { buildId: m104.buildId }, install: { outcome: 'rolled-back', expectedBuildId: m104.buildId } });
    expect(JSON.stringify(svc.build('aos', 'B105'))).toBe(b105Before);
    // every receipt is kept: B104's install, B105's confirmed attempt, the rollback
    expect(svc.store.runtime('aos').receipts.map((r) => r.stage)).toEqual(['artifact-produced', 'install-delivered', 'artifact-produced', 'install-delivered', 'restart-attempted', 'health-observed', 'identity-confirmed', 'rolled-back']);
    d = svc.detail('aos', id);
    expect(d.labels).toEqual(['Fix reported', 'Verified by an observed check', 'Included in build B105', 'desktop-local reports B104; the fix is not in it']);

    // ---------------------------------------------------------------- 7. a regression: a new attempt, nothing rewritten
    const before = svc.get('aos', id), releaseBefore = JSON.stringify(svc.listReleases('aos')[0]);
    const reopened = svc.transition('aos', id, { expectedRevision: rev(), to: 'ready', reason: 'The drop-down fails again after waking from sleep', regression: true }, owner);
    expect(reopened.attempts.map((a) => [a.number, a.state, !!a.regression])).toEqual([[1, 'reported', false], [2, 'open', true]]);
    expect(reopened.attempts[0]).toEqual(before.attempts[0]);
    expect(reopened.verifications).toEqual(before.verifications);
    expect(reopened.evidence).toEqual(before.evidence);
    expect(JSON.stringify(svc.build('aos', 'B105'))).toBe(b105Before);
    expect(JSON.stringify(svc.listReleases('aos')[0])).toBe(releaseBefore);
    expect(release.buildIds).toEqual([m105.buildId]);
    d = svc.detail('aos', id);
    expect(d.verification.state).toBe('unverified');
    expect(d.availability.builds).toEqual([expect.objectContaining({ label: 'B105', attemptNumber: 1, current: false, certainty: 'confirmed' })]);
    expect(d.labels).toEqual(['desktop-local reports B104']);

    // ---------------------------------------------------------------- a second registered project, recorded by hand, stays apart
    const lod = svc.create({ idempotencyKey: key(), projectId: 'lod', title: 'Lodestone map tears at the seam', description: '', type: 'bug', priority: 'none', labels: [], status: 'ready', acceptance: [] }, owner).issue;
    const at = new Date().toISOString();
    svc.recordBuild('lod', manualBuildSchema.parse({ idempotencyKey: key(), buildId: 'lodestone-web-0042', builtAt: at, source: { commit: 'ab'.repeat(20), dirty: false }, artifacts: [{ name: 'lodestone.zip', sha256: 'd'.repeat(64), bytes: 2048 }], issues: [{ issueId: lod.id, note: 'Deployed with the seam fix' }] }), owner);
    svc.recordReceipt('lod', manualReceiptSchema.parse({ idempotencyKey: key(), receiptId: 'lod-deploy-0001', attemptId: 'deploy-1', stage: 'install-delivered', instance: { id: 'staging', label: 'staging' }, environment: 'staging', expectedBuildId: 'lodestone-web-0042', at }), owner);
    svc.recordObservation('lod', manualObservationSchema.parse({ idempotencyKey: key(), observationId: 'lod-obs-0001', instanceId: 'staging', component: 'service', identity: { buildId: 'lodestone-web-0042', verified: false }, source: 'manual', at }), owner);
    // the controller's records, all read again: nothing of them lands in the second project, nothing is left unassigned
    expect(await wiringOf(service(), { skipKnown: false }).run()).toMatchObject({ builds: { recorded: 0, unassigned: 0 }, receipts: { recorded: 0, unassigned: 0 } });
    expect(svc.listBuilds('lod').map((b) => [b.label, b.provenance])).toEqual([['B1', 'manual']]);
    expect(svc.listBuilds('aos').map((b) => b.label)).toEqual(['B105', 'B104']);
    expect(svc.runtime('lod')).toMatchObject({ instances: [{ instanceId: 'staging' }], receipts: [{ receiptId: 'lod-deploy-0001', provenance: 'manual' }] });
    expect(svc.runtime('aos').instances.map((i) => i.instanceId)).toEqual([instance.id]);
    expect(svc.detail('lod', lod.id).labels).toEqual(['Included in build B1 (asserted manually)', `staging last reported B1 at ${at.slice(0, 16).replace('T', ' ')} UTC (recorded manually)`]);
  }, 240_000);
});
