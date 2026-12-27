import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { updateInProgress } from '../mcp-gateway/updating.js';
import { waitFor } from './helpers.js';
import { appPid, buildNow, calls, distLabel, endStages, gatewayAlive, health, heldLeases, makeStage, startGatewayStandIn, startedGateways, nextBuild, openApp, restartArgs, runRelease, setState, snapshots, standInAlive, startedApps, type Stage } from './release-standin.js';

/**
 * Install and restart (upgrade plan 1.5): the automatic return to the last good build. `release.mjs install --restart`
 * runs on a stage of the test's own (release-standin.ts) whose new build does not come up, in each way a build can fail
 * to: it stays with nothing listening and no window (an app stopped at an error dialog), it listens but is not healthy,
 * or it never builds. Then the cases where the return itself cannot finish, an interrupt, and a command that is killed.
 * The real app, its port, its build, its data and its backups are never reached.
 */
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
  await endStages();
});
const json = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));
const app = (stage: Stage, folder = path.join(stage.repo, 'dist')) => fs.readFileSync(path.join(folder, 'app.mjs'), 'utf8');
/** Every stand-in app a stage started, oldest first: three starts must be three numbers, or the starts cannot be told apart. */
const started = (stage: Stage) => {
  const apps = startedApps(stage);
  expect(new Set(apps.map((a) => a.pid)).size, `the starts' PIDs: ${apps.map((a) => a.pid).join(', ')}`).toBe(apps.length);
  return apps;
};
/** The helper calls of a run in a few words each: close, close:force, close:leftover, open. */
const made = (stage: Stage) => calls(stage).map((c) => `${c.helper}${c.leftover ? ':leftover' : c.force ? ':force' : ''}`);
const steps = (snap: string) => (json(path.join(snap, 'restart.json')).steps as Array<{ step: string; out?: string }>);
const notHealthy = (stage: Stage, seconds = 5) => `it was installed, but it did not answer /api/health on port ${stage.port} within ${seconds} s of being opened`;

describe('install --restart: a new build that does not come up is rolled back by itself', () => {
  it('a build that stays without a window or a listener: what it started is ended by its PID, the snapshot\'s build is put back, and the old build is healthy again', async () => {
    const stage = await makeStage('good');
    await startGatewayStandIn(stage, 'new');
    const before = await openApp(stage), v1 = app(stage);
    nextBuild(stage, 'never-listens', 'v2');
    const run = runRelease(stage, restartArgs(stage));
    expect(await run.done, run.out()).toBe(4);
    const out = run.out(), [snap] = snapshots(stage), [point] = snapshots(stage, 'rollback-restore-point');
    expect(snapshots(stage)).toHaveLength(1);
    expect(snapshots(stage, 'rollback-restore-point')).toHaveLength(1);

    expect(out).toContain(`The new build is rejected: ${notHealthy(stage)}.`);
    expect(out).toContain('Returning to the last good build…');
    expect(out).toContain(`Rolled back. Restore point: ${point}`);
    expect(out).toContain('The new build was rejected, and the last good build is back and healthy.');
    expect(out).toContain(`  why: ${notHealthy(stage)}`);
    expect(out).toMatch(/ {2}build before, and now: [0-9a-f]{16}…\r?\n/);
    expect(out).not.toContain('BUT dist now reads');
    expect(out).toMatch(/ {2}rejected build: [0-9a-f]{16}…, kept in /);
    expect(out).toContain(`, kept in ${path.join(point!, 'dist')}`);
    expect(/build before, and now: ([0-9a-f]{16})/.exec(out)![1]).not.toBe(/rejected build: ([0-9a-f]{16})/.exec(out)![1]);
    expect(out).toMatch(new RegExp(`the app: down for \\d+ s; it answers /api/health on port ${stage.port} again`));
    expect(out).toContain(`the gateway: answering on port ${stage.gatewayPort}, and reading from the service with its key`);
    expect(out).toContain(`its logs: the build's output is in ${path.join(snap!, 'install.log')}; every step of this attempt, with what the helpers said, is in ${path.join(snap!, 'restart.json')}.`);
    expect(out).toContain(`to look at the rejected build again, with Lattice Aspect closed: node scripts/release.mjs restore --from "${point}"`);

    // the build from before is in dist byte for byte and is the one that answers; the rejected one is kept beside it
    expect(app(stage)).toBe(v1);
    expect(await health(stage)).toMatchObject({ version: 'v1' });
    expect(app(stage, path.join(point!, 'dist'))).toContain(`LABEL = 'v2'`);
    // asked to quit, opened, then the return: the graceful ask found no window, the leftover was ended, and it was opened once more
    expect(made(stage)).toEqual(['close', 'open', 'close:force', 'close:leftover', 'open']);
    const [first, rejected, back] = started(stage);
    expect(started(stage)).toHaveLength(3);
    expect(first!.pid).toBe(before);
    // both ended, by who they are and not by their numbers: a number Windows handed out again is neither of them (a closed
    // stand-in removes its alive file as it leaves; the closer removes the file of one it ended by force)
    await waitFor(() => (!standInAlive(stage, first!) && !standInAlive(stage, rejected!)) || undefined, 10_000);
    expect(appPid(stage)).toBe(back!.pid);
    expect(standInAlive(stage, back!)).toBe(true);
    // only what this command's own open started was ended: the leftover call carries the moment it opened the app
    const leftover = calls(stage).find((c) => c.leftover)!;
    expect(Date.parse(leftover.startedAfter!)).toBeGreaterThan(Date.now() - 60_000);
    expect(steps(snap!).map((s) => s.step)).toEqual(['close', 'build', 'open', 'health', 'close-rejected', 'end-leftover', 'open', 'health']);
    expect(steps(snap!).find((s) => s.step === 'close-rejected')!.out).toContain('No window belongs to the stand-in app: nothing to ask.');
    expect(steps(snap!).find((s) => s.step === 'end-leftover')!.out).toContain(`Ended PID ${rejected!.pid}`);
    expect(json(path.join(snap!, 'restart.json'))).toMatchObject({ outcome: 'rejected', sameAsBefore: true, restorePoint: point });
    expect(fs.existsSync(stage.marker)).toBe(false);
    expect(heldLeases(stage)).toEqual([]);
  }, 90_000);

  it('a build that listens but is not healthy is asked to quit the graceful way, never ended, and then rolled back', async () => {
    const stage = await makeStage('good');
    await openApp(stage);
    const v1 = app(stage);
    nextBuild(stage, 'unhealthy', 'v2');
    const run = runRelease(stage, restartArgs(stage, { gatewayPort: 0 }));
    expect(await run.done, run.out()).toBe(4);
    const [snap] = snapshots(stage), [, rejected, back] = started(stage);
    expect(run.out()).toContain(`The new build is rejected: ${notHealthy(stage)}.`);
    expect(run.out()).toContain('The new build was rejected, and the last good build is back and healthy.');
    expect(run.out()).toContain('the gateway: not looked at (--gateway-port 0)');
    expect(made(stage)).toEqual(['close', 'open', 'close:force', 'close:leftover', 'open']);
    // it had a window, so it was asked by its PID and left by itself; nothing was left to end
    expect(fs.existsSync(path.join(stage.ctl, `quit-${rejected!.pid}`))).toBe(true);
    expect(steps(snap!).find((s) => s.step === 'close-rejected')!.out).toContain(`The stand-in app (PID ${rejected!.pid}) exited.`);
    expect(steps(snap!).find((s) => s.step === 'end-leftover')!.out).toContain('The stand-in app is not running.');
    expect(app(stage)).toBe(v1);
    expect(await health(stage)).toMatchObject({ version: 'v1' });
    expect(appPid(stage)).toBe(back!.pid);
    expect(standInAlive(stage, rejected!)).toBe(false);
    expect(fs.existsSync(stage.marker)).toBe(false);
  }, 90_000);

  it('a build that fails part-way is rolled back without anything of it having started', async () => {
    const stage = await makeStage('good');
    await openApp(stage);
    const v1 = app(stage);
    nextBuild(stage, 'fail', 'v2');
    const run = runRelease(stage, restartArgs(stage, { gatewayPort: 0 }));
    expect(await run.done, run.out()).toBe(4);
    const [snap] = snapshots(stage);
    expect(run.out()).toContain('The new build is rejected: the build ended with code 1.');
    expect(run.out()).toContain('The new build was rejected, and the last good build is back and healthy.');
    // the failed build had already removed part of the build that was there; the snapshot's copy is whole again
    expect(fs.readFileSync(path.join(stage.repo, 'dist', 'client', 'index.html'), 'utf8')).toContain('v1');
    expect(app(stage)).toBe(v1);
    expect(await health(stage)).toMatchObject({ version: 'v1' });
    expect(made(stage)).toEqual(['close', 'open']);
    expect(fs.readFileSync(path.join(snap!, 'install.log'), 'utf8')).toContain('stand-in build: failed on purpose');
    expect(steps(snap!).map((s) => s.step)).toEqual(['close', 'build', 'open', 'health']);
    expect(fs.existsSync(stage.marker)).toBe(false);
    expect(heldLeases(stage)).toEqual([]);
  }, 90_000);
});

describe('the gateway and the build in dist have to match (second review of claude/upgrade-sec-reads, item 2)', () => {
  const ENTRY = 'gateway/server/mcp-gateway/index.mjs';
  /** The checkout's gateway source asks the app for the proof (server/lib/delivery-proof.ts), as this change's source does. */
  const sourceAsks = (stage: Stage, asks = true) => {
    const file = path.join(stage.repo, 'server', 'lib', 'delivery-proof.ts');
    if (asks) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, 'export const DELIVERY_PROOF_ROUTE = \'/api/platform/mcp/proof\';\n'); } else fs.rmSync(file, { force: true });
  };

  it('on the way back from a rejected build the gateway is looked at, never restarted, and the summary says plainly that it and the last good build are different versions', async () => {
    const stage = await makeStage('good');
    // the last good build is from before the proof: its health names its folder and it has no proof route
    nextBuild(stage, 'good', 'v1', false, true);
    buildNow(stage);
    setState(stage, { legacy: 'v1' });
    sourceAsks(stage);
    const gateway = await startGatewayStandIn(stage, 'new');
    await openApp(stage);
    nextBuild(stage, 'never-listens', 'v2');
    const run = runRelease(stage, [...restartArgs(stage), '--restart-gateway', '--gateway-start', stage.gatewayStart, '--gateway-entry', ENTRY]);
    expect(await run.done, run.out()).toBe(4);
    const out = run.out(), [snap] = snapshots(stage);
    expect(out).toContain('The new build was rejected, and the last good build is back and healthy.');
    // not restarted: the gateway that ran before is the one that runs, and no restart step was taken
    expect(out).not.toContain('Restarting the MCP gateway');
    expect(steps(snap!).map((s) => s.step)).not.toContain('gateway');
    expect(gatewayAlive(stage, gateway)).toBe(true);
    expect(startedGateways(stage)).toHaveLength(1);
    // in plain words, never as if something else were on the port
    expect(out).toContain(`the gateway: answering on port ${stage.gatewayPort}, but NOT reading from the service: the build of Lattice Aspect on the service's port is from before the gateway's key check (2026-11-10) and the gateway runs newer code: the two are different versions, so every gateway tool, writes included, fails until they match. They match again once a build of Lattice Aspect with the check is installed`);
    expect(out).not.toContain('without proving');
    // and the rollback itself said that this checkout's gateway source and the build it put back no longer match
    expect(out).toContain('The MCP gateway and this build no longer match:');
    expect(distLabel(stage)).toBe('v1');
  }, 120_000);

  it('rollback and restore say when the gateway\'s source and the build they put back no longer match, and what to do', async () => {
    const stage = await makeStage('good');
    sourceAsks(stage);
    // a snapshot of a build from before the proof, as an older pre-install snapshot holds one
    const old = path.join(stage.backups, '20261101-000000-pre-install'), copy = (from: string, to: string) => fs.cpSync(from, to, { recursive: true });
    copy(path.join(stage.repo, 'dist'), path.join(old, 'dist-before'));
    fs.rmSync(path.join(old, 'dist-before', 'server', 'server', 'lib', 'delivery-proof.js'));
    const back = runRelease(stage, ['rollback', '--to', old]);
    expect(await back.done, back.out()).toBe(0);
    expect(back.out()).toContain('The MCP gateway and this build no longer match:');
    expect(back.out()).toContain('the build now in dist is from before that check (2026-11-10).');
    expect(back.out()).toContain('every gateway tool, writes included, says the gateway and the app are different versions');
    expect(back.out()).toContain('install a build with the check again (node scripts/release.mjs install --restart)');
    const point = /Rolled back\. Restore point: (.+)/.exec(back.out())![1]!.trim();
    // the checkout's source from before the proof, and the newer build restored: the other way round
    sourceAsks(stage, false);
    const restored = runRelease(stage, ['restore', '--from', point]);
    expect(await restored.done, restored.out()).toBe(0);
    expect(restored.out()).toContain('The build now in dist answers the MCP gateway\'s reads only with its key (2026-11-10), and this checkout\'s gateway source is from before that');
    // matching: nothing is said
    sourceAsks(stage);
    const same = path.join(stage.backups, '20261102-000000-pre-install');
    copy(path.join(stage.repo, 'dist'), path.join(same, 'dist-before'));
    const again = runRelease(stage, ['rollback', '--to', same]);
    expect(await again.done, again.out()).toBe(0);
    expect(again.out()).toContain('Rolled back.');
    expect(again.out()).not.toContain('no longer match');
  }, 90_000);
});

describe('install --restart: when the return cannot finish it stops and says where things stand', () => {
  it('a rollback whose own health check fails too: the state, the next command, and nothing tried twice', async () => {
    const stage = await makeStage('good');
    await openApp(stage);
    const v1 = app(stage);
    nextBuild(stage, 'never-listens', 'v2');
    // the opener starts the app the first time it is asked (the new build), and nothing the second time (after the rollback)
    fs.writeFileSync(path.join(stage.ctl, 'open-mode'), 'once');
    const run = runRelease(stage, restartArgs(stage, { healthWait: 2 }));
    expect(await run.done, run.out()).toBe(5);
    const out = run.out(), [snap] = snapshots(stage), [point] = snapshots(stage, 'rollback-restore-point');
    expect(out).toContain(`The new build was rejected (${notHealthy(stage, 2)}), and the return to the last good build did not finish: the last good build is back in dist, but it did not answer /api/health on port ${stage.port} within 2 s of being opened.`);
    expect(out).toContain('Nothing more is tried. Where things stand:');
    expect(out).toMatch(/ {2}- dist holds the build from before the install \([0-9a-f]{16}…\)\./);
    expect(out).toContain(`  - Nothing healthy answers on port ${stage.port}: Lattice Aspect is closed, or a start that failed is still there.`);
    expect(out).toContain(`  - The snapshot from before the install is ${snap}; restart.json there holds every step of this attempt.`);
    expect(out).toContain(`  - The rejected build is kept in ${path.join(point!, 'dist')}.`);
    expect(out.slice(out.indexOf('Next:'))).toContain('  - Make sure no start that failed is still on screen (an error dialog): dismiss it, so Lattice Aspect is closed.');
    expect(out.slice(out.indexOf('Next:'))).toContain(`  - Open Lattice Aspect: node "${stage.opener}" --executable "${stage.exe}"`);
    // the build is already back, so no rollback is asked for again
    expect(out.slice(out.indexOf('Next:'))).not.toContain('Put the last good build back');
    // every step once: two opens, one rollback, and then it stopped
    expect(made(stage)).toEqual(['close', 'open', 'close:force', 'close:leftover', 'open']);
    expect(snapshots(stage, 'rollback-restore-point')).toHaveLength(1);
    expect(app(stage)).toBe(v1);
    expect(await health(stage)).toBeUndefined();
    expect(json(path.join(snap!, 'restart.json'))).toMatchObject({ outcome: 'stopped', restorePoint: point });
    expect(fs.existsSync(stage.marker)).toBe(false);
    expect(heldLeases(stage)).toEqual([]);
  }, 90_000);

  it('a rejected build that listens and will not quit is not ended by force: nothing is rolled back, and it says what to run', async () => {
    const stage = await makeStage('good');
    await openApp(stage);
    // the new build waits in its build, so the app that will not quit is the new one and not the one being replaced
    nextBuild(stage, 'unhealthy', 'v2', true);
    const run = runRelease(stage, restartArgs(stage, { healthWait: 2, gatewayPort: 0 }));
    await waitFor(() => fs.existsSync(path.join(stage.ctl, 'build-waiting')) || undefined, 30_000);
    setState(stage, { stubborn: true });
    fs.writeFileSync(path.join(stage.ctl, 'build-go'), '');
    expect(await run.done, run.out()).toBe(5);
    const out = run.out(), [snap] = snapshots(stage), stubborn = appPid(stage);
    expect(stubborn).toBeTruthy();
    expect(out).toContain(`and the return to the last good build did not finish: the rejected build's app did not close (The stand-in app (PID ${stubborn}) is still running 4 s after it was asked to quit.).`);
    expect(out).toMatch(/ {2}- dist holds the new build \([0-9a-f]{16}…\)\./);
    const next = out.slice(out.indexOf('Next:'));
    expect(next).toContain(`  - Put the last good build back: node scripts/release.mjs rollback --to "${snap}" --repo "${stage.repo}" --data "${stage.data}" --port ${stage.port} --backups "${stage.backups}" --no-shell`);
    expect(next).toContain(`  - Open Lattice Aspect: node "${stage.opener}" --executable "${stage.exe}"`);
    // it was asked, and that is all: no forced end, no rollback, no second open
    expect(made(stage)).toEqual(['close', 'open', 'close:force']);
    expect(snapshots(stage, 'rollback-restore-point')).toEqual([]);
    expect(distLabel(stage)).toBe('v2');
    expect(standInAlive(stage, stubborn!)).toBe(true);
    expect(fs.existsSync(stage.marker)).toBe(false);
    expect(heldLeases(stage)).toEqual([]);
  }, 90_000);
});

// "the stand-ins are told apart by who they are" is in house-rules.test.ts, which always runs (review of 2026-11-11).

describe('install --restart: interrupted or killed while the app is down', () => {
  /** A run that has installed the new build and waits for an app nobody starts: the app is down and nothing else is going on. */
  async function waitingForHealth(stage: Stage) {
    await openApp(stage);
    nextBuild(stage, 'good', 'v2');
    fs.writeFileSync(path.join(stage.ctl, 'open-mode'), 'nothing');
    const run = runRelease(stage, restartArgs(stage, { healthWait: 30, gatewayPort: 0 }), { wrapper: true });
    await waitFor(() => run.out().includes('Waiting up to 30 s for /api/health') || undefined, 30_000);
    expect(json(stage.marker)).toMatchObject({ what: 'install', pid: run.pid });
    expect(updateInProgress(stage.marker)).toBe(true);
    return run;
  }

  it('an interrupt removes the marker, releases the lease and says where things stand and what to run next', async () => {
    const stage = await makeStage('good'), run = await waitingForHealth(stage);
    run.send('interrupt');
    expect(await run.done, run.out()).toBe(130);
    const out = run.out(), [snap] = snapshots(stage);
    expect(out).toContain('Interrupted (SIGINT) while Lattice Aspect was coming up. Nothing more is tried. Where things stand:');
    expect(out).toMatch(/ {2}- dist holds the new build \([0-9a-f]{16}…\)\./);
    expect(out).toContain(`  - Whether Lattice Aspect runs was not looked at: GET http://127.0.0.1:${stage.port}/api/health says.`);
    expect(out).toContain(`  - Put the last good build back: node scripts/release.mjs rollback --to "${snap}" --repo "${stage.repo}"`);
    expect(out).toContain(`  - Open Lattice Aspect: node "${stage.opener}" --executable "${stage.exe}"`);
    expect(fs.existsSync(stage.marker)).toBe(false);
    expect(heldLeases(stage)).toEqual([]);
  }, 90_000);

  it('a command that is killed leaves a marker nobody believes and a lease the next install clears', async () => {
    const stage = await makeStage('good'), run = await waitingForHealth(stage);
    run.child.kill();
    await run.done;
    // it could remove nothing; the marker is still there, and it no longer counts because its writer is gone
    expect(fs.existsSync(stage.marker)).toBe(true);
    expect(updateInProgress(stage.marker)).toBe(false);
    expect(heldLeases(stage)).toHaveLength(1);
    fs.rmSync(path.join(stage.ctl, 'open-mode'));
    nextBuild(stage, 'good', 'v3');
    const again = runRelease(stage, restartArgs(stage, { gatewayPort: 0 }));
    expect(await again.done, again.out()).toBe(0);
    expect(again.out()).toContain('A lease nobody held was cleared on the way');
    expect(again.out()).toContain('Installed and restarted.');
    expect(await health(stage)).toMatchObject({ version: 'v3' });
    expect(fs.existsSync(stage.marker)).toBe(false);
    expect(heldLeases(stage)).toEqual([]);
  }, 90_000);
});
