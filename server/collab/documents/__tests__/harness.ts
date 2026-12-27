import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { COLLAB_IPC_PROTOCOL, type CollabBody, type CollabEvent, type CollabOp, type CollabResult } from '../../../../shared/collab/ipc.js';
import type { SharedProjectId } from '../../../../shared/collab/ids.js';
import { EngineClient } from '../../engine-client.js';
import { bindingService, type BindingServiceOptions } from '../../engine/binding-service.js';
import { EngineHost, type EngineChannel } from '../../engine/host.js';
import type { PeerNode } from '../../net/index.js';
import type { HostSession, ReplicaSession } from '../../session/index.js';
import { Caps, LOOPBACK_LAN, makeDevice, makePerson, quietNearby, waitFor, withTimeout, type Device, type Person } from '../../binding/__tests__/harness.js';
import { documentsService, type DocumentsServiceOptions } from '../entry.js';
import type { HostDocuments } from '../host-docs.js';
import type { ReplicaDocuments } from '../replica-docs.js';
import type { DocumentsEngine } from '../service.js';

export { Caps, LOOPBACK_LAN, makeDevice, makePerson, waitFor, withTimeout, type Device, type Person };

/**
 * In-process engines for the documents service's tests (package 4C): the real engine host (server/collab/engine/host.ts)
 * with the real binding and the real documents service over an in-memory IPC channel that copies every message through
 * JSON, as the child process channel does, with the service's real client on the other end. What the engine sent and
 * said is kept so a test can search it.
 *
 * The caps every file that uses this states and keeps (an uncapped test once locked the PC these run on):
 * - `Caps` (the binding harness's) counts every libp2p node a file makes and throws before the seventh;
 * - every engine is stopped in afterEach through `stopAll`, each stop with its own time limit, even when a test failed;
 * - engines listen on 127.0.0.1 only, and nearby discovery is a stand-in that sends nothing.
 */

/** Short timings so the tests take seconds; the bounds are the service's own unless a test narrows them. */
export const FAST_DOCS: DocumentsServiceOptions = {
  limits: { tickMs: 40, listRefreshMs: 400, periodicSyncMs: 600, resendAfterMs: 400, idleUnloadMs: 60_000, requestTimeoutMs: 5_000 },
};

export const testRoot = (name: string): string => path.join(fs.mkdtempSync(path.join(os.tmpdir(), `collab-4c-${name}-`)), 'collab');

const live = new Set<DocEngine>();

interface Rec { sent: unknown[]; events: CollabEvent[]; logs: string[] }

export class DocEngine {
  readonly name: string;
  readonly root: string;
  readonly host: EngineHost;
  readonly client: EngineClient;
  private readonly caps: Caps;
  private readonly binding: ReturnType<typeof bindingService>;
  private readonly docsSvc: ReturnType<typeof documentsService>;
  private readonly rec: Rec;

  private constructor(name: string, root: string, caps: Caps, host: EngineHost, client: EngineClient, binding: ReturnType<typeof bindingService>, docs: ReturnType<typeof documentsService>, rec: Rec) {
    this.name = name; this.root = root; this.caps = caps; this.host = host; this.client = client; this.binding = binding; this.docsSvc = docs; this.rec = rec;
  }

  get events(): CollabEvent[] { return this.rec.events; }
  get logs(): string[] { return this.rec.logs; }

  static async start(name: string, root: string, caps: Caps, o: { binding?: Partial<BindingServiceOptions>; docs?: DocumentsServiceOptions } = {}): Promise<DocEngine> {
    const rec: Rec = { sent: [], events: [], logs: [] };
    const toHost = new Set<(raw: unknown) => void>();
    const client = new EngineClient({
      send: (message, callback) => {
        const copy = JSON.parse(JSON.stringify(message)) as unknown;
        setImmediate(() => { for (const fn of toHost) fn(copy); callback?.(null); });
        return true;
      },
    }, { onEvent: (e) => { rec.events.push(e); } });
    const channel: EngineChannel = {
      send: async (message) => {
        const copy = JSON.parse(JSON.stringify(message)) as unknown;
        rec.sent.push(copy);
        setImmediate(() => client.receive(copy));
      },
      onMessage: (fn) => { toHost.add(fn); },
      onDisconnect: () => {},
      disconnect: () => {},
    };
    const binding = bindingService({
      root, tickMs: 100, nearby: quietNearby, eventFlushMs: 20,
      sessionLimits: { dialBackoffMs: 200, dialBackoffMaxMs: 1_500, stallMs: 2_000 },
      reconnect: { baseMs: 100, maxMs: 1_000, maxAttempts: 30 },
      muxLimits: { openDeadlineMs: 5_000 },
      log: (line) => rec.logs.push(line),
      ...o.binding,
    });
    const docOpts: DocumentsServiceOptions = { ...FAST_DOCS, ...o.docs, limits: { ...FAST_DOCS.limits, ...o.docs?.limits }, log: (line) => rec.logs.push(line) };
    // the test loads the service module by a literal (test files are not in the engine's source graph)
    const docs = documentsService(docOpts, () => import('../service.js'));
    const host = new EngineHost({ channel, build: 'test', services: [() => binding, () => docs], exit: () => undefined, shutdownMs: 4_000 });
    host.boot();
    const engine = new DocEngine(name, root, caps, host, client, binding, docs, rec);
    live.add(engine);
    await client.request('hello', { protocol: COLLAB_IPC_PROTOCOL, build: 'test', heartbeatMs: 60_000 }, 10_000);
    return engine;
  }

  get bindingInternals(): { runtimes: Map<string, { host: HostSession | null; replica: ReplicaSession | null }>; node: PeerNode | null } {
    return this.binding.engine as never;
  }

  get docsEngine(): DocumentsEngine {
    const e = this.docsSvc.engine() as DocumentsEngine | null;
    if (!e) throw new Error(`${this.name} has no documents engine running`);
    return e;
  }

  hostDocs(projectId: string): HostDocuments {
    const d = this.docsEngine.projects.get(projectId);
    if (!d || d.role !== 'host') throw new Error(`${this.name} does not host the documents of ${projectId}`);
    return d as HostDocuments;
  }

  replicaDocs(projectId: string): ReplicaDocuments {
    const d = this.docsEngine.projects.get(projectId);
    if (!d || d.role !== 'replica') throw new Error(`${this.name} holds no replica documents of ${projectId}`);
    return d as ReplicaDocuments;
  }

  replica(projectId: string): ReplicaSession {
    const r = this.bindingInternals.runtimes.get(projectId)?.replica;
    if (!r) throw new Error(`${this.name} holds no replica of ${projectId}`);
    return r;
  }

  hostSession(projectId: string): HostSession {
    const h = this.bindingInternals.runtimes.get(projectId)?.host;
    if (!h) throw new Error(`${this.name} does not host ${projectId}`);
    return h;
  }

  request<O extends CollabOp>(op: O, body: CollabBody<O>, ms = 20_000): Promise<CollabResult<O>> {
    return this.client.request(op, body, ms);
  }

  async ok<O extends CollabOp>(op: O, body: CollabBody<O>, ms?: number): Promise<Extract<CollabResult<O>, { ok: true }>> {
    const r = await this.request(op, body, ms) as { ok?: boolean; code?: string; message?: string };
    if (r.ok !== true) throw new Error(`${this.name} ${op} refused: ${r.code} ${r.message}${r.code === 'failed' ? ` (last log lines: ${this.rec.logs.slice(-3).join(' | ')})` : ''}`);
    return r as Extract<CollabResult<O>, { ok: true }>;
  }

  async provide(device: Device): Promise<void> {
    if (!this.bindingInternals.node) this.caps.node(`${this.name}'s peer node`);
    await this.ok('identity.provide', device.provide);
  }

  async text(projectId: string, docId: string): Promise<string> {
    const r = await this.ok('doc.text', { projectId: projectId as SharedProjectId, docId });
    if (r.text === null) throw new Error('text too long for one answer');
    return r.text;
  }

  async stop(): Promise<void> {
    if (!live.delete(this)) return;
    await withTimeout(this.host.shutdown('test over', 0), 10_000, `stopping ${this.name}`).catch(() => undefined);
  }
}

export async function stopAll(): Promise<void> {
  await Promise.allSettled([...live].map((e) => e.stop()));
}

/** A host with a project and a member joined by invitation, both connected. */
export async function shared(caps: Caps, o: { role?: 'owner' | 'maintainer' | 'contributor' | 'reviewer' | 'viewer'; hostRoot?: string; memberRoot?: string; hostListen?: string; docs?: DocumentsServiceOptions; hostDocs?: DocumentsServiceOptions } = {}) {
  const owner = makePerson('Owner'), guest = makePerson('Guest');
  const ownerDev = await makeDevice(owner), guestDev = await makeDevice(guest);
  const hostRoot = o.hostRoot ?? testRoot('host'), memberRoot = o.memberRoot ?? testRoot('member');
  const host = await DocEngine.start('host', hostRoot, caps, { docs: o.hostDocs ?? o.docs ?? {} });
  const member = await DocEngine.start('member', memberRoot, caps, { docs: o.docs ?? {} });
  await host.ok('net.configure', o.hostListen ? { ...LOOPBACK_LAN, lan: { listen: [o.hostListen], allowWildcard: false } } : LOOPBACK_LAN);
  await member.ok('net.configure', LOOPBACK_LAN);
  await host.provide(ownerDev);
  await member.provide(guestDev);
  const { projectId } = await host.ok('project.create', { name: 'Docs' });
  const inv = await host.ok('project.invite', { projectId, role: o.role ?? 'contributor', internet: false });
  await member.ok('project.join', { text: inv.text });
  await waitFor(() => { try { return member.replica(projectId).state === 'connected'; } catch { return false; } }, 20_000, 'the member connected');
  return { host, member, projectId, owner, guest, ownerDev, guestDev, hostRoot, memberRoot };
}

/** Waits until the member's engine lists the document (the host's list reached it). */
export async function memberSees(member: DocEngine, projectId: string, docId: string, ms = 10_000): Promise<void> {
  await waitFor(() => { try { return member.replicaDocs(projectId).record(docId as never) !== null; } catch { return false; } }, ms, `${member.name} sees ${docId}`);
}

/** Polls `doc.text` on two engines until they hold the same text (and `check` holds for it). */
export async function converge(a: DocEngine, b: DocEngine, projectId: string, docId: string, check: (t: string) => boolean = () => true, ms = 15_000): Promise<string> {
  const end = Date.now() + ms;
  let ta = '', tb = '';
  for (;;) {
    ta = await a.text(projectId, docId).catch(() => '\u0000');
    tb = await b.text(projectId, docId).catch(() => '\u0001');
    if (ta === tb && check(ta)) return ta;
    if (Date.now() > end) throw new Error(`Timed out after ${ms} ms waiting for ${a.name} and ${b.name} to converge: ${JSON.stringify(ta.slice(0, 200))} vs ${JSON.stringify(tb.slice(0, 200))}`);
    await new Promise((r) => setTimeout(r, 40));
  }
}

/**
 * Takes a member's documents off the `docs` channel and puts them back: while off, nothing reaches the host or comes from
 * it, and local edits stay unsent (the session layer stays connected; only the documents are offline).
 */
export function docsOffline(member: DocEngine, projectId: string): () => void {
  const docs = member.replicaDocs(projectId);
  docs.bindLane(null);
  return () => {
    const lane = (member.bindingInternals as unknown as { mux: { docsLane(id: string): unknown } | null }).mux?.docsLane(projectId) ?? null;
    docs.bindLane(lane as never);
  };
}
