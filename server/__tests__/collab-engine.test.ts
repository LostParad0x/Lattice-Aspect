import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { call, testApp, tmpDir } from './helpers.js';
import { CollabEngineSupervisor, COLLAB_PROCESSES_FILE, collabBuildOf, engineLaunch, type CollabSupervisorOptions, type SupervisorInspect, type SupervisorJobs } from '../collab/supervisor.js';
import { CollabService } from '../collab/service.js';
import { collaborationModule } from '../collab/module.js';
import { EngineClient, type EngineChannelLike } from '../collab/engine-client.js';
import { EngineHost, type EngineChannel, type EngineService } from '../collab/engine/host.js';
import { engineBuild } from '../collab/engine/build.js';
import { COLLAB_MIN_READER, COLLAB_SCHEMA_VERSION, COLLAB_STORE, collabSchemaMarker, collabSchemaTooNew } from '../collab/engine/data-schema.js';
import * as identity from '../../scripts/build-identity.mjs';
import { ModuleRegistry } from '../modules/index.js';
import { installFaultHandlers, type FaultEvent } from '../collab/engine/fatal.js';
import { COLLAB_ENGINE_EXIT, COLLAB_IPC_MAX_BYTES, COLLAB_IPC_PROTOCOL, CollabIpcError, collabEventSchema, collabIpcSize, collabRequestSchema, type CollabEngineMessage, type CollabEngineStatus } from '../../shared/collab/ipc.js';
import { moduleOffText } from '../../shared/modules.js';
import type { OwnedProcessIdentity } from '../../shared/unified.js';

/**
 * Package 1B of Shared projects (docs/collab/ARCHITECTURE.md, decisions 1 and 16; docs/collab/progress/1B.md): the typed
 * IPC messages, the engine's host, the service's client, the supervisor (start, ready, hello and its version check,
 * bounded restart, graceful stop and the kill after it, the crash record) and the collaboration module off and on.
 *
 * Processes on this PC are capped (AGENTS.md; an uncapped probe locked it up on 2026-11-01). This file starts at most
 * PROCESS_CAP processes in all, every one through `counted` (a grandchild the orphan test causes is counted by hand), and
 * the most any one test starts is four (the restart test). Each process test has its own time limit; after each test every
 * process it started is ended through its own handle and checked by the exit Node saw for it (a grandchild, which has no
 * handle here, by the pid its test learned, and only while that test has not yet seen it gone). The stand-ins end
 * themselves after 20 seconds and the engine ends itself when its channel closes, so even a worker
 * that dies leaves nothing behind for long. Only node processes are started: the Windows job broker and the process
 * identity helper are stand-ins here, so no PowerShell runs.
 */

const PROCESS_CAP = 23;
const LIMIT = 15_000;
let started = 0;
const spawnedAt: number[] = [];
const children: ChildProcess[] = [];
const grandchildren: number[] = [];
const supervisors: CollabEngineSupervisor[] = [];

/** The only way this file starts a process. */
function counted(command: string, args: readonly string[], options: SpawnOptions): ChildProcess {
  if (started >= PROCESS_CAP) throw new Error(`This test file's cap of ${PROCESS_CAP} processes is reached; nothing more is started.`);
  started += 1;
  spawnedAt.push(Date.now());
  const child = spawn(command, [...args], options);
  children.push(child);
  return child;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; } };
async function gone(pid: number, ms = 6000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (!alive(pid)) return true; await sleep(40); }
  return !alive(pid);
}
async function until(test: () => boolean, ms = 8000, what = 'the condition'): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (test()) return; await sleep(20); }
  throw new Error(`Timed out waiting for ${what}.`);
}
const exited = (c: ChildProcess) => c.exitCode !== null || c.signalCode !== null;

/**
 * Ends what a test left and checks that nothing it started is still running. A child is judged by the exit Node saw
 * through its own handle, never by its pid, which another program on this busy PC may hold by then. A grandchild has no
 * handle here: its pid is in `grandchildren` only until its test has seen it gone, so the bare-pid end below runs only
 * when that test failed, while the process is still the one it started.
 */
async function cleanUp(): Promise<void> {
  for (const s of supervisors.splice(0)) await s.stop().catch(() => undefined);
  const mine = children.splice(0), theirs = grandchildren.splice(0);
  for (const c of mine) if (!exited(c)) { try { c.kill(); } catch { /* gone */ } }
  for (const pid of theirs) if (alive(pid)) { try { process.kill(pid); } catch { /* gone */ } }
  for (const c of mine) {
    if (!c.pid) continue;
    await until(() => exited(c), 6000, `process ${c.pid} to exit`).catch(() => undefined);
    expect([c.pid, exited(c)]).toEqual([c.pid, true]);
  }
  for (const pid of theirs) expect([pid, await gone(pid)]).toEqual([pid, true]);
}
afterEach(cleanUp, LIMIT);
afterAll(() => { expect(started).toBeLessThanOrEqual(PROCESS_CAP); });

const STANDIN = path.join(__dirname, 'fixtures', 'collab-engine-standin.mjs');
const PARENT = path.join(__dirname, 'fixtures', 'collab-parent.mjs');

/** A job broker that owns nothing: it answers own with an identity and refuses to end the job, so the handle ends it. */
function standInJobs(o: { own?: boolean } = {}) {
  const calls: string[] = [];
  const jobs: SupervisorJobs = {
    own: async (key, pid, executable) => { calls.push(`own ${key}`); return o.own === false ? undefined : { pid, createdAt: String(133_000_000_000_000_000 + pid), executable }; },
    endJob: async (key) => { calls.push(`end ${key}`); return { result: 'refused' as const }; },
    detach: (key) => { calls.push(`detach ${key}`); },
  };
  return { jobs, calls };
}

function supervisor(o: Partial<CollabSupervisorOptions> = {}) {
  const dataDir = tmpDir('aos-collab-');
  const { jobs, calls } = standInJobs();
  const states: CollabEngineStatus[] = [], logs: string[] = [];
  const sup = new CollabEngineSupervisor({
    dataDir, build: 'source', jobs, requireJob: true, spawn: counted, inspect: async () => ({ state: 'gone' }),
    readyMs: 8000, helloMs: 5000, stopMs: 3000, killMs: 3000, heartbeatMs: 200, log: (l) => logs.push(l), onState: (s) => states.push(s), ...o,
  });
  supervisors.push(sup);
  return { sup, dataDir, calls, states, logs };
}
const kinds = (states: CollabEngineStatus[]) => states.map((s) => s.state).filter((s, i, all) => s !== all[i - 1]);
const lastChild = () => children[children.length - 1]!;

describe('the messages', () => {
  it('a request has an id, a deadline and its op\'s own body; anything else fails the schema', () => {
    const ok = { kind: 'request', id: 'r1', deadline: Date.now() + 1000, op: 'hello', body: { protocol: 1, build: 'source', heartbeatMs: 500 } };
    expect(collabRequestSchema.safeParse(ok).success).toBe(true);
    expect(collabRequestSchema.safeParse({ ...ok, deadline: undefined }).success).toBe(false);
    expect(collabRequestSchema.safeParse({ ...ok, extra: 1 }).success).toBe(false);
    expect(collabRequestSchema.safeParse({ ...ok, op: 'store.append' }).success).toBe(false);
    expect(collabRequestSchema.safeParse({ ...ok, op: 'ping' }).success).toBe(false);
    expect(collabRequestSchema.safeParse({ ...ok, body: { ...ok.body, build: 'not a build!' } }).success).toBe(false);
    expect(collabIpcSize({ a: 'é' })).toBe(10);
    expect(collabIpcSize({ big: 'x'.repeat(COLLAB_IPC_MAX_BYTES) })).toBeGreaterThan(COLLAB_IPC_MAX_BYTES);
  });

  it('the build is the manifest\'s id in a build, source from the checkout, and the service names its own the same way', () => {
    expect(engineBuild()).toBe('source');
    const dist = path.join(tmpDir('aos-collab-dist-'), 'dist'), engine = path.join(dist, 'server', 'server', 'collab', 'engine');
    fs.mkdirSync(engine, { recursive: true });
    expect(engineBuild(engine)).toBe('unknown');
    fs.writeFileSync(path.join(dist, 'build-manifest.json'), JSON.stringify({ manifestVersion: 1, buildId: 'b_0123abcd' }));
    expect(engineBuild(engine)).toBe('b_0123abcd');
    expect(collabBuildOf({ known: true, buildId: 'b_0123abcd' } as never)).toBe('b_0123abcd');
    expect(collabBuildOf({ known: false, reason: 'source' } as never)).toBe('source');
    expect(collabBuildOf({ known: false, reason: 'missing' } as never)).toBe('unknown');
  });
});

/** The engine's host on a channel in memory: no process. */
function memoryEngine(o: { build?: string; services?: EngineService[]; maxInFlight?: number; maxBytes?: number } = {}) {
  const sent: CollabEngineMessage[] = [], exits: number[] = [];
  let receive: (raw: unknown) => void = () => undefined;
  let disconnect: () => void = () => undefined;
  const channel: EngineChannel = { send: async (m) => { sent.push(m); }, onMessage: (fn) => { receive = fn; }, onDisconnect: (fn) => { disconnect = fn; }, disconnect: () => undefined };
  const host = new EngineHost({ channel, build: o.build ?? 'build-a', services: (o.services ?? []).map((s) => () => s), exit: (c) => exits.push(c), shutdownMs: 500, ...(o.maxInFlight ? { maxInFlight: o.maxInFlight } : {}), ...(o.maxBytes ? { maxBytes: o.maxBytes } : {}) });
  host.boot();
  let n = 0;
  const replyTo = (id: string) => sent.find((m) => m.kind === 'reply' && m.id === id) as Extract<CollabEngineMessage, { kind: 'reply' }> | undefined;
  const send = (op: string, body: unknown, deadline = Date.now() + 2000) => { const id = `t${(n += 1)}`; receive({ kind: 'request', id, deadline, op, body }); return id; };
  const ask = async (op: string, body: unknown, deadline?: number) => { const id = send(op, body, deadline); await until(() => !!replyTo(id), 3000, `the reply to ${op}`); return replyTo(id)!; };
  const hello = (build = o.build ?? 'build-a') => ask('hello', { protocol: COLLAB_IPC_PROTOCOL, build, heartbeatMs: 1000 });
  return { host, sent, exits, ask, send, replyTo, hello, receive: (raw: unknown) => receive(raw), disconnect: () => disconnect() };
}
const code = (r: { ok: boolean } & Record<string, unknown>) => (r.ok ? 'ok' : (r as unknown as { error: { code: string } }).error.code);

describe('the engine\'s host', () => {
  it('says ready at boot, answers nothing before hello, and refuses a hello from another build, then exits as refused', async () => {
    const e = memoryEngine();
    expect(e.sent[0]).toMatchObject({ kind: 'event', event: 'ready', protocol: COLLAB_IPC_PROTOCOL, build: 'build-a' });
    expect(code(await e.ask('status', {}))).toBe('NOT_READY');
    const refused = await e.hello('build-b');
    expect(refused).toMatchObject({ ok: false, error: { code: 'VERSION_MISMATCH', engine: { protocol: COLLAB_IPC_PROTOCOL, build: 'build-a' } } });
    expect((refused as { error: { message: string } }).error.message).toContain('build-b');
    await until(() => e.exits.length > 0, 3000, 'the exit');
    expect(e.exits).toEqual([COLLAB_ENGINE_EXIT.refused]);
  });

  it('after hello: starts its services, answers status and ping, refuses an unknown op and a bad body, and stops when asked', async () => {
    const log: string[] = [];
    const store: EngineService = { name: 'store', register: () => log.push('register store'), start: () => { log.push('start store'); }, stop: (reason) => { log.push(`stop store: ${reason}`); } };
    const net: EngineService = { name: 'network', start: async () => { log.push('start network'); }, stop: async () => { log.push('stop network'); } };
    const e = memoryEngine({ services: [store, net] });
    expect(log).toEqual(['register store']);
    const hello = await e.hello();
    expect(hello).toMatchObject({ ok: true, result: { protocol: COLLAB_IPC_PROTOCOL, build: 'build-a', services: [{ name: 'store', state: 'started' }, { name: 'network', state: 'started' }] } });
    expect(code(await e.hello())).toBe('ok');
    expect(log).toEqual(['register store', 'start store', 'start network']);
    expect(await e.ask('status', {})).toMatchObject({ ok: true, result: { build: 'build-a', inFlight: 1, services: [{ name: 'store' }, { name: 'network' }] } });
    expect(await e.ask('ping', { sentAt: 5 })).toMatchObject({ ok: true, result: { sentAt: 5 } });
    expect(code(await e.ask('store.append', {}))).toBe('UNKNOWN_OP');
    expect(code(await e.ask('ping', { sentAt: 'soon' }))).toBe('BAD_REQUEST');
    e.receive({ kind: 'nonsense' });
    expect(e.host.dropped).toBe(1);
    expect(await e.ask('stop', { reason: 'Asked by the test.' })).toMatchObject({ ok: true, result: { stopping: true } });
    await until(() => e.exits.length > 0, 3000, 'the exit');
    expect(e.exits).toEqual([COLLAB_ENGINE_EXIT.stopped]);
    // stopped in the reverse order of start, after saying it was stopping
    expect(log.slice(3)).toEqual(['stop network', 'stop store: Asked by the test.']);
    expect(e.sent.some((m) => m.kind === 'event' && m.event === 'stopping')).toBe(true);
  });

  it('keeps deadlines and limits: a late request is not started, a slow one is answered DEADLINE once, more than it takes is BUSY, a large one TOO_LARGE', async () => {
    let starts = 0;
    const slow: EngineService = { name: 'slow', start: () => { starts += 1; return sleep(400); } };
    const e = memoryEngine({ services: [slow], maxInFlight: 1, maxBytes: 400 });
    expect(code(await e.ask('hello', { protocol: COLLAB_IPC_PROTOCOL, build: 'build-a', heartbeatMs: 1000 }, Date.now() - 1))).toBe('DEADLINE');
    expect(starts).toBe(0);
    const first = e.send('hello', { protocol: COLLAB_IPC_PROTOCOL, build: 'build-a', heartbeatMs: 1000 }, Date.now() + 150);
    // one in flight already: the next is refused at once rather than queued
    expect(code(await e.ask('hello', { protocol: COLLAB_IPC_PROTOCOL, build: 'build-a', heartbeatMs: 1000 }))).toBe('BUSY');
    await until(() => !!e.replyTo(first), 2000, 'the deadline');
    expect(code(e.replyTo(first)!)).toBe('DEADLINE');
    await sleep(400);
    expect(e.sent.filter((m) => m.kind === 'reply' && m.id === first)).toHaveLength(1);
    expect(code(await e.ask('ping', { sentAt: 1, pad: 'x'.repeat(500) }))).toBe('TOO_LARGE');
  });

  it('takes a stop at any time: before hello is accepted and past the in-flight limit, where anything else is refused', async () => {
    const slow: EngineService = { name: 'slow', start: () => sleep(400) };
    const e = memoryEngine({ services: [slow], maxInFlight: 1 });
    const first = e.send('hello', { protocol: COLLAB_IPC_PROTOCOL, build: 'build-a', heartbeatMs: 1000 }, Date.now() + 3000);
    expect(code(await e.ask('hello', { protocol: COLLAB_IPC_PROTOCOL, build: 'build-a', heartbeatMs: 1000 }))).toBe('BUSY');
    expect(code(await e.ask('ping', { sentAt: 1 }))).toBe('NOT_READY');
    expect(await e.ask('stop', { reason: 'Closing now.' })).toMatchObject({ ok: true, result: { stopping: true } });
    await until(() => e.exits.length > 0, 3000, 'the exit');
    expect(e.exits).toEqual([COLLAB_ENGINE_EXIT.stopped]);
    // the hello it was in the middle of says it stopped, and begins no heartbeat
    await until(() => !!e.replyTo(first), 2000, 'the hello\'s answer');
    expect(code(e.replyTo(first)!)).toBe('STOPPING');
  });

  it('a malformed message never ends it: an op that is an object, a message whose reading throws, and an answer too large to send each get a coded answer', async () => {
    const noisy: EngineService = { name: 'noisy', start: () => { throw new Error('x'.repeat(400)); } };
    const e = memoryEngine({ services: [noisy], maxBytes: 400 });
    // String() of this object throws; the engine names its type instead
    e.receive({ kind: 'request', id: 'o1', deadline: Date.now() + 1000, op: { toString: 1 }, body: {} });
    await until(() => !!e.replyTo('o1'), 2000, 'the answer to an object op');
    expect(e.replyTo('o1')).toMatchObject({ ok: false, error: { code: 'UNKNOWN_OP', message: expect.stringContaining('"object"') } });
    // a message that throws the second time its op is read (the size check reads it first)
    let reads = 0;
    e.receive({ kind: 'request', id: 'o2', deadline: Date.now() + 1000, get op() { reads += 1; if (reads > 1) throw new Error('unreadable'); return 'ping'; }, body: { sentAt: 1 } });
    await until(() => !!e.replyTo('o2'), 2000, 'the answer to an unreadable message');
    expect(code(e.replyTo('o2')!)).toBe('BAD_REQUEST');
    // hello's answer names the service that failed at length: over 400 bytes, it is refused at once rather than dropped
    // unread by the service and left to wait out its deadline
    const hello = await e.hello();
    expect(hello).toMatchObject({ ok: false, error: { code: 'TOO_LARGE', message: expect.stringContaining('answer to hello') } });
    expect(collabIpcSize(hello)).toBeLessThanOrEqual(400);
    expect(e.exits).toEqual([]);
  });

  it('a second service answering the same op is refused at boot', () => {
    const twice: EngineService = { name: 'twice', register: (engine) => engine.handle('status', () => { throw new Error('never'); }) };
    expect(() => memoryEngine({ services: [twice] })).toThrow(/Two engine services answer "status"/);
  });

  it('when the channel closes, it stops its services and exits as parent gone', async () => {
    const log: string[] = [];
    const e = memoryEngine({ services: [{ name: 'store', stop: () => { log.push('stop store'); } }] });
    await e.hello();
    e.disconnect();
    await until(() => e.exits.length > 0, 3000, 'the exit');
    expect([e.exits, log]).toEqual([[COLLAB_ENGINE_EXIT.parentGone], ['stop store']]);
  });
});

/** A channel the client sends on: it records what it sent and answers each send's callback when told. */
function fakeChannel(o: { full?: boolean } = {}) {
  const sent: Array<{ message: { id: string; op: string; deadline: number }; done: (error: Error | null) => void }> = [];
  const channel: EngineChannelLike = { send: (message, callback) => { sent.push({ message: message as never, done: callback ?? (() => undefined) }); return !o.full; } };
  return { channel, sent };
}

describe('the service\'s client', () => {
  it('matches a reply to its request and checks the result; a wrong result or an error is a CollabIpcError', async () => {
    const { channel, sent } = fakeChannel();
    const client = new EngineClient(channel);
    const p = client.request('ping', { sentAt: 3 }, 1000);
    expect(sent[0]!.message).toMatchObject({ op: 'ping', id: 'r1' });
    sent[0]!.done(null);
    client.receive({ kind: 'reply', id: 'r1', ok: true, result: { sentAt: 3, engineAt: 4 } });
    await expect(p).resolves.toEqual({ sentAt: 3, engineAt: 4 });
    const bad = client.request('ping', { sentAt: 3 }, 1000);
    client.receive({ kind: 'reply', id: 'r2', ok: true, result: { sentAt: 'three' } });
    await expect(bad).rejects.toMatchObject({ code: 'FAILED' });
    const refused = client.request('status', {}, 1000);
    client.receive({ kind: 'reply', id: 'r3', ok: false, error: { code: 'NOT_READY', message: 'Not yet.' } });
    await expect(refused).rejects.toBeInstanceOf(CollabIpcError);
  });

  it('gives up at the deadline and drops a late reply; refuses more open requests than it allows', async () => {
    const { channel } = fakeChannel();
    const client = new EngineClient(channel, { maxPending: 2 });
    const slow = client.request('ping', { sentAt: 1 }, 60);
    const other = client.request('ping', { sentAt: 2 }, 5000);
    await expect(client.request('ping', { sentAt: 3 }, 5000)).rejects.toMatchObject({ code: 'BUSY' });
    await expect(slow).rejects.toMatchObject({ code: 'DEADLINE' });
    client.receive({ kind: 'reply', id: 'r1', ok: true, result: { sentAt: 1, engineAt: 1 } });
    expect(client.dropped).toBe(1);
    client.close();
    await expect(other).rejects.toMatchObject({ code: 'ENGINE_GONE' });
    await expect(client.request('ping', { sentAt: 4 }, 100)).rejects.toMatchObject({ code: 'ENGINE_GONE' });
    expect(client.open).toBe(0);
  });

  it('sends a stop past both limits, so a graceful stop is never refused as busy', async () => {
    const { channel, sent } = fakeChannel({ full: true });
    const client = new EngineClient(channel, { maxPending: 1 });
    const open = client.request('ping', { sentAt: 1 }, 5000);
    // one open (the most it allows) and the channel backed up: anything else is refused
    await expect(client.request('ping', { sentAt: 2 }, 5000)).rejects.toMatchObject({ code: 'BUSY' });
    const stop = client.request('stop', { reason: 'Closing.' }, 5000);
    expect(sent.map((s) => s.message.op)).toEqual(['ping', 'stop']);
    client.receive({ kind: 'reply', id: sent[1]!.message.id, ok: true, result: { stopping: true } });
    await expect(stop).resolves.toEqual({ stopping: true });
    client.close();
    await expect(open).rejects.toMatchObject({ code: 'ENGINE_GONE' });
  });

  it('takes nothing more while Node says the channel is backed up, until what it sent has gone out', async () => {
    const { channel, sent } = fakeChannel({ full: true });
    const client = new EngineClient(channel);
    const first = client.request('ping', { sentAt: 1 }, 5000);
    await expect(client.request('ping', { sentAt: 2 }, 5000)).rejects.toMatchObject({ code: 'BUSY' });
    sent[0]!.done(null);
    const { channel: open } = fakeChannel();
    (channel as { send: EngineChannelLike['send'] }).send = open.send;
    const again = client.request('ping', { sentAt: 3 }, 5000);
    client.receive({ kind: 'reply', id: 'r1', ok: true, result: { sentAt: 1, engineAt: 1 } });
    client.receive({ kind: 'reply', id: 'r2', ok: true, result: { sentAt: 3, engineAt: 3 } });
    await expect(first).resolves.toMatchObject({ sentAt: 1 });
    await expect(again).resolves.toMatchObject({ sentAt: 3 });
  });
});

describe('the engine process and its supervisor', () => {
  it('starts, says ready, answers hello with its versions and then requests; records it; stops when asked within its deadline', async () => {
    const before = started;
    const { sup, dataDir, calls, states } = supervisor();
    expect(sup.status()).toMatchObject({ state: 'off', restarts: 0, maxRestarts: 3, service: { protocol: COLLAB_IPC_PROTOCOL, build: 'source' } });
    sup.start();
    await until(() => sup.status().state === 'ready', 10_000, 'ready');
    const child = lastChild();
    const s = sup.status();
    // the services the engine registers (the store since package 1C); named by what is there, so the next one added
    // does not break this
    const store = expect.arrayContaining([expect.objectContaining({ name: 'store', state: 'started' })]);
    expect(s).toMatchObject({ state: 'ready', engine: { protocol: COLLAB_IPC_PROTOCOL, build: 'source', pid: child.pid, services: store } });
    expect(s.startedAt && s.readyAt && s.since).toBeTruthy();
    expect(await sup.request('ping', { sentAt: 7 })).toMatchObject({ sentAt: 7 });
    expect(await sup.request('status', {})).toMatchObject({ pid: child.pid, build: 'source', services: store });
    await until(() => !!sup.status().lastHeartbeatAt, 3000, 'a heartbeat');
    const record = JSON.parse(fs.readFileSync(path.join(dataDir, COLLAB_PROCESSES_FILE), 'utf8'));
    expect(record).toMatchObject({ version: 1, processes: [{ kind: 'collab-engine', pid: child.pid, executable: fs.realpathSync.native(process.execPath), service: process.pid }] });
    const t0 = Date.now();
    await sup.stop('Asked by the test.');
    expect(Date.now() - t0).toBeLessThan(3000);
    // it ended by itself, as asked: its job was never asked to end it
    expect(child.exitCode).toBe(COLLAB_ENGINE_EXIT.stopped);
    expect(calls.filter((c) => c.startsWith('end '))).toEqual([]);
    expect(calls.filter((c) => c.startsWith('detach '))).toHaveLength(1);
    expect(JSON.parse(fs.readFileSync(path.join(dataDir, COLLAB_PROCESSES_FILE), 'utf8')).processes).toEqual([]);
    expect(kinds(states)).toEqual(['starting', 'ready', 'stopped']);
    expect(sup.status()).toMatchObject({ state: 'stopped', reason: 'Asked by the test.' });
    await expect(sup.request('ping', { sentAt: 1 })).rejects.toMatchObject({ code: 'NOT_READY' });
    expect(exited(child)).toBe(true);
    expect(started - before).toBe(1);
  }, LIMIT);

  it('hands the engine the app\'s data folder: its store reports <data>/collab, and opens a project database there and nowhere else', async () => {
    // the heartbeat at the app's own interval (5 s, ended after 20 s of silence), not this file's 0.2 s: a store open is
    // synchronous disk work on the engine's thread (SQLite, its lock and its schema, each written through), and beside
    // other tests' disk work one took 757 ms and held the engine's beats 850 ms apart (2026-11-26), past the 0.8 s a
    // 0.2 s watch allows, which ended the engine under this test four times in check:fast on 2026-11-25. The watch's own
    // tests set their own intervals.
    const { sup, dataDir } = supervisor({ heartbeatMs: 5000 });
    sup.start();
    await until(() => sup.status().state === 'ready', 10_000, 'ready');
    const child = lastChild();
    const root = path.join(dataDir, 'collab');
    expect(await sup.request('store.status', {})).toMatchObject({ root, stores: [] });
    const id = `sp_${'0123456789abcdef'.repeat(2)}`;
    const opened = await sup.request('store.open', { projectId: id }, 10_000);
    const db = path.join(root, 'projects', id, 'project.sqlite');
    expect(opened).toMatchObject({ projectId: id, readOnly: false, eventCount: 0 });
    expect(path.resolve(opened.path)).toBe(path.resolve(db));
    expect(fs.existsSync(db)).toBe(true);
    expect(fs.existsSync(path.join(root, 'schema.json'))).toBe(true);
    expect((await sup.request('store.status', {})).stores.map((x) => x.projectId)).toEqual([id]);
    // nothing outside the test's own folder: not in the checkout's data folder
    expect(fs.existsSync(path.resolve('data', 'collab', 'projects', id))).toBe(false);
    // an id that could name a path is refused before it is sent
    await expect(sup.request('store.open', { projectId: '../escape' } as never)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await sup.stop();
    expect(child.exitCode).toBe(COLLAB_ENGINE_EXIT.stopped);
  }, LIMIT);

  it('a service of another build is refused by the engine, which exits; the supervisor keeps it stopped and does not restart it', async () => {
    const before = started;
    const { sup } = supervisor({ build: 'another-build' });
    sup.start();
    await until(() => sup.status().state === 'stopped', 10_000, 'stopped');
    const child = lastChild();
    await until(() => exited(child), 3000, 'the exit');
    expect(child.exitCode).toBe(COLLAB_ENGINE_EXIT.refused);
    const s = sup.status();
    expect(s.lastError?.code).toBe('VERSION_MISMATCH');
    expect(s.reason).toContain('another-build');
    expect(s.reason).toContain('source');
    expect(s.restarts).toBe(0);
    await sleep(300);
    expect(started - before).toBe(1);
  }, LIMIT);

  it('an engine that answers hello as another protocol is refused by the service\'s own check too', async () => {
    const before = started;
    const { sup } = supervisor({ entry: STANDIN, entryArgs: ['protocol'] });
    sup.start();
    await until(() => sup.status().state === 'stopped', 10_000, 'stopped');
    expect(sup.status().lastError?.code).toBe('VERSION_MISMATCH');
    expect(started - before).toBe(1);
  }, LIMIT);

  it('the engine exits by itself when the service side closes its channel', async () => {
    const l = engineLaunch();
    const child = counted(l.command, l.args, { cwd: l.cwd, env: l.env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true });
    child.stdout?.resume(); child.stderr?.resume();
    const ready = new Promise<void>((resolve) => child.on('message', (m: { event?: string }) => { if (m?.event === 'ready') resolve(); }));
    await ready;
    child.disconnect();
    await until(() => exited(child), 7000, 'the exit');
    expect(child.exitCode).toBe(COLLAB_ENGINE_EXIT.parentGone);
  }, LIMIT);

  it('the engine exits when the process that started it is killed, so it is never left running without an owner', async () => {
    const launch = engineLaunch();
    const parent = counted(launch.command, [PARENT, JSON.stringify(launch)], { env: launch.env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    parent.stderr?.resume();
    const engine = await new Promise<number>((resolve, reject) => {
      let out = '';
      parent.stdout!.on('data', (chunk: Buffer) => { out += chunk.toString('utf8'); const m = /\{"engine":(\d+)\}/.exec(out); if (m) resolve(Number(m[1])); });
      parent.once('exit', () => reject(new Error('the stand-in parent exited first')));
    });
    // the engine is the parent's child: counted against the cap here, and ended by this pid only if the test fails
    started += 1;
    grandchildren.push(engine);
    expect(alive(engine)).toBe(true);
    parent.kill();
    const dead = await gone(engine, 7000);
    // seen gone: the pid is no longer this test's, and the cleanup must never end whatever holds it next
    if (dead) grandchildren.splice(grandchildren.indexOf(engine), 1);
    expect(dead).toBe(true);
  }, LIMIT);

  it('an unexpected exit is restarted after its backoff, at most three times, and then it stays stopped with the reason', async () => {
    const before = started, from = spawnedAt.length;
    const backoff = [150, 300, 450];
    const { sup, states } = supervisor({ entry: STANDIN, entryArgs: ['crash-after-ready'], backoffMs: backoff });
    sup.start();
    await until(() => sup.status().state === 'stopped', 12_000, 'stopped');
    expect(started - before).toBe(4);
    const s = sup.status();
    expect(s).toMatchObject({ state: 'stopped', restarts: 3, maxRestarts: 3, lastError: { code: 'EXITED' } });
    expect(s.reason).toMatch(/failed 4 times in a row/);
    expect(s.lastError!.message).toContain('exit code 1');
    expect(kinds(states).filter((k) => k === 'restarting')).toHaveLength(3);
    expect(states.find((x) => x.state === 'restarting')?.nextStartAt).toBeTruthy();
    // each start waited at least its backoff after the one before it
    const times = spawnedAt.slice(from);
    for (let i = 1; i < times.length; i++) expect(times[i]! - times[i - 1]!).toBeGreaterThanOrEqual(backoff[i - 1]! - 20);
    await sleep(600);
    expect(started - before).toBe(4);
  }, LIMIT);

  // Write after close (2026-11-22): the engine's own fault handlers (server/collab/engine/fatal.ts), loaded by the
  // stand-in. Two processes, each ended through its handle by cleanUp; the uncaught exception is tried in process below.
  it('an unhandled rejection ends the engine with the fault code after one bounded line and one event; it is restarted within the limit', async () => {
    const before = started;
    const { sup, logs } = supervisor({ entry: STANDIN, entryArgs: ['fault-rejection'], backoffMs: [150], maxRestarts: 1 });
    const errors: Array<{ code: string; message: string }> = [];
    sup.on('collab-error', (e) => { errors.push(e); });
    sup.start();
    await until(() => sup.status().state === 'stopped', 12_000, 'stopped');
    expect(started - before).toBe(2);
    const runs = children.slice(-2);
    for (const c of runs) await until(() => exited(c), 5000, 'the exit');
    expect(runs.map((c) => c.exitCode)).toEqual([COLLAB_ENGINE_EXIT.fault, COLLAB_ENGINE_EXIT.fault]);
    const s = sup.status();
    expect(s).toMatchObject({ state: 'stopped', restarts: 1, maxRestarts: 1, lastError: { code: 'ENGINE_FAULT' } });
    expect(s.reason).toMatch(/failed 2 times in a row/);
    expect(errors.length).toBeGreaterThanOrEqual(1);
    expect(errors[0]).toMatchObject({ code: 'engine-fault' });
    expect(errors[0]!.message).toContain('unhandled-rejection, CollabStoreError, unknown-store)');
    // the error's message is in neither the event nor the line the supervisor kept (2D's second fix pass: never the message)
    const all = `${JSON.stringify(errors)}\n${logs.join('\n')}`;
    expect(all).not.toContain('K'.repeat(24));
    expect(all).not.toContain('The project store is closed');
    expect(logs.join('\n')).toContain('[collab-engine] fatal unhandled-rejection: CollabStoreError, unknown-store');
  }, LIMIT);

  it('an uncaught exception takes the same path, once; the exit waits for the event, or for its limit when the channel is gone', async () => {
    const run = async (send: (e: FaultEvent) => Promise<void>) => {
      const proc = new EventEmitter() as EventEmitter & { exitCode?: number };
      const lines: string[] = [], exits: number[] = [], sent: FaultEvent[] = [];
      const off = installFaultHandlers(proc, { send: (e) => { sent.push(e); return send(e); }, write: (l) => lines.push(l), exit: (c) => exits.push(c), code: COLLAB_ENGINE_EXIT.fault, waitMs: 200 });
      const t0 = Date.now();
      proc.emit('uncaughtException', Object.assign(new TypeError(`Cannot read the key ${'K'.repeat(43)}`), { code: 'ERR_TEST' }));
      proc.emit('unhandledRejection', new Error('a second fault while it ends'));
      await until(() => exits.length > 0, 2000, 'the exit');
      off();
      return { proc, lines, exits, sent, took: Date.now() - t0 };
    };
    const up = await run(async () => undefined);
    expect(up.proc.exitCode).toBe(COLLAB_ENGINE_EXIT.fault);
    expect(up.exits).toEqual([COLLAB_ENGINE_EXIT.fault]);
    // the class and the top frames' names only: a code outside the engine's fixed list (ERR_TEST) and the message are left out
    expect(up.lines).toHaveLength(1);
    expect(up.lines[0]).toMatch(/^\[collab-engine\] fatal uncaught-exception: TypeError( at [A-Za-z0-9_$.<>() -]+(, [A-Za-z0-9_$.<>() -]+)*)?$/);
    expect(up.lines[0]).not.toContain('Cannot read');
    expect(up.lines[0]).not.toContain('ERR_TEST');
    expect(up.sent).toHaveLength(1);
    expect(collabEventSchema.safeParse(up.sent[0]).success).toBe(true);
    expect(up.took).toBeLessThan(150);
    // the channel is gone: the send never settles, and the process still ends at the limit
    const gone = await run(() => new Promise<void>(() => undefined));
    expect(gone.exits).toEqual([COLLAB_ENGINE_EXIT.fault]);
    expect(gone.took).toBeGreaterThanOrEqual(180);
    expect(gone.proc.listenerCount('uncaughtException') + gone.proc.listenerCount('unhandledRejection')).toBe(0);
  });

  it('a stop past its deadline ends the engine by its job and then its handle', async () => {
    const { sup, calls } = supervisor({ entry: STANDIN, entryArgs: ['ignore-stop'], stopMs: 400 });
    sup.start();
    await until(() => sup.status().state === 'ready', 10_000, 'ready');
    const child = lastChild();
    const t0 = Date.now();
    await sup.stop();
    const took = Date.now() - t0;
    expect(took).toBeGreaterThanOrEqual(380);
    expect(took).toBeLessThan(4000);
    expect(exited(child)).toBe(true);
    expect(child.exitCode === COLLAB_ENGINE_EXIT.stopped).toBe(false);
    expect(calls.filter((c) => c.startsWith('end '))).toHaveLength(1);
  }, LIMIT);

  it('a graceful stop is not cut short by the heartbeat watch while the engine closes what it holds', async () => {
    // the stand-in goes quiet as soon as it is asked to stop and exits 800 ms later: past this watch's 200 ms limit
    const { sup, calls } = supervisor({ entry: STANDIN, entryArgs: ['slow-stop'], heartbeatMs: 100, missedBeats: 2, stopMs: 3000 });
    sup.start();
    await until(() => sup.status().state === 'ready', 10_000, 'ready');
    const child = lastChild();
    const t0 = Date.now();
    await sup.stop();
    expect(Date.now() - t0).toBeGreaterThanOrEqual(700);
    expect(child.exitCode).toBe(COLLAB_ENGINE_EXIT.stopped);
    expect(calls.filter((c) => c.startsWith('end '))).toEqual([]);
  }, LIMIT);

  it('a stop while the job is being attached lets that job go once attached and writes no record', async () => {
    const calls: string[] = [];
    let answer: () => void = () => undefined;
    const jobs: SupervisorJobs = {
      own: (_key, pid, executable) => new Promise((resolve) => { calls.push('own asked'); answer = () => { calls.push('own answered'); resolve({ pid, createdAt: String(133_000_000_000_000_000 + pid), executable }); }; }),
      endJob: async () => { calls.push('end'); return { result: 'refused' as const }; },
      detach: () => { calls.push('detach'); },
    };
    const { sup, dataDir } = supervisor({ jobs });
    sup.start();
    await until(() => calls.includes('own asked'), 8000, 'the job to be asked for');
    const child = lastChild();
    const stopping = sup.stop();
    await until(() => calls.includes('detach'), 8000, 'the run to be let go');
    // the job broker answers only now, after the stop let the run go
    answer();
    await stopping;
    expect(calls).toEqual(['own asked', 'detach', 'own answered', 'detach']);
    expect(fs.existsSync(path.join(dataDir, COLLAB_PROCESSES_FILE))).toBe(false);
    expect(exited(child)).toBe(true);
    expect(sup.status().state).toBe('stopped');
  }, LIMIT);

  // 2026-11-26: the watch judged an engine's silence from inside a service that had itself been held up. After a stall
  // of the service (a busy PC) or a jump of its clock (the PC asleep), the first tick ran before the heartbeats waiting
  // in the channel were read, and a healthy engine was ended as NO_HEARTBEAT. A late tick now judges nothing and starts
  // the silence afresh; an engine that really goes quiet is still ended (the test below).
  // These run at a 0.5 s beat (ended after 2 s of silence), not the file's 0.2 s: an engine starved for 0.8 s under load
  // is ended correctly at 0.2 s, which would fail them for load alone (the data-folder test measured beats 850 ms apart).
  it('the heartbeat watch does not end a healthy engine after the service itself was held up', async () => {
    const { sup, logs } = supervisor({ heartbeatMs: 500 });
    sup.start();
    await until(() => sup.status().state === 'ready', 10_000, 'ready');
    await until(() => !!sup.status().lastHeartbeatAt, 3000, 'a heartbeat');
    const pid = lastChild().pid;
    // this worker held up for 2.5 s, past the 2 s limit, while the engine goes on sending. Held up from the check phase
    // (as an I/O callback holds a service), so the next turn runs the watch's due tick before it reads the channel: held
    // up from a timer, Node would read the channel first, and the test would not reach the bug (review, 2026-11-26)
    await new Promise<void>((resolve) => setImmediate(() => { const end = Date.now() + 2500; while (Date.now() < end) { /* busy */ } resolve(); }));
    expect(await sup.request('ping', { sentAt: 1 })).toMatchObject({ sentAt: 1 });
    await sleep(1200);
    expect([sup.status().state, sup.status().restarts, sup.status().lastError, lastChild().pid, logs]).toEqual(['ready', 0, undefined, pid, []]);
  }, LIMIT);

  it('the heartbeat watch does not end a healthy engine after its clock jumped on, as after the PC slept', async () => {
    const shift = { ms: 0 };
    const { sup, logs } = supervisor({ heartbeatMs: 500, now: () => Date.now() + shift.ms });
    sup.start();
    await until(() => sup.status().state === 'ready', 10_000, 'ready');
    await until(() => !!sup.status().lastHeartbeatAt, 3000, 'a heartbeat');
    const pid = lastChild().pid;
    shift.ms += 60_000;
    await sleep(1500);
    expect(await sup.request('ping', { sentAt: 2 })).toMatchObject({ sentAt: 2 });
    expect([sup.status().state, sup.status().restarts, sup.status().lastError, lastChild().pid, logs]).toEqual(['ready', 0, undefined, pid, []]);
  }, LIMIT);

  it('a clock set back does not hide an engine that goes quiet: it is ended one limit later, not a clock change later', async () => {
    const shift = { ms: 0 };
    // the stand-in answers hello and never beats: a hung engine, with a 1 s limit
    const { sup } = supervisor({ entry: STANDIN, entryArgs: ['no-heartbeat'], heartbeatMs: 500, missedBeats: 2, maxRestarts: 0, now: () => Date.now() + shift.ms });
    sup.start();
    await until(() => sup.status().state === 'ready', 10_000, 'ready');
    // the clock a minute back while it is still ready (its last word, hello, now a minute "ahead")
    shift.ms -= 60_000;
    expect(sup.status().state).toBe('ready');
    const t0 = Date.now();
    await until(() => sup.status().state === 'stopped', 6000, 'stopped');
    expect(sup.status().lastError?.code).toBe('NO_HEARTBEAT');
    expect(Date.now() - t0).toBeLessThan(5000);
  }, LIMIT);

  it('a start held up past its ready and hello deadlines is not failed when the engine\'s words were already waiting', async () => {
    // no process: a stand-in child that says ready and answers hello only when told, so the words can be put in the
    // channel while this worker is held up past each deadline (from the check phase, so the due timer runs first)
    class QuietChild extends EventEmitter {
      readonly pid = 3_950_000 + Math.floor(Math.random() * 1000);
      readonly stdout = new PassThrough();
      readonly stderr = new PassThrough();
      connected = true;
      exitCode: number | null = null;
      readonly requests: Array<{ id: string; op: string }> = [];
      send(message: unknown, callback?: (error: Error | null) => void): boolean {
        callback?.(null);
        const m = message as { id: string; op: string };
        this.requests.push(m);
        if (m.op === 'stop') { this.reply(m.id, { stopping: true }); setTimeout(() => this.exit(COLLAB_ENGINE_EXIT.stopped), 5); }
        return true;
      }
      reply(id: string, result: unknown): void { if (this.connected) this.emit('message', { kind: 'reply', id, ok: true, result }); }
      say(event: Record<string, unknown>): void { if (this.connected) this.emit('message', { kind: 'event', ...event }); }
      kill(): boolean { this.exit(null); return true; }
      exit(code: number | null): void { if (!this.connected) return; this.connected = false; this.exitCode = code; queueMicrotask(() => this.emit('exit', code, null)); }
    }
    const fakes: QuietChild[] = [];
    const { sup, logs } = supervisor({ spawn: () => { const c = new QuietChild(); fakes.push(c); return c as unknown as ChildProcess; }, requireJob: false, readyMs: 1000, helloMs: 1000, heartbeatMs: 5000 });
    const heldUp = (then: () => void) => new Promise<void>((resolve) => setImmediate(() => { const end = Date.now() + 1200; while (Date.now() < end) { /* busy */ } setImmediate(then); resolve(); }));
    sup.start();
    await until(() => fakes.length === 1, 3000, 'the start');
    const child = fakes[0]!;
    // past the 1 s ready deadline, with `ready` sent meanwhile (1 s, not less: a worker paused before it holds itself up
    // must not let the timer decide first; pauses of 757 to 850 ms were measured under load)
    await heldUp(() => child.say({ event: 'ready', protocol: COLLAB_IPC_PROTOCOL, build: 'source', pid: child.pid, at: Date.now() }));
    await until(() => child.requests.some((r) => r.op === 'hello'), 3000, 'the hello');
    const hello = child.requests.find((r) => r.op === 'hello')!;
    // past the 1 s hello deadline, with the answer sent meanwhile
    await heldUp(() => child.reply(hello.id, { protocol: COLLAB_IPC_PROTOCOL, build: 'source', pid: child.pid, node: process.version, startedAt: Date.now(), services: [] }));
    await until(() => sup.status().state !== 'starting', 3000, 'the start to finish');
    expect([sup.status().state, sup.status().restarts, sup.status().lastError, fakes.length, logs]).toEqual(['ready', 0, undefined, 1, []]);
  }, LIMIT);

  it('an engine that stops sending heartbeats is ended as a failure', async () => {
    const { sup } = supervisor({ entry: STANDIN, entryArgs: ['no-heartbeat'], heartbeatMs: 100, missedBeats: 3, maxRestarts: 0 });
    sup.start();
    await until(() => sup.status().state === 'stopped', 10_000, 'stopped');
    expect(sup.status()).toMatchObject({ lastError: { code: 'NO_HEARTBEAT' } });
    expect(sup.status().reason).toMatch(/failed 1 time in a row/);
    expect(exited(lastChild())).toBe(true);
  }, LIMIT);

  it('an engine that never says ready is ended after its time, and one that cannot be owned by a job is ended at once', async () => {
    const quiet = supervisor({ entry: STANDIN, entryArgs: ['no-ready'], readyMs: 300, maxRestarts: 0 });
    quiet.sup.start();
    await until(() => quiet.sup.status().state === 'stopped', 8000, 'stopped');
    expect(quiet.sup.status().lastError?.code).toBe('READY_TIMEOUT');
    expect(exited(lastChild())).toBe(true);
    const { jobs } = standInJobs({ own: false });
    const unowned = supervisor({ jobs, maxRestarts: 0 });
    unowned.sup.start();
    await until(() => unowned.sup.status().state === 'stopped', 8000, 'stopped');
    expect(unowned.sup.status().lastError?.code).toBe('NOT_OWNED');
    await until(() => exited(lastChild()), 5000, 'the exit');
    expect(fs.existsSync(path.join(unowned.dataDir, COLLAB_PROCESSES_FILE))).toBe(false);
  }, LIMIT);
});

describe('the crash record', () => {
  it('the next start ends only a process whose exact identity still matches; a reused pid, another kind and a bad entry are not ended', async () => {
    const dataDir = tmpDir('aos-collab-record-');
    const exe = 'C:\\Program Files\\Lattice Aspect\\node.exe';
    const entry = (pid: number, createdAt: string, kind = 'collab-engine') => ({ kind, pid, createdAt, executable: exe, startedAt: '2026-11-22T00:00:00.000Z', service: 1 });
    const file = path.join(dataDir, COLLAB_PROCESSES_FILE);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const other = { ...entry(4444, '400'), kind: 'collab-future-kind' };
    fs.writeFileSync(file, JSON.stringify({ version: 1, processes: [entry(1111, '100'), entry(2222, '200'), other, entry(5555, 'not-a-time'), entry(3333, '300')] }));
    // what is running now: 1111 is the same process, 2222's pid now belongs to another process, 3333 cannot be looked at
    const running = new Map<number, OwnedProcessIdentity>([[1111, { pid: 1111, createdAt: '100', executable: exe }], [2222, { pid: 2222, createdAt: '999', executable: exe }], [3333, { pid: 3333, createdAt: '300', executable: exe }], [4444, { pid: 4444, createdAt: '400', executable: exe }]]);
    const asked: string[] = [];
    // as windows-process.ts decides it: ended only when pid, creation time and executable all match
    const inspect: SupervisorInspect = async (pid, expected, end) => {
      asked.push(`${pid}:${expected.createdAt}:${end}`);
      if (pid === 3333) return { state: 'inaccessible' };
      const now = running.get(pid);
      if (!now) return { state: 'gone' };
      if (now.createdAt !== expected.createdAt || now.executable.toLowerCase() !== expected.executable.toLowerCase()) return { state: 'reused', identity: now };
      if (end) { running.delete(pid); return { state: 'gone', identity: now }; }
      return { state: 'same', identity: now };
    };
    const sup = new CollabEngineSupervisor({ dataDir, build: 'source', inspect, jobs: standInJobs().jobs, spawn: counted, log: () => undefined });
    expect(await sup.recover()).toEqual({ ended: 1, dropped: 2, kept: 1 });
    expect(asked).toEqual(['1111:100:true', '2222:200:true', '3333:300:true']);
    expect([...running.keys()].sort()).toEqual([2222, 3333, 4444]);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).processes).toEqual([other, entry(3333, '300')]);
    // once per supervisor
    expect(await sup.recover()).toEqual({ ended: 1, dropped: 2, kept: 1 });
    expect(asked).toHaveLength(3);
  });
});

describe('the data schema marker', () => {
  it('a build names collab at the version the store will write, and a rollback reads the marker: an older build may leave it alone', () => {
    const declared = JSON.parse(fs.readFileSync(path.resolve('shared', 'data-schemas.json'), 'utf8')).stores;
    expect(declared.collab).toBe(COLLAB_SCHEMA_VERSION);
    expect(identity.dataSchemasOf(path.resolve('.')).collab).toEqual({ reads: COLLAB_SCHEMA_VERSION });
    // the marker as package 1C's store will write it, in a data folder of the test's own
    const data = tmpDir('aos-collab-schema-');
    fs.mkdirSync(path.join(data, COLLAB_STORE), { recursive: true });
    fs.writeFileSync(path.join(data, COLLAB_STORE, 'schema.json'), JSON.stringify(collabSchemaMarker(new Date('2026-11-22T00:00:00Z'))));
    const states = identity.readSchemaStates(data);
    expect(states).toEqual([{ store: 'collab', version: COLLAB_SCHEMA_VERSION, minReader: COLLAB_MIN_READER, ignoredByOlder: true }]);
    expect(identity.rollbackCompat(states, { dataSchemas: identity.dataSchemasOf(path.resolve('.')) }).ok).toBe(true);
    // a build from before Shared projects names no collab store, and may leave the folder alone
    expect(identity.rollbackCompat(states, { dataSchemas: { issues: { reads: 1 } } }).ok).toBe(true);
    expect(identity.rollbackCompat(states, undefined).ok).toBe(true);
    // a store from a newer build that needs a newer reader: this build refuses to be rolled back to, and opens it read-only
    expect(identity.rollbackCompat([{ ...states[0], version: 2, minReader: 2 }], { dataSchemas: identity.dataSchemasOf(path.resolve('.')) }).ok).toBe(false);
    expect([collabSchemaTooNew({ minReader: 2 }), collabSchemaTooNew(collabSchemaMarker()), collabSchemaTooNew(undefined)]).toEqual([true, false, false]);
  });
});

describe('the collaboration module', () => {
  it('off: no service is made, nothing of it is on disk, and its route says the module is off', async () => {
    const { app, ctx } = testApp({ modulesOff: ['collaboration'] });
    expect(ctx.collab).toBeUndefined();
    // what the real service's start would do: nothing, for a module that is off
    new ModuleRegistry({ collaboration: false }, [collaborationModule]).start(ctx, { real: true });
    collaborationModule.start!(ctx, { real: true });
    expect(ctx.collab).toBeUndefined();
    expect(await call(app, 'GET', '/api/collab/status')).toEqual({ status: 404, json: { error: moduleOffText('collaboration'), code: 'MODULE_OFF', module: 'collaboration' } });
    expect(fs.existsSync(path.join(ctx.config.dataDir, 'collab'))).toBe(false);
  });

  it('on, in a service that is not the real one: made, never started, and its status says off', async () => {
    const { app, ctx } = testApp();
    expect(ctx.collab).toBeInstanceOf(CollabService);
    const r = await call(app, 'GET', '/api/collab/status');
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ state: 'off', restarts: 0, maxRestarts: 3, service: { protocol: COLLAB_IPC_PROTOCOL, build: 'source' } });
    expect(r.json.engine).toBeUndefined();
    expect(fs.existsSync(path.join(ctx.config.dataDir, 'collab'))).toBe(false);
    // the module's start in a service that is not the real one starts nothing: a service whose spawn is this file's
    // counted one shows it, through the module's own start and through the registry's
    const before = started;
    ctx.collab = new CollabService({ dataDir: ctx.config.dataDir, supervisor: { jobs: standInJobs().jobs, spawn: counted, requireJob: true, log: () => undefined } });
    collaborationModule.start!(ctx, { real: false });
    new ModuleRegistry(undefined, [collaborationModule]).start(ctx, { real: false });
    await sleep(200);
    expect(started).toBe(before);
    expect(ctx.collab.status().state).toBe('off');
  });

  it('on, in the real service: the module\'s start starts the engine, its route reports it ready, and the service\'s stop ends it', async () => {
    const { app, ctx } = testApp();
    const { jobs } = standInJobs();
    ctx.collab = new CollabService({ dataDir: ctx.config.dataDir, supervisor: { jobs, spawn: counted, requireJob: true, inspect: async () => ({ state: 'gone' }), heartbeatMs: 200, log: () => undefined } });
    collaborationModule.start!(ctx, { real: true });
    await until(() => ctx.collab!.status().state === 'ready', 10_000, 'ready');
    const r = await call(app, 'GET', '/api/collab/status');
    expect(r.json).toMatchObject({ state: 'ready', engine: { build: 'source', pid: lastChild().pid }, service: { build: 'source' } });
    await ctx.collab.stop();
    expect(ctx.collab.status().state).toBe('stopped');
    expect(exited(lastChild())).toBe(true);
  }, LIMIT);
});
