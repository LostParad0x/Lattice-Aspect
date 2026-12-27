import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { COLLAB_IPC_PROTOCOL, type CollabBody, type CollabEvent, type CollabOp, type CollabResult } from '../../../../shared/collab/ipc.js';
import type { SharedProjectId } from '../../../../shared/collab/ids.js';
import { EngineClient, type EngineChannelLike } from '../../engine-client.js';
import { engineDataArg, engineLaunch } from '../../supervisor.js';
import { LOOPBACK_LAN, makeDevice, makePerson, waitFor, type Device } from '../../binding/__tests__/harness.js';

/**
 * A real engine process killed in the middle of editing a shared document, started again from its data folder (package
 * 4C; A14 and A28 at system level): every edit the killed engine had taken reaches the host exactly once, and both
 * converge. The real engine entry (server/collab/engine/main.ts: store, binding and documents services), each engine with
 * its own data folder, over IPC from a stand-in parent.
 *
 * Started with tsx's loader rather than the supervisor's type stripping alone: the document layer and the disk bridge use
 * TypeScript parameter properties, which stripping refuses (source.test.ts marks that gap), so from source the documents
 * service loads only under a transforming loader; a built engine runs the compiled files.
 *
 * Caps: at most 3 engine processes in this file (it starts 3: the host, the member, the member again), each ended by its
 * handle and then by its pid in afterEach even when the test failed, and checked gone; the test limited by its timeout;
 * only 127.0.0.1 listened on; nearby discovery never turned on, so nothing is multicast.
 */

const MAX_PROCESSES = 3;
let started = 0;
const children: ChildProcess[] = [];
const dirs: string[] = [];
const exited = (c: ChildProcess) => c.exitCode !== null || c.signalCode !== null;
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; } };
const MAIN = path.resolve(__dirname, '../../engine/main.ts');

afterEach(async () => {
  for (const c of children) if (!exited(c)) { try { c.kill(); } catch { /* gone */ } }
  for (const c of children) {
    await waitFor(() => exited(c), 6_000, `process ${c.pid} to exit`).catch(() => undefined);
    if (c.pid && alive(c.pid)) { try { process.kill(c.pid); } catch { /* gone */ } }
  }
  for (const c of children.splice(0)) expect([c.pid, c.pid ? alive(c.pid) : false]).toEqual([c.pid, false]);
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
}, 30_000);

interface Proc { child: ChildProcess; events: CollabEvent[]; output: string[]; request<O extends CollabOp>(op: O, body: CollabBody<O>, ms?: number): Promise<CollabResult<O>> }

async function startEngine(dataDir: string): Promise<Proc> {
  if (started >= MAX_PROCESSES) throw new Error(`test cap: at most ${MAX_PROCESSES} engine processes in this file`);
  started++;
  // the supervisor's environment and folder, with tsx's loader in place of its type stripping (see the file's comment)
  const launch = engineLaunch({ entryArgs: [engineDataArg(dataDir)] });
  const child = spawn(launch.command, ['--disable-warning=ExperimentalWarning', '--import', 'tsx', MAIN, engineDataArg(dataDir)], { cwd: launch.cwd, env: launch.env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true, serialization: 'json' });
  children.push(child);
  const events: CollabEvent[] = [], output: string[] = [];
  const client = new EngineClient(child as unknown as EngineChannelLike, { onEvent: (e) => events.push(e) });
  child.on('message', (m) => client.receive(m));
  child.stdout?.setEncoding('utf8'); child.stdout?.on('data', (s: string) => output.push(s));
  child.stderr?.setEncoding('utf8'); child.stderr?.on('data', (s: string) => output.push(s));
  child.once('exit', () => client.close());
  await waitFor(() => events.some((e) => e.event === 'ready'), 30_000, 'the engine says ready');
  const hello = await client.request('hello', { protocol: COLLAB_IPC_PROTOCOL, build: 'source', heartbeatMs: 5_000 }, 30_000);
  if (!hello.services.some((s) => s.name === 'documents' && s.state === 'started')) throw new Error(`the documents service did not start: ${JSON.stringify(hello.services)} ${output.join('').slice(-400)}`);
  return { child, events, output, request: (op, body, ms = 20_000) => client.request(op, body, ms) };
}

async function ok<O extends CollabOp>(p: Proc, op: O, body: CollabBody<O>): Promise<Extract<CollabResult<O>, { ok: true }>> {
  const r = await p.request(op, body) as { ok?: boolean; code?: string; message?: string };
  if (r.ok !== true) throw new Error(`${op} refused: ${r.code} ${r.message}`);
  return r as Extract<CollabResult<O>, { ok: true }>;
}

async function textOf(p: Proc, projectId: SharedProjectId, docId: string): Promise<string | null> {
  const r = await p.request('doc.text', { projectId, docId }).catch(() => null);
  return r && r.ok ? r.text : null;
}

describe('an engine process killed while editing', () => {
  it('restarts from its data folder and converges, with every edit it had taken in exactly once', { timeout: 150_000 }, async () => {
    const owner = makePerson('Owner'), guest = makePerson('Guest');
    const ownerDev: Device = await makeDevice(owner), guestDev: Device = await makeDevice(guest);
    const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-4c-kill-host-')), memberDir = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-4c-kill-member-'));
    dirs.push(hostDir, memberDir);

    const host = await startEngine(hostDir);
    await ok(host, 'net.configure', LOOPBACK_LAN);
    await ok(host, 'identity.provide', ownerDev.provide);
    const { projectId } = await ok(host, 'project.create', { name: 'Kill' });
    const inv = await ok(host, 'project.invite', { projectId, role: 'contributor', internet: false });
    const member = await startEngine(memberDir);
    await ok(member, 'net.configure', LOOPBACK_LAN);
    await ok(member, 'identity.provide', guestDev.provide);
    await ok(member, 'project.join', { text: inv.text });
    const doc = await ok(host, 'doc.create', { projectId, path: 'log.md', text: 'start\n' });
    await waitFor(() => true, 10, '');
    const end = Date.now() + 20_000;
    while ((await textOf(member, projectId, doc.docId)) !== 'start\n') { if (Date.now() > end) throw new Error('the member never read the document'); await new Promise((r) => setTimeout(r, 100)); }

    // the member takes 30 edits, each saved on its own device when the op answers, and is killed straight after
    const N = 30;
    for (let i = 0; i < N; i++) {
      const t = (await textOf(member, projectId, doc.docId)) ?? '';
      await ok(member, 'doc.edit', { projectId, docId: doc.docId, edits: [{ from: t.length, to: t.length, insert: `m-${i}\n` }] });
    }
    member.child.kill('SIGKILL');
    await waitFor(() => exited(member.child), 10_000, 'the member gone');
    const seenBefore = ((await textOf(host, projectId, doc.docId)) ?? '').split('\n').filter((l) => l.startsWith('m-')).length;
    expect(seenBefore).toBeLessThanOrEqual(N);

    // started again from its data folder: it reopens, reconnects, and sends what it had not
    const again = await startEngine(memberDir);
    await ok(again, 'net.configure', LOOPBACK_LAN);
    await ok(again, 'identity.provide', guestDev.provide);
    const until = Date.now() + 60_000;
    let ht: string | null = null, mt: string | null = null;
    for (;;) {
      ht = await textOf(host, projectId, doc.docId);
      mt = await textOf(again, projectId, doc.docId);
      if (ht !== null && ht === mt && ht.split('\n').filter((l) => l.startsWith('m-')).length >= N) break;
      if (Date.now() > until) throw new Error(`no convergence: host ${JSON.stringify(ht?.slice(-200))} member ${JSON.stringify(mt?.slice(-200))}`);
      await new Promise((r) => setTimeout(r, 200));
    }
    for (let i = 0; i < N; i++) expect([i, ht!.split('\n').filter((l) => l === `m-${i}`).length]).toEqual([i, 1]);
    // the texts can agree a moment before the last acknowledgement lands (the member's own text holds its unsent work)
    const settle = Date.now() + 15_000;
    while ((await ok(again, 'doc.state', { projectId, docId: doc.docId })).pending !== 0) {
      if (Date.now() > settle) throw new Error('the member still holds unsent work');
      await new Promise((r) => setTimeout(r, 100));
    }
    // both stop on request
    for (const p of [host, again]) await p.request('stop', { reason: 'test over' }).catch(() => undefined);
    await waitFor(() => exited(host.child) && exited(again.child), 10_000, 'both stopped');
  });
});
