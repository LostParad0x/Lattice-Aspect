import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createHmac, randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { z } from 'zod/v4';
import { Backend, DELIVERY } from '../mcp-gateway/backend.js';
import { Credentials, GATEWAY_ERROR_TEXT, TurnCap, errorBody, hashToken, type Registry } from '../mcp-gateway/security.js';
import { startGateway } from '../mcp-gateway/server.js';
import { UPDATE_MARKER_MAX_MS, updateInProgress, updateMarkerFile } from '../mcp-gateway/updating.js';
import { answeringGatewayProof, tmpDir, waitFor } from './helpers.js';
import { appPid, calls, cookied, distLabel, endStages, gatewayAlive, health, heldLeases, makeStage, requests, startedGateways, startGatewayChild, startGatewayStandIn, nextBuild, openApp, repoRoot, restartArgs, runRelease, setState, snapshots, standInAlive, type Stage } from './release-standin.js';
// @ts-expect-error plain JavaScript script, not part of the server build
import { leasesDir } from '../../scripts/job-lease.mjs';
// @ts-expect-error plain JavaScript script, not part of the server build
import { UPDATE_MARKER_MINUTES, beginUpdate, idleProblems, runHelper, runLimited, updateMarkerFile as scriptMarkerFile } from '../../scripts/release-restart.mjs';

/**
 * Install and restart (upgrade plan 1.5, 2026-11-10): `node scripts/release.mjs install --restart`, the marker it keeps
 * for the MCP gateway, and what the gateway answers while an install has the app down. Every run here is on a stage of
 * the test's own (release-standin.ts): a stand-in app on a port of its own, a temporary repository, data folder, backups
 * folder, lease folder and marker file. The real app, its port, its build, its data and its backups are never reached.
 * This file holds the runs that end healthy, the refusals, the marker and the gateway; release-rollback.test.ts holds the
 * builds that do not come up.
 */
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
  await endStages();
});
const read = (rel: string) => fs.readFileSync(path.join(repoRoot, rel), 'utf8');
const json = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));
const pidAlive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; } };

/** The real gateway in front of a stage's stand-in app, reached over a real connection, reading the stage's own marker. */
async function gatewayFor(stage: Stage) {
  const file = path.join(tmpDir('aos-restart-gw-'), 'clients.json'), token = 'aos_mcp_' + randomBytes(32).toString('base64url');
  const registry: Registry = { version: 1, clients: [{ id: 'aura', tokenHash: hashToken(token), scopes: ['get_system_status'], expiresAt: new Date(Date.now() + 3600_000).toISOString() }] };
  fs.writeFileSync(file, JSON.stringify(registry));
  // with the service's delivery key, as the real gateway is set up: since 2026-11-10 its reads carry it (security review H2)
  const backend = new Backend(`http://127.0.0.1:${stage.port}`, undefined, 4000, path.join(stage.data, 'mcp', 'delivery.key'), () => updateInProgress(stage.marker));
  const g = await startGateway({ port: 0, credentials: new Credentials(file), backend, audit: () => undefined });
  cleanups.push(g.close);
  const client = new Client({ name: 'restart-test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(g.url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  cleanups.push(() => client.close());
  return async (): Promise<Record<string, unknown>> => {
    const r = await client.callTool({ name: 'get_system_status', arguments: {} });
    return r.isError ? JSON.parse((r.content as Array<{ text: string }>)[0]!.text) : (r as { structuredContent: { data: Record<string, unknown> } }).structuredContent.data;
  };
}

describe('install --restart: a clean install', () => {
  it('closes the app, installs, opens it again and ends healthy with one summary, and the gateway says "updating" only while the app is down', async () => {
    const stage = await makeStage('good');
    // a gateway on this build's code: it says it can read from the app with its key (server/mcp-gateway/backend-state.ts)
    await startGatewayStandIn(stage, 'new');
    const before = await openApp(stage), status = await gatewayFor(stage);
    expect(await status()).toMatchObject({ ok: true, version: 'v1' });
    // the new build waits in the middle of its build, so the time the app is down can be looked at
    nextBuild(stage, 'good', 'v2', true);
    const run = runRelease(stage, restartArgs(stage));
    await waitFor(() => fs.existsSync(path.join(stage.ctl, 'build-waiting')) || undefined, 30_000);

    expect(await health(stage)).toBeUndefined();
    // by who it is, not by its number (release-standin.ts, standInAlive)
    expect(standInAlive(stage, before)).toBe(false);
    expect(json(stage.marker)).toMatchObject({ v: 1, what: 'install', pid: run.pid, host: os.hostname() });
    expect(updateInProgress(stage.marker)).toBe(true);
    expect(await status()).toEqual({ error: 'UPDATING', message: 'Lattice Aspect is updating on the PC and will be back shortly. Nothing was sent or started and your access is not the problem; try again in about a minute.' });

    fs.writeFileSync(path.join(stage.ctl, 'build-go'), '');
    expect(await run.done, run.out()).toBe(0);
    const out = run.out(), [snap] = snapshots(stage);
    expect(snapshots(stage)).toHaveLength(1);
    expect(out).toContain(`Closing Lattice Aspect on port ${stage.port} through its own quit path`);
    expect(out).toContain('Installed and restarted.');
    const fingerprints = [/build before: ([0-9a-f]{16})… \(outbox schema 7, access contract 5\)/.exec(out)?.[1], /build after: {2}([0-9a-f]{16})… \(outbox schema 7, access contract 5\)/.exec(out)?.[1]];
    expect(fingerprints[0]).toBeTruthy();
    expect(fingerprints[1]).toBeTruthy();
    expect(fingerprints[0]).not.toBe(fingerprints[1]);
    expect(out).toContain(`rollback point: ${snap}`);
    expect(out).toContain(`node scripts/release.mjs rollback --to "${snap}" --dry-run`);
    expect(out).toMatch(new RegExp(`the app: down for \\d+ s; it answers /api/health on port ${stage.port}, \\d+ s after it was opened`));
    expect(out).toContain(`the gateway: answering on port ${stage.gatewayPort}, and reading from the service with its key`);

    // the new build is the one running, in a new process, and the gateway reaches it again
    expect(await health(stage)).toMatchObject({ version: 'v2' });
    expect(distLabel(stage)).toBe('v2');
    expect(appPid(stage)).not.toBe(before);
    expect(await status()).toMatchObject({ ok: true, version: 'v2' });
    // the marker was there while the build ran, written by this command, and is gone
    expect(json(path.join(stage.ctl, 'build-ran.json')).marker).toMatchObject({ what: 'install', pid: run.pid });
    expect(fs.existsSync(stage.marker)).toBe(false);
    expect(updateInProgress(stage.marker)).toBe(false);
    // the app was asked to quit once, the graceful way, and opened once: each helper was given the stage's own executable and port
    expect(calls(stage)).toEqual([{ helper: 'close', port: String(stage.port), executable: stage.exe, waitSeconds: '4', force: false, leftover: false }, { helper: 'open', executable: stage.exe }]);
    // the page key went only to the reads that need it, each time after the app proved it holds it (security review H1, H2):
    // the install asks whether the app is idle twice, before it waits for the lease and again once it holds it, each time
    // the proof and then its five idle checks (the fourth, 2026-11-20: the processes agents left running that it keeps; the
    // fifth, 2026-11-22: Shared projects connected or holding unsent commands); then the closer's proof, then its look at
    // managed work; then, once the new build answered, its proof and the health read that names the build it loaded
    // (Issues and Releases A2)
    expect([...new Set(cookied(stage))].sort()).toEqual(['/api/collab/projects', '/api/health', '/api/managed/kept', '/api/managed/status', '/api/pause', '/api/terminals', '/api/voice/status']);
    const keyed = requests(stage).filter((r) => r.startsWith('/api/page/proof') || r.endsWith(' cookie'));
    expect(keyed.map((r) => (r.startsWith('/api/page/proof') ? 'proof' : 'cookie'))).toEqual(['proof', 'cookie', 'cookie', 'cookie', 'cookie', 'cookie', 'proof', 'cookie', 'cookie', 'cookie', 'cookie', 'cookie', 'proof', 'cookie', 'proof', 'cookie']);
    for (const round of [keyed.slice(1, 6), keyed.slice(7, 12)]) expect(round.sort()).toEqual(['/api/collab/projects cookie', '/api/managed/kept cookie', '/api/pause cookie', '/api/terminals cookie', '/api/voice/status cookie']);
    expect(keyed[13]).toBe('/api/managed/status cookie');
    expect(keyed[15]).toBe('/api/health cookie');
    expect(requests(stage).some((r) => r.startsWith('/api/page/proof') && r.endsWith(' cookie'))).toBe(false);
    // the snapshot is the rollback point, with the record of the attempt and the build's output
    expect(fs.readFileSync(path.join(snap!, 'dist-before', 'app.mjs'), 'utf8')).toContain(`LABEL = 'v1'`);
    expect(json(path.join(snap!, 'delivered.json')).dist.slice(0, 16)).toBe(fingerprints[1]);
    const record = json(path.join(snap!, 'restart.json'));
    expect(record).toMatchObject({ outcome: 'installed', port: stage.port, exe: stage.exe, gateway: `answering on port ${stage.gatewayPort}, and reading from the service with its key` });
    expect(record.steps.map((s: { step: string }) => s.step)).toEqual(['close', 'build', 'open', 'health']);
    expect(fs.readFileSync(path.join(snap!, 'install.log'), 'utf8')).toContain('stand-in build: good v2');
    expect(heldLeases(stage)).toEqual([]);
  }, 90_000);

  it('opens an app that was not running, and says so when the gateway does not answer', async () => {
    const stage = await makeStage('good');
    nextBuild(stage, 'good', 'v2');
    const run = runRelease(stage, restartArgs(stage));
    // installed and healthy; the gateway is a separate process, so it decides no rollback, only the exit code
    expect(await run.done, run.out()).toBe(3);
    const out = run.out();
    expect(out).toContain(`Lattice Aspect is not running on port ${stage.port}: it is opened after the install.`);
    expect(out).toContain('Installed and restarted.');
    expect(out).toContain('the app: it was not running before; it answers /api/health on port');
    expect(out).toContain(`the gateway: NOT answering on port ${stage.gatewayPort}, and it was not before the install either. It is a separate process that an install does not restart (docs/MCP-GATEWAY.md): start it again.`);
    expect(await health(stage)).toMatchObject({ version: 'v2' });
    expect(calls(stage).map((c) => c.helper)).toEqual(['open']);
    expect(fs.existsSync(stage.marker)).toBe(false);
    expect(heldLeases(stage)).toEqual([]);
  }, 60_000);

  it('with the MCP gateway module off on the install, the gateway is not looked for, and the summary says so (upgrade plan 5.2)', async () => {
    const stage = await makeStage('good');
    nextBuild(stage, 'good', 'v2');
    fs.writeFileSync(path.join(stage.data, 'config.json'), JSON.stringify({ configVersion: 1, modules: { remote: false, 'mcp-gateway': false } }));
    const run = runRelease(stage, restartArgs(stage));
    // installed and healthy, and no gateway to answer is not a fault: exit 0, not 3
    expect(await run.done, run.out()).toBe(0);
    const out = run.out();
    expect(out).toContain('the gateway: not looked at: the MCP gateway module is switched off on this install (Settings, Modules), so the app answers none of its requests');
    expect(out).not.toContain('NOT answering');
    expect(await health(stage)).toMatchObject({ version: 'v2' });
    expect(heldLeases(stage)).toEqual([]);
  }, 60_000);
});

describe('install --restart over the build from before this change, and the gateway (review of claude/upgrade-sec-reads)', () => {
  const RESTART = path.join(repoRoot, 'scripts', 'restart-gateway.ps1');

  it('installs over an older build of the same data folder, as the first install of this change will, and never sends it the key', async () => {
    const stage = await makeStage('good');
    // v1 is from before the proof: its health names its folder, its reads need no key, and it has no proof to give
    setState(stage, { legacy: 'v1' });
    await openApp(stage);
    nextBuild(stage, 'good', 'v2');
    const run = runRelease(stage, restartArgs(stage, { gatewayPort: 0 }));
    expect(await run.done, run.out()).toBe(0);
    expect(run.out()).toContain('Installed and restarted.');
    expect(await health(stage)).toMatchObject({ version: 'v2' });
    // asked for the proof three times (the install before the lease and once it holds it, then the closer), refused each
    // time, and read without the key: no cookie at all. The new build, which proves the key, is then asked once more and
    // sent it once, for the build it loaded (Issues and Releases A2): the older build never got it
    expect(requests(stage).filter((r) => r.startsWith('/api/page/proof'))).toEqual(['/api/page/proof', '/api/page/proof', '/api/page/proof', '/api/page/proof']);
    expect(requests(stage).filter((r) => r.endsWith(' cookie'))).toEqual(['/api/health cookie']);
    const all = requests(stage), lastProof = all.lastIndexOf('/api/page/proof');
    expect(all.findIndex((r) => r.endsWith(' cookie'))).toBeGreaterThan(lastProof);
    expect(calls(stage).map((c) => c.helper)).toEqual(['close', 'open']);
  }, 90_000);

  it('says plainly that a gateway left running from before does not read from the app, with the command that restarts it', async () => {
    const stage = await makeStage('good');
    // a gateway on the code from before: it listens, and never says it can read with its key
    await startGatewayStandIn(stage, 'old');
    await openApp(stage);
    nextBuild(stage, 'good', 'v2');
    const run = runRelease(stage, restartArgs(stage));
    expect(await run.done, run.out()).toBe(3);
    const out = run.out();
    expect(out).toContain(`the gateway: answering on port ${stage.gatewayPort}, but NOT reading from the service: it does not say that it can read from the service with its key`);
    expect(out).toContain(`Its read tools fail until it is restarted: powershell -NoProfile -ExecutionPolicy Bypass -File "${RESTART}" -port ${stage.gatewayPort}`);
    expect(await health(stage)).toMatchObject({ version: 'v2' });
  }, 90_000);

  it.skipIf(process.platform !== 'win32')('restarts the gateway only with --restart-gateway: the process listening on its port, checked by its command line, by its PID', async () => {
    const stage = await makeStage('good');
    const original = await startGatewayChild(stage, 'old'), old = original.pid!;
    const [before] = startedGateways(stage);
    expect(before.pid).toBe(old);
    expect(before.id).toBeTruthy();
    // the helper refuses a process whose command line does not run the gateway's entry, and a dry run ends nothing
    const refused = await runHelper(RESTART, { port: stage.gatewayPort, start: stage.gatewayStart, entry: 'not/the/gateway.mjs', waitSeconds: 5 }, 60_000);
    expect(refused).toMatchObject({ code: 3, result: { result: 'refused', pid: old } });
    const dry = await runHelper(RESTART, { port: stage.gatewayPort, start: stage.gatewayStart, entry: 'gateway/server/mcp-gateway/index.mjs', dryRun: true }, 60_000);
    expect(dry).toMatchObject({ code: 0, result: { result: 'dry-run', pid: old } });
    expect(gatewayAlive(stage, before)).toBe(true);
    await openApp(stage);
    nextBuild(stage, 'good', 'v2');
    const run = runRelease(stage, [...restartArgs(stage), '--restart-gateway', '--gateway-start', stage.gatewayStart, '--gateway-entry', 'gateway/server/mcp-gateway/index.mjs']);
    expect(await run.done, run.out()).toBe(0);
    expect(run.out()).toContain(`the gateway: answering on port ${stage.gatewayPort}, and reading from the service with its key (restarted)`);
    // Windows can assign the old PID (and its heartbeat path) to the replacement immediately.
    // Require the original child's exit and exactly one new gateway with its own live identity.
    await waitFor(() => original.exitCode !== null || original.signalCode !== null || undefined);
    const starts = startedGateways(stage);
    expect(starts).toHaveLength(2);
    const replacement = starts[1];
    expect(replacement.id).toBeTruthy();
    expect(replacement.id).not.toBe(before.id);
    expect(gatewayAlive(stage, replacement)).toBe(true);
    // a copy never falls back to the real gateway's start script
    const unnamed = runRelease(stage, [...restartArgs(stage), '--restart-gateway']);
    expect(await unnamed.done).toBe(2);
    expect(unnamed.out()).toContain('install --restart --restart-gateway on a copy must name its own --gateway-start. Nothing was changed.');
  }, 150_000);

  it.skipIf(process.platform !== 'win32')('decides by what listens afterwards, never by how its start script ended, and says what state things are in (second review, item 3)', async () => {
    const stage = await makeStage('good'), entry = 'gateway/server/mcp-gateway/index.mjs', backend = { backendFile: stage.gatewayBackend };
    // a start script that stops on an error before it starts anything: the gateway it ended is not back, and it says so
    const old = await startGatewayStandIn(stage, 'old');
    const failsFirst = path.join(stage.root, 'fails-first.ps1');
    fs.writeFileSync(failsFirst, "$ErrorActionPreference = 'Stop'\r\nthrow 'node was not found'\r\n");
    const gone = await runHelper(RESTART, { port: stage.gatewayPort, start: failsFirst, entry, waitSeconds: 3, ...backend }, 90_000);
    expect(gone, gone.out).toMatchObject({ code: 4, result: { result: 'not-back', pid: old } });
    expect(gone.result.message).toMatch(new RegExp(`^The gateway \\(PID ${old}\\) was ended; after running .+ nothing listens on port ${stage.gatewayPort} within 3 s \\(its start script stopped on an error: node was not found\\)\\. The gateway is NOT running\\. Start it with: `));
    // one that starts it and then stops on an error (the tunnel part of the real one): the gateway is up, which is what counts
    const failsLate = path.join(stage.root, 'fails-late.ps1');
    fs.writeFileSync(failsLate, `$ErrorActionPreference = 'Stop'\r\n${fs.readFileSync(stage.gatewayStart, 'utf8')}throw 'cloudflared was not found'\r\n`);
    const late = await runHelper(RESTART, { port: stage.gatewayPort, start: failsLate, entry, waitSeconds: 20, ...backend }, 90_000);
    expect(late, late.out).toMatchObject({ code: 0, result: { result: 'started', pid: 0 } });
    expect(late.result.newPid).toBeGreaterThan(0);
    expect(late.result.message).toContain('The gateway is up, though its start script stopped on an error: cloudflared was not found; that came after it started the gateway');
    // the gateway it started is a stand-in of this stage (its id and heartbeat), and the helper did not wait on it
    expect(gatewayAlive(stage, late.result.newPid)).toBe(true);
  }, 150_000);
});

describe('install --restart refuses, changing nothing, unless the app is idle', () => {
  it('names each reason in plain words: managed work, a live terminal, a voice call, work in flight, a pause, and an app it could not ask', async () => {
    const stage = await makeStage('good'), pid = await openApp(stage), state = path.join(stage.data, 'orchestration', 'state.json');
    nextBuild(stage, 'good', 'v2');
    const refused = async (text: string) => {
      const run = runRelease(stage, restartArgs(stage));
      expect(await run.done, run.out()).toBe(2);
      expect(run.out()).toContain('Refused: Lattice Aspect is not idle, so it was not closed and nothing was changed.');
      expect(run.out()).toContain(text);
    };
    fs.mkdirSync(path.dirname(state), { recursive: true });
    fs.writeFileSync(state, JSON.stringify({ schemaVersion: 7, managed: { sessions: [{ id: 'a'.repeat(32), title: 'Builder', execution: 'running' }], actions: [] } }));
    await refused('  - Managed work is not settled (running: Builder (aaaaaaaa): running; queued: none; unresolved custody: none). Resolve it in Lattice Aspect first.');
    fs.rmSync(state);

    setState(stage, { terminals: { sessions: [{ id: 'term_1', title: 'pwsh · repo', live: true }, { id: 'term_2', title: 'an earlier one', live: false }] } });
    await refused('  - 1 terminal is live (pwsh · repo): closing the app ends it. Close it in Lattice Aspect first.');
    setState(stage, { voice: { call: { id: 'call_1', state: 'live', startedAt: '2026-11-10T12:00:00.000Z' } } });
    await refused('  - A voice call is in progress (live, since 2026-11-10T12:00:00.000Z): closing the app ends it. End the call first.');
    setState(stage, { pause: { level: 'off', work: [{ id: 't1', kind: 'managed-turn', title: 'Kepler: fix the build', state: 'running', startedBy: 'You' }] } });
    await refused('  - 1 piece of work is in flight (Kepler: fix the build, started by You): closing the app would cut it off. Let it finish, or stop it in Lattice Aspect.');
    setState(stage, { pause: { level: 'hold', by: 'the owner (in Lattice Aspect on this PC)', work: [], leases: { held: true } } });
    await refused('  - Lattice Aspect is paused (hold, by the owner (in Lattice Aspect on this PC)). While it is paused the heavy jobs on this PC are held, and this install is one: its lease would not be granted. Release the pause first.');
    setState(stage, { terminals: 500 });
    await refused('  - The app did not say whether a terminal is live (it answered 500), so it is not closed unseen.');

    // six refusals, and nothing was touched: the same process serves the same build, no helper ran, nothing was written
    expect(appPid(stage)).toBe(pid);
    expect(await health(stage)).toMatchObject({ version: 'v1' });
    expect(calls(stage)).toEqual([]);
    expect(fs.existsSync(stage.marker)).toBe(false);
    expect(snapshots(stage)).toEqual([]);
    expect(distLabel(stage)).toBe('v1');
    expect(fs.existsSync(path.join(stage.ctl, 'build-ran.json'))).toBe(false);
    expect(heldLeases(stage)).toEqual([]);
  }, 60_000);

  it('never falls back to the real app: a copy must name its own stand-ins, and a service that keeps other data is not closed', async () => {
    const stage = await makeStage('good'), pid = await openApp(stage);
    const unnamed = runRelease(stage, ['install', '--restart']);
    expect(await unnamed.done).toBe(2);
    expect(unnamed.out()).toContain('Refused: install --restart on a copy must name its own stand-ins; missing: --app-exe, --close-with, --open-with, --gateway-port. Nothing was changed.');
    // the service of another data folder proves a key of its own (security review H1): not this app, and never sent this key
    const notThisApp = `Refused: the service on port ${stage.port} did not prove it holds the page key of ${stage.data}: it is not this app, and it was not closed. Nothing was changed.`;
    setState(stage, { otherKey: true });
    const other = runRelease(stage, restartArgs(stage));
    expect(await other.done).toBe(2);
    expect(other.out()).toContain(notThisApp);
    // a build from before the proof that names another data folder
    setState(stage, { legacy: true, dataDir: path.join(stage.root, 'someone-elses-data') });
    const older = runRelease(stage, restartArgs(stage));
    expect(await older.done).toBe(2);
    expect(older.out()).toContain(notThisApp);
    expect(cookied(stage)).toEqual([]);
    expect(other.out() + older.out()).not.toContain(fs.readFileSync(path.join(stage.data, 'page.key'), 'utf8').trim());
    // a helper that is not there, or the real opener with no executable to hand it, is found out before the app is closed
    const missing = path.join(stage.root, 'no-such-helper.mjs');
    const helperless = runRelease(stage, restartArgs(stage).map((arg) => (arg === stage.closer ? missing : arg)));
    expect(await helperless.done).toBe(2);
    expect(helperless.out()).toContain(`Refused: the helper ${missing} is not there. Nothing was changed.`);
    const noExe = runRelease(stage, restartArgs(stage).map((arg) => (arg === stage.opener ? path.join(repoRoot, 'scripts', 'open-app.ps1') : arg)));
    expect(await noExe.done).toBe(2);
    expect(noExe.out()).toContain(`Refused: the app's executable is not at ${stage.exe}; name it with --app-exe. Nothing was changed.`);
    expect(appPid(stage)).toBe(pid);
    expect(calls(stage)).toEqual([]);
    // the script itself: on a copy the stand-ins are checked before anything is read or asked, and the idle check before the lease
    const release = read('scripts/release.mjs'), install = release.slice(release.indexOf('async function install('), release.indexOf('function restartPlan('));
    expect(install).toMatch(/async function install\(shell\) \{\r?\n {2}const plan = flag\('restart'\) \? restartPlan\(\) : undefined;/);
    expect(install.indexOf('if (plan) await refuseUnlessIdle();')).toBeGreaterThan(0);
    expect(install.indexOf('if (plan) await refuseUnlessIdle();')).toBeLessThan(install.indexOf('await holdForScript('));
    expect(release).toContain(`const missing = ['port', 'backups', 'app-exe', 'close-with', 'open-with', 'gateway-port'].filter((name) => !named(name));`);
  }, 60_000);

  it('is opened again, unchanged, when a refusal comes after it was closed', async () => {
    const stage = await makeStage('good'), pid = await openApp(stage);
    nextBuild(stage, 'good', 'v2');
    // idle while it runs; as it quits it leaves custody it could not settle, which no install may run over
    setState(stage, { custodyOnQuit: true });
    const run = runRelease(stage, restartArgs(stage, { gatewayPort: 0 }));
    expect(await run.done, run.out()).toBe(2);
    const out = run.out();
    expect(out).toContain('Refused: managed work is not settled; nothing was changed.');
    expect(out).toContain('unresolved custody: bbbbbbbb/cccccccc: cleanup-pending');
    expect(out).toMatch(new RegExp(`Nothing was replaced\\. Lattice Aspect was opened again and answers on port ${stage.port}; it was down for \\d+ s\\.`));
    // the same build, in a new process; no snapshot, no build, no marker left
    expect(await health(stage)).toMatchObject({ version: 'v1' });
    expect(appPid(stage)).toBeTruthy();
    expect(appPid(stage)).not.toBe(pid);
    expect(distLabel(stage)).toBe('v1');
    expect(calls(stage).map((c) => c.helper)).toEqual(['close', 'open']);
    expect(snapshots(stage)).toEqual([]);
    expect(fs.existsSync(path.join(stage.ctl, 'build-ran.json'))).toBe(false);
    expect(fs.existsSync(stage.marker)).toBe(false);
    expect(heldLeases(stage)).toEqual([]);
  }, 60_000);

  it('is not closed when it does not quit: nothing is changed and it keeps running', async () => {
    const stage = await makeStage('good'), pid = await openApp(stage);
    nextBuild(stage, 'good', 'v2');
    setState(stage, { stubborn: true });
    const run = runRelease(stage, restartArgs(stage));
    expect(await run.done, run.out()).toBe(2);
    expect(run.out()).toContain(`Refused: Lattice Aspect was not closed, and nothing was changed: The stand-in app (PID ${pid}) is still running 4 s after it was asked to quit.`);
    expect(appPid(stage)).toBe(pid);
    expect(await health(stage)).toMatchObject({ version: 'v1' });
    expect(distLabel(stage)).toBe('v1');
    expect(snapshots(stage)).toEqual([]);
    expect(calls(stage).map((c) => c.helper)).toEqual(['close']);
    expect(fs.existsSync(stage.marker)).toBe(false);
    expect(heldLeases(stage)).toEqual([]);
  }, 60_000);
});

describe('install without --restart', () => {
  it('does nothing new: it refuses while the app runs, and with the app closed it builds and stops as before', async () => {
    const stage = await makeStage('good'), pid = await openApp(stage);
    nextBuild(stage, 'good', 'v2');
    const refused = runRelease(stage, ['install']);
    expect(await refused.done).toBe(2);
    // install without --restart reads no key: it only asks whether something answers (review of claude/upgrade-sec-reads, finding 7)
    expect(refused.out()).toContain(`Refused: Lattice Aspect is running on port ${stage.port}. Quit it first (Lattice Aspect menu → Quit, or scripts/quit-app.ps1); nothing was changed.`);
    expect(appPid(stage)).toBe(pid);
    expect(calls(stage)).toEqual([]);
    expect(snapshots(stage)).toEqual([]);
    expect(distLabel(stage)).toBe('v1');

    // closed by hand, as before
    fs.writeFileSync(path.join(stage.ctl, `quit-${pid}`), '');
    await waitFor(() => !standInAlive(stage, pid) || undefined);
    const run = runRelease(stage, ['install']);
    expect(await run.done, run.out()).toBe(0);
    const [snap] = snapshots(stage);
    expect(run.out()).toMatch(/Installed\. Build [0-9a-f]{16}… \(outbox schema 7, access contract 5\)\.\r?\nRollback: node scripts\/release\.mjs rollback --to ".+-pre-install" --dry-run\r?\n$/);
    expect(run.out()).not.toContain('restarted');
    expect(distLabel(stage)).toBe('v2');
    // neither helper ran, nobody opened the app, and there was never a marker or a record of a restart
    expect(calls(stage)).toEqual([]);
    expect(await health(stage)).toBeUndefined();
    expect(json(path.join(stage.ctl, 'build-ran.json')).marker).toBeNull();
    expect(fs.existsSync(stage.marker)).toBe(false);
    expect(fs.readdirSync(snap!)).toEqual(expect.arrayContaining(['ROLLBACK.md', 'compat.json', 'delivered.json', 'dist-before', 'manifest.json']));
    for (const name of ['restart.json', 'install.log']) expect(fs.readdirSync(snap!)).not.toContain(name);
    expect(heldLeases(stage)).toEqual([]);
  }, 60_000);
});

describe('the idle check: what the running app says it is doing', () => {
  /** A stand-in service: each route answers its body, a status alone, or 404 when it is not named. */
  async function service(answers: Record<string, unknown>): Promise<number> {
    const server = http.createServer((req, res) => {
      const answer = answers[req.url ?? ''];
      res.writeHead(typeof answer === 'number' ? answer : answer === undefined ? 404 : 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(typeof answer === 'number' || answer === undefined ? { error: 'stand-in' } : answer));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
    return (server.address() as { port: number }).port;
  }
  const idle = { '/api/terminals': { sessions: [{ id: 'term_0', title: 'ended', live: false }] }, '/api/voice/status': { call: { state: 'closed' } }, '/api/pause': { level: 'off', work: [] } };

  it('finds nothing in an idle app, and in a build from before terminals, voice or the pause', async () => {
    expect(await idleProblems({ port: await service(idle) })).toEqual({ problems: [], notes: [] });
    expect(await idleProblems({ port: await service({}) })).toEqual({ problems: [], notes: [] });
    // a Team Run that is open hands work out and does none itself
    expect(await idleProblems({ port: await service({ ...idle, '/api/pause': { level: 'off', work: [{ id: 'r1', kind: 'team-run', title: 'Team Run of Build', state: 'running', startedBy: 'You' }] } }) })).toEqual({ problems: [], notes: [] });
  });

  it('names live terminals, a call that is starting, and work in flight or waiting with who started it', async () => {
    const port = await service({
      '/api/terminals': { sessions: [{ id: 'a', title: 'pwsh · one', live: true }, { id: 'b', title: 'pwsh · two', live: true }, { id: 'c', title: 'gone', live: false }] },
      '/api/voice/status': { call: { state: 'starting' } },
      '/api/pause': { level: 'off', work: [
        { id: '1', kind: 'managed-turn', title: 'Orion: write the test', state: 'running', startedBy: 'You' },
        { id: '2', kind: 'turn', title: 'Codex session 12345678: look at this', state: 'cancelling', startedBy: 'The outbox (a follow-up you confirmed)' },
        { id: '3', kind: 'room-delivery', title: 'Kepler in Build', state: 'held', startedBy: 'A shared conversation' },
        { id: '4', kind: 'summary', title: 'Summary of Lattice Aspect', state: 'stopped', startedBy: 'You' },
      ] },
    });
    expect((await idleProblems({ port })).problems).toEqual([
      '2 terminals are live (pwsh · one; pwsh · two): closing the app ends them. Close them in Lattice Aspect first.',
      'A voice call is in progress (starting): closing the app ends it. End the call first.',
      '2 pieces of work are in flight (Orion: write the test, started by You; Codex session 12345678: look at this, started by The outbox (a follow-up you confirmed)): closing the app would cut them off. Let them finish, or stop them in Lattice Aspect.',
      '1 piece of work is waiting to go out (Kepler in Build, started by A shared conversation): a restart does not send what was waiting by itself. Let it go out and finish, or cancel it, first.',
    ]);
  });

  it('refuses a paused app, whose hold keeps the install\'s lease from being granted, and only notes a pause that holds no heavy jobs', async () => {
    const paused = (extra: Record<string, unknown>) => service({ ...idle, '/api/pause': { level: 'drain', by: 'the owner', work: [], ...extra } });
    expect(await idleProblems({ port: await paused({}) })).toEqual({ problems: ['Lattice Aspect is paused (drain, by the owner). While it is paused the heavy jobs on this PC are held, and this install is one: its lease would not be granted. Release the pause first.'], notes: [] });
    expect(await idleProblems({ port: await paused({ leases: { held: false, reason: 'a stand-in' } }) })).toEqual({ problems: [], notes: ['Lattice Aspect is paused (drain, by the owner): it opens paused after the install.'] });
  });

  it('does not close an app it could not ask', async () => {
    expect((await idleProblems({ port: await service({ '/api/terminals': 503, '/api/voice/status': { call: null }, '/api/pause': 'not a pause' }) })).problems).toEqual([
      'The app did not say whether a terminal is live (it answered 503), so it is not closed unseen.',
      'The app did not say what it is running (it answered 200), so it is not closed unseen.',
    ]);
    const closed = await service({});
    await cleanups.pop()!();
    expect((await idleProblems({ port: closed })).problems).toEqual(['whether a terminal is live', 'whether a voice call is in progress', 'what it is running', 'which processes agents left running it keeps', 'whether a shared project is connected'].map((what) => `The app did not say ${what} (ECONNREFUSED), so it is not closed unseen.`));
  });

  it('names a shared project connected to other devices, and one with commands not yet accepted, before it closes the app; it refuses for neither', async () => {
    const projects = [
      { projectId: `sp_${'a'.repeat(32)}`, name: 'Design review', open: true, connectedDevices: 2, pending: { commands: 0, drafts: 0 } },
      { projectId: `sp_${'b'.repeat(32)}`, name: 'Field notes', open: true, connectedDevices: 0, pending: { commands: 3, drafts: 0 } },
      { projectId: `sp_${'c'.repeat(32)}`, name: 'Left alone', open: false, connectedDevices: 0, pending: { commands: 0, drafts: 0 } },
    ];
    expect(await idleProblems({ port: await service({ ...idle, '/api/collab/projects': { projects } }) })).toEqual({ problems: [], notes: [
      'Closing the app for the install disconnects 1 shared project from the other devices in it (Design review). They reconnect by themselves once the app is back; tell the people in it if they are working now.',
      '1 shared project has commands not yet accepted by its host (Field notes). They are kept on this PC and sent again once the app is back.',
    ] });
    // the module off (404) and nothing shared are both "nothing of that kind"
    expect(await idleProblems({ port: await service({ ...idle, '/api/collab/projects': { projects: [] } }) })).toEqual({ problems: [], notes: [] });
    expect((await idleProblems({ port: await service({ ...idle, '/api/collab/projects': 503 }) })).problems).toEqual(['The app did not say whether a shared project is connected (it answered 503), so it is not closed unseen.']);
  });

  // Kept processes (2026-11-20, server/agents/managed/kept-processes.ts): the install closes the app through Quit, which ends
  // each with its whole job, so the idle check names them as what it will end; it neither refuses for them nor ends them unsaid
  it('names the processes agents left running that the app keeps as what closing it will end, and does not refuse for them', async () => {
    const kept = { processes: [
      { id: 'k1', commands: ['npm run dev'], agent: 'Orion', cwd: 'C:\\work\\site', processes: [{ pid: 1, createdAt: '1', executable: 'C:\\node\\node.exe' }] },
      { id: 'k2', commands: [], agent: 'Kepler', cwd: 'C:\\work\\api', processes: [{ pid: 2, createdAt: '2', executable: 'C:\\Windows\\System32\\PING.EXE' }] },
    ], limits: { perConversation: 4, inAll: 12 }, recent: [] };
    const out = await idleProblems({ port: await service({ ...idle, '/api/managed/kept': kept }) });
    expect(out.problems).toEqual([]);
    expect(out.notes).toEqual(['Closing the app for the install ends 2 processes agents left running, which it keeps: npm run dev (Orion, in C:\\work\\site); PING.EXE (Kepler, in C:\\work\\api). Start them again afterwards if you still need them.']);
    // none kept: nothing said
    expect(await idleProblems({ port: await service({ ...idle, '/api/managed/kept': { processes: [], limits: { perConversation: 4, inAll: 12 }, recent: [] } }) })).toEqual({ problems: [], notes: [] });
    // a build that cannot say (not 404) is not closed unseen
    expect((await idleProblems({ port: await service({ ...idle, '/api/managed/kept': 500 }) })).problems).toEqual(['The app did not say which processes agents left running it keeps (it answered 500), so it is not closed unseen.']);
  });
});

describe('the "updating" marker', () => {
  it('is one file beside the leases folder, the same for the script that writes it and the gateway that reads it', () => {
    const home = path.join(os.homedir(), '.agentic-os', 'updating.json'), named = path.join(tmpDir('aos-marker-'), 'marker.json');
    expect(scriptMarkerFile({})).toBe(home);
    expect(updateMarkerFile({})).toBe(home);
    expect(path.dirname(home)).toBe(path.dirname(leasesDir({})));
    expect(scriptMarkerFile({ AOS_UPDATE_MARKER: named })).toBe(named);
    expect(updateMarkerFile({ AOS_UPDATE_MARKER: named })).toBe(named);
    // every test file has one of its own (temp-sandbox.ts), so no test reads or writes the real one
    expect(updateMarkerFile()).toBe(path.join(os.tmpdir(), 'updating.json'));
    expect(scriptMarkerFile()).toBe(path.join(os.tmpdir(), 'updating.json'));
  });

  it('is written whole, renewed with a later expiry, and removed once, only by the command that wrote it', () => {
    const file = path.join(tmpDir('aos-marker-'), 'nested', 'updating.json');
    expect(updateInProgress(file)).toBe(false);
    const marker = beginUpdate({ file });
    const first = json(file);
    expect(first).toEqual({ v: 1, what: 'install', began: marker.began, expires: first.expires, pid: process.pid, host: os.hostname() });
    expect(Date.parse(first.expires) - Date.parse(first.began)).toBeGreaterThanOrEqual(UPDATE_MARKER_MINUTES * 60_000);
    expect(Date.parse(first.expires) - Date.parse(first.began)).toBeLessThan(UPDATE_MARKER_MINUTES * 60_000 + 5000);
    expect(updateInProgress(file)).toBe(true);
    marker.renew();
    expect(json(file).began).toBe(first.began);
    expect(Date.parse(json(file).expires)).toBeGreaterThanOrEqual(Date.parse(first.expires));
    expect(fs.readdirSync(path.dirname(file))).toEqual(['updating.json']);
    expect(marker.end()).toBe(true);
    expect(fs.existsSync(file)).toBe(false);
    expect(marker.end()).toBe(false);
    // a marker another command holds is left where it is
    const mine = beginUpdate({ file });
    fs.writeFileSync(file, JSON.stringify({ ...json(file), pid: process.pid + 1 }));
    expect(mine.end()).toBe(true);
    expect(fs.existsSync(file)).toBe(true);
  });

  it('is believed only while it is fresh and the command that wrote it is still there', async () => {
    const file = path.join(tmpDir('aos-marker-'), 'updating.json'), now = Date.now(), iso = (ms: number) => new Date(ms).toISOString();
    const write = (m: Record<string, unknown>) => fs.writeFileSync(file, JSON.stringify({ v: 1, what: 'install', pid: process.pid, host: os.hostname(), ...m }));
    write({ began: iso(now - 60_000), expires: iso(now + 60_000) });
    expect(updateInProgress(file, now)).toBe(true);
    // past its expiry, at its expiry, and begun in the future
    expect(updateInProgress(file, now + 60_000)).toBe(false);
    expect(updateInProgress(file, now + 3600_000)).toBe(false);
    expect(updateInProgress(file, now - 180_000)).toBe(false);
    // never longer than an hour, whatever expiry it carries
    write({ began: iso(now - UPDATE_MARKER_MAX_MS - 1000), expires: iso(now + 24 * 3600_000) });
    expect(updateInProgress(file, now)).toBe(false);
    // the command that wrote it is gone: killed or crashed, it left the file and nobody believes it
    const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore', windowsHide: true, env: process.env });
    const gone = child.pid!;
    await new Promise((resolve) => child.once('exit', resolve));
    write({ began: iso(now - 1000), expires: iso(now + 600_000), pid: gone });
    expect(updateInProgress(file, now)).toBe(false);
    // written on another PC, a process id says nothing: its times alone count
    write({ began: iso(now - 1000), expires: iso(now + 600_000), pid: gone, host: 'another-pc' });
    expect(updateInProgress(file, now)).toBe(true);
    // not a marker: unreadable, the wrong shape, far too large, or a folder
    for (const text of ['{', 'null', '"updating"', JSON.stringify({ began: 'soon', expires: 'later' }), JSON.stringify({ expires: iso(now + 60_000) }), `{"began":"${iso(now)}","expires":"${iso(now + 60_000)}","pad":"${'x'.repeat(5000)}"}`]) {
      fs.writeFileSync(file, text);
      expect(updateInProgress(file, now)).toBe(false);
    }
    fs.rmSync(file);
    fs.mkdirSync(file);
    expect(updateInProgress(file, now)).toBe(false);
  });
});

describe('the gateway while an install has the app down', () => {
  const refusedFetch = () => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:4872'), { code: 'ECONNREFUSED' }) });
  const wire = z.object({ ok: z.boolean() });
  const keyFile = () => { const file = path.join(tmpDir('aos-updating-'), 'delivery.key'); fs.writeFileSync(file, `${randomBytes(32).toString('base64url')}\n`); return file; };
  const codeOf = (p: Promise<unknown>) => p.then(() => 'OK', (e: { code?: string }) => e.code);

  it('answers UPDATING only when the service\'s port refused the connection and the marker is fresh; every other failure is what it was', async () => {
    let failure: () => unknown = refusedFetch, fresh = true, asked = 0;
    // the service's proof is answered in front (helpers.ts), so each failure below is the request's own, as before the proof
    const file = keyFile();
    const backend = new Backend('http://127.0.0.1:4872', answeringGatewayProof(() => { const f = failure(); return f instanceof Response ? Promise.resolve(f) : Promise.reject(f); }, file), 300, file, () => { asked++; return fresh; });
    const readIt = () => codeOf(backend.read('/api/health', wire)), sendIt = () => codeOf(backend.send(DELIVERY, { from: 'aura' }, wire));
    expect(await readIt()).toBe('UPDATING');
    expect(await sendIt()).toBe('UPDATING');
    // the same refusal as node:http reports it
    failure = () => Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    expect(await readIt()).toBe('UPDATING');
    expect(asked).toBe(3);
    // no marker, or a stale one: the app is simply not running
    fresh = false;
    expect(await readIt()).toBe('BACKEND_UNAVAILABLE');
    expect(asked).toBe(4);
    // the marker is fresh, but the service was reached or may have been: the marker is not even read
    fresh = true;
    failure = () => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }) });
    expect(await sendIt()).toBe('BACKEND_UNAVAILABLE');
    failure = () => new Response('{}', { status: 500, headers: { 'content-type': 'application/json' } });
    expect(await readIt()).toBe('BACKEND_UNAVAILABLE');
    failure = () => new Response('{', { status: 200, headers: { 'content-type': 'application/json' } });
    expect(await readIt()).toBe('BACKEND_INVALID');
    failure = () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    expect(await readIt()).toBe('OK');
    expect(asked).toBe(4);
    // an answer that never comes is a timeout, as before
    const slow = new Backend('http://127.0.0.1:4872', (_url, init) => new Promise((_resolve, reject) => { init!.signal!.addEventListener('abort', () => reject(refusedFetch())); }), 100, keyFile(), () => true);
    expect(await codeOf(slow.read('/api/health', wire))).toBe('BACKEND_TIMEOUT');
    // a gateway that was given no marker to read answers as it always did
    const plain = new Backend('http://127.0.0.1:4872', () => Promise.reject(refusedFetch()), 300, keyFile());
    expect(await codeOf(plain.read('/api/health', wire))).toBe('BACKEND_UNAVAILABLE');
  });

  it('says so in plain words, and a send it could not make uses none of the hourly cap', async () => {
    expect(JSON.parse(errorBody('UPDATING'))).toEqual({ error: 'UPDATING', message: GATEWAY_ERROR_TEXT.UPDATING });
    expect(GATEWAY_ERROR_TEXT.UPDATING).toMatch(/^Lattice Aspect is updating .+ try again in about a minute\.$/);
    expect(GATEWAY_ERROR_TEXT.BACKEND_UNAVAILABLE).toMatch(/^Lattice Aspect is not running on the PC/);
    const root = tmpDir('aos-updating-gw-'), file = path.join(root, 'clients.json'), token = 'aos_mcp_' + randomBytes(32).toString('base64url');
    const registry: Registry = { version: 1, clients: [{ id: 'aura', tokenHash: hashToken(token), scopes: ['send_managed_message'], expiresAt: new Date(Date.now() + 3600_000).toISOString() }] };
    fs.writeFileSync(file, JSON.stringify(registry));
    let fresh = true;
    const audits: string[] = [];
    const backend = new Backend('http://127.0.0.1:4872', () => Promise.reject(refusedFetch()), 4000, keyFile(), () => fresh);
    const g = await startGateway({ port: 0, credentials: new Credentials(file), backend, audit: (record) => { if (record.action === 'send_managed_message') audits.push(record.outcome); }, turnCap: new TurnCap(1) });
    cleanups.push(g.close);
    const client = new Client({ name: 'updating-test', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(g.url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    cleanups.push(() => client.close());
    const steer = async () => { const r = await client.callTool({ name: 'send_managed_message', arguments: { conversation_id: 'a'.repeat(32), text: 'Back to the stated task.' } }); return r.isError ? JSON.parse((r.content as Array<{ text: string }>)[0]!.text).error : 'OK'; };
    for (let i = 0; i < 3; i++) expect(await steer()).toBe('UPDATING');
    // the app is closed with no install behind it: the outcome is unknown as before, and that does use the cap
    fresh = false;
    expect(await steer()).toBe('BACKEND_UNAVAILABLE');
    expect(await steer()).toBe('TURN_CAP_REACHED');
    expect(audits).toEqual(['UPDATING', 'UPDATING', 'UPDATING', 'BACKEND_UNAVAILABLE', 'TURN_CAP_REACHED']);
    expect(read('server/mcp-gateway/index.ts')).toContain(`process.env.AOS_MCP_DELIVERY_KEY_FILE || undefined, () => updateInProgress());`);
  });
});

// "prints a helper as a command a person can run" and "AGENTS.md and the upgrade document name the one command and its
// helpers" are in house-rules.test.ts, which always runs (review of 2026-11-11).
describe('the helpers and the house rules', () => {
  it('gives the build a time limit: over it, or stopped, the whole tree is ended by the PID it was started with, and its output is kept', async () => {
    const dir = tmpDir('aos-limited-'), log = path.join(dir, 'install.log'), pidFile = path.join(dir, 'pid'), sleeper = path.join(dir, 'sleeper.mjs');
    // a stand-in build that would run for half a minute, and that moves its PID file's time while it runs (its heartbeat)
    fs.writeFileSync(sleeper, `import fs from 'node:fs';\nconst file = ${JSON.stringify(pidFile)};\nfs.writeFileSync(file, String(process.pid));\nsetInterval(() => { try { const t = new Date(); fs.utimesSync(file, t, t); } catch { /* gone */ } }, 200);\nconsole.log('the stand-in build began');\nsetTimeout(() => {}, 30000);\n`);
    const line = `"${process.execPath}" "${sleeper}"`;
    const began = () => waitFor(() => { try { return Number(fs.readFileSync(pidFile, 'utf8')) || undefined; } catch { return undefined; } });
    // still running: its number, and its heartbeat under 10 s old; never the number alone, which Windows hands out again
    const runs = (pid: number) => { if (!pidAlive(pid)) return false; try { return Date.now() - fs.statSync(pidFile).mtimeMs < 10_000; } catch { return false; } };
    expect(await runLimited(line, { cwd: dir, limitMs: 2000, logFile: log }).done).toMatchObject({ ok: false, why: 'ran over its time limit of 2 s' });
    const first = await began();
    await waitFor(() => !runs(first) || undefined, 20_000);
    expect(fs.readFileSync(log, 'utf8')).toContain(`$ ${line}`);
    expect(fs.readFileSync(log, 'utf8')).toContain('the stand-in build began');
    // an interrupt ends it the same way
    fs.rmSync(pidFile);
    const run = runLimited(line, { cwd: dir, limitMs: 60_000, logFile: log });
    const second = await began();
    run.stop('was interrupted (SIGINT)');
    expect(await run.done).toMatchObject({ ok: false, why: 'was interrupted (SIGINT)' });
    await waitFor(() => !runs(second) || undefined, 20_000);
    // and a command that ends by itself is told by its code
    expect(await runLimited(`"${process.execPath}" -e "process.exit(3)"`, { cwd: dir, limitMs: 30_000 }).done).toEqual({ ok: false, code: 3, why: 'ended with code 3' });
    expect(await runLimited(`"${process.execPath}" -e "process.exit(0)"`, { cwd: dir, limitMs: 30_000 }).done).toEqual({ ok: true, code: 0, why: '' });
  }, 90_000);

  it('idleProblems refuses hosted work unless sameBuild is proven with matching build ids', async () => {
    const requested: string[] = [];
    const stub = async (_port: number, route: string) => {
      requested.push(route);
      if (route === '/api/terminals') return { status: 200, json: { sessions: [{ id: 't1', title: 'Hosted', live: true, hosted: true }] } };
      if (route === '/api/voice/status') return { status: 200, json: { call: null } };
      if (route === '/api/pause') return { status: 200, json: { level: 'off', work: [{ id: 'op1', kind: 'managed-turn', state: 'running', title: 'Turn', startedBy: 'You' }] } };
      if (route === '/api/managed/kept') return { status: 200, json: { processes: [] } };
      if (route === '/api/collab/projects') return { status: 200, json: { projects: [] } };
      if (route === '/api/native-hosts/status') {
        return {
          status: 200,
          json: {
            terminalHost: { active: true, survivesServiceRestart: true },
            runtimeHost: { standbyReady: true, survivesServiceRestart: true, hostedActiveOperations: [{ sessionId: 's1', operationId: 'op1' }] },
          },
        };
      }
      return { status: 404, json: {} };
    };

    const noSameBuild = await idleProblems({ port: 4891, preserveHosts: true, get: stub });
    expect(noSameBuild.problems.length).toBe(2);
    expect(noSameBuild.survivingHosted).toBeUndefined();
    expect(requested).not.toContain('/api/native-hosts/status');

    requested.length = 0;
    const mismatch = await idleProblems({ port: 4891, preserveHosts: true, sameBuild: true, currentBuildId: 'a'.repeat(64), targetBuildId: 'b'.repeat(64), get: stub });
    expect(mismatch.problems.length).toBe(2);
    expect(mismatch.survivingHosted).toBeUndefined();
    expect(requested).not.toContain('/api/native-hosts/status');

    requested.length = 0;
    const unknown = await idleProblems({ port: 4891, preserveHosts: true, sameBuild: true, currentBuildId: 'unknown', targetBuildId: 'unknown', get: stub });
    expect(unknown.problems.length).toBe(2);
    expect(unknown.survivingHosted).toBeUndefined();
    expect(requested).not.toContain('/api/native-hosts/status');

    requested.length = 0;
    const same = await idleProblems({ port: 4891, preserveHosts: true, sameBuild: true, currentBuildId: 'a'.repeat(64), targetBuildId: 'a'.repeat(64), get: stub });
    expect(same.problems).toEqual([]);
    expect(same.survivingHosted).toEqual({ sessionIds: ['s1'], operationIds: ['op1'] });
    expect(requested).toContain('/api/native-hosts/status');
  });

  it.skipIf(process.platform !== 'win32')('quit-app.ps1 -PreserveHosts refuses -BuildChanging, build mismatch, and unknown builds without arming detach, and accepts matching same-build -DryRun', async () => {
    const quitScript = path.join(repoRoot, 'scripts', 'quit-app.ps1');
    const buildChanging = await runHelper(quitScript, { PreserveHosts: true, BuildChanging: true }, 20_000);
    expect(buildChanging.code, buildChanging.out).toBe(3);
    expect(buildChanging.result?.result).toBe('refused');
    expect(buildChanging.out).toContain('same build');

    const root = tmpDir('aos-quit-samebuild-');
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const pageKey = randomBytes(32).toString('base64url');
    fs.writeFileSync(path.join(dataDir, 'page.key'), pageKey, 'utf8');
    const runningBuildId = 'a'.repeat(64);
    const otherBuildId = 'b'.repeat(64);
    const manifestPath = path.join(root, 'build-manifest.json');
    fs.writeFileSync(manifestPath, JSON.stringify({ manifestVersion: 1, buildId: runningBuildId, stamp: 'c'.repeat(64) }), 'utf8');

    let healthBuildKnown = true;
    let detachHits = 0;
    let port = 0;
    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
      if (url.pathname === '/api/page/proof') {
        const nonce = url.searchParams.get('nonce') ?? '';
        const proof = createHmac('sha256', pageKey).update(`agentic-os page proof 1\n127.0.0.1:${port}\n${nonce}`).digest('base64url');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ proof }));
        return;
      }
      if (url.pathname === '/api/health') {
        const cookie = String(req.headers.cookie ?? '');
        const proven = cookie.includes(`aos-page-${port}=${pageKey}`);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          name: 'agentic-os',
          version: '0.2.0',
          ...(proven ? { build: healthBuildKnown ? { known: true, buildId: runningBuildId, stamp: 'c'.repeat(64) } : { known: false, reason: 'missing' } } : {}),
        }));
        return;
      }
      if (url.pathname === '/api/managed/status') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ sessions: [] }));
        return;
      }
      if (url.pathname === '/api/app/prepare-restart-detach') {
        detachHits += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, armed: true, ttlMs: 60_000 }));
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not-found' }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as { port: number }).port;
    cleanups.push(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));

    const psExe = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const title = `Lattice Aspect Quit Test ${randomBytes(4).toString('hex')}`;
    const formScript = [
      'Add-Type -AssemblyName System.Windows.Forms',
      '$f = New-Object System.Windows.Forms.Form',
      `$f.Text = '${title}'`,
      '$f.ShowInTaskbar = $false',
      '$f.WindowState = [System.Windows.Forms.FormWindowState]::Minimized',
      '$f.Opacity = 0',
      '$f.add_Shown({ [Console]::Out.WriteLine("READY"); [Console]::Out.Flush() })',
      '[System.Windows.Forms.Application]::Run($f)',
    ].join('; ');
    const winChild = spawn(psExe, ['-NoProfile', '-NonInteractive', '-STA', '-Command', formScript], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    cleanups.push(async () => {
      if (winChild.pid && winChild.exitCode === null) {
        try { process.kill(winChild.pid); } catch { /* exited */ }
      }
    });
    let readyOut = '';
    winChild.stdout.on('data', (d) => { readyOut += d.toString(); });
    await waitFor(() => (readyOut.includes('READY') ? true : undefined), 15_000);
    const baseArgs = { ProcessId: winChild.pid!, Executable: psExe, Title: title, Port: port, DataDir: dataDir, PreserveHosts: true };

    const mismatch = await runHelper(quitScript, { ...baseArgs, TargetBuildId: otherBuildId }, 20_000);
    expect(mismatch.code, mismatch.out).toBe(3);
    expect(mismatch.result?.result).toBe('refused');
    expect(mismatch.out).toContain('does not match target build');
    expect(detachHits).toBe(0);

    const mismatchForce = await runHelper(quitScript, { ...baseArgs, TargetBuildId: otherBuildId, Force: true }, 20_000);
    expect(mismatchForce.code, mismatchForce.out).toBe(3);
    expect(mismatchForce.result?.result).toBe('refused');
    expect(detachHits).toBe(0);

    healthBuildKnown = false;
    const unknownBuild = await runHelper(quitScript, { ...baseArgs, TargetBuildId: runningBuildId }, 20_000);
    expect(unknownBuild.code, unknownBuild.out).toBe(3);
    expect(unknownBuild.result?.result).toBe('refused');
    expect(unknownBuild.out).toContain('does not match target build');
    expect(detachHits).toBe(0);

    healthBuildKnown = true;
    const matchingTarget = await runHelper(quitScript, { ...baseArgs, TargetBuildId: runningBuildId, DryRun: true }, 20_000);
    expect(matchingTarget.code, matchingTarget.out).toBe(0);
    expect(matchingTarget.result?.result).toBe('dry-run');
    expect(matchingTarget.out).toContain('preserving native hosts for same-build restart, build aaaaaaaaaaaa');
    expect(detachHits).toBe(0);

    const matchingManifest = await runHelper(quitScript, { ...baseArgs, ManifestPath: manifestPath, DryRun: true }, 20_000);
    expect(matchingManifest.code, matchingManifest.out).toBe(0);
    expect(matchingManifest.result?.result).toBe('dry-run');
    expect(matchingManifest.out).toContain('preserving native hosts for same-build restart, build aaaaaaaaaaaa');
    expect(detachHits).toBe(0);
  }, 60_000);
});
