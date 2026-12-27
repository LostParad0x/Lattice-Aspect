import type { DeviceId, SharedProjectId } from '../../../shared/collab/ids.js';
import type { ProjectState } from '../../../shared/collab/records.js';
import type { InvitationPayload } from '../../../shared/collab/sync.js';
import {
  HOSTING_LIMITS, MOVE_STEP_LABEL, type HostingStatus, type LaneReply, type LaneRequest, type ReconcileItem, type RecoveryReport, type TransferPayload,
} from '../../../shared/collab/hosting.js';
import type { RandomSource } from '../core/bytes.js';
import { holderProblem, hostingExt } from '../core/commands-hosting.js';
import { artifactsExt } from '../core/commands-artifacts.js';
import type { ProjectContent } from './content.js';
import { ProjectLog, type SubmitResult } from '../core/log.js';
import { own } from '../core/maps.js';
import type { CollabLogStore } from '../core/store.js';
import type { HostSession } from '../session/host.js';
import type { LocalIdentity } from '../session/local.js';
import type { AuthorityChange, HostMovedReply, ReplicaSession, ReplicaStore } from '../session/replica.js';
import { ask, decodeLaneRequest, encodeLane, refusedReply, type HostingLane } from './lane.js';
import { eventAt, storeHead } from './log-copy.js';
import { MoveDestination, MoveSource, type RecordHolder } from './move.js';
import { checkSuperseded, divergentAfter, inspectReplica, recoverFromReplica } from './recovery.js';
import { StandbyCopy, StandbyFeed } from './standby.js';
import { emptyHostingRecord, type HostingRecord, type HostingStore } from './store.js';

/**
 * One shared project on one device, across its hosting roles (package 7A). It holds the 2C session the device needs now
 * and switches between them as the log says:
 *
 * - `host`: the device the log's authority names. A `HostSession` on the full log, the standby feed, and a planned
 *   move's source steps.
 * - `replica`: a member's device. A `ReplicaSession`; when the log names this device as the standby (or a move copies
 *   the project here), a `StandbyCopy` of the whole log beside it, and a move's destination steps. When the transfer
 *   event is in its own log, it opens as the host.
 * - `retired`: a device that gave up hosting in this lineage. A `ReplicaSession` of the new host, answering any member
 *   that still asks it with where hosting went. Its own log refuses every command on it, also after a restart.
 * - `superseded`: an old host whose lineage was recovered elsewhere (it checked the owner's signed recovery). It hosts
 *   nothing and accepts nothing; what it kept accepting went to the recovered host as reconciliation input. Its person
 *   may join the recovered continuation as a replica.
 *
 * The role is decided from the stores alone at every open, so a restart at any step resumes where the log and the hosting
 * record say. Like the sessions it owns no socket, file or timer: the binding (or a test) gives it a transport, a hosting
 * lane, stores, a clock and a random source, and calls `tick()`.
 */

export type HostingRole = 'host' | 'replica' | 'retired' | 'superseded';

export type HostingJoin = { invitation?: InvitationPayload | string; project?: { projectId: SharedProjectId; host: { peerId: DeviceId; addrs: string[] } } };

/**
 * How the node gets its sessions and its lane: the binding's own (which attach the project's transport again for each,
 * ending the connections made under the session that is gone), or a test's. A connection made under a session that is
 * gone is unknown to the new one, so each opener ends the project's existing connections first and each peer connects
 * again to whichever session now answers.
 */
export interface HostingSessions {
  /**
   * Closes whatever session is open and opens the host session on the full log. `prepare` runs between the two (with the
   * project's other services let go of it): a move's destination makes its staged document records live there.
   */
  openHost(prepare?: () => void): HostSession;
  /** Closes whatever session is open and opens a replica session; null when there is nothing to follow. */
  openReplica(input: { join?: HostingJoin; redirect: () => HostMovedReply | null; onAuthority: (change: AuthorityChange) => void }): ReplicaSession | null;
  /** Closes whatever session is open (a superseded host). */
  closeAll(): void;
  /** The project's hosting lane now (it changes when the transport is attached again); null while there is none. */
  lane(): HostingLane | null;
}

export interface HostingNodeOptions {
  projectId: SharedProjectId;
  sessions: HostingSessions;
  /** The project's full log on this device (the host's, a standby's copy, a retired host's own). */
  logStore: CollabLogStore;
  replicaStore: ReplicaStore;
  hostingStore: HostingStore;
  clock: () => number;
  random: RandomSource;
  local: LocalIdentity;
  app: string;
  /** For a replica with nothing stored yet: the invitation, or (a member's other device) the project and its host. */
  join?: HostingJoin;
  /**
   * The sessions the caller already opened (the binding opens a project's session itself): the node takes them and decides
   * its role from them and the log, instead of opening its own.
   */
  adopt?: { host: HostSession | null; replica: ReplicaSession | null };
  /** Whether `tick()` also ticks the sessions (false where the caller ticks them itself). */
  ticksSessions?: boolean;
  /** Where this device is reached: named to members when it becomes the host. */
  addrs: () => string[];
  /** Why this device cannot take hosting now (storage, say), or null. */
  readiness?: () => string | null;
  /** Told after every change of role, synchronously, after the new session opened. */
  onRole?: (role: HostingRole) => void;
  /** Package 7C: the project's documents and files on this device, which a move carries (null where there are none). */
  content?: ProjectContent | null;
  /** Labels of members, for the candidates the page offers. */
  labelOf?: (personId: string) => string | null;
}

const SUPERSEDE_EVERY_MS = 5000;
/** How long a host whose fence is written waits for the destination to take it before it retires anyway. */
const RETIRE_GRACE_MS = 10_000;
const STANDBY_PROBE_MS = 30_000;

export class HostingNode {
  role: HostingRole = 'replica';
  host: HostSession | null = null;
  replica: ReplicaSession | null = null;
  private feed: StandbyFeed | null = null;
  private copy: StandbyCopy | null = null;
  private source: MoveSource | null = null;
  private readonly dest: MoveDestination;
  private record: HostingRecord;
  /** The lane as the node's parts use it: whatever lane the sessions give at the moment of each call. */
  private readonly lane: HostingLane;
  /** On a retired device: where hosting went, for the redirect its replica answers with. */
  private moved: HostMovedReply | null = null;
  private promotePending = false;
  private retirePending = false;
  private closeAllPending = false;
  private fencedAt: number | null = null;
  private closed = false;
  private itemsSeen = 0;
  private probeAt = 0;
  private supersedeAt = 0;
  private supersedeInFlight = false;
  private readonly o: HostingNodeOptions;

  constructor(o: HostingNodeOptions) {
    this.o = o;
    this.record = o.hostingStore.load() ?? emptyHostingRecord();
    const unreachable = () => Object.assign(new Error('The project has no connection now.'), { code: 'not-connected' });
    this.lane = {
      get localPeer() { return o.local.device.deviceId; },
      request: (peer, id, body, timeoutMs) => { const l = o.sessions.lane(); return l ? l.request(peer, id, body, timeoutMs) : Promise.reject(unreachable()); },
      onRequest: () => () => {},
      connect: (peer, addrs) => { const l = o.sessions.lane(); return l?.connect ? l.connect(peer, addrs) : Promise.reject(unreachable()); },
    };
    const rec: RecordHolder = { get: () => this.record, update: (change) => this.update(change) };
    this.dest = new MoveDestination({
      projectId: o.projectId, localDevice: o.local.device.deviceId, store: o.logStore, lane: this.lane, rec, clock: o.clock, app: o.app,
      expectedSource: () => (this.role === 'replica' ? this.replica?.authority?.hostDeviceId ?? null : null), readiness: o.readiness, addrs: o.addrs,
      sourceAddrs: () => [...(this.replica?.hostAddrs ?? [])], content: o.content ?? null,
      onAccepted: () => { this.promotePending = true; },
    });
    if (o.adopt) this.adoptSessions(o.adopt);
    else this.open();
  }

  /**
   * Takes sessions the caller opened (at the project's opening, or after it restarted a host with a new delegation): the
   * role follows from them and the log, and the hosting parts are made for it. Called again, it only swaps the references.
   */
  adoptSessions(s: { host: HostSession | null; replica: ReplicaSession | null }): void {
    this.host = s.host;
    this.replica = s.replica;
    if (this.record.superseded) { this.role = 'superseded'; return; }
    if (this.host) {
      this.feed ??= new StandbyFeed({ store: this.o.logStore, state: () => this.host?.state ?? (this.peek() as ProjectState), clock: this.o.clock, onPosition: (seq) => this.host?.setStandbyPosition(seq) });
      this.source ??= this.makeSource(null);
      this.source.setSubmit((type, payload) => this.hostSubmit(type, payload));
      this.role = 'host';
      return;
    }
    const state = this.peek();
    if (state && this.retiredHere(state)) {
      this.moved = this.movedFrom(state);
      this.source ??= this.makeSource(null);
      this.role = 'retired';
    } else {
      this.role = 'replica';
    }
  }

  /** What a retired device's replica answers every request with (the binding wires it into the session's `redirect`). */
  redirect(): HostMovedReply | null { return this.role === 'retired' ? this.moved : null; }

  /** Whether a peer is a device of an active member in this device's own log (a retired host lets those reach it, for the redirect). */
  knowsDevice(peer: DeviceId): boolean {
    const state = this.peek();
    const rec = state ? own(state.devices, peer) : undefined;
    return !!rec && !!state && own(state.members, rec.personId)?.status === 'active';
  }

  private retiredHere(state: Readonly<ProjectState>): boolean {
    return hostingExt(state).retired.some((r) => r.deviceId === this.device && r.incarnationId === state.authority.incarnationId);
  }

  private hostSubmit(type: string, payload: unknown): SubmitResult {
    return this.host ? this.host.submitLocal(type, payload) : { kind: 'refused', refusal: { status: 'refused', code: 'not-host', detail: 'This device does not host the project now.', reconcile: false } };
  }

  private get device(): DeviceId { return this.o.local.device.deviceId; }

  private update(change: (r: HostingRecord) => void): void {
    const next = structuredClone(this.record);
    change(next);
    // the store first, then the memory: a failed write changes neither
    this.o.hostingStore.save(next);
    this.record = next;
  }

  /** The full log as this device holds it, read fresh (null when it holds none or it does not open). */
  private peek(): Readonly<ProjectState> | null {
    if (storeHead(this.o.logStore).seq === 0) return null;
    try {
      const log = ProjectLog.open(this.o.logStore, { localDeviceId: this.device });
      return log.readOnlyReason ? null : log.state;
    } catch { return null; }
  }

  // ---------------------------------------------------------------- roles

  private open(): void {
    if (this.record.superseded) { this.setRole('superseded'); return; }
    const state = this.peek();
    if (state && state.authority.hostDeviceId === this.device) { this.openHost(); return; }
    if (state && this.retiredHere(state)) { this.openRetired(state); return; }
    this.openReplica();
  }

  private setRole(role: HostingRole): void {
    this.role = role;
    try { this.o.onRole?.(role); } catch { /* the binding's own fault */ }
  }

  private openHost(): void {
    this.replica = null;
    // package 7C: a move's destination makes the document records it was sent live just before it hosts them
    this.host = this.o.sessions.openHost(() => { try { this.o.content?.applyStaged(); } catch { /* the records stay staged and are tried at the next open */ } });
    this.feed = new StandbyFeed({ store: this.o.logStore, state: () => this.host?.state ?? (this.peek() as ProjectState), clock: this.o.clock, onPosition: (seq) => this.host?.setStandbyPosition(seq) });
    this.source = this.makeSource((type, payload) => this.hostSubmit(type, payload));
    this.setRole('host');
  }

  private makeSource(submit: ((type: string, payload: unknown) => SubmitResult) | null): MoveSource {
    return new MoveSource({
      projectId: this.o.projectId, localDevice: this.device, store: this.o.logStore, lane: this.lane, clock: this.o.clock, content: this.o.content ?? null,
      rec: { get: () => this.record, update: (change) => this.update(change) },
      state: () => this.host?.state ?? this.peek(), submit,
      // the fence is written: the host session stays open (its log takes nothing more) while the transfer event goes to
      // the destination over the connection it already has, and this device retires once the destination holds it, or
      // after a grace period if it cannot be reached (the destination then asks for it)
      onFenced: () => { this.fencedAt = this.o.clock(); },
      onAccepted: () => { this.update((r) => { if (r.source) r.source.step = 'retired'; }); if (this.role === 'host') this.retirePending = true; },
    });
  }

  /** The fence is written: this device stops hosting at once and follows the new host, answering stragglers with where it went. */
  private retire(): void {
    const state = this.peek();
    this.feed = null;
    if (!state) { this.host?.close(); this.host = null; return; }
    this.openRetired(state);
  }

  /** Where hosting went from this device: its own transfer, the last such event of its log, or the log's authority. */
  private movedFrom(state: Readonly<ProjectState>): HostMovedReply {
    let transfer: TransferPayload | null = null;
    for (let seq = state.head.seq; seq >= 1 && seq > state.head.seq - 64; seq--) {
      const e = eventAt(this.o.logStore, seq);
      if (e?.type === 'hosting.transfer' && (e.payload as TransferPayload).from === this.device) { transfer = e.payload as TransferPayload; break; }
    }
    const authority = transfer ? { incarnationId: transfer.incarnationId, epoch: transfer.nextEpoch, hostDeviceId: transfer.to } : { incarnationId: state.authority.incarnationId, epoch: state.authority.epoch, hostDeviceId: state.authority.hostDeviceId };
    return { t: 'host-moved', projectId: this.o.projectId, authority, host: { peerId: authority.hostDeviceId, addrs: [...(transfer?.addrs ?? [])] }, detail: 'Hosting of this project moved to another device.' };
  }

  private openRetired(state: Readonly<ProjectState>): void {
    const moved = this.movedFrom(state);
    this.moved = moved;
    const to = moved.host.peerId, addrs = moved.host.addrs;
    // a replica copy kept from before this device hosted names an older host: it follows the new one instead
    const loaded = this.o.replicaStore.load().meta;
    if (loaded && (loaded.host.peerId !== to || loaded.authority?.epoch !== moved.authority.epoch)) {
      this.o.replicaStore.saveMeta({ ...loaded, host: { peerId: to, addrs: [...addrs], rendezvous: null }, authority: { ...moved.authority }, joined: true, invitation: null, ended: null });
    }
    this.source ??= this.makeSource(null);
    this.source.setSubmit(null);
    this.role = 'retired';
    this.openReplica({ project: { projectId: this.o.projectId, host: { peerId: to, addrs: [...addrs] } } });
    this.setRole('retired');
  }

  private openReplica(join = this.o.join): void {
    this.host = null;
    this.replica = this.o.sessions.openReplica({ ...(join ? { join } : {}), redirect: () => this.redirect(), onAuthority: (change) => this.onAuthority(change) });
    this.itemsSeen = 0;
    if (this.role !== 'retired') this.setRole('replica');
  }

  /** The replica's report of a change of host (the binding wires it into the session's `onAuthority`). */
  onAuthority(change: AuthorityChange): void {
    // hosting moved here: this device opens as the host once the transfer event is in its own log (the destination's
    // steps take it, from the source's push or by asking); never on the replica's word alone
    if (change.kind === 'here' && this.peek()?.authority.hostDeviceId === this.device) this.promotePending = true;
  }

  /** The transfer event is in this device's own log: the replica and the standby copy stop, the project opens as its host. */
  private promote(): void {
    this.promotePending = false;
    if (this.peek()?.authority.hostDeviceId !== this.device) return;
    this.copy?.stop();
    this.copy = null;
    this.openHost();
  }

  // ---------------------------------------------------------------- time

  tick(): void {
    if (this.closed) return;
    if (this.closeAllPending) { this.closeAllPending = false; this.o.sessions.closeAll(); }
    // a host whose own log names another device (the fence is written) retires after the grace period at the latest
    if (this.role === 'host' && this.host && this.host.state.authority.hostDeviceId !== this.device) {
      this.fencedAt ??= this.o.clock();
      if (this.o.clock() - this.fencedAt >= RETIRE_GRACE_MS) this.retirePending = true;
    }
    if (this.retirePending) { this.retirePending = false; this.fencedAt = null; this.retire(); }
    if (this.promotePending) this.promote();
    if (this.o.ticksSessions !== false) {
      this.host?.tick();
      this.replica?.tick();
    }
    this.source?.tick();
    this.dest.tick();
    if (this.role === 'replica') this.followStandby();
    this.copy?.tick();
    if (this.role === 'host') { this.deliverSupersede(); this.refreshContent(); }
  }

  /** Whether the log names this device as the standby, from the events its replica receives (and a probe now and then). */
  private followStandby(): void {
    const r = this.replica;
    if (!r) return;
    const items = r.copyItems;
    if (items.length < this.itemsSeen) this.itemsSeen = 0;
    let me: boolean | null = null;
    for (let i = this.itemsSeen; i < items.length; i++) {
      const it = items[i]!;
      if (it.k === 'event' && it.event.type === 'hosting.standby.set') me = (it.event.payload as { deviceId: string | null }).deviceId === this.device;
      if (it.k === 'event' && it.event.type === 'hosting.transfer' && (it.event.payload as TransferPayload).to === this.device) me = false;
    }
    this.itemsSeen = items.length;
    if (me !== null && me !== this.record.standbyMe) this.update((rec) => { rec.standbyMe = me!; });
    const now = this.o.clock();
    const probe = !this.record.standbyMe && now >= this.probeAt;
    if (probe) this.probeAt = now + STANDBY_PROBE_MS;
    if ((this.record.standbyMe || probe) && !this.copy) {
      this.copy = new StandbyCopy({
        store: this.o.logStore, lane: this.lane, projectId: this.o.projectId, clock: this.o.clock,
        hostPeer: () => (this.replica && this.replica.state === 'connected' ? this.replica.hostPeer : null),
        onHeard: (hostHead, at) => { if (!this.record.standby || hostHead !== this.record.standby.hostHead || at - this.record.standby.heardAt > 5000) this.update((rec) => { rec.standby = { hostHead, heardAt: at }; }); },
      });
    }
    if (this.copy && this.copy.lastProblem?.code === 'not-standby') {
      this.copy.stop();
      this.copy = null;
      if (this.record.standbyMe) this.update((rec) => { rec.standbyMe = false; });
    }
  }

  /** On a recovered host: reach the old host with the owner's proof, until it says it stopped and sends what it kept. */
  private deliverSupersede(): void {
    const r = this.record.recovered;
    if (!r || r.delivered || this.supersedeInFlight || this.o.clock() < this.supersedeAt) return;
    this.supersedeInFlight = true;
    this.supersedeAt = this.o.clock() + SUPERSEDE_EVERY_MS;
    const lane = this.lane, old = r.from.hostDeviceId;
    void (async () => {
      try { await lane.connect?.(old, r.from.addrs); } catch { return; }
      const reply = await ask(lane, old, { t: 'superseded', projectId: this.o.projectId, command: r.proof.command, signature: r.proof.signature, delegation: r.proof.delegation, addrs: this.o.addrs().slice(0, 8) });
      if (reply.t !== 'superseded-ok' || this.closed) return;
      this.update((rec) => {
        if (!rec.recovered) return;
        rec.recovered.delivered = true;
        const have = new Set(rec.reconcile.map((i) => `${i.incarnationId}:${i.seq}`));
        for (const e of reply.divergent) {
          if (have.has(`${e.incarnationId}:${e.seq}`) || rec.reconcile.length >= HOSTING_LIMITS.reconcileItems) continue;
          rec.reconcile.push({
            id: `rc_${Buffer.from(this.o.random(16)).toString('hex')}`, incarnationId: e.incarnationId, seq: e.seq, type: e.type,
            actor: { personId: e.actor.personId, deviceId: e.actor.deviceId }, issuedAt: e.issuedAt, payload: e.payload, status: 'pending', decidedBy: null, outcome: null,
          });
        }
      });
    })().finally(() => { this.supersedeInFlight = false; });
  }

  // ---------------------------------------------------------------- the hosting lane

  /** The hosting lane's requests for this project (whoever holds the lane registers this as its handler). */
  async onLane(peer: DeviceId, body: Uint8Array): Promise<Uint8Array> {
    if (this.closed) return encodeLane(refusedReply('stopped', 'This project is closed on this device.'));
    const decoded = decodeLaneRequest(body);
    if (!decoded.ok) return encodeLane(refusedReply('malformed', decoded.reason));
    try { return encodeLane(await this.handle(peer, decoded.value)); }
    catch (error) { return encodeLane(refusedReply('failed', `This device could not handle that: ${(error as Error).message}`)); }
  }

  private async handle(peer: DeviceId, req: LaneRequest): Promise<LaneReply> {
    if (req.projectId !== this.o.projectId) return refusedReply('unknown-project', 'This device holds no such project.');
    switch (req.t) {
      case 'standby-pull':
        return this.feed && this.role === 'host' ? this.feed.handlePull(peer, req) : refusedReply('not-host', 'This device does not host the project.');
      case 'move-status':
        return this.source ? this.source.status(req.moveId) : refusedReply('no-move', 'This device is not moving the project.');
      case 'superseded':
        return this.onSuperseded(peer, req);
      default:
        return this.dest.handle(peer, req);
    }
  }

  /** The old host's side: the owner's signed recovery of this lineage, from a point in this device's own history. */
  private onSuperseded(peer: DeviceId, req: Extract<LaneRequest, { t: 'superseded' }>): LaneReply {
    const state = this.host?.state ?? this.peek();
    if (!state) return refusedReply('no-project', 'This device holds no copy of the project.');
    const checked = checkSuperseded({ state, store: this.o.logStore, local: this.device, peer, req });
    if (!checked.ok) return refusedReply(checked.code, checked.detail);
    const divergent = divergentAfter(this.o.logStore, checked.payload.checkpoint.seq, HOSTING_LIMITS.reconcileItems);
    if (!this.record.superseded) {
      this.update((r) => { r.superseded = { by: checked.payload.newIncarnationId, byDevice: checked.byDevice, byAddrs: [...req.addrs], at: this.o.clock(), checkpointSeq: checked.payload.checkpoint.seq, divergent: divergent.events.length }; });
      // it stops hosting at once (its session takes nothing more); the rest is closed on the next tick, after this answer
      this.host?.close();
      this.feed = null;
      this.source = null;
      this.host = null;
      this.replica = null;
      this.closeAllPending = true;
      this.setRole('superseded');
    }
    return { t: 'superseded-ok', divergent: divergent.events, truncated: divergent.truncated };
  }

  // ---------------------------------------------------------------- what the owner and members do

  private submit(type: string, payload: unknown): { ok: boolean; code: string | null; detail: string | null } {
    if (this.host) {
      const r = this.host.submitLocal(type, payload);
      if (r.kind === 'refused') return { ok: false, code: r.refusal.code, detail: r.refusal.detail };
      return r.outcome.status === 'accepted' ? { ok: true, code: null, detail: null } : { ok: false, code: r.outcome.code, detail: r.outcome.detail };
    }
    if (this.replica && this.role === 'replica') {
      try {
        const s = this.replica.submit(type, payload);
        return { ok: s.durability !== 'rejected', code: s.reason?.code ?? null, detail: s.reason?.detail ?? null };
      } catch (error) {
        return { ok: false, code: (error as { code?: string }).code ?? 'failed', detail: (error as Error).message };
      }
    }
    return { ok: false, code: 'not-member', detail: 'This device cannot change the project now.' };
  }

  chooseStandby(deviceId: DeviceId | null) { return this.submit('hosting.standby.set', { deviceId }); }

  /** This device says it can keep the whole project, so the owner may choose it as the standby or move hosting to it. */
  offerDevice() { return this.submit('hosting.device.ready', { addrs: this.o.addrs().slice(0, 8) }); }

  /**
   * Starts a planned move to a device. On the host the destination is asked first (its readiness and where it is
   * reached), so a device that cannot take the project is refused before any change pauses; from a member's device the
   * owner's command goes to the host, whose source steps ask the destination after the barrier and cancel if it cannot.
   */
  async moveTo(to: DeviceId): Promise<{ ok: boolean; code: string | null; detail: string | null; moveId: string | null }> {
    const moveId = `mv_${Buffer.from(this.o.random(16)).toString('hex')}`;
    let addrs: string[] = [];
    if (this.host) {
      const a = this.host.state.authority;
      const content = this.o.content ? (await this.o.content.contents(this.host.state)).held : undefined;
      const reply = await ask(this.lane, to, { t: 'move-preflight', projectId: this.o.projectId, moveId, from: this.device, epoch: a.epoch, incarnationId: a.incarnationId, ...(content ? { content } : {}) });
      if (reply.t === 'refused') return { ok: false, code: reply.code, detail: reply.code === 'unreachable' || reply.code === 'not-connected' ? 'That device is not connected to this project now.' : reply.detail, moveId: null };
      if (reply.t !== 'preflight') return { ok: false, code: 'unexpected', detail: 'The device answered with something else.', moveId: null };
      if (!reply.ok) return { ok: false, code: 'not-ready', detail: reply.reasons.join(' '), moveId: null };
      addrs = reply.addrs;
    }
    const r = this.submit('hosting.move.begin', { moveId, to, addrs });
    return { ...r, moveId: r.ok ? moveId : null };
  }

  cancelMove() {
    const move = this.currentMove();
    if (!move) return { ok: false, code: 'no-move', detail: 'No move is in progress.' };
    return this.submit('hosting.move.cancel', { moveId: move.moveId, reason: 'Cancelled by the owner.' });
  }

  private currentMove(): { moveId: string } | null {
    const state = this.host?.state ?? this.peek();
    return state ? hostingExt(state).move : null;
  }

  /**
   * What recovering from this device's copy would do, and what it holds of the project's documents and files (package 7C):
   * each document's coverage here against the last checkpoint the log recorded for it, and the files the log names that
   * this device does not hold. Those are known missing; work that never reached this device is not known at all.
   */
  async inspectRecovery(): Promise<RecoveryReport> {
    const report = inspectReplica({ store: this.o.logStore, local: this.o.local, record: this.record, projectId: this.o.projectId });
    const content = this.o.content, state = this.peek();
    if (!content || !state) return report;
    const documents = content.documents(state).map((d) => ({
      docId: d.docId, path: d.path, held: d.coverage ? { epoch: d.coverage.epoch, lastSeq: d.coverage.lastSeq, entries: d.coverage.entries } : null,
      checkpointSeq: d.checkpointSeq, knownMissing: d.coverage === null ? true : d.checkpointSeq !== null && d.coverage.lastSeq < d.checkpointSeq,
    }));
    const files = await content.contents(state);
    const lengths = new Map<string, number>();
    for (const a of Object.values(artifactsExt(state).artifacts)) for (const v of Object.values(a.versions)) lengths.set(v.h, v.l);
    return { ...report, documents, content: { referenced: files.held.length + files.notHeld.length, missing: files.notHeld.length, missingBytes: files.notHeld.reduce((n, f) => n + (lengths.get(f.hash) ?? 0), 0) } };
  }

  /** Package 7C: what the project's documents and files are on this host, refreshed now and then (it reads the blob store). */
  private contentSummary: HostingStatus['content'] | undefined;
  private contentAt = 0;
  private refreshContent(): void {
    const content = this.o.content, state = this.host?.state;
    if (!content || !state || this.o.clock() < this.contentAt) return;
    this.contentAt = this.o.clock() + 5000;
    void content.contents(state).then((files) => {
      this.contentSummary = { documents: content.documents(state).length, blobs: files.held.length, blobBytes: files.held.reduce((n, f) => n + f.length, 0), notHeld: files.notHeld.length };
    }, () => undefined);
  }

  /** Devices of active members the log knows, each with whether it could hold the project and, if not, why. */
  private candidates(state: Readonly<ProjectState>): NonNullable<HostingStatus['candidates']> {
    const out: NonNullable<HostingStatus['candidates']> = [];
    for (const d of Object.values(state.devices)) {
      if (d.deviceId === this.device) continue;
      const m = own(state.members, d.personId);
      if (!m || m.status !== 'active') continue;
      const problem = holderProblem(state, d.deviceId);
      out.push({ deviceId: d.deviceId, personId: d.personId, label: this.o.labelOf?.(d.personId) ?? m.label ?? 'A member', ready: problem === null, reason: problem });
      if (out.length >= 64) break;
    }
    return out;
  }

  /** "Recover this project from this replica": a new incarnation here, then this device opens as its host. */
  recover(): { ok: true; incarnationId: string } | { ok: false; reasons: string[] } {
    if (this.role !== 'replica') return { ok: false, reasons: ['Only a member\'s device holding a replica recovers the project.'] };
    const from = { addrs: [...(this.replica?.hostAddrs ?? [])] };
    this.copy?.stop();
    this.copy = null;
    const result = recoverFromReplica({ store: this.o.logStore, local: this.o.local, record: this.record, projectId: this.o.projectId, random: this.o.random, now: this.o.clock(), addrs: this.o.addrs() });
    if (!result.ok) return result;
    this.update((r) => {
      r.recovered = { from: { ...result.payload.from, addrs: from.addrs }, incarnationId: result.incarnationId, at: this.o.clock(), knownMissing: result.payload.knownMissing, proof: result.proof, delivered: false };
      r.standbyMe = false;
    });
    this.openHost();
    return { ok: true, incarnationId: result.incarnationId };
  }

  recognise(incarnationId: string) { return this.replica?.recognise(incarnationId) ?? { ok: false as const, code: 'stopped' as const, detail: 'No replica.' }; }

  repoint(host: { peerId: DeviceId; addrs: string[] }) { return this.replica?.repoint(host) ?? { ok: false, code: 'no-replica', detail: 'This device is not following a host.' }; }

  /** A superseded old host's person joins the recovered continuation as a replica of the device that recovered it. */
  joinRecovered(): { ok: boolean; detail: string | null } {
    const s = this.record.superseded;
    if (this.role !== 'superseded' || !s) return { ok: false, detail: 'This device was not superseded.' };
    if (this.replica) return { ok: true, detail: null };
    const loaded = this.o.replicaStore.load().meta;
    if (loaded) this.o.replicaStore.saveMeta({ ...loaded, host: { peerId: s.byDevice, addrs: [...s.byAddrs], rendezvous: null }, authority: null, recognised: s.by, offered: null, joined: true, invitation: null, ended: null, cursor: null });
    // the replica opener ends the connection the recovered host made while this device still hosted, and dials its own
    this.role = 'superseded';
    this.host = null;
    this.replica = this.o.sessions.openReplica({ join: { project: { projectId: this.o.projectId, host: { peerId: s.byDevice, addrs: [...s.byAddrs] } } }, redirect: () => null, onAuthority: () => undefined });
    this.setRole('superseded');
    return { ok: true, detail: null };
  }

  reconcileItems(): readonly ReconcileItem[] { return this.record.reconcile; }

  /** A person compares an item a returning host kept and accepts it (as a new command here, with its own checks) or dismisses it. */
  decideReconcile(id: string, accept: boolean): { ok: boolean; detail: string | null; item: ReconcileItem | null } {
    const item = this.record.reconcile.find((i) => i.id === id);
    if (!item) return { ok: false, detail: 'There is no such item.', item: null };
    if (item.status !== 'pending') return { ok: false, detail: 'That item was already decided.', item };
    if (!this.host) return { ok: false, detail: 'Only the project\'s host decides what to take from the old host.', item };
    let outcome: ReconcileItem['outcome'] = null;
    if (accept) {
      const r = this.host.submitLocal(item.type, item.payload);
      outcome = r.kind === 'refused' ? { status: 'refused', code: r.refusal.code } : r.outcome.status === 'accepted' ? { status: 'accepted', code: null } : { status: 'rejected', code: r.outcome.code };
    }
    this.update((rec) => { const x = rec.reconcile.find((i) => i.id === id); if (x) Object.assign(x, { status: accept ? 'accepted' : 'dismissed', decidedBy: this.o.local.personId, outcome }); });
    return { ok: true, detail: null, item: this.record.reconcile.find((i) => i.id === id) ?? null };
  }

  status(): HostingStatus {
    const state = this.host?.state ?? this.peek();
    const ext = state ? hostingExt(state) : null;
    const authority = this.host ? this.host.state.authority : this.replica?.authority ?? (state ? state.authority : null);
    const standby = this.feed?.health() ?? { deviceId: ext?.standby?.deviceId ?? null, personId: ext?.standby?.personId ?? null, state: ext?.standby ? 'absent' as const : 'none' as const, missing: null, lastSeenAt: null, reason: null };
    const durability = this.role !== 'host' ? 'unknown' : standby.state === 'current' ? 'full' : 'reduced';
    const src = this.record.source, dst = this.record.destination;
    const move = src && src.step !== 'retired' && src.step !== 'cancelled' && src.step !== 'accepted'
      ? { moveId: src.moveId, to: src.to, from: this.device, step: src.step, label: MOVE_STEP_LABEL[src.step], reason: src.reason }
      : dst && dst.step !== 'accepted' && dst.step !== 'cancelled'
        ? { moveId: dst.moveId, to: this.device, from: dst.from, step: dst.step, label: MOVE_STEP_LABEL[dst.step], reason: null }
        : src ? { moveId: src.moveId, to: src.to, from: this.device, step: src.step, label: MOVE_STEP_LABEL[src.step], reason: src.reason } : null;
    const role: HostingStatus['role'] = this.role === 'host' ? (this.record.recovered ? 'recovered' : 'host') : this.role === 'replica' ? (this.copy ? 'standby' : 'replica') : this.role;
    return {
      projectId: this.o.projectId, role, authority: authority ? { incarnationId: authority.incarnationId, epoch: authority.epoch, hostDeviceId: authority.hostDeviceId } : null,
      durability, standby, move, lineage: ext ? [...ext.lineage] : [],
      recovered: this.record.recovered ? { from: this.record.recovered.from.hostDeviceId, at: this.record.recovered.at, knownMissing: this.record.recovered.knownMissing, fenced: false } : null,
      superseded: this.record.superseded ? { by: this.record.superseded.by, at: this.record.superseded.at, divergent: this.record.superseded.divergent } : null,
      reconcile: { pending: this.record.reconcile.filter((i) => i.status === 'pending').length, decided: this.record.reconcile.filter((i) => i.status !== 'pending').length },
      ...(this.role === 'host' && this.contentSummary ? { content: this.contentSummary } : {}),
      ...(this.role === 'host' && state ? { candidates: this.candidates(state) } : {}),
      device: this.device,
      replicaState: this.replica?.state ?? null,
      offered: this.replica?.offeredAuthority ?? null,
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.copy?.stop();
    // the sessions are the caller's to close (it opened or adopted them through `sessions`)
  }
}
