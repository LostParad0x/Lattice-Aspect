import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import { afterEach, expect } from 'vitest';
import { call, ownerAct, testApp } from '../../../__tests__/helpers.js';
import { StandInProtector } from '../../../__tests__/fixtures/stand-in-protector.js';
import { COLLAB_IPC_PROTOCOL, type CollabEvent, type CollabOp } from '../../../../shared/collab/ipc.js';
import type { CollabInterfaceAddress } from '../../../../shared/collab/api.js';
import type { Role } from '../../../../shared/collab/access.js';
import { createDeviceKey, createPersonKey, cryptoRandom } from '../../core/identity.js';
import { draftInvitation, parseInvitationText } from '../../session/invitation.js';
import { packInviteCode } from '../compact.js';
import { collaborationModule } from '../../module.js';
import { CollabService } from '../../service.js';
import type { SupervisorSpawn } from '../../supervisor.js';

/**
 * A stand-in for the Shared projects engine for the service's route tests (package 2E), plugged in through package 1B's
 * supervisor seam (its `spawn` option): no process is started. The "child" answers the binding's IPC ops in memory, as
 * the real engine's binding does in shape (shared/collab/ipc.ts), keeps a record of every op it was asked, and emits the
 * events a test tells it to. Its projects outlive a crash (as the engine's stores do), while what the engine holds in
 * memory (the identity, request keys, settings) does not.
 *
 * Caps: no process, socket or file of its own; each "engine" ends when asked to stop, when killed, or when a test crashes
 * it; every service made here is stopped after each test.
 */

export const PROTECTOR_USER = 'user-a';
export const CHEAP = { logN: 14, r: 8, p: 1 };

export const STAND_IN_INTERFACES: CollabInterfaceAddress[] = [
  { name: 'Loopback', address: '127.0.0.1', family: 'IPv4', loopback: true, linkLocal: false, selectable: true, note: 'Loopback: only this PC can reach it.' },
  { name: 'Ethernet', address: '192.168.1.20', family: 'IPv4', loopback: false, linkLocal: false, selectable: true, note: null },
  { name: 'Ethernet', address: 'fe80::1', family: 'IPv6', loopback: false, linkLocal: true, selectable: false, note: 'Link-local: it cannot be used for Shared projects.' },
];

interface FakeProject {
  projectId: string;
  role: 'host' | 'replica';
  label: string | null;
  active: boolean;
  open: boolean;
  state: string;
  members: number;
  peers: Array<{ deviceId: string; personId: string | null; route: 'direct' | 'relay' | null }>;
  pending: number;
  ended: { state: string; code: string | null; at: number } | null;
  /** Follow-on: being forgotten (closed, unlisted, never opened) while its folder is held (FakeWorld.held). */
  forgetting?: boolean;
  /** Follow-on: this person's other devices holding a hosted project, which a forget must name in `strand`. */
  strandable?: string[];
  /** Follow-on: this device's commands, answered whether the project is open or not (as the engine reads its store). */
  commands?: Array<{ seq: number; commandKey: string; type: string; durability: string; code: string | null; createdAt: number; attempts: number }>;
}

export interface OpRecord { op: string; body: Record<string, unknown>; run: number }

const hex = (n: number) => Array.from(cryptoRandom(n), (b) => b.toString(16).padStart(2, '0')).join('');

/** A real invitation text (package 2C's format) naming a host this stand-in pretends to be. */
export function invitationFor(o: { projectId?: string; label?: string; role?: Role; lifetimeMs?: number; now?: number; addrs?: string[] } = {}) {
  const person = createPersonKey(cryptoRandom), device = createDeviceKey(cryptoRandom);
  const projectId = o.projectId ?? `sp_${hex(16)}`;
  const drafted = draftInvitation({
    random: cryptoRandom, projectId, ...(o.label ? { projectLabel: o.label } : {}), inviter: { personId: person.personId, deviceId: device.deviceId },
    host: { peerId: device.deviceId, addrs: o.addrs ?? [`/ip4/127.0.0.1/tcp/45555/p2p/${device.deviceId}`] }, role: o.role ?? 'contributor', now: o.now ?? Date.now(), lifetimeMs: o.lifetimeMs ?? 15 * 60_000,
  });
  return { text: drafted.text, payload: drafted.payload, secret: drafted.payload.secret, hostDeviceId: device.deviceId, inviterPersonId: person.personId };
}

/** What every engine run of one test shares: the projects (its "data folder") and the record of ops. */
export class FakeWorld {
  readonly projects = new Map<string, FakeProject>();
  readonly ops: OpRecord[] = [];
  /** Everything the engines sent the service (replies and events), as JSON, to search for secrets. */
  readonly sent: string[] = [];
  /** Delays per op for the next answers, in milliseconds (the work is done at once; only the reply waits). */
  readonly delays = new Map<string, number>();
  children: FakeChild[] = [];
  run = 0;
  /** Invitation texts this world made, with their secrets, to search for later. */
  readonly invitations: Array<{ text: string; secret: string; code: string }> = [];
  /** Package Z3: the invite codes this world made, each with its invitation's text. */
  readonly codes = new Map<string, string>();
  /** Follow-on: projects whose folder Windows holds, so a forget can only mark them (`forgotten: false`). */
  readonly held = new Set<string>();
  /** A start that asks for nothing: the engine's one ask for the identity is lost, and what it holds stays unopened. */
  silentStart = false;
  /**
   * Follow-on: an answer a test puts in place of the stand-in's own for one op (an `in-doubt` refusal, a nearby refusal).
   * Returning undefined lets the stand-in answer as usual.
   */
  readonly overrides = new Map<string, (body: Record<string, unknown>) => unknown>();

  readonly spawn: SupervisorSpawn = () => {
    this.run += 1;
    const child = new FakeChild(this, this.run);
    this.children.push(child);
    return child as unknown as ChildProcess;
  };

  get current(): FakeChild | undefined { return this.children.at(-1); }
  opsOf(op: string): OpRecord[] { return this.ops.filter((o) => o.op === op); }

  /** The current engine sends an event, as the binding would. */
  emit(event: Omit<CollabEvent, 'kind'> & { event: string }): void { this.current?.event(event as Record<string, unknown>); }
  /** The current engine crashes (exit code 1); the supervisor starts another after its backoff. */
  crash(): void { this.current?.exit(1); }
}

export class FakeChild extends EventEmitter {
  readonly pid: number;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  connected = true;
  exitCode: number | null = null;
  private beat: ReturnType<typeof setInterval> | null = null;
  private identity: { personId: string; deviceId: string } | null = null;
  private settings: Record<string, unknown> | null = null;
  private readonly keys = new Map<string, unknown>();

  constructor(private readonly world: FakeWorld, private readonly run: number) {
    super();
    // a number no real process is asked about: nothing in the supervisor's path signals a pid without a job, and this
    // stand-in's kill() is its own
    this.pid = 3_900_000 + run;
    // a new engine has opened nothing yet: its projects reopen once it holds the identity
    for (const p of world.projects.values()) p.open = false;
    setTimeout(() => this.event({ event: 'ready', protocol: COLLAB_IPC_PROTOCOL, build: 'source', pid: this.pid, at: Date.now() }), 1);
  }

  send(message: unknown, callback?: (error: Error | null) => void): boolean {
    callback?.(null);
    if (!this.connected) return false;
    const m = message as { kind: string; id: string; op: CollabOp; body: Record<string, unknown> };
    if (m?.kind !== 'request') return true;
    if (m.op !== 'hello' && m.op !== 'ping' && m.op !== 'status') this.world.ops.push({ op: m.op, body: JSON.parse(JSON.stringify(m.body ?? {})), run: this.run });
    let result: unknown;
    try { result = this.world.overrides.get(m.op)?.(m.body ?? {}) ?? this.answer(m.op, m.body ?? {}); }
    catch (error) { this.reply({ kind: 'reply', id: m.id, ok: false, error: { code: 'UNKNOWN_OP', message: (error as Error).message } }); return true; }
    const delay = this.world.delays.get(m.op) ?? 0;
    const send = () => this.reply({ kind: 'reply', id: m.id, ok: true, result });
    if (delay) setTimeout(send, delay); else queueMicrotask(send);
    if (m.op === 'stop') setTimeout(() => this.exit(0), 5);
    return true;
  }

  kill(): boolean { this.exit(null, 'SIGTERM'); return true; }

  exit(code: number | null, signal: string | null = null): void {
    if (!this.connected) return;
    this.connected = false;
    if (this.beat) clearInterval(this.beat);
    this.exitCode = code;
    queueMicrotask(() => this.emit('exit', code, signal));
  }

  event(e: Record<string, unknown>): void { this.reply({ kind: 'event', ...e }); }

  private reply(m: unknown): void {
    if (!this.connected) return;
    this.world.sent.push(JSON.stringify(m));
    this.emit('message', JSON.parse(JSON.stringify(m)));
  }

  private refused(code: string, message: string) { return { ok: false, code, message }; }

  private keyed<T>(key: unknown, make: () => T): T {
    if (typeof key !== 'string') return make();
    if (this.keys.has(key)) return this.keys.get(key) as T;
    const out = make();
    if ((out as { ok?: boolean }).ok) this.keys.set(key, out);
    return out;
  }

  private listed(p: FakeProject) {
    return { projectId: p.projectId, role: p.role, active: p.active, open: p.open, state: p.open ? p.state : p.ended?.state ?? 'closed', label: p.label, ended: p.ended };
  }

  private answer(op: CollabOp, b: Record<string, unknown>): unknown {
    const w = this.world;
    switch (op) {
      case 'hello': {
        this.beat = setInterval(() => this.event({ event: 'heartbeat', at: Date.now(), uptimeMs: 1, inFlight: 0 }), Number(b.heartbeatMs) || 200);
        // a start finishes the forgets a held folder stopped, before anything else; one still held is said once
        for (const p of [...w.projects.values()].filter((x) => x.forgetting)) {
          if (!w.held.has(p.projectId)) w.projects.delete(p.projectId);
          else setTimeout(() => this.event({ event: 'collab-error', code: 'forget-unfinished', message: 'A forgotten project\'s folder could not be removed yet (a file in use); it is tried again at the next start.', projectId: p.projectId }), 2);
        }
        const held = [...w.projects.values()].filter((p) => p.active && !p.forgetting).length;
        if (w.silentStart) { for (const p of w.projects.values()) p.open = false; }
        else if (held) setTimeout(() => this.event({ event: 'identity-needed', reason: 'reopen', revocationSeq: 0, projects: held }), 2);
        return { protocol: b.protocol, build: b.build, pid: this.pid, node: process.version, startedAt: Date.now(), services: [] };
      }
      case 'ping': return { sentAt: b.sentAt, engineAt: Date.now() };
      case 'status': return { protocol: COLLAB_IPC_PROTOCOL, build: 'source', pid: this.pid, startedAt: Date.now(), uptimeMs: 1, inFlight: 0, services: [], memory: { rss: 1, heapUsed: 1 } };
      case 'stop': return { stopping: true };
      case 'identity.provide': {
        this.identity = { personId: String(b.personId), deviceId: String(b.deviceId) };
        // reopened: every project to reopen is open again
        for (const p of w.projects.values()) if (p.active && !p.ended) { p.open = true; setTimeout(() => this.event({ event: 'sync-state', projectId: p.projectId, role: p.role, state: p.state, joined: true, code: null }), 1); }
        return { ok: true, deviceId: b.deviceId };
      }
      case 'identity.forget': { const dropped = !!this.identity; this.identity = null; for (const p of w.projects.values()) p.open = false; return { ok: true, dropped }; }
      case 'identity.delegation': return { ok: true, retried: 0 };
      case 'net.configure': {
        this.settings = b;
        const mode = b.lan ? 'lan' : (b.relays as unknown[]).length ? 'relay-only' : 'off';
        return { ok: true, mode };
      }
      case 'net.status': return {
        ok: true, mode: this.settings?.lan ? 'lan' : 'off', reason: 'idle', identity: !!this.identity, peerId: this.identity?.deviceId ?? null, listen: [], relays: [], peers: [], nearby: false,
        counters: { strikes: 0, dropped: 0, bans: 0, eventsDropped: 0 }, configured: { lan: !!this.settings?.lan, relayOnly: !!this.settings?.relayOnly, relays: (this.settings?.relays as unknown[] | undefined)?.length ?? 0, rendezvous: !!this.settings?.rendezvous, grant: !!this.settings?.grant },
      };
      case 'net.nearby': return { ok: true, enabled: !!b.enabled };
      case 'project.create': return this.keyed(b.requestKey, () => {
        if (!this.identity) return this.refused('no-identity', 'This engine holds no identity.');
        const projectId = `sp_${hex(16)}`;
        w.projects.set(projectId, { projectId, role: 'host', label: String(b.name), active: true, open: true, state: 'hosting', members: 1, peers: [], pending: 0, ended: null });
        return { ok: true, projectId };
      });
      case 'project.invite': return this.keyed(b.requestKey, () => {
        if (!this.identity) return this.refused('no-identity', 'This engine holds no identity.');
        const p = w.projects.get(String(b.projectId));
        if (!p || !p.open) return this.refused('not-open', 'That project is not open.');
        if (p.role !== 'host') return this.refused('wrong-role', 'Not the host.');
        const listen = (this.settings?.lan as { listen?: string[] } | null)?.listen ?? [];
        if (!listen.length && !b.internet) return this.refused('no-route', 'This device cannot be reached yet: set how it may be reached first.');
        const addrs = listen.map((a) => `${a.replace(/\/tcp\/0$/, '/tcp/45556')}/p2p/${this.identity!.deviceId}`);
        const drafted = draftInvitation({ random: cryptoRandom, projectId: p.projectId, ...(p.label ? { projectLabel: p.label } : {}), inviter: { personId: this.identity.personId, deviceId: this.identity.deviceId }, host: { peerId: this.identity.deviceId, addrs }, role: b.role as Role, now: Date.now(), lifetimeMs: Number(b.lifetimeMs) || 15 * 60_000 });
        w.invitations.push({ text: drafted.text, secret: drafted.payload.secret, code: drafted.payload.code });
        // package Z3: a short invite code naming this stand-in's address, which invitation.fetch answers with the text
        const inviteCode = b.inviteCode ? packInviteCode([{ ip: '192.168.1.20', port: 45556 }], cryptoRandom(10)) : null;
        if (inviteCode) w.codes.set(inviteCode.replace(/-/g, ''), drafted.text);
        return { ok: true, invitationId: drafted.payload.invitationId, text: drafted.text, code: drafted.payload.code, expiresAt: drafted.payload.expiresAt, rendezvous: !!b.internet, ...(inviteCode ? { inviteCode } : {}) };
      });
      case 'invitation.fetch': {
        if (!this.identity) return this.refused('no-identity', 'This engine holds no identity.');
        const text = w.codes.get(String(b.code).toUpperCase().replace(/[^0-9A-Z]/g, ''));
        return text ? { ok: true, text } : this.refused('invitation-unknown', 'That invite code does not lead to an open invitation. Check it, or ask for a new one.');
      }
      case 'project.invite.cancel': {
        setTimeout(() => this.event({ event: 'invitation-state', projectId: b.projectId, invitationId: b.invitationId, state: 'cancelled' }), 1);
        return { ok: true, cancelled: true };
      }
      case 'project.join': return this.keyed(b.requestKey, () => {
        if (!this.identity) return this.refused('no-identity', 'This engine holds no identity.');
        const parsed = parseInvitationText(b.text, Date.now());
        if (!parsed.ok) return this.refused('invitation-malformed', parsed.detail);
        const inv = parsed.payload;
        w.projects.set(inv.projectId, { projectId: inv.projectId, role: 'replica', label: inv.projectLabel ?? null, active: true, open: true, state: 'connecting', members: 0, peers: [], pending: 0, ended: null });
        setTimeout(() => {
          const p = w.projects.get(inv.projectId);
          if (!p || !p.open) return;
          p.state = 'connected'; p.members = 2; p.peers = [{ deviceId: inv.host.peerId, personId: null, route: 'direct' }];
          this.event({ event: 'sync-state', projectId: inv.projectId, role: 'replica', state: 'connected', joined: true, code: null });
          this.event({ event: 'peer-state', projectId: inv.projectId, deviceId: inv.host.peerId, personId: null, connection: 'connected', route: 'direct' });
        }, 10);
        return { ok: true, projectId: inv.projectId, state: 'connecting' };
      });
      case 'project.commands': {
        // answered for closed, left and ended projects alike, from the "store" (second fix pass)
        const p = w.projects.get(String(b.projectId));
        if (!p || p.forgetting) return this.refused('not-found', 'No such project.');
        return { ok: true, commands: (p.commands ?? []).map((c) => ({ ...c })), next: null };
      }
      case 'project.forget': {
        const p = w.projects.get(String(b.projectId));
        if (b.confirm !== b.projectId) return this.refused('confirm-required', 'Repeat the id.');
        if (!p) return this.refused('not-found', 'No such project.');
        const finish = () => { if (w.held.has(p.projectId)) return false; w.projects.delete(p.projectId); return true; };
        if (p.forgetting) return { ok: true, forgotten: finish() };
        if (p.role === 'host' && p.members > 1) return this.refused('has-members', 'Other members hold this project.');
        const strand = (b.strand as string[] | undefined) ?? [];
        const devices = p.strandable ?? [];
        if (devices.some((d) => !strand.includes(d))) return { ...this.refused('devices-stranded', `${devices.length} of your other devices hold this project through this device; forgetting it here strands them. Confirm by naming them.`), devices };
        p.forgetting = true; p.active = false; p.open = false;
        return { ok: true, forgotten: finish() };
      }
      case 'project.retry': { const p = w.projects.get(String(b.projectId)); return p ? { ok: true, state: p.state } : this.refused('not-found', 'No such project.'); }
      case 'project.leave': {
        const p = w.projects.get(String(b.projectId));
        if (!p) return this.refused('not-found', 'No such project.');
        const was = p.open;
        p.active = false; p.open = false;
        setTimeout(() => this.event({ event: 'sync-state', projectId: p.projectId, role: p.role, state: 'closed', joined: true, code: 'left' }), 1);
        return { ok: true, left: was };
      }
      case 'project.open': {
        const p = w.projects.get(String(b.projectId));
        if (!p || p.forgetting) return this.refused('not-found', 'No such project.');
        // an ended project stays ended (second fix pass): refused before any identity is needed
        if (p.ended) return p.ended.state === 'access-removed' ? this.refused('access-removed', 'This device no longer has access to that project.') : this.refused('not-open', `That attempt to join ended (${p.ended.state}).`);
        if (!this.identity) return this.refused('no-identity', 'No identity.');
        p.active = true; p.open = true; return { ok: true, state: p.state };
      }
      case 'project.close': { const p = w.projects.get(String(b.projectId)); if (!p?.open) return this.refused('not-found', 'Not open.'); p.open = false; return { ok: true, closed: true }; }
      case 'project.list': return { ok: true, projects: [...w.projects.values()].filter((p) => !p.forgetting).map((p) => this.listed(p)) };
      case 'project.status': {
        const p = w.projects.get(String(b.projectId));
        if (!p || !p.open) return this.refused('not-open', 'That project is not open.');
        return { ok: true, status: { projectId: p.projectId, role: p.role, state: p.state, label: p.label, members: p.members, peers: p.peers.map((x) => ({ ...x })), pending: p.pending, drafts: 0, lastError: null } };
      }
      default:
        throw new Error(`The stand-in does not answer ${op}.`);
    }
  }
}

const services: CollabService[] = [];
afterEach(async () => {
  for (const s of services.splice(0)) await s.stop().catch(() => undefined);
});

/** A disposable app with the module on and a Shared projects service on the stand-in engine (and DPAPI's stand-in). */
export async function fixture(o: { start?: boolean; deadlines?: Partial<Record<CollabOp, number>>; logs?: string[]; reconcileMs?: number; rate?: { max: number; windowMs: number }; routerMapping?: boolean } = {}) {
  const h = testApp();
  const world = new FakeWorld();
  const protector = new StandInProtector(PROTECTOR_USER);
  const logs = o.logs ?? [];
  const service = new CollabService({
    dataDir: h.config.dataDir,
    identity: { protector, backupCost: CHEAP, log: (l) => logs.push(l) },
    supervisor: { spawn: world.spawn, requireJob: false, entry: path.join(os.tmpdir(), 'stand-in-engine.mjs'), readyMs: 3000, helloMs: 3000, heartbeatMs: 200, backoffMs: [20], stopMs: 500, killMs: 500, log: (l) => logs.push(l) },
    deadlines: o.deadlines ?? {},
    interfaces: () => STAND_IN_INTERFACES.map((i) => ({ ...i })),
    changeWindowMs: 20,
    ...(o.reconcileMs ? { reconcileMs: o.reconcileMs } : {}),
    ...(o.rate ? { rate: o.rate } : {}),
    ...(o.routerMapping !== undefined ? { routerMapping: o.routerMapping } : {}),
  });
  services.push(service);
  h.ctx.collab = service;
  if (o.start !== false) {
    collaborationModule.start!(h.ctx, { real: true });
    await until(() => service.status().state === 'ready', 5000, 'the stand-in engine ready');
  }
  const act = (method: string, url: string, body?: unknown) => call(h.app, method, url, body, ownerAct(h.ctx));
  const local = (name = 'Garden plans') => {
    const folder = fs.mkdtempSync(path.join(h.root, 'project-'));
    return act('POST', '/api/projects', { name, rootPath: folder }).then((r) => { expect(r.status).toBe(201); return r.json as { id: string; name: string }; });
  };
  const identity = async () => { const r = await act('POST', '/api/collab/identity/create', { displayName: 'Tester' }); expect(r.status).toBe(200); return r.json as { personId: string; deviceId: string }; };
  return { ...h, world, service, protector, logs, act, local, identity };
}

/** Every file under a folder with a hash of its bytes, to tell whether anything at all changed. */
export function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out[path.relative(dir, p).replace(/\\/g, '/')] = createHash('sha256').update(fs.readFileSync(p)).digest('hex');
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return out;
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
export async function until(test: () => boolean | Promise<boolean>, ms: number, what: string): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await test()) return; await sleep(15); }
  throw new Error(`Timed out waiting for ${what}.`);
}

let keys = 0;
/** A fresh request key. */
export const rk = () => `test-key-${Date.now().toString(36)}-${(keys += 1)}`;
