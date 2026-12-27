import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { Caps, LOOPBACK_LAN, makeDevice, makePerson, testRoot, waitFor } from '../../binding/__tests__/harness.js';
import { createDelegation } from '../../core/identity.js';
import { delegationCode } from '../../identity/codes.js';
import { LifecycleTestEngine, stopAll } from '../../lifecycle/__tests__/harness.js';
import { engineLaunch } from '../../supervisor.js';
import { readHealth } from '../headless.js';

/**
 * The unattended host as a real process (package 7B): set up with its own device key and the person's delegation code,
 * started from the checkout, it hosts a project, an engine in this test joins it over loopback, the command line reads its
 * health and administration view, a second start on the same folder is refused, and it stops on request within its limit,
 * exit code 0, leaving its health file saying so. The device key is never printed.
 *
 * Caps: at most two host processes at once (the running host and one command), at most twelve started in all, each
 * command killed by its pid after 60 s, the running host killed by its pid in afterEach if it is still there; one libp2p
 * node in this process (Caps); 127.0.0.1 only; the test bounded by its timeout.
 */

const MAIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'main.ts');
const caps = new Caps(2);
const live = new Set<ChildProcess>();
let started = 0;
const MAX_STARTED = 12;
const folders: string[] = [];

afterEach(async () => {
  await stopAll();
  for (const child of live) {
    if (child.exitCode === null && child.pid) { try { process.kill(child.pid); } catch { /* gone */ } }
    await new Promise<void>((resolve) => { if (child.exitCode !== null) resolve(); else { child.once('exit', () => resolve()); setTimeout(resolve, 5_000); } });
  }
  live.clear();
  for (const d of folders.splice(0)) fs.rmSync(d, { recursive: true, force: true });
}, 30_000);

function launch(args: string[]): ChildProcess {
  if (++started > MAX_STARTED) throw new Error(`test cap: more than ${MAX_STARTED} host processes`);
  if ([...live].filter((c) => c.exitCode === null).length >= 2) throw new Error('test cap: two host processes run at once already');
  const l = engineLaunch({ entry: MAIN, entryArgs: args });
  const child = spawn(l.command, l.args, { cwd: l.cwd, env: { ...l.env, LATTICE_BACKUP_PASSPHRASE: 'a passphrase for the host test' }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  live.add(child);
  return child;
}

/** One command: its exit code and output, killed by its pid after `ms`. */
function run(args: string[], ms = 60_000): Promise<{ code: number | null; out: string; err: string; json: any }> {
  const child = launch(args);
  let out = '', err = '';
  child.stdout!.on('data', (d) => { out += String(d); });
  child.stderr!.on('data', (d) => { err += String(d); });
  return new Promise((resolve) => {
    const timer = setTimeout(() => { if (child.pid) { try { process.kill(child.pid); } catch { /* gone */ } } }, ms);
    child.once('exit', (code) => {
      clearTimeout(timer);
      live.delete(child);
      const line = (out.trim().split('\n').pop() || err.trim().split('\n').pop() || 'null');
      let json: any = null;
      try { json = JSON.parse(line); } catch { json = { raw: line }; }
      resolve({ code, out, err, json });
    });
  });
}

describe('the unattended host', () => {
  it('is set up, starts, serves a joiner, refuses a second start, reports its health and stops within its limit', { timeout: 240_000 }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-7b-host-'));
    folders.push(dir);
    const data = ['--data-dir', dir];

    const init = await run(['init', ...data]);
    expect(init.code).toBe(0);
    expect(init.json.deviceCode).toMatch(/^LDV1-12D3KooW/);
    const deviceId = init.json.deviceId as string;
    const keyFile = fs.readFileSync(path.join(dir, 'collab', 'host', 'device.json'), 'utf8');
    const deviceKey = JSON.parse(keyFile).deviceKey as string;
    expect(init.out).not.toContain(deviceKey);
    // the person authorises it from their own installation; the host takes the delegation code
    const owner = makePerson('Owner');
    const code = delegationCode({ delegation: createDelegation(owner.key, { deviceId: deviceId as never, seq: owner.nextSeq++, notBefore: Date.now() - 60_000 }), revocations: [], displayName: 'Owner' });
    const authorised = await run(['authorise', ...data, '--code', code]);
    expect([authorised.code, authorised.json.personId, authorised.json.deviceId]).toEqual([0, owner.key.personId, deviceId]);
    expect((await run(['status', ...data])).code).toBe(3);

    // started with no address to listen on: refused before anything runs
    const nowhere = await run(['start', ...data]);
    expect([nowhere.code, nowhere.json.code]).toEqual([1, 'no-network']);

    const host = launch(['start', ...data, '--listen', '/ip4/127.0.0.1/tcp/0']);
    let hostOut = '';
    host.stdout!.on('data', (d) => { hostOut += String(d); });
    host.stderr!.on('data', (d) => { hostOut += String(d); });
    const exited = new Promise<number | null>((resolve) => host.once('exit', (c) => resolve(c)));
    await waitFor(() => { const h = readHealth(dir); return !!h && h.state === 'running' && h.alive && h.fresh; }, 60_000, 'the host running');
    expect(readHealth(dir)?.services.map((s) => s.name)).toEqual(['store', 'binding', 'documents', 'room', 'lifecycle']);

    const second = await run(['start', ...data, '--listen', '/ip4/127.0.0.1/tcp/0']);
    expect([second.code, second.json.code]).toEqual([1, 'running']);

    const created = await run(['create', ...data, '--name', 'Kept available']);
    expect(created.code).toBe(0);
    const projectId = created.json.projectId as string;
    const invite = await run(['invite', ...data, '--project', projectId, '--role', 'contributor']);
    expect(invite.code).toBe(0);

    // an engine in this test joins it, as a member's device would
    const guest = makePerson('Guest');
    const joiner = await LifecycleTestEngine.start('joiner', testRoot('7b-joiner'), caps);
    await joiner.ok('net.configure', LOOPBACK_LAN);
    await joiner.provide(await makeDevice(guest));
    await joiner.ok('project.join', { text: invite.json.text });
    await waitFor(() => { try { return joiner.replica(projectId).state === 'connected'; } catch { return false; } }, 30_000, 'the joiner connected');
    await waitFor(() => readHealth(dir)?.projects.some((p) => p.projectId === projectId && p.role === 'host') ?? false, 10_000, 'the health names the project');
    const admin = await run(['admin', ...data, '--project', projectId]);
    expect(admin.code).toBe(0);
    expect(admin.json.admin.members.map((m: { personId: string; role: string }) => [m.personId, m.role]).sort()).toEqual([[guest.key.personId, 'contributor'], [owner.key.personId, 'owner']].sort());
    expect(admin.json.admin.agents).toEqual([]);
    const backup = await run(['backup', ...data, '--project', projectId]);
    expect([backup.code, backup.json.backup?.projectId]).toEqual([0, projectId]);

    // stopped on request, within its limit, with its health saying so
    const stopped = await run(['stop', ...data, '--timeout', '20']);
    expect([stopped.code, stopped.json.stopped, stopped.json.wasRunning]).toEqual([0, true, true]);
    expect(await Promise.race([exited, new Promise((resolve) => setTimeout(() => resolve('still running'), 15_000))])).toBe(0);
    expect(readHealth(dir)?.state).toBe('stopped');
    expect((await run(['status', ...data])).code).toBe(3);
    expect(hostOut).not.toContain(deviceKey);
  });
});
