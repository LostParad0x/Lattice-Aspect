import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { COLLAB_IPC_PROTOCOL, type CollabBody, type CollabEvent, type CollabOp, type CollabResult } from '../../../../shared/collab/ipc.js';
import { dedupKeyOf } from '../../core/log.js';
import { EngineClient, type EngineChannelLike } from '../../engine-client.js';
import { engineDataArg, engineLaunch } from '../../supervisor.js';
import { LOOPBACK_LAN, declare, makeDevice, makePerson, waitFor, type Device } from './harness.js';

/**
 * Two real engine processes hold one shared project over IPC from a stand-in parent (package 2D; A28 and A44 at system
 * level): the real engine entry (server/collab/engine/main.ts, store and binding services), each with its own data
 * folder. One is killed in the middle of sending commands, started again from its data folder, and converges with the
 * host with no command accepted twice. Everything the engines send over IPC and write to stdout and stderr is kept and
 * searched for the device keys.
 *
 * The entry is started exactly as package 1B's supervisor starts it from source (Node's type stripping alone; since the
 * fix pass every file it loads is erasable TypeScript, which source-launch.test.ts keeps true).
 *
 * Caps: at most 3 engine processes in this file (it starts 3: the host, the guest, the guest again), each ended by its
 * handle and then by its pid in afterEach even when the test failed, and checked gone; the test limited by its timeout;
 * only 127.0.0.1 listened on; nearby discovery never turned on, so nothing is multicast.
 */

const MAX_PROCESSES = 3;
let started = 0;
const children: ChildProcess[] = [];
const dirs: string[] = [];
const exited = (c: ChildProcess) => c.exitCode !== null || c.signalCode !== null;
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; } };

afterEach(async () => {
  for (const c of children) if (!exited(c)) { try { c.kill(); } catch { /* gone */ } }
  for (const c of children) {
    await waitFor(() => exited(c), 6_000, `process ${c.pid} to exit`).catch(() => undefined);
    if (c.pid && alive(c.pid)) { try { process.kill(c.pid); } catch { /* gone */ } }
  }
  for (const c of children.splice(0)) expect([c.pid, c.pid ? alive(c.pid) : false]).toEqual([c.pid, false]);
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
}, 30_000);

interface Proc { child: ChildProcess; client: EngineClient; events: CollabEvent[]; raw: string[]; output: string[]; request<O extends CollabOp>(op: O, body: CollabBody<O>, ms?: number): Promise<CollabResult<O>> }

/** Starts the real engine entry with a data folder, as the supervisor does, and says hello as the service does. */
async function startEngine(dataDir: string): Promise<Proc> {
  if (started >= MAX_PROCESSES) throw new Error(`test cap: at most ${MAX_PROCESSES} engine processes in this file`);
  started++;
  // exactly the supervisor's launch: its program, arguments (type stripping from source), environment and folder
  const launch = engineLaunch({ entryArgs: [engineDataArg(dataDir)] });
  const child = spawn(launch.command, launch.args, { cwd: launch.cwd, env: launch.env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true, serialization: 'json' });
  children.push(child);
  const events: CollabEvent[] = [], raw: string[] = [], output: string[] = [];
  const client = new EngineClient(child as unknown as EngineChannelLike, { onEvent: (e) => events.push(e) });
  child.on('message', (m) => { raw.push(JSON.stringify(m)); client.receive(m); });
  child.stdout?.setEncoding('utf8'); child.stdout?.on('data', (s: string) => output.push(s));
  child.stderr?.setEncoding('utf8'); child.stderr?.on('data', (s: string) => output.push(s));
  child.once('exit', () => client.close());
  await waitFor(() => events.some((e) => e.event === 'ready'), 15_000, 'the engine says ready');
  await client.request('hello', { protocol: COLLAB_IPC_PROTOCOL, build: 'source', heartbeatMs: 5_000 }, 15_000);
  return { child, client, events, raw, output, request: (op, body, ms = 20_000) => client.request(op, body, ms) };
}

async function ok<O extends CollabOp>(p: Proc, op: O, body: CollabBody<O>): Promise<Extract<CollabResult<O>, { ok: true }>> {
  const r = await p.request(op, body) as { ok?: boolean; code?: string; message?: string };
  if (r.ok !== true) throw new Error(`${op} refused: ${r.code} ${r.message}`);
  return r as Extract<CollabResult<O>, { ok: true }>;
}

const provide = (p: Proc, d: Device) => ok(p, 'identity.provide', d.provide);

/** Polls an engine's view of a project until `check` holds. */
async function until(p: Proc, projectId: string, check: (s: Extract<CollabResult<'project.status'>, { ok: true }>['status']) => boolean, ms: number, what: string): Promise<void> {
  const end = Date.now() + ms;
  for (;;) {
    const r = await p.request('project.status', { projectId: projectId as never }) as { ok: boolean; status?: Extract<CollabResult<'project.status'>, { ok: true }>['status'] };
    if (r.ok && r.status && check(r.status)) return;
    if (Date.now() > end) throw new Error(`Timed out after ${ms} ms waiting for ${what} (${JSON.stringify(r)})`);
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}

/** How many events each command (outcome key) has in the host's log, read from its store while it runs (WAL lets a reader in). */
function hostCounts(dataDir: string, projectId: string): Map<string, number> {
  const db = new DatabaseSync(path.join(dataDir, 'collab', 'projects', projectId, 'project.sqlite'), { readOnly: true });
  let rows: Array<{ command_key: string | null }>;
  try { rows = db.prepare('SELECT command_key FROM events ORDER BY seq').all() as Array<{ command_key: string | null }>; } finally { db.close(); }
  const counts = new Map<string, number>();
  for (const r of rows) if (r.command_key) counts.set(dedupKeyOf(r.command_key), (counts.get(dedupKeyOf(r.command_key)) ?? 0) + 1);
  return counts;
}

const tempData = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-2d-proc-')); dirs.push(d); return d; };

describe('two real engine processes', () => {
  it('join and exchange over IPC; a guest killed mid-exchange restarts, reopens and converges with no command accepted twice; no key in any output', { timeout: 150_000 }, async () => {
    const owner = makePerson('Owner'), guest = makePerson('Guest');
    const ownerDev = await makeDevice(owner), guestDev = await makeDevice(guest);
    const dataA = tempData(), dataB = tempData();

    const a = await startEngine(dataA);
    const b = await startEngine(dataB);
    for (const p of [a, b]) await ok(p, 'net.configure', LOOPBACK_LAN);
    await provide(a, ownerDev);
    await provide(b, guestDev);
    const { projectId } = await ok(a, 'project.create', { name: 'Across processes' });
    const inv = await ok(a, 'project.invite', { projectId, role: 'contributor', internet: false });
    await ok(b, 'project.join', { text: inv.text });
    await until(b, projectId, (s) => s.state === 'connected', 30_000, 'the guest joined');
    const fromHost = await ok(a, 'project.submit', declare(projectId, 'From the host process.md'));
    expect(fromHost.durability).toBe('accepted');

    // the guest sends a burst of commands and is killed while they are on their way (one goes at a time, in order)
    const keys: string[] = [];
    for (let i = 0; i < 40; i++) keys.push((await ok(b, 'project.submit', declare(projectId, `burst-${i}.md`))).commandKey);
    b.child.kill();
    await waitFor(() => exited(b.child), 10_000, 'the guest process gone');
    const acceptedAtKill = keys.filter((key) => hostCounts(dataA, projectId).has(key)).length;
    expect(acceptedAtKill).toBeLessThan(keys.length);

    // started again from its data folder: it asks for its identity, reopens the project and sends what was not settled
    const b2 = await startEngine(dataB);
    await waitFor(() => b2.events.some((e) => e.event === 'identity-needed' && e.reason === 'reopen' && e.projects === 1), 10_000, 'identity needed to reopen');
    await ok(b2, 'net.configure', LOOPBACK_LAN);
    await provide(b2, guestDev);
    await until(b2, projectId, (s) => s.state === 'connected' && s.pending === 0, 60_000, 'the restarted guest converged');
    await waitFor(() => keys.every((key) => b2.events.some((e) => e.event === 'command-state' && e.commandKey === key && e.durability === 'accepted')), 20_000, 'every burst command accepted');
    const after = await ok(b2, 'project.submit', declare(projectId, 'After the crash.md'));
    await waitFor(() => b2.events.some((e) => e.event === 'command-state' && e.commandKey === after.commandKey && e.durability === 'accepted'), 20_000, 'a new command accepted');

    // the host's log, read from its store: every command once, none twice
    const counts = hostCounts(dataA, projectId);
    for (const key of [...keys, after.commandKey, fromHost.commandKey]) expect([key, counts.get(key)]).toEqual([key, 1]);
    expect([...counts.values()].every((n) => n === 1)).toBe(true);

    // both stop as asked, within the supervisor's deadline, with exit code 0
    for (const p of [a, b2]) {
      const t0 = Date.now();
      await p.request('stop', { reason: 'test over' }, 5_000).catch(() => undefined);
      await waitFor(() => exited(p.child), 6_000, 'stopped');
      expect(p.child.exitCode).toBe(0);
      expect(Date.now() - t0).toBeLessThan(6_000);
    }

    // the device keys never appear in anything the engines sent over IPC or wrote to stdout or stderr
    for (const p of [a, b, b2]) {
      const all = `${p.raw.join('\n')}\n${p.output.join('')}`;
      for (const d of [ownerDev, guestDev]) {
        expect(all.includes(d.deviceKey)).toBe(false);
        expect(all.includes(Buffer.from(d.device.seed).toString('base64url'))).toBe(false);
        expect(all.includes(Buffer.from(d.device.seed).toString('hex'))).toBe(false);
      }
    }
  });
});
