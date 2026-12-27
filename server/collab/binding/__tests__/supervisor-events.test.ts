import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import type { CollabEvent } from '../../../../shared/collab/ipc.js';
import { CollabEngineSupervisor, type SupervisorJobs } from '../../supervisor.js';

/**
 * Misfit C of package 2D's fix pass: the engine's declared events reach the service side through a bounded subscription
 * on package 1B's supervisor (`supervisor.on(event, listener)`), each checked against its schema by the engine client
 * before anyone hears it, delivered as it arrives (nothing queues), with a cap on listeners per event.
 *
 * Driven by 1B's stand-in engine in its `events` mode, which after hello sends 40 sync-state events, one sync-state that
 * breaks its schema, one event of a name nobody declared and a floor-too-low.
 *
 * Caps: at most 2 processes in this file, each started through `counted` and ended through its own handle in afterEach;
 * the stand-in ends itself after 20 seconds whatever happens; each test has its time limit. No socket, no file but a
 * temporary data folder.
 */

const PROCESS_CAP = 2;
let started = 0;
const children: ChildProcess[] = [];
const supervisors: CollabEngineSupervisor[] = [];
const dirs: string[] = [];

function counted(command: string, args: readonly string[], options: SpawnOptions): ChildProcess {
  if (started >= PROCESS_CAP) throw new Error(`This test file's cap of ${PROCESS_CAP} processes is reached; nothing more is started.`);
  started += 1;
  const child = spawn(command, [...args], options);
  children.push(child);
  return child;
}

const exited = (c: ChildProcess) => c.exitCode !== null || c.signalCode !== null;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function until(test: () => boolean, ms: number, what: string): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (test()) return; await sleep(20); }
  throw new Error(`Timed out waiting for ${what}.`);
}

afterEach(async () => {
  for (const s of supervisors.splice(0)) await s.stop().catch(() => undefined);
  const mine = children.splice(0);
  for (const c of mine) if (!exited(c)) { try { c.kill(); } catch { /* gone */ } }
  for (const c of mine) if (c.pid) { await until(() => exited(c), 6000, `process ${c.pid} to exit`).catch(() => undefined); expect([c.pid, exited(c)]).toEqual([c.pid, true]); }
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
}, 15_000);
afterAll(() => { expect(started).toBeLessThanOrEqual(PROCESS_CAP); });

const STANDIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '__tests__', 'fixtures', 'collab-engine-standin.mjs');
const jobs: SupervisorJobs = {
  own: async (_key, pid, executable) => ({ pid, createdAt: String(133_000_000_000_000_000 + pid), executable }),
  endJob: async () => ({ result: 'refused' as const }),
  detach: () => undefined,
};

function supervisor(): CollabEngineSupervisor {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-2d-events-'));
  dirs.push(dataDir);
  const sup = new CollabEngineSupervisor({
    dataDir, build: 'source', jobs, requireJob: true, spawn: counted, inspect: async () => ({ state: 'gone' }), entry: STANDIN, entryArgs: ['events'],
    readyMs: 8000, helloMs: 5000, stopMs: 3000, killMs: 3000, heartbeatMs: 200, log: () => undefined,
  });
  supervisors.push(sup);
  return sup;
}

describe('engine events through the supervisor (fix pass, misfit C)', () => {
  it('reach a subscriber as declared and checked; a broken or unknown event reaches nobody; unsubscribing and a failing listener are contained', { timeout: 15_000 }, async () => {
    const sup = supervisor();
    const syncs: Array<Extract<CollabEvent, { event: 'sync-state' }>> = [];
    const floors: Array<Extract<CollabEvent, { event: 'floor-too-low' }>> = [];
    const everything: unknown[] = [];
    const stopSync = sup.on('sync-state', (e) => { syncs.push(e); everything.push(e); });
    sup.on('floor-too-low', (e) => { floors.push(e); everything.push(e); });
    // a listener that throws is the listener's own: the others still hear every event
    sup.on('sync-state', () => { throw new Error('a careless listener'); });
    let afterUnsubscribe = 0;
    const gone = sup.on('sync-state', () => { afterUnsubscribe++; });
    gone();
    // a bounded subscription: a limit on listeners per event
    const extra: Array<() => void> = [];
    for (let i = 0; i < CollabEngineSupervisor.MAX_EVENT_LISTENERS - 2; i++) extra.push(sup.on('sync-state', () => undefined));
    expect(() => sup.on('sync-state', () => undefined)).toThrow(/At most/);
    for (const off of extra) off();

    sup.start();
    await until(() => floors.length === 1, 8000, 'the floor-too-low event');
    // the 40 well-formed sync-state events arrived, in order, and the one that breaks its schema did not
    expect(syncs).toHaveLength(40);
    expect(syncs.every((e) => e.projectId === `sp_${'1'.repeat(32)}`)).toBe(true);
    expect(syncs.at(-1)!.state).toBe('connected');
    expect(floors[0]).toMatchObject({ floor: 42, statement: { body: 'AAAA' } });
    // nothing of a name nobody declared reached anyone
    expect(everything.some((e) => (e as { event: string }).event === 'made-up')).toBe(false);
    expect(afterUnsubscribe).toBe(0);
    stopSync();
  });
});
