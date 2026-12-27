import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { COLLAB_IPC_PROTOCOL, type CollabBody, type CollabOp, type CollabResult } from '../../../../shared/collab/ipc.js';
import type { SharedProjectId } from '../../../../shared/collab/ids.js';
import type { HostingStatus } from '../../../../shared/collab/hosting.js';
import { EngineClient } from '../../engine-client.js';
import { bindingService } from '../../engine/binding-service.js';
import { EngineHost, type EngineChannel } from '../../engine/host.js';
import { documentsService } from '../../documents/entry.js';
import { roomService } from '../../room/engine.js';
import { workService } from '../../work/engine.js';
import { lifecycleService } from '../../lifecycle/engine.js';
import { LOCAL_CALLER } from '../../store/blobs.js';
import { Caps, freePort, makeDevice, makePerson, quietNearby, testRoot, waitFor, withTimeout, type Device } from '../../binding/__tests__/harness.js';
import type { HostingNode } from '../node.js';

/**
 * Package 7C on real engines: a move carries the documents and files, not only the log. Three in-process engines with
 * the real binding, documents, room, work and lifecycle services (libp2p on 127.0.0.1 only, quiet nearby discovery): the
 * collaborator's edits accepted just before the barrier and the ones it composes during it all end up on the new host
 * exactly once, with the old host stopped at the transfer step and started again; a file the destination never fetched
 * is in its store after the move, verified. The move is started through 7B's "stop hosting" with a destination. Caps:
 * at most four libp2p nodes (three engines and the old host's restart), every engine stopped in afterEach with its own
 * limit, every wait bounded.
 */

const caps = new Caps(4);
const live = new Set<Eng>();
afterEach(async () => { await Promise.allSettled([...live].map((e) => e.stop())); }, 30_000);

class Eng {
  private constructor(readonly name: string, readonly host: EngineHost, readonly client: EngineClient, private readonly binding: ReturnType<typeof bindingService>) {}
  static async start(name: string, root: string): Promise<Eng> {
    const toHost = new Set<(raw: unknown) => void>();
    const client = new EngineClient({ send: (m, cb) => { const copy = JSON.parse(JSON.stringify(m)) as unknown; setImmediate(() => { for (const fn of toHost) fn(copy); cb?.(null); }); return true; } }, { onEvent: () => {} });
    const channel: EngineChannel = { send: async (m) => { const copy = JSON.parse(JSON.stringify(m)) as unknown; setImmediate(() => client.receive(copy)); }, onMessage: (fn) => { toHost.add(fn); }, onDisconnect: () => {}, disconnect: () => {} };
    const quiet = () => undefined;
    const binding = bindingService({ root, tickMs: 100, nearby: quietNearby, eventFlushMs: 20, sessionLimits: { dialBackoffMs: 200, dialBackoffMaxMs: 1_500, stallMs: 2_000 }, reconnect: { baseMs: 100, maxMs: 1_000, maxAttempts: 30 }, muxLimits: { openDeadlineMs: 5_000 }, log: quiet });
    const docs = documentsService({ limits: { tickMs: 40, listRefreshMs: 400, periodicSyncMs: 600, resendAfterMs: 400, idleUnloadMs: 60_000, requestTimeoutMs: 5_000 }, log: quiet }, () => import('../../documents/service.js'));
    const room = roomService({ tickMs: 50, eventFlushMs: 20, log: quiet });
    const work = workService({ tickMs: 50, eventFlushMs: 20, scheduleMs: 150, retryMs: 200, chunkBytes: 64 * 1024, log: quiet });
    const life = lifecycleService({});
    const host = new EngineHost({ channel, build: 'test', services: [() => binding, () => docs, () => room, () => life, () => work], exit: () => {}, shutdownMs: 4_000 });
    host.boot();
    const e = new Eng(name, host, client, binding);
    live.add(e);
    await client.request('hello', { protocol: COLLAB_IPC_PROTOCOL, build: 'test', heartbeatMs: 60_000 }, 10_000);
    return e;
  }
  get runtimes() { return (this.binding.engine as { runtimes: Map<string, { host: unknown; replica: { state: string; hostPeer: string } | null; hosting: HostingNode | null; store: { blobs: { status(h: string, o: unknown): Promise<string> } } }> }).runtimes; }
  async provide(d: Device): Promise<void> { caps.node(`${this.name}'s node`); await this.ok('identity.provide', d.provide); }
  request<O extends CollabOp>(op: O, body: CollabBody<O>, ms = 30_000): Promise<CollabResult<O>> { return this.client.request(op, body, ms); }
  async ok<O extends CollabOp>(op: O, body: CollabBody<O>, ms?: number): Promise<Extract<CollabResult<O>, { ok: true }>> {
    const r = await this.request(op, body, ms) as { ok?: boolean; code?: string; message?: string };
    if (r.ok !== true) throw new Error(`${this.name} ${op} refused: ${r.code} ${r.message}`);
    return r as Extract<CollabResult<O>, { ok: true }>;
  }
  async text(pid: SharedProjectId, docId: string): Promise<string> { return (await this.ok('doc.text', { projectId: pid, docId })).text ?? ''; }
  async stop(): Promise<void> { if (!live.delete(this)) return; await withTimeout(this.host.shutdown('test over', 0), 10_000, `stopping ${this.name}`).catch(() => undefined); }
}

const lan = (port: number): CollabBody<'net.configure'> => ({ lan: { listen: [`/ip4/127.0.0.1/tcp/${port}`], allowWildcard: false }, relays: [], relayOnly: false, rendezvous: null, grant: null });
const count = (text: string, mark: string) => text.split(mark).length - 1;

describe('documents and files cross a move', () => {
  it('carries accepted edits and the ones made during the barrier exactly once, with the old host stopped at the transfer step, and a file the destination lacked', { timeout: 150_000 }, async () => {
    const owner = makePerson('Owner'), guest = makePerson('Guest');
    const devA = await makeDevice(owner), devB = await makeDevice(owner), devC = await makeDevice(guest);
    const [pa, pb, pc] = [await freePort(), await freePort(), await freePort()];
    const rootA = testRoot('7c-a'), rootB = testRoot('7c-b'), rootC = testRoot('7c-c');
    let a = await Eng.start('A', rootA);
    const b = await Eng.start('B', rootB), c = await Eng.start('C', rootC);
    await a.ok('net.configure', lan(pa)); await b.ok('net.configure', lan(pb)); await c.ok('net.configure', lan(pc));
    await a.provide(devA); await b.provide(devB); await c.provide(devC);
    const pid = (await a.ok('project.create', { name: 'Moving with files' })).projectId as SharedProjectId;
    await b.ok('project.join', { projectId: pid, host: { peerId: devA.device.deviceId, addrs: [`/ip4/127.0.0.1/tcp/${pa}/p2p/${devA.device.deviceId}`] } });
    await waitFor(() => b.runtimes.get(pid)?.replica?.state === 'connected', 20_000, 'laptop connected');
    const inv = await a.ok('project.invite', { projectId: pid, role: 'contributor', internet: false });
    await c.ok('project.join', { text: inv.text });
    await waitFor(() => c.runtimes.get(pid)?.replica?.state === 'connected', 20_000, 'collaborator connected');

    // a document, and three edits by the collaborator accepted by the old host before anything moves
    const doc = await a.ok('doc.create', { projectId: pid, path: 'notes/plan.md', text: 'start\n' });
    const append = async (e: Eng, mark: string) => {
      for (let i = 0; i < 40; i++) {
        const t = await e.ok('doc.text', { projectId: pid, docId: doc.docId }).catch(() => null);
        if (t && t.text !== null) {
          const r = await e.request('doc.edit', { projectId: pid, docId: doc.docId, edits: [{ from: t.text.length, to: t.text.length, insert: mark }], expectHash: t.hash }) as { ok: boolean; code?: string };
          if (r.ok) return;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw new Error(`${e.name} could not edit`);
    };
    for (const m of ['[c1]\n', '[c2]\n', '[c3]\n']) await append(c, m);
    for (let until = Date.now() + 20_000; ;) {
      const t = await a.text(pid, doc.docId);
      if (['[c1]', '[c2]', '[c3]'].every((m) => count(t, m) === 1)) break;
      if (Date.now() > until) throw new Error(`the old host did not take the edits: ${t}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    // a file on the old host the laptop never fetches (generated: fetched on demand only)
    const bytes = Buffer.from(Array.from({ length: 700 * 1024 }, (_, i) => (i * 7919) % 251));
    const file = path.join(rootA, '..', 'build.bin');
    fs.writeFileSync(file, bytes);
    const hash = createHash('sha256').update(bytes).digest('hex');
    const art = await a.ok('artifact.create', { projectId: pid, file, scopeId: 'project', path: 'build/out.bin', kind: 'generated', note: '', requestKey: 'art-create-7c-0001' });
    expect(art.durability).toBe('accepted');
    expect(await b.runtimes.get(pid)!.store.blobs.status(hash, { local: LOCAL_CALLER })).not.toBe('available');

    // the laptop offers itself; the owner moves hosting there through "stop hosting" with a destination
    expect(await b.ok('hosting.ready', { projectId: pid })).toMatchObject({ done: true });
    await waitFor(() => !!a.runtimes.get(pid)?.hosting?.status().candidates?.some((x) => x.deviceId === devB.device.deviceId && x.ready), 20_000, 'the laptop listed as ready');
    const stopped = await a.ok('lifecycle.hosting.stop', { projectId: pid, mode: 'move', to: devB.device.deviceId }, 30_000);
    expect(stopped).toMatchObject({ mode: 'move', durability: 'accepted' });

    // during the barrier the collaborator keeps writing: its edits stay pending on its device
    const during = c.request('doc.edit', { projectId: pid, docId: doc.docId, edits: [{ from: 0, to: 0, insert: '[d1]\n' }] });
    expect(((await during) as { ok: boolean }).ok).toBe(true);
    const stepOf = (e: Eng) => (e.runtimes.get(pid)?.hosting?.status() as HostingStatus | undefined)?.move?.step;
    // the old host stopped while it copies the project, and started again from its data folder
    await waitFor(() => stepOf(a) === 'transferring', 20_000, 'the transfer started');
    await a.stop();
    await c.ok('doc.edit', { projectId: pid, docId: doc.docId, edits: [{ from: 0, to: 0, insert: '[d2]\n' }] });
    a = await Eng.start('A again', rootA);
    await a.ok('net.configure', lan(pa));
    await a.provide(devA);

    await waitFor(() => !!b.runtimes.get(pid)?.host && a.runtimes.get(pid)?.hosting?.role === 'retired', 60_000, 'B hosts and A is retired');
    await waitFor(() => c.runtimes.get(pid)?.replica?.hostPeer === devB.device.deviceId && c.runtimes.get(pid)?.replica?.state === 'connected', 30_000, 'the collaborator follows B');
    for (let until = Date.now() + 40_000; ;) {
      const st = await c.request('doc.state', { projectId: pid, docId: doc.docId }) as { ok: boolean; pending?: number };
      const t = await b.text(pid, doc.docId).catch(() => '');
      if (st.ok && st.pending === 0 && count(t, '[d1]') === 1 && count(t, '[d2]') === 1) break;
      if (Date.now() > until) throw new Error(`the edits did not all reach the new host: ${JSON.stringify(st)} ${t}`);
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    const onB = await b.text(pid, doc.docId);
    for (const m of ['start', '[c1]', '[c2]', '[c3]', '[d1]', '[d2]']) expect([m, count(onB, m)]).toEqual([m, 1]);
    for (let until = Date.now() + 15_000; (await c.text(pid, doc.docId)) !== onB;) {
      if (Date.now() > until) throw new Error('the collaborator did not converge with the new host');
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    // the file the laptop never fetched is in its store now, verified, and the work service shows it held
    expect(await b.runtimes.get(pid)!.store.blobs.status(hash, { local: LOCAL_CALLER, deep: true } as never)).toBe('available');
    const local = await b.ok('artifact.local', { projectId: pid, artifactId: art.artifactId, versionId: art.versionId, deep: true });
    expect(local).toMatchObject({ ok: true });

    // the new host's own status says what it holds
    const s = (await b.ok('hosting.status', { projectId: pid })).status as unknown as HostingStatus;
    expect(s).toMatchObject({ role: 'host', authority: { epoch: 2, hostDeviceId: devB.device.deviceId } });
  });
});
