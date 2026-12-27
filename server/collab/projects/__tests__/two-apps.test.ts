import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { call, ownerAct, testApp } from '../../../__tests__/helpers.js';
import { StandInProtector } from '../../../__tests__/fixtures/stand-in-protector.js';
import { collaborationModule } from '../../module.js';
import { CollabService } from '../../service.js';
import { CHEAP, STAND_IN_INTERFACES, rk, snapshot, until } from './standin.js';

/**
 * End to end (package 2E): two real service contexts in one test process, each with its own temporary data folder and
 * its own real engine (server/collab/engine/main.ts, started from source by package 1B's supervisor), both on 127.0.0.1.
 * Both start with nothing set up and write nothing (A01, with real engines). App A sets up an identity through the
 * identity routes, saves its connection settings and shares a local project, and
 * nothing listens on its address until it makes an invitation; app B sets up an identity, previews the invitation (the
 * same comparison code) and joins from the text; both list the project with two members and connected; A is told the
 * invitation was used; B leaves and A shows B's device disconnected; both stop cleanly and no process is left.
 *
 * Caps: at most 3 engine processes in this file (it starts 2), each started through `counted`, ended through its handle
 * and then by its pid in afterEach even when the test failed, and checked gone; the test has its time limit and every
 * wait its own; this PC's addresses are a stand-in naming only 127.0.0.1, so nothing listens beyond this PC; nearby
 * discovery is never turned on, so nothing is multicast; DPAPI is a stand-in.
 */

const MAX_PROCESSES = 3;
let started = 0;
const children: ChildProcess[] = [];
const services: CollabService[] = [];
const exited = (c: ChildProcess) => c.exitCode !== null || c.signalCode !== null;
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; } };

function counted(command: string, args: readonly string[], options: SpawnOptions): ChildProcess {
  if (started >= MAX_PROCESSES) throw new Error(`test cap: at most ${MAX_PROCESSES} engine processes in this file`);
  started += 1;
  const child = spawn(command, [...args], options);
  children.push(child);
  return child;
}

afterEach(async () => {
  for (const s of services.splice(0)) await s.stop().catch(() => undefined);
  for (const c of children) if (!exited(c)) { try { c.kill(); } catch { /* gone */ } }
  for (const c of children) {
    await until(() => exited(c), 6_000, `process ${c.pid} to exit`).catch(() => undefined);
    if (c.pid && alive(c.pid)) { try { process.kill(c.pid); } catch { /* gone */ } }
  }
  for (const c of children.splice(0)) expect([c.pid, c.pid ? alive(c.pid) : false]).toEqual([c.pid, false]);
}, 40_000);
afterAll(() => { expect(started).toBeLessThanOrEqual(MAX_PROCESSES); });

const LOOPBACK_ONLY = STAND_IN_INTERFACES.filter((i) => i.address === '127.0.0.1');

/** One app with the module on and a real engine, started as the real service starts it. */
async function app(name: string) {
  const h = testApp();
  const logs: string[] = [];
  const service = new CollabService({
    dataDir: h.config.dataDir,
    identity: { protector: new StandInProtector(`user-${name}`), backupCost: CHEAP, log: (l) => logs.push(l) },
    supervisor: { spawn: counted, requireJob: false, readyMs: 20_000, helloMs: 20_000, heartbeatMs: 1000, stopMs: 4000, killMs: 3000, log: (l) => logs.push(l) },
    interfaces: () => LOOPBACK_ONLY.map((i) => ({ ...i })),
    changeWindowMs: 20,
  });
  services.push(service);
  h.ctx.collab = service;
  // A01 with a real engine: what is in the data folder before the module's start, to compare once the engine answers
  const before = snapshot(h.config.dataDir);
  collaborationModule.start!(h.ctx, { real: true });
  const act = (method: string, url: string, body?: unknown) => call(h.app, method, url, body, ownerAct(h.ctx));
  const get = (url: string) => call(h.app, 'GET', url);
  return { ...h, service, logs, act, get, before };
}

/** Whether anything takes a TCP connection on 127.0.0.1 at this port (the socket is closed at once). */
function connects(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const done = (ok: boolean) => { socket.destroy(); resolve(ok); };
    socket.setTimeout(2000, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

/** A port nothing on 127.0.0.1 uses just now. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { const port = (server.address() as net.AddressInfo).port; server.close(() => resolve(port)); });
  });
}

describe('two apps share and join a project for real', () => {
  it('A shares and invites, B previews and joins, both see two members connected, A is told, B leaves and A sees it, both stop cleanly', { timeout: 150_000 }, async () => {
    const a = await app('a'), b = await app('b');
    await until(() => a.service.status().state === 'ready' && b.service.status().state === 'ready', 25_000, 'both engines ready');
    // started with nothing set up, and read as the page reads on opening: nothing written, nothing under collab/
    for (const x of [a, b]) {
      expect((await x.get('/api/collab/projects')).json).toMatchObject({ engine: { state: 'ready' }, identity: 'none', projects: [] });
      expect((await x.get('/api/collab/connection')).json).toMatchObject({ saved: false, grant: 'not set' });
      expect(snapshot(x.config.dataDir)).toEqual(x.before);
      expect(fs.existsSync(path.join(x.config.dataDir, 'collab'))).toBe(false);
    }
    expect((await a.act('POST', '/api/collab/identity/create', { displayName: 'Ada' })).status).toBe(200);
    expect((await b.act('POST', '/api/collab/identity/create', { displayName: 'Ben' })).status).toBe(200);

    // A's settings name a fixed port on 127.0.0.1: with an identity ready and the settings saved, but nothing shared, nothing listens there
    const port = await freePort();
    expect((await a.act('POST', '/api/collab/connection', { lan: { enabled: true, addresses: ['127.0.0.1'], port }, nearby: false, relayOnly: false, relays: [], rendezvous: null })).status).toBe(200);
    expect(await connects(port)).toBe(false);

    // sharing alone opens nothing either
    const folder = fs.mkdtempSync(path.join(a.root, 'garden-'));
    const made = await a.act('POST', '/api/projects', { name: 'Garden plans', rootPath: folder });
    expect(made.status).toBe(201);
    const local = made.json;
    const shared = await a.act('POST', '/api/collab/projects', { localProjectId: local.id, requestKey: rk() });
    expect(shared.status).toBe(200);
    const projectId: string = shared.json.projectId;
    expect(shared.json.listening).toBe(false);
    expect(await connects(port)).toBe(false);

    // the invitation makes A reachable at exactly that address and port
    const invited = await a.act('POST', `/api/collab/projects/${projectId}/invitations`, { role: 'contributor', route: { kind: 'lan', addresses: ['127.0.0.1'] }, requestKey: rk() });
    expect(invited.status).toBe(200);
    const { text, code } = invited.json;
    expect(invited.json.reachableAt).toEqual([expect.stringContaining(`/ip4/127.0.0.1/tcp/${port}/p2p/`)]);
    expect(await connects(port)).toBe(true);

    // B reads the invitation: the same code to compare, and nothing joined yet
    const preview = await b.act('POST', '/api/collab/join/preview', { text });
    expect(preview.json).toMatchObject({ projectId, name: 'Garden plans', role: 'contributor', code });
    const target = path.join(b.root, 'garden-joined');
    const joined = await b.act('POST', '/api/collab/join', { text, destination: { kind: 'new', name: 'Garden plans', folder: target }, requestKey: rk() });
    expect(joined.status).toBe(200);
    expect(joined.json.projectId).toBe(projectId);

    // both list the project with two members, connected
    await until(async () => { const p = (await b.get(`/api/collab/projects/${projectId}`)).json; return p.state === 'connected' && p.members === 2; }, 45_000, 'B connected with two members');
    await until(async () => { const p = (await a.get(`/api/collab/projects/${projectId}`)).json; return p.members === 2 && p.connectedDevices === 1; }, 30_000, 'A sees B connected');
    const listA = (await a.get('/api/collab/projects')).json, listB = (await b.get('/api/collab/projects')).json;
    expect(listA.projects).toEqual([expect.objectContaining({ projectId, role: 'host', members: 2, connectedDevices: 1, connection: 'direct', localProjectId: local.id })]);
    expect(listB.projects).toEqual([expect.objectContaining({ projectId, role: 'replica', state: 'connected', stateLabel: 'Connected', members: 2, connectedDevices: 1, memberRole: 'contributor', localProjectId: joined.json.localProjectId })]);
    expect(listA.live.sessions).toBe(1);

    // A is told: someone joined
    await until(() => a.ctx.notifications!.pending().items.some((n) => n.title === 'Someone joined “Garden plans”'), 10_000, 'the join notification');

    // B leaves: A shows B's device disconnected
    const bDevice = (await b.get('/api/collab/identity')).json.deviceId as string;
    expect((await b.act('POST', `/api/collab/projects/${projectId}/leave`, {})).json).toMatchObject({ left: true });
    await until(async () => {
      const p = (await a.get(`/api/collab/projects/${projectId}`)).json;
      return p.connectedDevices === 0 && p.devices.some((d: { deviceId: string; connection: string }) => d.deviceId === bDevice && d.connection === 'disconnected');
    }, 30_000, 'A shows B disconnected');

    // the invitation's text was answered once: no later read on either side holds it
    for (const r of [await a.get(`/api/collab/projects/${projectId}`), await a.get(`/api/collab/projects/${projectId}/invitations`), await a.get('/api/collab/diagnostics'), await b.get(`/api/collab/projects/${projectId}`), await b.get('/api/collab/diagnostics')]) {
      expect(JSON.stringify(r.json)).not.toContain(text);
      expect(JSON.stringify(r.json)).not.toContain(code);
    }

    for (const line of [...a.logs, ...b.logs]) { expect(line).not.toContain(text); expect(line).not.toContain(code); }

    // both stop cleanly: the engines exit by themselves with code 0 and nothing is left
    await a.service.stop();
    await b.service.stop();
    expect([a.service.status().state, b.service.status().state]).toEqual(['stopped', 'stopped']);
    for (const c of children) {
      await until(() => exited(c), 6_000, `engine ${c.pid} to exit`);
      expect(c.exitCode).toBe(0);
      expect(alive(c.pid!)).toBe(false);
    }
    expect(started).toBe(2);
    expect(await connects(port)).toBe(false);
  });
});
