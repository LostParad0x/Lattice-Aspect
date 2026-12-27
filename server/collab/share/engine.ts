import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type http from 'node:http';
import type { Duplex } from 'node:stream';
import type { CollabBody, CollabResult } from '../../../shared/collab/ipc.js';
import type { DeviceId, PersonId } from '../../../shared/collab/ids.js';
import { targetKey } from '../../../shared/collab/ids.js';
import type { DurabilityState } from '../../../shared/collab/protocol.js';
import {
  COMPUTE_HEADER, SHARE_LIMITS, factsOfComputeView, factsOfPreviewView, factsOfTerminalView, isShareType, shareAllows, shareStateSchema,
  type CollabShareCode, type ComputeJob, type ShareFacts, type ShareNeed, type ShareOp, type ShareState,
} from '../../../shared/collab/share.js';
import { EventQueue } from '../binding/events.js';
import type { DocsLane } from '../binding/mux.js';
import { computeFacts, personOfDevice, previewFacts, shareStateFor, terminalFacts } from '../core/commands-share.js';
import { bindingLinkOf, type BindingLink } from '../engine/binding-service.js';
import type { EngineRegistrar, EngineService, OpCall } from '../engine/host.js';
import { roomPortOf, type RoomBindingPort, type RoomProject } from '../room/port.js';
import { createPreviewListener, somethingListens, startDownstream, startDownstreamUpgrade, startUpstream, type PreviewIn, type PreviewListener, type PreviewOut, type PreviewStream } from './preview.js';
import { EITHER_WAY, STATE_REQUEST, TO_RUNNER, TO_VIEWER, decodeFrame, encodeFrame, isStateRequest, type FrameHeader } from './wire.js';

/**
 * Offered terminals and previews in the engine (Shared projects package 6B; docs/collab/progress/6B.md). For every open
 * project this service:
 *
 * - runs what this device offers: an offered terminal's output, fed by the service from one of its own Terminal sessions
 *   (the session itself, its process custody and its output bounds stay the Terminal panel's, server/terminal/manager.ts),
 *   goes to each viewer the share's owner granted watching; input from a viewer with the input grant and input control
 *   goes back to the service, attributed to its sender. An offered preview's requests go to 127.0.0.1 at the registered
 *   port only (preview.ts).
 * - watches what this device's person was granted: a watched terminal's output is kept here, bounded, for the service to
 *   read; a preview gets a loopback listener of its own (preview.ts).
 * - on the host, forwards frames between members (members reach each other only through it), checking the share and the
 *   grant of every frame it forwards with the same function the device that runs the share checks again (`shareAllows`).
 *
 * A shared computer (2026-12-22, docs/SHARED-COMPUTE.md) is carried as a preview is, with the same checks on the host and on
 * the device that runs it. What differs: its requests go to the service's door here, stamped with that door's key and with
 * who asks as the project knows them (whatever such headers the sender put there are dropped); the other side's loopback
 * port answers only with its own key; no WebSocket; and the share outlives a restart, its door given again by the service.
 *
 * Everything goes on the project's `tunnel` lane, which the peer node serves as bulk, after any waiting control or
 * interactive frame: output cannot starve messages, commands or a stop. Output to a viewer whose frames are not being
 * written is held back (at most SHARE_LIMITS.inflightFrames waiting) and the viewer gets a fresh paint once it drains, as
 * the Terminal panel does for a slow view; the host drops output it cannot forward and the viewer asks for a fresh paint.
 *
 * Access ends on a revoked grant, a stopped share, the project closing or the host lost; the viewer is told
 * (`t.closed` with the reason) and its link says disconnected. The owner's reclaim and stop take effect at once on the
 * device that runs it, before the host has the command.
 */

export interface ShareServiceOptions {
  tickMs?: number;
  eventFlushMs?: number;
  now?: () => number;
  /** How often a replica asks its host for the shares again with nothing else asking it (5 s). */
  mirrorEveryMs?: number;
  /** How long after a project opens shares this device ran before (and no longer runs) are stopped (5 s). */
  orphanGraceMs?: number;
  port?: () => RoomBindingPort | null;
  link?: () => BindingLink | null;
  log?: (line: string) => void;
}

class ShareRefusal extends Error {
  readonly code: CollabShareCode;
  constructor(code: CollabShareCode, message: string) { super(message); this.code = code; }
}

type ShareKind = 'terminal' | 'preview' | 'compute';
const kindOf = (id: string): ShareKind => (id.startsWith('st_') ? 'terminal' : id.startsWith('sc_') ? 'compute' : 'preview');
/** The grant a request needs, by what it is for. */
const needOf = (id: string): ShareNeed => (kindOf(id) === 'compute' ? 'use' : 'interact');
const sameKey = (a: unknown, b: string): boolean => typeof a === 'string' && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const COMPUTE_REFUSED: Record<string, string> = {
  'upstream-unreachable': 'Lattice Aspect on that computer is not taking jobs right now.', 'not-allowed': 'That computer is not shared with you, or no longer is.', unreachable: 'That computer cannot be reached now.',
  'host-lost': 'The connection to that computer was lost.', stopped: 'That computer is not shared any more, or Lattice Aspect is not running there.', 'too-many': 'Too many requests to that computer are open at once.', idle: 'That computer did not answer in time.',
};
const computeRefusal = (r: string): string => JSON.stringify({ error: COMPUTE_REFUSED[r] ?? 'That computer could not do this.', code: r });

interface Facts extends ShareFacts { revision: number; jobs?: ReadonlyMap<PersonId, readonly ComputeJob[]> }
/** A change the owner made on the device that runs the share, in force until the host's record moves past `rev`. */
interface Override { rev: number; holderNull: boolean; revoked: Set<PersonId>; readOnly: Set<PersonId>; jobs?: Map<PersonId, readonly ComputeJob[]> }
interface Viewer { device: DeviceId; person: PersonId; inflight: number; stale: boolean; paintAt: number }
interface OfferedTerminal { id: string; scrollback: string; offset: number; viewers: Map<DeviceId, Viewer>; attribution: Array<{ personId: PersonId; deviceId: DeviceId; at: number; chars: number }>; rate: Map<DeviceId, { at: number; n: number }>; override: Override | null }
interface OfferedPreview {
  id: string;
  port: number;
  /** A shared computer: the key of the service's door at `port`. */
  door?: string;
  streams: Map<string, { viewer: DeviceId; person: PersonId; stream: PreviewStream }>;
  /** Opens whose grant is being asked of the host again, with the frames that came after them meanwhile. */
  opening: Map<string, Array<{ h: PreviewIn; body: Uint8Array }>>;
  override: Override | null;
}
type LinkStatus = 'connecting' | 'live' | 'disconnected';
interface Watch { id: string; device: DeviceId; status: LinkStatus; reason: string | null; buffer: string; base: number; next: number; askedAt: number; asks: number; repaintAt: number }
interface Tunnel { id: string; /** A shared computer: what this device's service must show at the port. */ key?: string; device: DeviceId; listener: PreviewListener | null; status: LinkStatus; reason: string | null; streams: Map<string, PreviewStream> }
interface Forward { share: string; viewer: DeviceId; runner: DeviceId; at: number }

interface Hold {
  projectId: string;
  /** The project as the binding last listed it (kept for the close, when the binding no longer lists it). */
  project: RoomProject;
  store: unknown;
  lane: DocsLane | null;
  unsubscribe: Array<() => void>;
  openedAt: number;
  mirror: ShareState | null;
  mirrorAt: number;
  mirrorAsking: Promise<void> | null;
  items: readonly unknown[] | null;
  itemsRead: number;
  seen: Map<string, string>;
  terminals: Map<string, OfferedTerminal>;
  previews: Map<string, OfferedPreview>;
  watches: Map<string, Watch>;
  tunnels: Map<string, Tunnel>;
  orphansAsked: Set<string>;
  /** Host only: terminal watches it forwarded (share → viewer → runner) and preview streams (`viewer|id`). */
  routes: Map<string, Map<DeviceId, DeviceId>>;
  forwards: Map<string, Forward>;
  inflight: Map<DeviceId, number>;
}

const BINDING_TO_SHARE: Record<string, CollabShareCode> = {
  'no-identity': 'no-identity', 'not-open': 'not-open', 'not-found': 'not-open', 'wrong-role': 'not-open', 'not-joined': 'not-joined', 'access-removed': 'access-removed',
  'invalid-command': 'invalid', limit: 'limit', 'read-only': 'read-only', 'key-reused': 'key-reused', 'in-doubt': 'in-doubt',
};
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const hex = (n: number) => randomBytes(n).toString('hex');
/** Cuts a string to its last `n` characters without starting inside a surrogate pair. */
function tail(s: string, n: number): string {
  if (s.length <= n) return s;
  let from = s.length - n;
  const c = s.charCodeAt(from);
  if (c >= 0xdc00 && c <= 0xdfff) from += 1;
  return s.slice(from);
}
/** Splits a string into pieces of at most `n` characters, never between the halves of a surrogate pair. */
function pieces(s: string, n: number): string[] {
  const out: string[] = [];
  for (let at = 0; at < s.length;) {
    let end = Math.min(s.length, at + n);
    const c = s.charCodeAt(end - 1);
    if (end < s.length && c >= 0xd800 && c <= 0xdbff) end -= 1;
    out.push(s.slice(at, end));
    at = end;
  }
  return out;
}

class ShareEngine {
  private readonly o: ShareServiceOptions;
  private readonly now: () => number;
  private registrar: EngineRegistrar | null = null;
  private events: EventQueue | null = null;
  private readonly holds = new Map<string, Hold>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private offRuntime: (() => void) | null = null;
  private stopping = false;
  private requests = 0;

  constructor(o: ShareServiceOptions) {
    this.o = o;
    this.now = o.now ?? Date.now;
  }

  // ---------------------------------------------------------------- engine service hooks

  register(engine: EngineRegistrar): void {
    this.registrar = engine;
    this.events = new EventQueue(engine, this.o.eventFlushMs ?? 50);
    const on = <O extends ShareOp>(op: O, fn: (body: CollabBody<O>, call: OpCall) => Promise<CollabResult<O>> | CollabResult<O>) => {
      engine.handle(op, async (body, call) => {
        try { return await fn(body, call); } catch (error) { return this.refusalOf(error) as CollabResult<O>; }
      });
    };
    on('share.list', (b) => this.list(b.projectId));
    on('share.terminal.offer', (b, call) => this.offerTerminal(b, call));
    on('share.terminal.feed', (b) => this.feed(b));
    on('share.terminal.grant', (b, call) => this.grantTerminal(b, call));
    on('share.terminal.control', (b, call) => this.write(b.projectId, 'share.terminal.control', { terminalId: b.terminalId, take: b.take }, call, b.requestKey));
    on('share.terminal.reclaim', (b, call) => this.reclaim(b, call));
    on('share.terminal.stop', (b, call) => this.stopTerminal(b, call));
    on('share.terminal.watch', (b) => this.watch(b));
    on('share.terminal.read', (b) => this.read(b));
    on('share.terminal.input', (b) => this.input(b));
    on('share.terminal.attribution', (b) => {
      const { hold } = this.open(b.projectId);
      const t = hold.terminals.get(b.terminalId);
      if (!t) throw new ShareRefusal('not-found', 'This device does not run that terminal.');
      return { ok: true as const, entries: t.attribution.slice(-SHARE_LIMITS.attribution) };
    });
    on('share.preview.offer', (b, call) => this.offerPreview(b, call));
    on('share.preview.grant', (b, call) => this.grantPreview(b, call));
    on('share.preview.stop', (b, call) => this.stopPreview(b, call));
    on('share.preview.open', (b) => this.openTunnel(b));
    on('share.preview.close', async (b) => {
      const { hold } = this.open(b.projectId);
      const t = hold.tunnels.get(b.previewId);
      if (!t) return { ok: true as const, closed: false };
      await this.closeTunnel(hold, t, 'closed', false);
      hold.tunnels.delete(b.previewId);
      return { ok: true as const, closed: true };
    });
    on('share.compute.offer', (b, call) => this.offerCompute(b, call));
    on('share.compute.attach', (b) => this.attachCompute(b));
    on('share.compute.grant', (b, call) => this.grantCompute(b, call));
    on('share.compute.stop', async (b, call) => {
      const { project, hold } = this.open(b.projectId);
      const p = hold.previews.get(b.computeId);
      if (p) this.endPreview(hold, project, p, 'stopped');
      return { ...(await this.write(b.projectId, 'share.compute.stop', { computeId: b.computeId }, call, b.requestKey)), immediate: !!p };
    });
    on('share.compute.open', (b) => this.openCompute(b));
    on('share.compute.close', async (b) => {
      const { hold } = this.open(b.projectId);
      const t = hold.tunnels.get(b.computeId);
      if (t) { await this.closeTunnel(hold, t, 'closed', false); hold.tunnels.delete(b.computeId); }
      return { ok: true as const, closed: !!t };
    });
  }

  start(): void {
    const link = this.link();
    this.offRuntime = link?.onRuntime((projectId, change) => {
      const hold = this.holds.get(projectId);
      if (!hold) return;
      // a new transport is a new lane: subscribe again; a project about to close lets everything go first
      if (change === 'opened') this.subscribe(hold);
      else void this.teardown(hold, 'stopped-sharing');
    }) ?? null;
    this.timer = setInterval(() => this.tick(), Math.max(20, this.o.tickMs ?? 100));
    this.timer.unref?.();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    this.offRuntime?.();
    await Promise.allSettled([...this.holds.values()].map((h) => this.teardown(h, 'engine-stopped')));
    this.holds.clear();
    this.events?.close();
  }

  // ---------------------------------------------------------------- helpers

  private port(): RoomBindingPort | null { return this.o.port?.() ?? (this.registrar ? roomPortOf(this.registrar) : null); }
  private link(): BindingLink | null { return this.o.link?.() ?? (this.registrar ? bindingLinkOf(this.registrar) : null); }

  private refusalOf(error: unknown): { ok: false; code: CollabShareCode; message: string } {
    if (error instanceof ShareRefusal) return { ok: false, code: error.code, message: cut(error.message, 500) };
    const code = (error as { code?: string })?.code;
    this.say(`A share op failed (${(error as Error)?.name ?? 'Error'}${code ? `, ${String(code).slice(0, 40)}` : ''}).`);
    return { ok: false, code: 'failed', message: 'The engine could not do that.' };
  }

  private say(line: string): void {
    try { (this.o.log ?? ((l: string) => process.stderr.write(`${l}\n`)))(`[collab-share] ${cut(line, 300)}`); } catch { /* nowhere to say it */ }
  }

  private change(projectId: string, share: ShareKind, id: string, what: 'record' | 'output' | 'state'): void {
    this.events?.push(`share:${projectId}:${id}:${what}`, { event: 'share-change', projectId: projectId as never, share, id, what });
  }

  private project(projectId: string): RoomProject | null {
    return this.port()?.projects().find((p) => p.projectId === projectId) ?? null;
  }

  /** The project as the binding holds it now, with this service's hold on it. */
  private open(projectId: string): { project: RoomProject; hold: Hold } {
    if (this.stopping) throw new ShareRefusal('failed', 'The engine is stopping.');
    if (!this.port()) throw new ShareRefusal('failed', 'The engine binding is not running, so no shared project is open.');
    const project = this.project(projectId);
    if (!project) throw new ShareRefusal('not-open', 'That shared project is not open in this engine.');
    if (project.replica && !project.replica.copy) throw new ShareRefusal('not-joined', 'This device has not received the project yet.');
    return { project, hold: this.holdFor(project) };
  }

  private holdFor(project: RoomProject): Hold {
    let hold = this.holds.get(project.projectId);
    if (hold && hold.store !== project.store) { void this.teardown(hold, 'stopped-sharing'); hold = undefined; }
    if (hold) hold.project = project;
    if (!hold) {
      hold = {
        projectId: project.projectId, project, store: project.store, lane: null, unsubscribe: [], openedAt: this.now(), mirror: null, mirrorAt: 0, mirrorAsking: null,
        items: null, itemsRead: 0, seen: new Map(), terminals: new Map(), previews: new Map(), watches: new Map(), tunnels: new Map(), orphansAsked: new Set(),
        routes: new Map(), forwards: new Map(), inflight: new Map(),
      };
      this.holds.set(project.projectId, hold);
      this.subscribe(hold);
    }
    return hold;
  }

  private subscribe(hold: Hold): void {
    for (const u of hold.unsubscribe.splice(0)) u();
    const lane = this.link()?.tunnelLane?.(hold.projectId) ?? null;
    hold.lane = lane;
    if (!lane) return;
    hold.unsubscribe.push(lane.onMessage((peer, body) => { try { this.onFrame(hold, peer, body); } catch (error) { this.say(`A tunnel frame could not be handled (${(error as Error)?.name ?? 'Error'}).`); } }));
    hold.unsubscribe.push(lane.onRequest((peer, _id, body) => this.onRequest(hold, peer, body)));
  }

  /** The shares as this device's person sees them: the host's state, or the replica's copy of what its host told it. */
  private shareState(project: RoomProject, hold: Hold): ShareState | null {
    if (project.host) return shareStateFor(project.host.state, project.personId, this.now());
    return hold.mirror;
  }

  /** A terminal's facts here: every grant on the host; on a replica, every grant of this person's own shares, else their own. */
  private terminalFactsHere(project: RoomProject, hold: Hold, id: string): Facts | null {
    if (project.host) {
      const f = terminalFacts(project.host.state, id, this.now());
      return f ? { ...f, revision: project.host.state.revisions[targetKey({ type: 'terminal', id })] ?? 0 } : null;
    }
    const v = hold.mirror?.terminals.find((t) => t.terminalId === id);
    if (!v) return null;
    const f = factsOfTerminalView(v);
    if (v.owner !== project.personId) f.grants = new Map([[project.personId, v.mine as 'read' | 'input']]);
    return { ...f, revision: v.revision };
  }

  /** The same for what a request is for: an offered preview, or a shared computer with the jobs each person may send. */
  private previewFactsHere(project: RoomProject, hold: Hold, id: string): Facts | null {
    if (kindOf(id) === 'compute') return this.computeFactsHere(project, hold, id);
    if (project.host) {
      const f = previewFacts(project.host.state, id, this.now());
      return f ? { ...f, revision: project.host.state.revisions[targetKey({ type: 'preview', id })] ?? 0 } : null;
    }
    const v = hold.mirror?.previews.find((x) => x.previewId === id);
    if (!v) return null;
    const f = factsOfPreviewView(v);
    if (v.owner !== project.personId) f.grants = new Map([[project.personId, 'interact' as const]]);
    return { ...f, revision: v.revision };
  }

  private computeFactsHere(project: RoomProject, hold: Hold, id: string): Facts | null {
    if (project.host) {
      const f = computeFacts(project.host.state, id, this.now());
      return f ? { ...f, revision: project.host.state.revisions[targetKey({ type: 'compute', id })] ?? 0 } : null;
    }
    const v = hold.mirror?.computes?.find((x) => x.computeId === id);
    if (!v) return null;
    const mine = v.owner === project.personId, grants = mine ? v.grants : [{ personId: project.personId, jobs: v.jobs }];
    return { ...factsOfComputeView({ ...v, grants }), jobs: new Map(grants.map((g) => [g.personId, g.jobs])), revision: v.revision };
  }

  /** Facts with the owner's own changes on this device applied while the host's record has not caught up with them. */
  private withOverride(f: Facts | null, o: Override | null): Facts | null {
    if (!f || !o || f.revision > o.rev) return f;
    const grants = new Map(f.grants);
    for (const p of o.revoked) grants.delete(p);
    for (const p of o.readOnly) if (grants.get(p) === 'input') grants.set(p, 'read');
    const lost = f.holder !== null && (o.revoked.has(f.holder) || o.readOnly.has(f.holder));
    const jobs = f.jobs && o.jobs?.size ? new Map([...f.jobs].map(([p, had]) => [p, had.filter((j) => o.jobs!.get(p)?.includes(j) ?? true)])) : f.jobs;
    return { ...f, grants, ...(jobs ? { jobs } : {}), holder: o.holderNull || lost ? null : f.holder };
  }

  private allows(f: Facts | null, person: PersonId, need: ShareNeed): boolean { return shareAllows(f, person, need); }

  /**
   * Whether this person may know of the share at all: its owner, or someone granted it. The host's engine holds every
   * record, but its person is answered as any other member is: a share not theirs and not granted to them does not exist.
   */
  private visible(f: Facts | null, person: PersonId): f is Facts {
    return !!f && (f.owner === person || f.grants.has(person));
  }

  /** The override to add to: the current one while the record has not moved, else a fresh one at this revision. */
  private nextOverride(prior: Override | null, rev: number): Override {
    if (prior && prior.rev === rev) return prior;
    return { rev, holderNull: false, revoked: new Set(), readOnly: new Set() };
  }

  private reasonLost(f: Facts | null): string {
    if (!f || f.stopped) return 'stopped';
    if (!f.ownerActive || !f.deviceOk) return 'host-lost';
    return 'revoked';
  }

  /**
   * Sends a frame to a device of this project. The host sends straight to it (stamping who it is from); a replica sends
   * through its host, naming the device it is for.
   */
  private sendTo(hold: Hold, project: RoomProject, dest: DeviceId, header: FrameHeader, body?: Uint8Array): Promise<unknown> {
    const lane = hold.lane;
    if (!lane) return Promise.reject(new Error('no lane'));
    if (project.role === 'host') {
      if (!lane.peers().includes(dest)) return Promise.reject(new Error('unreachable'));
      return lane.send(dest, encodeFrame({ ...header, to: undefined, from: header.from ?? project.deviceId, fp: header.fp ?? project.personId } as FrameHeader, body));
    }
    const host = lane.peers()[0];
    if (!host) return Promise.reject(new Error('unreachable'));
    return lane.send(host, encodeFrame({ ...header, to: dest, from: undefined, fp: undefined } as FrameHeader, body));
  }

  private reachable(hold: Hold, project: RoomProject, device: DeviceId): boolean {
    const peers = hold.lane?.peers() ?? [];
    return project.role === 'host' ? peers.includes(device) : peers.length > 0;
  }

  // ---------------------------------------------------------------- changes through the log

  private async submit(projectId: string, type: string, payload: unknown, call: OpCall, requestKey?: string): Promise<{ commandKey: string; durability: DurabilityState; code: string | null }> {
    const port = this.port();
    if (!port) throw new ShareRefusal('failed', 'The engine binding is not running.');
    const r = await port.submit({ projectId: projectId as never, type, payload: payload as never, ...(requestKey ? { requestKey } : {}) }, call);
    if (!r.ok) throw new ShareRefusal(BINDING_TO_SHARE[r.code] ?? 'failed', r.message);
    return { commandKey: r.commandKey, durability: r.durability, code: r.code };
  }

  private async write(projectId: string, type: string, payload: unknown, call: OpCall, requestKey?: string) {
    this.open(projectId);
    return { ok: true as const, ...(await this.submit(projectId, type, payload, call, requestKey)) };
  }

  /** An offer's id: from the request key when there is one (a retry names the same share), else random. */
  private newId(prefix: 'st' | 'sv' | 'sc', project: RoomProject, requestKey?: string): string {
    return `${prefix}_${requestKey ? createHash('sha256').update(`lattice-share\0${prefix}\0${project.projectId}\0${project.deviceId}\0${requestKey}`).digest('hex').slice(0, 32) : hex(16)}`;
  }

  // ---------------------------------------------------------------- ops: reading

  private async list(projectId: string) {
    const { project, hold } = this.open(projectId);
    if (!project.host && !hold.mirror) await this.refreshMirror(hold, project);
    const state = this.shareState(project, hold) ?? { terminals: [], previews: [] };
    const link = (w: Watch | Tunnel | undefined) => (w ? { status: w.status, reason: w.reason } : null);
    return {
      ok: true as const,
      terminals: state.terminals.slice(0, 64).map((t) => ({ ...t, offeredHere: hold.terminals.has(t.terminalId), watch: link(hold.watches.get(t.terminalId)) })),
      previews: state.previews.slice(0, 64).map((v) => {
        const tunnel = hold.tunnels.get(v.previewId);
        return { ...v, offeredHere: hold.previews.has(v.previewId), tunnel: tunnel ? { ...link(tunnel)!, port: tunnel.listener?.port ?? null } : null };
      }),
      computes: (state.computes ?? []).slice(0, 64).map((v) => ({ ...v, offeredHere: hold.previews.has(v.computeId), tunnel: link(hold.tunnels.get(v.computeId)) })),
    };
  }

  // ---------------------------------------------------------------- ops: terminals, the device that runs one

  private async offerTerminal(b: CollabBody<'share.terminal.offer'>, call: OpCall) {
    const { project, hold } = this.open(b.projectId);
    if (hold.terminals.size >= SHARE_LIMITS.terminalsPerProject) throw new ShareRefusal('limit', `This device offers at most ${SHARE_LIMITS.terminalsPerProject} terminals to a project.`);
    const terminalId = this.newId('st', project, b.requestKey);
    const r = await this.submit(b.projectId, 'share.terminal.offer', { terminalId, label: b.label }, call, b.requestKey);
    if (r.durability !== 'rejected' && !hold.terminals.has(terminalId)) {
      hold.terminals.set(terminalId, { id: terminalId, scrollback: '', offset: 0, viewers: new Map(), attribution: [], rate: new Map(), override: null });
      this.change(b.projectId, 'terminal', terminalId, 'record');
    }
    return { ok: true as const, terminalId, ...r };
  }

  private feed(b: CollabBody<'share.terminal.feed'>) {
    const { project, hold } = this.open(b.projectId);
    const t = hold.terminals.get(b.terminalId);
    if (!t) return { ok: true as const, accepted: false };
    if (b.kind === 'exit') {
      void this.endTerminal(hold, project, t, 'ended', true);
      return { ok: true as const, accepted: true };
    }
    if (b.kind === 'paint') {
      // a fresh screen from the Terminal panel's session (after it held this feed back): every viewer is painted afresh
      t.offset += b.data.length;
      t.scrollback = tail(b.data, SHARE_LIMITS.scrollbackChars);
      for (const v of t.viewers.values()) this.paint(hold, project, t, v);
      return { ok: true as const, accepted: true };
    }
    if (!b.data) return { ok: true as const, accepted: true };
    t.scrollback = tail(t.scrollback + b.data, SHARE_LIMITS.scrollbackChars);
    const at = t.offset;
    t.offset += b.data.length;
    const parts = pieces(b.data, SHARE_LIMITS.frameChars);
    for (const v of t.viewers.values()) {
      let o = at;
      for (const d of parts) { this.out(hold, project, t, v, o, d); o += d.length; }
    }
    return { ok: true as const, accepted: true };
  }

  /** One output frame to one viewer, unless it is held back: then it is painted afresh once its frames are written. */
  private out(hold: Hold, project: RoomProject, t: OfferedTerminal, v: Viewer, o: number, d: string): void {
    if (v.stale) return;
    if (v.inflight >= SHARE_LIMITS.inflightFrames) { v.stale = true; return; }
    this.counted(hold, project, t, v, { k: 't.out', s: t.id, o, d });
  }

  private paint(hold: Hold, project: RoomProject, t: OfferedTerminal, v: Viewer): void {
    v.paintAt = this.now();
    if (v.inflight >= SHARE_LIMITS.inflightFrames) { v.stale = true; return; }
    v.stale = false;
    this.counted(hold, project, t, v, { k: 't.paint', s: t.id, o: t.offset, d: tail(t.scrollback, SHARE_LIMITS.paintChars) });
  }

  private counted(hold: Hold, project: RoomProject, t: OfferedTerminal, v: Viewer, header: FrameHeader): void {
    v.inflight += 1;
    this.sendTo(hold, project, v.device, header).catch(() => undefined).finally(() => {
      v.inflight -= 1;
      // drained after being held back: a fresh paint instead of the backlog
      if (v.stale && v.inflight === 0 && t.viewers.get(v.device) === v) this.paint(hold, project, t, v);
    });
  }

  private runnerTerminalFacts(project: RoomProject, hold: Hold, t: OfferedTerminal): Facts | null {
    return this.withOverride(this.terminalFactsHere(project, hold, t.id), t.override);
  }

  private async grantTerminal(b: CollabBody<'share.terminal.grant'>, call: OpCall) {
    const { project, hold } = this.open(b.projectId);
    const t = hold.terminals.get(b.terminalId);
    if (t && b.access !== 'input') {
      // lowered on the device that runs it: in force here at once, before the host has the command
      t.override = this.nextOverride(t.override, this.terminalFactsHere(project, hold, t.id)?.revision ?? 0);
      (b.access === 'none' ? t.override.revoked : t.override.readOnly).add(b.personId);
      this.recheckTerminal(hold, project, t);
    }
    return this.write(b.projectId, 'share.terminal.grant', { terminalId: b.terminalId, personId: b.personId, access: b.access }, call, b.requestKey);
  }

  private async reclaim(b: CollabBody<'share.terminal.reclaim'>, call: OpCall) {
    const { project, hold } = this.open(b.projectId);
    const t = hold.terminals.get(b.terminalId);
    if (t) {
      // remote input stops here at once; the host's record follows
      t.override = this.nextOverride(t.override, this.terminalFactsHere(project, hold, t.id)?.revision ?? 0);
      t.override.holderNull = true;
      this.change(b.projectId, 'terminal', t.id, 'record');
    }
    return { ...(await this.write(b.projectId, 'share.terminal.reclaim', { terminalId: b.terminalId }, call, b.requestKey)), immediate: !!t };
  }

  private async stopTerminal(b: CollabBody<'share.terminal.stop'>, call: OpCall) {
    const { project, hold } = this.open(b.projectId);
    const t = hold.terminals.get(b.terminalId);
    if (t) await this.endTerminal(hold, project, t, 'stopped', false);
    return { ...(await this.write(b.projectId, 'share.terminal.stop', { terminalId: b.terminalId }, call, b.requestKey)), immediate: !!t };
  }

  /** This device stops running an offered terminal: viewers are told, the service lets go of its session. */
  private async endTerminal(hold: Hold, project: RoomProject, t: OfferedTerminal, reason: string, submitStop: boolean): Promise<void> {
    if (hold.terminals.get(t.id) !== t) return;
    hold.terminals.delete(t.id);
    for (const v of t.viewers.values()) void this.sendTo(hold, project, v.device, { k: 't.closed', s: t.id, r: reason }).catch(() => undefined);
    t.viewers.clear();
    this.events?.now({ event: 'share-terminal-ended', projectId: hold.projectId as never, terminalId: t.id, reason });
    this.change(hold.projectId, 'terminal', t.id, 'record');
    if (submitStop) {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 10_000);
      timer.unref?.();
      await this.submit(hold.projectId, 'share.terminal.stop', { terminalId: t.id }, { signal: ac.signal, deadline: this.now() + 10_000 }).catch(() => undefined).finally(() => clearTimeout(timer));
    }
  }

  /** Drops every viewer that may no longer watch, telling it why. */
  private recheckTerminal(hold: Hold, project: RoomProject, t: OfferedTerminal): void {
    const f = this.runnerTerminalFacts(project, hold, t);
    for (const v of [...t.viewers.values()]) {
      if (!this.reachable(hold, project, v.device)) { t.viewers.delete(v.device); continue; }
      if (this.allows(f, v.person, 'read')) continue;
      t.viewers.delete(v.device);
      void this.sendTo(hold, project, v.device, { k: 't.closed', s: t.id, r: this.reasonLost(f) }).catch(() => undefined);
    }
  }

  // ---------------------------------------------------------------- ops: terminals, the device that watches one

  private async watch(b: CollabBody<'share.terminal.watch'>) {
    const { project, hold } = this.open(b.projectId);
    const existing = hold.watches.get(b.terminalId);
    if (!b.on) {
      if (existing) {
        hold.watches.delete(b.terminalId);
        void this.sendTo(hold, project, existing.device, { k: 't.unwatch', s: b.terminalId }).catch(() => undefined);
      }
      return { ok: true as const, watch: null };
    }
    let f = this.terminalFactsHere(project, hold, b.terminalId);
    if (!f && !project.host) { await this.refreshMirror(hold, project); f = this.terminalFactsHere(project, hold, b.terminalId); }
    if (!this.visible(f, project.personId)) throw new ShareRefusal('not-found', 'There is no such offered terminal you can see.');
    if (f.deviceId === project.deviceId) throw new ShareRefusal('invalid', 'This terminal runs on this device: it is open in the Terminal panel here.');
    if (!this.allows(f, project.personId, 'read')) throw new ShareRefusal('not-allowed', 'Watching this terminal needs its owner\'s grant.');
    if (existing && existing.status !== 'disconnected') return { ok: true as const, watch: { status: existing.status, reason: existing.reason } };
    const w: Watch = { id: b.terminalId, device: f.deviceId, status: 'connecting', reason: null, buffer: existing?.buffer ?? '', base: existing?.base ?? 0, next: existing?.next ?? 0, askedAt: this.now(), asks: 1, repaintAt: 0 };
    hold.watches.set(b.terminalId, w);
    if (!this.reachable(hold, project, f.deviceId)) { w.status = 'disconnected'; w.reason = 'unreachable'; }
    else void this.sendTo(hold, project, f.deviceId, { k: 't.watch', s: b.terminalId }).catch(() => { w.status = 'disconnected'; w.reason = 'unreachable'; });
    return { ok: true as const, watch: { status: w.status, reason: w.reason } };
  }

  private read(b: CollabBody<'share.terminal.read'>) {
    const { hold } = this.open(b.projectId);
    const w = hold.watches.get(b.terminalId);
    if (!w) throw new ShareRefusal('not-found', 'This device does not watch that terminal.');
    const link = { status: w.status, reason: w.reason };
    const after = b.after;
    if (after === undefined || after < w.base || after > w.next) {
      const data = tail(w.buffer, SHARE_LIMITS.readChars);
      return { ok: true as const, watch: link, from: w.next - data.length, offset: w.next, reset: true, data };
    }
    const data = w.buffer.slice(after - w.base, after - w.base + SHARE_LIMITS.readChars);
    return { ok: true as const, watch: link, from: after, offset: after + data.length, reset: false, data };
  }

  private input(b: CollabBody<'share.terminal.input'>) {
    const { project, hold } = this.open(b.projectId);
    const f = this.terminalFactsHere(project, hold, b.terminalId);
    if (!this.visible(f, project.personId)) throw new ShareRefusal('not-found', 'There is no such offered terminal you can see.');
    if (f.deviceId === project.deviceId) throw new ShareRefusal('invalid', 'This terminal runs on this device: type in the Terminal panel here.');
    if (!this.allows(f, project.personId, 'input')) throw new ShareRefusal('not-allowed', 'Typing into this terminal needs its owner\'s input grant and input control.');
    if (!this.reachable(hold, project, f.deviceId)) throw new ShareRefusal('unreachable', 'The computer that runs this terminal cannot be reached now.');
    void this.sendTo(hold, project, f.deviceId, { k: 't.input', s: b.terminalId, d: b.data }).catch(() => undefined);
    return { ok: true as const, sent: true };
  }

  // ---------------------------------------------------------------- ops: previews

  private async offerPreview(b: CollabBody<'share.preview.offer'>, call: OpCall) {
    const { project, hold } = this.open(b.projectId);
    const ownPorts = [...this.holds.values()].flatMap((h) => [...[...h.tunnels.values()].map((t) => t.listener?.port), ...[...h.previews.values()].map((p) => (p.door ? p.port : undefined))].filter((p): p is number => !!p));
    if (b.reservedPorts.includes(b.port) || ownPorts.includes(b.port)) throw new ShareRefusal('not-allowed', 'That port is Lattice Aspect\'s own; it is never offered.');
    if ([...hold.previews.values()].filter((p) => !p.door).length >= SHARE_LIMITS.previewsPerProject) throw new ShareRefusal('limit', `This device offers at most ${SHARE_LIMITS.previewsPerProject} previews to a project.`);
    if (!(await somethingListens(b.port))) throw new ShareRefusal('not-found', `Nothing answers on 127.0.0.1 port ${b.port} on this computer.`);
    const previewId = this.newId('sv', project, b.requestKey);
    const r = await this.submit(b.projectId, 'share.preview.offer', { previewId, label: b.label, port: b.port }, call, b.requestKey);
    if (r.durability !== 'rejected' && !hold.previews.has(previewId)) {
      hold.previews.set(previewId, { id: previewId, port: b.port, streams: new Map(), opening: new Map(), override: null });
      this.change(b.projectId, 'preview', previewId, 'record');
    }
    return { ok: true as const, previewId, ...r };
  }

  private async grantPreview(b: CollabBody<'share.preview.grant'>, call: OpCall) {
    const { project, hold } = this.open(b.projectId);
    const p = hold.previews.get(b.previewId);
    if (p && !b.interact) {
      p.override = this.nextOverride(p.override, this.previewFactsHere(project, hold, p.id)?.revision ?? 0);
      p.override.revoked.add(b.personId);
      this.recheckPreview(hold, project, p);
    }
    return this.write(b.projectId, 'share.preview.grant', { previewId: b.previewId, personId: b.personId, interact: b.interact }, call, b.requestKey);
  }

  private async stopPreview(b: CollabBody<'share.preview.stop'>, call: OpCall) {
    const { project, hold } = this.open(b.projectId);
    const p = hold.previews.get(b.previewId);
    if (p) this.endPreview(hold, project, p, 'stopped');
    return { ...(await this.write(b.projectId, 'share.preview.stop', { previewId: b.previewId }, call, b.requestKey)), immediate: !!p };
  }

  // ---------------------------------------------------------------- ops: shared computers

  private async offerCompute(b: CollabBody<'share.compute.offer'>, call: OpCall) {
    const { project, hold } = this.open(b.projectId);
    if (!(await somethingListens(b.port))) throw new ShareRefusal('failed', 'Lattice Aspect\'s own door for shared jobs is not open.');
    const computeId = this.newId('sc', project, b.requestKey);
    const r = await this.submit(b.projectId, 'share.compute.offer', { computeId, label: b.label }, call, b.requestKey);
    if (r.durability !== 'rejected') {
      hold.previews.set(computeId, hold.previews.get(computeId) ?? { id: computeId, port: b.port, door: b.key, streams: new Map(), opening: new Map(), override: null });
      this.change(b.projectId, 'compute', computeId, 'record');
    }
    return { ok: true as const, computeId, ...r };
  }

  /** The door again after a restart: only for a computer this very device shared, and still does. */
  private async attachCompute(b: CollabBody<'share.compute.attach'>) {
    const { project, hold } = this.open(b.projectId);
    let f = this.previewFactsHere(project, hold, b.computeId);
    if (!f && !project.host) { await this.refreshMirror(hold, project); f = this.previewFactsHere(project, hold, b.computeId); }
    if (!f || f.owner !== project.personId || f.deviceId !== project.deviceId || f.stopped) throw new ShareRefusal('not-found', 'This computer does not share that any more.');
    const had = hold.previews.get(b.computeId);
    if (had && had.port === b.port && had.door === b.key) return { ok: true as const, attached: false };
    if (had) Object.assign(had, { port: b.port, door: b.key });
    else hold.previews.set(b.computeId, { id: b.computeId, port: b.port, door: b.key, streams: new Map(), opening: new Map(), override: null });
    this.change(b.projectId, 'compute', b.computeId, 'state');
    return { ok: true as const, attached: true };
  }

  private async grantCompute(b: CollabBody<'share.compute.grant'>, call: OpCall) {
    const { project, hold } = this.open(b.projectId);
    const p = hold.previews.get(b.computeId);
    // what is taken away is gone here at once; what is given waits for the project's record
    if (p) {
      p.override = this.nextOverride(p.override, this.previewFactsHere(project, hold, p.id)?.revision ?? 0);
      if (!b.jobs.length) p.override.revoked.add(b.personId);
      else (p.override.jobs ??= new Map()).set(b.personId, b.jobs);
      this.recheckPreview(hold, project, p);
    }
    return this.write(b.projectId, 'share.compute.grant', { computeId: b.computeId, personId: b.personId, jobs: b.jobs }, call, b.requestKey);
  }

  private async openCompute(b: CollabBody<'share.compute.open'>) {
    const { project, hold } = this.open(b.projectId);
    let f = this.previewFactsHere(project, hold, b.computeId);
    if (!f && !project.host) { await this.refreshMirror(hold, project); f = this.previewFactsHere(project, hold, b.computeId); }
    if (!this.visible(f, project.personId)) throw new ShareRefusal('not-found', 'There is no such shared computer you can see.');
    if (f.deviceId === project.deviceId) throw new ShareRefusal('invalid', 'This is that computer.');
    if (!this.allows(f, project.personId, 'use')) throw new ShareRefusal('not-allowed', 'That computer is not shared with you any more.');
    if (!this.reachable(hold, project, f.deviceId)) throw new ShareRefusal('unreachable', 'That computer cannot be reached now.');
    const existing = hold.tunnels.get(b.computeId);
    if (existing?.listener && existing.key && existing.status !== 'disconnected') return { ok: true as const, port: existing.listener.port, key: existing.key };
    if (existing) { await this.closeTunnel(hold, existing, 'closed', false); hold.tunnels.delete(b.computeId); }
    if ([...this.holds.values()].reduce((n, h) => n + h.tunnels.size, 0) >= SHARE_LIMITS.tunnelsPerEngine) throw new ShareRefusal('limit', `At most ${SHARE_LIMITS.tunnelsPerEngine} previews and shared computers are open on this device at once.`);
    const tunnel: Tunnel = { id: b.computeId, key: randomBytes(32).toString('base64url'), device: f.deviceId, listener: null, status: 'live', reason: null, streams: new Map() };
    hold.tunnels.set(b.computeId, tunnel);
    try {
      tunnel.listener = await createPreviewListener({
        onRequest: (req, res) => {
          // the key stands first in the path, so whatever runtime an agent uses only needs the address; another program on
          // this computer that finds the port is not this person's Lattice Aspect
          const at = /^\/([A-Za-z0-9_-]{43})(\/.*)$/.exec(req.url ?? '');
          if (!at || !sameKey(at[1], tunnel.key!)) { res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' }); res.end('This port is for Lattice Aspect only.'); return; }
          req.url = at[2];
          this.downstream(hold, project, tunnel, req, res, null, null);
        },
        onUpgrade: (_req, socket) => { socket.end('HTTP/1.1 400 Bad Request\r\nconnection: close\r\n\r\n'); },
      });
    } catch {
      hold.tunnels.delete(b.computeId);
      throw new ShareRefusal('failed', 'A loopback port for that computer could not be opened.');
    }
    this.change(b.projectId, 'compute', b.computeId, 'state');
    return { ok: true as const, port: tunnel.listener.port, key: tunnel.key! };
  }

  private endPreview(hold: Hold, project: RoomProject, p: OfferedPreview, reason: string): void {
    if (hold.previews.get(p.id) !== p) return;
    hold.previews.delete(p.id);
    for (const [key, s] of [...p.streams]) {
      p.streams.delete(key);
      s.stream.destroy();
      void this.sendTo(hold, project, s.viewer, { k: 'p.reset', s: p.id, id: key.split('|')[1]!, r: reason }).catch(() => undefined);
    }
    this.change(hold.projectId, kindOf(p.id), p.id, 'record');
  }

  private recheckPreview(hold: Hold, project: RoomProject, p: OfferedPreview): void {
    const f = this.withOverride(this.previewFactsHere(project, hold, p.id), p.override);
    for (const [key, s] of [...p.streams]) {
      if (this.allows(f, s.person, needOf(p.id)) && this.reachable(hold, project, s.viewer)) continue;
      p.streams.delete(key);
      s.stream.destroy();
      void this.sendTo(hold, project, s.viewer, { k: 'p.reset', s: p.id, id: key.split('|')[1]!, r: this.reasonLost(f) === 'revoked' ? 'not-allowed' : this.reasonLost(f) }).catch(() => undefined);
    }
  }

  private async openTunnel(b: CollabBody<'share.preview.open'>) {
    const { project, hold } = this.open(b.projectId);
    let f = this.previewFactsHere(project, hold, b.previewId);
    if (!f && !project.host) { await this.refreshMirror(hold, project); f = this.previewFactsHere(project, hold, b.previewId); }
    if (!this.visible(f, project.personId)) throw new ShareRefusal('not-found', 'There is no such offered preview you can see.');
    if (f.deviceId === project.deviceId) throw new ShareRefusal('invalid', 'This preview runs on this device: open it at its own address here.');
    if (!this.allows(f, project.personId, 'interact')) throw new ShareRefusal('not-allowed', 'This preview needs its owner\'s grant to interact with it.');
    const existing = hold.tunnels.get(b.previewId);
    if (existing?.listener && existing.status !== 'disconnected') return { ok: true as const, port: existing.listener.port, url: `http://127.0.0.1:${existing.listener.port}/` };
    if (existing) { await this.closeTunnel(hold, existing, 'closed', false); hold.tunnels.delete(b.previewId); }
    const open = [...this.holds.values()].reduce((n, h) => n + h.tunnels.size, 0);
    if (open >= SHARE_LIMITS.tunnelsPerEngine) throw new ShareRefusal('limit', `At most ${SHARE_LIMITS.tunnelsPerEngine} previews are open on this device at once; close one first.`);
    const tunnel: Tunnel = { id: b.previewId, device: f.deviceId, listener: null, status: 'live', reason: null, streams: new Map() };
    hold.tunnels.set(b.previewId, tunnel);
    try {
      tunnel.listener = await createPreviewListener({
        onRequest: (req, res) => this.downstream(hold, project, tunnel, req, res, null, null),
        onUpgrade: (req, socket, head) => this.downstream(hold, project, tunnel, req, null, socket, head),
      });
    } catch {
      hold.tunnels.delete(b.previewId);
      throw new ShareRefusal('failed', 'A loopback port for the preview could not be opened.');
    }
    this.change(b.projectId, 'preview', b.previewId, 'state');
    return { ok: true as const, port: tunnel.listener.port, url: `http://127.0.0.1:${tunnel.listener.port}/` };
  }

  private downstream(hold: Hold, project: RoomProject, tunnel: Tunnel, req: http.IncomingMessage, res: http.ServerResponse | null, socket: Duplex | null, head: Buffer | null): void {
    if (tunnel.status === 'disconnected' || tunnel.streams.size >= SHARE_LIMITS.streamsPerTunnel) {
      const text = tunnel.key ? computeRefusal(tunnel.status === 'disconnected' ? 'host-lost' : 'too-many') : tunnel.status === 'disconnected' ? 'This preview is disconnected.' : 'Too many requests to this preview are open at once.';
      if (res) { res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' }); res.end(text); } else socket?.end(`HTTP/1.1 503 Service Unavailable\r\nconnection: close\r\n\r\n${text}`);
      return;
    }
    const id = hex(8);
    let ended = false;
    const options = {
      send: (out: PreviewOut, body?: Uint8Array) => { void this.sendTo(hold, project, tunnel.device, { ...out, s: tunnel.id, id } as FrameHeader, body).catch(() => stream.destroy()); },
      onClose: () => { ended = true; tunnel.streams.delete(id); },
      ...(tunnel.key ? { strip: COMPUTE_HEADER.prefix, refusal: computeRefusal, idleMs: SHARE_LIMITS.computeIdleMs } : {}),
    };
    const stream: PreviewStream = res ? startDownstream(req, res, options) : startDownstreamUpgrade(req, socket!, head!, options);
    // one refused before it began (headers larger than are carried) has ended already
    if (!ended) tunnel.streams.set(id, stream);
  }

  private async closeTunnel(hold: Hold, t: Tunnel, reason: string, keep: boolean): Promise<void> {
    t.status = 'disconnected';
    t.reason = reason;
    for (const s of [...t.streams.values()]) s.destroy();
    t.streams.clear();
    const listener = t.listener;
    t.listener = null;
    await listener?.close().catch(() => undefined);
    if (keep) this.change(hold.projectId, kindOf(t.id), t.id, 'state');
  }

  // ---------------------------------------------------------------- the lane

  /** The host answers a member's request for the shares that member may see; nothing else is asked this way. */
  private onRequest(hold: Hold, peer: DeviceId, body: Uint8Array): Uint8Array {
    const project = this.project(hold.projectId);
    if (!project?.host || !isStateRequest(body)) { hold.lane?.strike(peer); throw new Error('That is not a request this lane answers.'); }
    const person = personOfDevice(project.host.state, peer, this.now());
    const state: ShareState = person ? shareStateFor(project.host.state, person, this.now()) : { terminals: [], previews: [] };
    return new TextEncoder().encode(JSON.stringify(state));
  }

  private onFrame(hold: Hold, peer: DeviceId, bytes: Uint8Array): void {
    const lane = hold.lane;
    const project = this.project(hold.projectId);
    if (!lane || !project) return;
    const f = decodeFrame(bytes);
    if (!f) { lane.strike(peer); return; }
    const h = f.header;
    if (project.host) {
      // a member never says who a frame is from: the host knows by whom it came
      if (h.from || h.fp) { lane.strike(peer); return; }
      const person = personOfDevice(project.host.state, peer, this.now());
      if (!person) return;
      const dest = h.to ?? project.deviceId;
      if (dest !== project.deviceId) { this.forward(hold, project, peer, person, dest, h, f.body); return; }
      this.deliver(hold, project, peer, person, h, f.body);
      return;
    }
    // on a replica every frame comes from its host, which says whom it is from
    if (!h.from || !h.fp || (h.to && h.to !== project.deviceId)) { lane.strike(peer); return; }
    this.deliver(hold, project, h.from, h.fp, h, f.body);
  }

  /**
   * The host passes a frame between two members after checking it: the share exists and is live, the frame goes to or
   * comes from the device that runs it, and the viewer holds the grant the frame needs. A frame it will not pass is
   * dropped; a watch or an open it will not pass is answered, so the viewer knows.
   */
  private forward(hold: Hold, project: RoomProject, origin: DeviceId, person: PersonId, dest: DeviceId, h: FrameHeader, body: Uint8Array): void {
    const lane = hold.lane!;
    const state = project.host!.state, now = this.now();
    const terminal = h.k.startsWith('t.');
    const facts = terminal ? terminalFacts(state, h.s, now) : kindOf(h.s) === 'compute' ? computeFacts(state, h.s, now) : previewFacts(state, h.s, now), grant = needOf(h.s);
    const destPerson = personOfDevice(state, dest, now);
    const refuse = (r: string) => {
      if (h.k === 't.watch') void lane.send(origin, encodeFrame({ k: 't.closed', s: h.s as never, r, from: dest, fp: facts?.owner ?? person } as FrameHeader)).catch(() => undefined);
      if (h.k === 'p.open') void lane.send(origin, encodeFrame({ k: 'p.reset', s: h.s as never, id: (h as { id: string }).id, r, from: dest, fp: facts?.owner ?? person } as FrameHeader)).catch(() => undefined);
    };
    if (!facts || !destPerson) return refuse('not-allowed');
    let ok = false;
    if (TO_RUNNER.has(h.k)) {
      const need: ShareNeed | null = h.k === 't.unwatch' ? null : h.k === 't.input' ? 'input' : h.k === 'p.open' ? grant : 'read';
      ok = dest === facts.deviceId && (need === null || shareAllows(facts, person, need));
      if (ok && h.k === 'p.open') {
        const open = [...hold.forwards.values()].filter((x) => x.share === h.s).length;
        if (open >= SHARE_LIMITS.streamsPerShare || hold.forwards.size >= 1024) return refuse('too-many');
        hold.forwards.set(`${origin}|${h.id}`, { share: h.s, viewer: origin, runner: dest, at: now });
      }
      if (ok && h.k === 't.watch') { let m = hold.routes.get(h.s); if (!m) hold.routes.set(h.s, (m = new Map())); m.set(origin, dest); }
      if (h.k === 't.unwatch') hold.routes.get(h.s)?.delete(origin);
    } else if (TO_VIEWER.has(h.k)) {
      ok = origin === facts.deviceId && (h.k === 't.closed' || shareAllows(facts, destPerson, terminal ? 'read' : grant));
      if (ok && h.k === 'p.head') ok = hold.forwards.get(`${dest}|${h.id}`)?.runner === origin;
      if (h.k === 't.closed') hold.routes.get(h.s)?.delete(dest);
    } else if (EITHER_WAY.has(h.k)) {
      const id = (h as { id: string }).id;
      const fromRunner = origin === facts.deviceId;
      const key = fromRunner ? `${dest}|${id}` : `${origin}|${id}`;
      const fw = hold.forwards.get(key);
      ok = !!fw && fw.share === h.s && (fromRunner ? fw.runner === origin && fw.viewer === dest : fw.viewer === origin && fw.runner === dest)
        && (h.k === 'p.reset' || shareAllows(facts, fromRunner ? destPerson : person, grant));
      if (fw) fw.at = now;
      if (ok && (h.k === 'p.reset' || (h.k === 'p.end' && fromRunner))) hold.forwards.delete(key);
    }
    if (!ok) return refuse('not-allowed');
    if (!lane.peers().includes(dest)) return refuse('unreachable');
    const waiting = hold.inflight.get(dest) ?? 0;
    // a device that is not taking its frames: output is dropped (the viewer sees the gap and asks for a fresh paint)
    if (waiting >= SHARE_LIMITS.forwardInflight) {
      if (h.k.startsWith('p.') && h.k !== 'p.reset') {
        const id = (h as { id: string }).id, key = origin === facts.deviceId ? `${dest}|${id}` : `${origin}|${id}`;
        hold.forwards.delete(key);
        for (const [to, from, fp] of [[origin, dest, destPerson], [dest, origin, person]] as const) void lane.send(to, encodeFrame({ k: 'p.reset', s: h.s as never, id, r: 'too-many', from, fp } as FrameHeader)).catch(() => undefined);
      }
      return;
    }
    hold.inflight.set(dest, waiting + 1);
    void lane.send(dest, encodeFrame({ ...h, to: undefined, from: origin, fp: person } as FrameHeader, body.byteLength ? body : undefined)).catch(() => undefined).finally(() => {
      const n = (hold.inflight.get(dest) ?? 1) - 1;
      if (n <= 0) hold.inflight.delete(dest); else hold.inflight.set(dest, n);
    });
  }

  /** A frame for this device: as the device that runs a share, or as the one that watches or views it. */
  private deliver(hold: Hold, project: RoomProject, origin: DeviceId, person: PersonId, h: FrameHeader, body: Uint8Array): void {
    switch (h.k) {
      case 't.watch': case 't.unwatch': case 't.repaint': case 't.input': return void this.runnerTerminalFrame(hold, project, origin, person, h);
      case 't.out': case 't.paint': case 't.closed': return this.watcherFrame(hold, project, origin, h);
      case 'p.open': return void this.runnerOpen(hold, project, origin, person, h);
      default: {
        const id = (h as { id: string }).id;
        const offered = hold.previews.get(h.s);
        // an open still being checked (its grant asked of the host again): what follows it waits, bounded
        const waiting = offered?.opening.get(`${origin}|${id}`);
        if (waiting) { if (waiting.length < 8) waiting.push({ h: h as PreviewIn, body: body.slice() }); return; }
        const runnerSide = offered?.streams.get(`${origin}|${id}`);
        if (runnerSide) {
          if (h.k !== 'p.reset' && !this.allows(this.withOverride(this.previewFactsHere(project, hold, h.s), offered!.override), person, needOf(h.s))) {
            offered!.streams.delete(`${origin}|${id}`);
            runnerSide.stream.destroy();
            void this.sendTo(hold, project, origin, { k: 'p.reset', s: h.s as never, id, r: 'not-allowed' } as FrameHeader).catch(() => undefined);
            return;
          }
          runnerSide.stream.frame(h as PreviewIn, body);
          return;
        }
        const tunnel = hold.tunnels.get(h.s);
        if (tunnel && tunnel.device === origin) tunnel.streams.get(id)?.frame(h as PreviewIn, body);
      }
    }
  }

  private async runnerTerminalFrame(hold: Hold, project: RoomProject, origin: DeviceId, person: PersonId, h: Extract<FrameHeader, { k: 't.watch' | 't.unwatch' | 't.repaint' | 't.input' }>): Promise<void> {
    const t = hold.terminals.get(h.s);
    if (!t) {
      if (h.k === 't.watch') void this.sendTo(hold, project, origin, { k: 't.closed', s: h.s, r: 'stopped' }).catch(() => undefined);
      return;
    }
    if (h.k === 't.unwatch') { t.viewers.delete(origin); return; }
    const need: ShareNeed = h.k === 't.input' ? 'input' : 'read';
    let f = this.runnerTerminalFacts(project, hold, t);
    // a replica's copy may not have the grant the host just took: ask once more before refusing
    if (!this.allows(f, person, need) && !project.host && h.k === 't.watch') {
      await this.refreshMirror(hold, project);
      if (hold.terminals.get(h.s) !== t) return;
      f = this.runnerTerminalFacts(project, hold, t);
    }
    if (!this.allows(f, person, need)) {
      if (h.k === 't.watch') void this.sendTo(hold, project, origin, { k: 't.closed', s: h.s, r: this.reasonLost(f) === 'revoked' ? 'not-allowed' : this.reasonLost(f) }).catch(() => undefined);
      return;
    }
    if (h.k === 't.watch') {
      let v = t.viewers.get(origin);
      if (!v) { v = { device: origin, person, inflight: 0, stale: false, paintAt: 0 }; t.viewers.set(origin, v); }
      this.paint(hold, project, t, v);
      return;
    }
    if (h.k === 't.repaint') {
      const v = t.viewers.get(origin);
      if (v && this.now() - v.paintAt >= 500) this.paint(hold, project, t, v);
      return;
    }
    // input: taken only within the sender's budget, attributed, then handed to the service for the session
    const now = this.now();
    let r = t.rate.get(origin);
    if (!r || now - r.at >= 1000) { r = { at: now, n: 0 }; t.rate.set(origin, r); }
    if (r.n + h.d.length > SHARE_LIMITS.inputPerSecond) return;
    r.n += h.d.length;
    t.attribution.push({ personId: person, deviceId: origin, at: now, chars: h.d.length });
    if (t.attribution.length > SHARE_LIMITS.attribution) t.attribution.splice(0, t.attribution.length - SHARE_LIMITS.attribution);
    this.events?.now({ event: 'share-terminal-input', projectId: hold.projectId as never, terminalId: t.id, data: h.d, personId: person, deviceId: origin });
  }

  private watcherFrame(hold: Hold, project: RoomProject, origin: DeviceId, h: Extract<FrameHeader, { k: 't.out' | 't.paint' | 't.closed' }>): void {
    const w = hold.watches.get(h.s);
    if (!w || w.device !== origin) return;
    if (h.k === 't.closed') {
      w.status = 'disconnected';
      w.reason = h.r;
      this.change(hold.projectId, 'terminal', w.id, 'state');
      return;
    }
    if (w.status === 'disconnected') return;
    if (h.k === 't.paint') {
      w.buffer = tail(h.d, SHARE_LIMITS.scrollbackChars);
      w.next = h.o;
      w.base = h.o - w.buffer.length;
      if (w.status !== 'live') { w.status = 'live'; w.reason = null; this.change(hold.projectId, 'terminal', w.id, 'state'); }
      this.change(hold.projectId, 'terminal', w.id, 'output');
      return;
    }
    const end = h.o + h.d.length;
    if (end <= w.next) return;
    if (h.o > w.next) {
      // a gap (the host dropped output this device did not take): ask for a fresh paint, at most once a second
      if (this.now() - w.repaintAt >= 1000) { w.repaintAt = this.now(); void this.sendTo(hold, project, w.device, { k: 't.repaint', s: w.id }).catch(() => undefined); }
      return;
    }
    w.buffer = w.buffer + h.d.slice(w.next - h.o);
    w.next = end;
    if (w.buffer.length > SHARE_LIMITS.scrollbackChars) { w.buffer = tail(w.buffer, SHARE_LIMITS.scrollbackChars); w.base = w.next - w.buffer.length; }
    this.change(hold.projectId, 'terminal', w.id, 'output');
  }

  private async runnerOpen(hold: Hold, project: RoomProject, origin: DeviceId, person: PersonId, h: Extract<FrameHeader, { k: 'p.open' }>): Promise<void> {
    const p = hold.previews.get(h.s);
    const refuse = (r: string) => void this.sendTo(hold, project, origin, { k: 'p.reset', s: h.s, id: h.id, r }).catch(() => undefined);
    if (!p) return refuse('stopped');
    const key = `${origin}|${h.id}`;
    if (p.streams.has(key) || p.opening.has(key) || (p.door && h.u)) return refuse('protocol');
    const mine = [...p.streams.values()].filter((s) => s.viewer === origin).length;
    if (p.streams.size + p.opening.size >= SHARE_LIMITS.streamsPerShare || mine >= SHARE_LIMITS.streamsPerTunnel) return refuse('too-many');
    let f = this.withOverride(this.previewFactsHere(project, hold, p.id), p.override);
    const queued: Array<{ h: PreviewIn; body: Uint8Array }> = [];
    if (!this.allows(f, person, needOf(p.id)) && !project.host) {
      // a replica's copy may not have the grant the host just took: ask once more, holding what follows the open
      p.opening.set(key, queued);
      try { await this.refreshMirror(hold, project); } finally { p.opening.delete(key); }
      if (hold.previews.get(h.s) !== p) return refuse('stopped');
      f = this.withOverride(this.previewFactsHere(project, hold, p.id), p.override);
    }
    if (!this.allows(f, person, needOf(p.id))) return refuse(this.reasonLost(f) === 'revoked' ? 'not-allowed' : this.reasonLost(f));
    const stream = startUpstream({
      port: p.port,
      open: { k: 'p.open', m: h.m, p: h.p, h: p.door ? this.stamped(p, h.h, f!, person, origin) : h.h, u: h.u },
      ...(p.door ? { idleMs: SHARE_LIMITS.computeIdleMs } : {}),
      send: (out, body) => { void this.sendTo(hold, project, origin, { ...out, s: p.id, id: h.id } as FrameHeader, body).catch(() => { p.streams.delete(key); stream.destroy(); }); },
      onClose: () => { if (p.streams.get(key)?.stream === stream) p.streams.delete(key); },
    });
    p.streams.set(key, { viewer: origin, person, stream });
    for (const q of queued) stream.frame(q.h, q.body);
  }

  /** A job's headers for the door: none of the sender's own by those names, then its key and who asks, as the project knows them. */
  private stamped(p: OfferedPreview, sent: ReadonlyArray<[string, string]>, f: Facts, person: PersonId, device: DeviceId): Array<[string, string]> {
    const H = COMPUTE_HEADER;
    // the owner's own other devices hold no grant: they may send any job
    const jobs = person === f.owner ? ['text', 'picture', 'video'] : f.jobs?.get(person) ?? [];
    return [...sent.filter(([n]) => !n.toLowerCase().startsWith(H.prefix)), [H.key, p.door!], [H.share, p.id], [H.person, person], [H.device, device], [H.jobs, jobs.join(',')]];
  }

  // ---------------------------------------------------------------- following each project

  private async refreshMirror(hold: Hold, project: RoomProject): Promise<void> {
    if (project.host) return;
    if (hold.mirrorAsking) return hold.mirrorAsking;
    const lane = hold.lane, host = lane?.peers()[0];
    if (!lane || !host) return;
    hold.mirrorAsking = (async () => {
      try {
        const answer = await lane.request(host, `share-state-${++this.requests}`, STATE_REQUEST, 5_000);
        const parsed = shareStateSchema.safeParse(JSON.parse(new TextDecoder().decode(answer)));
        if (parsed.success) { hold.mirror = parsed.data; hold.mirrorAt = this.now(); }
      } catch { /* asked again on the next turn */ }
      finally { hold.mirrorAsking = null; }
    })();
    return hold.mirrorAsking;
  }

  private tick(): void {
    if (this.stopping) return;
    const port = this.port();
    if (!port) return;
    const open = new Set<string>();
    for (const project of port.projects()) {
      open.add(project.projectId);
      if (project.replica && !project.replica.copy) continue;
      try { this.follow(project, this.holdFor(project)); } catch (error) { this.say(`Following a project's shares failed (${(error as Error)?.name ?? 'Error'}).`); }
    }
    for (const [id, hold] of [...this.holds]) if (!open.has(id)) { this.holds.delete(id); void this.teardown(hold, 'stopped-sharing'); }
  }

  private follow(project: RoomProject, hold: Hold): void {
    const now = this.now();
    if (!hold.lane) this.subscribe(hold);
    // a replica asks its host again when an event of a share arrived, and every few seconds besides
    if (project.replica) {
      const items = project.replica.copyItems as readonly { k: string; event?: { type: string } }[];
      let changed = items !== hold.items;
      if (!changed) for (let i = hold.itemsRead; i < items.length; i++) if (items[i]!.k === 'event' && isShareType(items[i]!.event!.type)) { changed = true; break; }
      hold.items = items;
      hold.itemsRead = items.length;
      if (changed || !hold.mirror || now - hold.mirrorAt >= (this.o.mirrorEveryMs ?? 5_000)) void this.refreshMirror(hold, project).then(() => this.recheckAll(project, hold));
    }
    this.recheckAll(project, hold);
    // the host: forwarded watches and streams whose other end went are ended for the one that is left
    if (project.host && hold.lane) {
      const peers = new Set(hold.lane.peers());
      for (const [share, viewers] of hold.routes) {
        for (const [viewer, runner] of [...viewers]) {
          if (!peers.has(viewer)) { viewers.delete(viewer); continue; }
          if (runner !== project.deviceId && !peers.has(runner)) {
            viewers.delete(viewer);
            void hold.lane.send(viewer, encodeFrame({ k: 't.closed', s: share as never, r: 'host-lost', from: runner, fp: project.personId } as FrameHeader)).catch(() => undefined);
          }
        }
        if (viewers.size === 0) hold.routes.delete(share);
      }
      for (const [key, fw] of [...hold.forwards]) {
        const gone = !peers.has(fw.viewer) ? fw.runner : !peers.has(fw.runner) ? fw.viewer : null;
        if (!gone && now - fw.at < SHARE_LIMITS.wsIdleMs) continue;
        hold.forwards.delete(key);
        if (gone && peers.has(gone)) void hold.lane.send(gone, encodeFrame({ k: 'p.reset', s: fw.share as never, id: key.split('|')[1]!, r: 'host-lost', from: gone === fw.viewer ? fw.runner : fw.viewer, fp: project.personId } as FrameHeader)).catch(() => undefined);
      }
    }
  }

  /** Everything this device runs, watches and views, checked against the shares as they are now. */
  private recheckAll(project: RoomProject, hold: Hold): void {
    const now = this.now();
    const state = this.shareState(project, hold);
    // records: a change of anything this person may see is said once (ids only)
    if (state) {
      const seen = new Map<string, string>();
      for (const t of state.terminals) seen.set(t.terminalId, JSON.stringify(t));
      for (const v of state.previews) seen.set(v.previewId, JSON.stringify(v));
      for (const v of state.computes ?? []) seen.set(v.computeId, JSON.stringify(v));
      for (const [id, json] of seen) if (hold.seen.get(id) !== json) this.change(hold.projectId, kindOf(id), id, 'record');
      for (const id of hold.seen.keys()) if (!seen.has(id)) this.change(hold.projectId, kindOf(id), id, 'record');
      hold.seen = seen;
      // shares this device ran before and no longer runs (the engine restarted): stopped, once, after a moment's grace
      if (now - hold.openedAt >= (this.o.orphanGraceMs ?? 5_000)) {
        for (const t of state.terminals) if (t.deviceId === project.deviceId && !t.stopped && !hold.terminals.has(t.terminalId) && !hold.orphansAsked.has(t.terminalId)) { hold.orphansAsked.add(t.terminalId); this.background(hold.projectId, 'share.terminal.stop', { terminalId: t.terminalId }); }
        for (const v of state.previews) if (v.deviceId === project.deviceId && !v.stopped && !hold.previews.has(v.previewId) && !hold.orphansAsked.has(v.previewId)) { hold.orphansAsked.add(v.previewId); this.background(hold.projectId, 'share.preview.stop', { previewId: v.previewId }); }
      }
    }
    for (const t of [...hold.terminals.values()]) {
      const f = this.terminalFactsHere(project, hold, t.id);
      // stopped from another of the owner's devices, or its owner's device no longer authorised
      if (f && (f.stopped || !f.ownerActive || !f.deviceOk)) { void this.endTerminal(hold, project, t, f.stopped ? 'stopped' : 'host-lost', false); continue; }
      this.recheckTerminal(hold, project, t);
    }
    for (const p of [...hold.previews.values()]) {
      const f = this.previewFactsHere(project, hold, p.id);
      if (f && (f.stopped || !f.ownerActive || !f.deviceOk)) { this.endPreview(hold, project, p, f.stopped ? 'stopped' : 'host-lost'); continue; }
      this.recheckPreview(hold, project, p);
    }
    for (const w of hold.watches.values()) {
      if (w.status === 'disconnected') continue;
      const f = this.terminalFactsHere(project, hold, w.id);
      let reason: string | null = null;
      if (!this.reachable(hold, project, w.device)) reason = 'host-lost';
      else if (state && !this.allows(f, project.personId, 'read')) reason = this.reasonLost(f);
      else if (w.status === 'connecting' && now - w.askedAt >= 4_000) {
        if (w.asks >= 3) reason = 'unreachable';
        else { w.asks += 1; w.askedAt = now; void this.sendTo(hold, project, w.device, { k: 't.watch', s: w.id }).catch(() => undefined); }
      }
      if (reason) { w.status = 'disconnected'; w.reason = reason; this.change(hold.projectId, 'terminal', w.id, 'state'); }
    }
    for (const t of hold.tunnels.values()) {
      if (t.status === 'disconnected') continue;
      const f = this.previewFactsHere(project, hold, t.id);
      const reason = !this.reachable(hold, project, t.device) ? 'host-lost' : state && !this.allows(f, project.personId, needOf(t.id)) ? this.reasonLost(f) : null;
      if (reason) void this.closeTunnel(hold, t, reason, true);
    }
  }

  /** A command this service sends by itself (stopping a share this device no longer runs); its outcome is the log's. */
  private background(projectId: string, type: string, payload: unknown): void {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 10_000);
    timer.unref?.();
    void this.submit(projectId, type, payload, { signal: ac.signal, deadline: this.now() + 10_000 }).catch(() => undefined).finally(() => clearTimeout(timer));
  }

  /** The project closes here (or the engine stops): viewers are told, tunnels close, the service lets go of its sessions. */
  private async teardown(hold: Hold, reason: string): Promise<void> {
    if (this.holds.get(hold.projectId) === hold) this.holds.delete(hold.projectId);
    // the binding no longer lists a project it is closing; its lane is still up until the close finishes
    const project: RoomProject | null = hold.project;
    for (const t of [...hold.terminals.values()]) {
      hold.terminals.delete(t.id);
      if (project) for (const v of t.viewers.values()) void this.sendTo(hold, project, v.device, { k: 't.closed', s: t.id, r: reason }).catch(() => undefined);
      this.events?.now({ event: 'share-terminal-ended', projectId: hold.projectId as never, terminalId: t.id, reason });
    }
    for (const p of [...hold.previews.values()]) {
      hold.previews.delete(p.id);
      for (const [key, s] of p.streams) {
        s.stream.destroy();
        if (project) void this.sendTo(hold, project, s.viewer, { k: 'p.reset', s: p.id, id: key.split('|')[1]!, r: reason } as FrameHeader).catch(() => undefined);
      }
    }
    for (const w of hold.watches.values()) { w.status = 'disconnected'; w.reason = reason; }
    await Promise.allSettled([...hold.tunnels.values()].map((t) => this.closeTunnel(hold, t, reason, false)));
    for (const u of hold.unsubscribe.splice(0)) u();
    hold.lane = null;
  }
}

/** The offered terminals and previews as an engine service (registered after the room in ENGINE_SERVICES). */
export function shareService(o: ShareServiceOptions = {}): EngineService & { readonly engine: unknown } {
  const engine = new ShareEngine(o);
  return {
    name: 'share',
    engine,
    register: (registrar) => engine.register(registrar),
    start: () => engine.start(),
    stop: () => engine.stop(),
  };
}
