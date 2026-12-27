import { delegationBodySchema, revocationBodySchema, type Command, type DurabilityState, type ProtocolOffer, type SignedStatement } from '../../../shared/collab/protocol.js';
import {
  COMMAND_DURABILITY_LABEL, FINAL_SYNC_STATES, SNAPSHOT_FIELDS, SYNC_STATE_LABEL, accessRemovedSchema, basisNoticeSchema, canMoveSync, controlReplySchema, eventsFromHostSchema, presenceDownSchema,
  type CommandStatus, type ControlReply, type DeviceConnection, type InvitationPayload, type MemberRow, type PresenceFocus, type ReplicaStatus,
  type SnapshotField, type SyncAuthority, type SyncError, type SyncProgress, type SyncSnapshot, type SyncState, type WireItem, type WireOutcome,
} from '../../../shared/collab/sync.js';
import { commandKey, type DeviceId, type PersonId, type SharedProjectId } from '../../../shared/collab/ids.js';
import { fromB64url, sha256Hex, toB64url, type Clock, type RandomSource } from '../core/bytes.js';
import { coreRegistry } from '../core/commands.js';
import { dedupKeyOf, eventCommandKey } from '../core/log.js';
import { encodeEnvelope, signCommand } from '../core/envelope.js';
import { openStatement } from '../core/identity.js';
import { coreOffer, negotiate } from '../core/negotiate.js';
import type { CommandRegistry } from '../core/registry.js';
import { decodeMessage, encodeMessage } from './codec.js';
import { checkInvitationHost, checkInvitationUsable, invitationRedeemSecret, parseInvitationText, proveInvitation } from './invitation.js';
import { syncLimits, type SyncLimits } from './limits.js';
import { buildCommand, type LocalIdentity } from './local.js';
import { transportCode, type SessionTransport } from './transport.js';
import { applyItem, buildView } from './view.js';
import { assembleSnapshot } from './wire.js';

/**
 * What a method that would act answers once the session is stopped or closed (second fix pass, 2026-11-22): a coded
 * refusal, with nothing written to the store and nothing sent. `submit` and `discardDraft`, which already refuse by
 * throwing coded errors, throw this code instead.
 */
export type SessionAction = { ok: true } | { ok: false; code: 'stopped'; detail: string };
const STOPPED_DETAIL = 'This project\'s session is stopped; nothing was done.';
const STOPPED: SessionAction = { ok: false, code: 'stopped', detail: STOPPED_DETAIL };
const DONE: SessionAction = { ok: true };
const stoppedError = (): Error => Object.assign(new Error(STOPPED_DETAIL), { code: 'stopped' });

/** Top-level entries in a copy, all fields together, as `snapshotEntriesMax` counts them. */
const entryCount = (view: SyncSnapshot): number => SNAPSHOT_FIELDS.reduce((n, f) => n + (view[f] as unknown[]).length, 0);
const byteSize = (value: unknown): number => encodeMessage(value).byteLength;

/**
 * The replica side of a shared project (package 2C; BRIEF.md 5.2, 6.3 and 13.1). It holds this member's authorised copy
 * (the last permitted snapshot and the items after it), applies what the host sends in order, keeps a durable cursor,
 * and sends its own commands through a durable outbox. Each command shows where it stands: saved on this device, sent
 * and waiting, accepted by the host, or not accepted and kept as a draft with the host's reason. A retry always sends
 * the same signed bytes, so the host's deduplication answers it; nothing is ever signed again as new work.
 *
 * Like the host it owns no socket, file or timer: a transport, a `ReplicaStore`, a clock and a random source come in,
 * and the binding calls `tick()` now and then.
 */

// ---------------------------------------------------------------- what a replica keeps

export interface ReplicaMeta {
  projectId: SharedProjectId;
  host: { peerId: DeviceId; addrs: string[]; rendezvous: string | null };
  authority: SyncAuthority | null;
  /** What this replica puts in its commands' `basisSeq`: the host's latest deduplication generation. */
  basis: number;
  /** The host's sealed cursor after the last item applied; null before the first snapshot. */
  cursor: string | null;
  /** A member: it reconnects with its identity, never with the invitation. */
  joined: boolean;
  /** The invitation until it is redeemed; removed then, so no bearer secret stays on disk. */
  invitation: InvitationPayload | null;
  /** A state that ends the attempt and survives a restart (an invitation that cannot be used, access removed). */
  ended: { state: SyncState; code: string; detail: string } | null;
  /** Package 7A: a recovered continuation a host offered (another incarnation of this project), waiting for the person. */
  offered?: SyncAuthority | null;
  /** Package 7A: the incarnation the person recognised, so the next host of it is taken. */
  recognised?: string | null;
}

/** Package 7A: how this replica's host changed, for the hosting layer (which moves this device into hosting when it is the new host). */
export type AuthorityChange =
  | { kind: 'moved'; authority: SyncAuthority; addrs: string[] }
  | { kind: 'here'; authority: SyncAuthority }
  | { kind: 'recovered'; authority: SyncAuthority };

/** Package 7A: a retired host's answer to every request: where hosting went. */
export type HostMovedReply = Extract<ControlReply, { t: 'host-moved' }>;

export type CopyItem = Extract<WireItem, { k: 'event' | 'withdrawn' }>;

export interface OutboxEntry {
  /** The outcome key, `<deviceId>/<commandId>`. */
  key: string;
  /** SHA-256 of the command's bytes: with `key`, the key its event carries (`eventCommandKey`). */
  hash?: string;
  /** Order on this device. */
  seq: number;
  commandId: string;
  type: string;
  target: { type: string; id: string };
  createdAt: number;
  /** The command's bytes exactly as signed, and the signature, in base64url, until it is settled. */
  command: string | null;
  signature: string | null;
  durability: DurabilityState;
  attempts: number;
  reason: { code: string; detail: string } | null;
  revision: number | null;
  /** What the person asked for, kept with a draft so it can be looked at or redone (secrets removed). */
  payload: unknown;
  retryAt: number;
  /**
   * A send of it may have reached the host with no answer stored here: set in the same write that records the send
   * (second fix pass, 2026-11-22), so a stop, a crash or a lost answer all leave it set, and cleared only when an answer
   * is stored. A `too-old` refusal for such a command never makes it "not accepted".
   */
  unanswered?: boolean;
  /**
   * For a command recorded on the session's own behalf (the `device.revoke` that follows a re-issued delegation): the
   * statement it carries, so retrying never records the same one twice (second fix pass, item 10).
   */
  onceKey?: string;
  /** The revision the person's command expected, kept so `resend` can make the same request again (third fix pass, item 4). */
  expectedRevision?: number;
  /** For an entry made by `resend`: the key of the entry it was made from (which stays, as it was). */
  resentFrom?: string;
  /** Package 7A, the fourth fact: the host said its standby holds it (true), not yet (absent or false), or does not say (null). */
  stored?: boolean | null;
}

export interface ReplicaLoaded {
  meta: ReplicaMeta | null;
  snapshot: SyncSnapshot | null;
  items: CopyItem[];
  /** Events of types this build does not know, carried past the last fold (bounded; the host keeps them all). */
  carried: CopyItem[];
  outbox: OutboxEntry[];
}

/**
 * What a replica keeps durably. Each call is one atomic write. The binding implements it on the project's SQLite store
 * (package 1C's outbox and inbox tables beside a copy table); `MemoryReplicaStore` is the reference.
 */
export interface ReplicaStore {
  load(): ReplicaLoaded;
  saveMeta(meta: ReplicaMeta): void;
  /**
   * A new snapshot replaces the copy, the items after it are cleared, the cursor is set and the carried events of
   * unknown types are replaced, in one write.
   */
  replaceCopy(snapshot: SyncSnapshot, cursor: string, carried?: CopyItem[]): void;
  /** Items applied after the snapshot, and the cursor after the last of them, in one write. */
  appendItems(items: CopyItem[], cursor: string): void;
  putCommand(entry: OutboxEntry): void;
  deleteCommand(key: string): void;
}

export class MemoryReplicaStore implements ReplicaStore {
  private meta: ReplicaMeta | null = null;
  private snapshot: SyncSnapshot | null = null;
  private items: CopyItem[] = [];
  private carried: CopyItem[] = [];
  private outbox = new Map<string, OutboxEntry>();
  writes = 0;

  load(): ReplicaLoaded {
    return {
      meta: structuredClone(this.meta), snapshot: structuredClone(this.snapshot), items: structuredClone(this.items), carried: structuredClone(this.carried),
      outbox: [...this.outbox.values()].map((e) => structuredClone(e)).sort((a, b) => a.seq - b.seq),
    };
  }
  saveMeta(meta: ReplicaMeta): void { this.meta = structuredClone(meta); this.writes++; }
  replaceCopy(snapshot: SyncSnapshot, cursor: string, carried: CopyItem[] = []): void {
    this.snapshot = structuredClone(snapshot);
    this.items = [];
    this.carried = structuredClone(carried);
    if (this.meta) this.meta.cursor = cursor;
    this.writes++;
  }
  appendItems(items: CopyItem[], cursor: string): void {
    this.items.push(...structuredClone(items));
    if (this.meta) this.meta.cursor = cursor;
    this.writes++;
  }
  putCommand(entry: OutboxEntry): void { this.outbox.set(entry.key, structuredClone(entry)); this.writes++; }
  deleteCommand(key: string): void { this.outbox.delete(key); this.writes++; }
  /** For tests: the stored copy as a later session would load it. */
  get itemCount(): number { return this.items.length; }
}

// ---------------------------------------------------------------- the session

export interface ReplicaSessionOptions {
  transport: SessionTransport;
  store: ReplicaStore;
  clock: Clock;
  random: RandomSource;
  local: LocalIdentity;
  app: string;
  registry?: CommandRegistry;
  offer?: ProtocolOffer;
  limits?: Partial<SyncLimits>;
  /** To join: the invitation (its text as pasted, or already read). Ignored once the store says this device joined. */
  invitation?: InvitationPayload | string;
  /** To reconnect a device of a person who is already a member (a second device), without an invitation. */
  project?: { projectId: SharedProjectId; host: { peerId: DeviceId; addrs: string[]; rendezvous?: string | null } };
  /**
   * Called when the host refuses this device with `floor-too-low`: the person's key was restored somewhere and the host
   * knows a revocation floor above this device's delegation. Only the holder of the person key can answer it: the
   * identity service calls the core's `reissueAboveFloor(person, { knownFloor: floor, device, now })` and hands the
   * result to `replica.retry({ delegation, revocation })`. The waiting commands then go again with the same bytes.
   */
  onFloorTooLow?(request: FloorRequest): void;
  /** Package 7A: hosting moved (to another device, or to this one), or a recovered continuation was recognised. */
  onAuthority?(change: AuthorityChange): void;
  /**
   * Package 7A: on a device that gave up hosting this project, where hosting went. Every request a peer still sends here
   * (a member that was away during the move) is answered with it, so that member follows to the new host.
   */
  redirect?(): HostMovedReply | null;
}

/** What the identity service needs to re-issue a device's delegation above the floor a host reported. */
export interface FloorRequest {
  projectId: SharedProjectId;
  personId: PersonId;
  deviceId: DeviceId;
  /** The floor, exactly as the person's own signed statement below says (verified before this is asked). */
  floor: number;
  /** The person-signed revocation statement that carries the floor (package 2D's fix pass). */
  statement: SignedStatement;
}

/** Refusals after which a command can never be accepted as it is: it becomes a draft with the host's reason. */
const DRAFT_REFUSALS = new Set([
  'too-old', 'malformed', 'bad-signature', 'wrong-peer', 'agent-mismatch', 'agent-not-offered', 'command-id-reused', 'wrong-project',
  'unsupported-command', 'protocol-major', 'not-member', 'device-revoked',
]);
/** Package 7A: how often a connected replica asks which of its accepted commands the standby holds. */
const STORED_ASK_MS = 2000;
/** Refusals about this device's delegation: the command waits while the person gives the device a new one. */
const DELEGATION_REFUSALS = new Set(['bad-delegation', 'delegation-expired', 'delegation-not-yet-valid', 'floor-too-low']);
/** Subscription refusals that end this device's access. */
const REMOVED_REFUSALS = new Set(['not-member', 'device-revoked', 'too-many-devices']);
const REDEEM_STATES: Record<string, SyncState> = { 'invitation-expired': 'invitation-expired', 'invitation-used': 'invitation-used', 'invitation-cancelled': 'invitation-cancelled' };
/**
 * Answers to a proof at the door that are for now, not for good (third fix pass): the door's budget was used up, or
 * another connection is joining with the same invitation (or the guests' share of the door is full). The guest tries
 * again after the time the host gave.
 */
const DOOR_PASSING = new Set(['rate-limited', 'busy']);

interface Conn {
  peer: DeviceId;
  /** Past the host's door: told to greet, or its proof or delegation taken there (second fix pass, 2026-11-22). */
  passed: boolean;
  negotiated: boolean;
  /** A greeting request (the door, a proof, a delegation or the hello) is waiting for its answer. */
  helloInFlight: boolean;
  /** The earliest the greeting is sent again after a refusal or no answer, so a busy host is not asked every tick. */
  helloAt: number;
  mode: 'full' | 'read-only';
  notes: string[];
}

interface Sub {
  id: string;
  /** The subscribe answer arrived (commands go only after it). */
  confirmed: boolean;
  appliedPos: number;
  buffer: Map<number, WireItem>;
  building: { base: Extract<WireItem, { k: 'snap-begin' }>['base']; parts: Array<{ field: SnapshotField; entries: Array<Record<string, unknown>> }>; entries: number; bytes: number } | null;
  syncedTarget: number | null;
  received: number;
  lastProgressAt: number;
  lastAckSent: number;
  lastAckAt: number;
}

interface PresenceSeen {
  personId: PersonId;
  n: number;
  state: 'active' | 'away' | 'disconnected';
  focus: PresenceFocus | null;
  at: number;
}

export class ReplicaSession {
  readonly limits: SyncLimits;
  private readonly registry: CommandRegistry;
  private readonly offer: ProtocolOffer;
  private local: LocalIdentity;
  private meta: ReplicaMeta;
  private snapshot: SyncSnapshot | null;
  private items: CopyItem[];
  private carried: CopyItem[];
  private view: SyncSnapshot | null;
  /**
   * The copy's size as `copyBytesMax` measures it: the snapshot's bytes (with what is carried beside it) and the bytes of
   * the items applied since. Items over-count what they add to the view, so passing the bound folds the copy first and
   * measures it exactly; only a copy still over the bound then stops syncing.
   */
  private copyBytes = 0;
  private itemBytes = 0;
  private outbox: OutboxEntry[];
  private nextSeq: number;
  private stateNow: SyncState = 'idle';
  private conn: Conn | null = null;
  private sub: Sub | null = null;
  private wantSnapshot = false;
  /** The earliest the next subscription may be asked for (after the host said `rate-limited`). */
  private subscribeAt = 0;
  private dialing = false;
  private dialAttempts = 0;
  private nextDialAt = 0;
  private everSynced = false;
  private inFlight: string | null = null;
  /** The command in flight when this device's access ended, and the connection kept until its answer (package W1). */
  private lingering: { key: string; peer: DeviceId; reason: { code: string; detail: string } } | null = null;
  private redeemInFlight = false;
  private subscribeInFlight = false;
  /** Package 7A: a `stored` question is waiting, and the earliest the next is asked. */
  private storedInFlight = false;
  private storedAt = 0;
  private requestCounter = 0;
  private readonly nonce: string;
  private readonly presence = new Map<DeviceId, PresenceSeen>();
  private myPresence: { state: 'active' | 'away'; focus: PresenceFocus | null } | null = null;
  private presenceN = 0;
  private presenceSentAt = 0;
  private lastError: SyncError | null = null;
  /**
   * Set by `stop` and `close`. An answer (or a transport's deadline) can arrive after the session was stopped and its store
   * closed, since a stop cannot take back a request already sent; every continuation checks this before it touches the
   * store or the transport, so nothing is written to a closed store (a write it refused once ended the engine).
   */
  private halted = false;
  private readonly unsubscribe: Array<() => void> = [];
  /** Every state the machine passed through, for tests and diagnostics (bounded). */
  readonly history: SyncState[] = [];
  // an explicit field, not a parameter property: the engine runs from source with type stripping alone (package 2D)
  private readonly options: ReplicaSessionOptions;

  constructor(options: ReplicaSessionOptions) {
    this.options = options;
    this.limits = syncLimits(options.limits);
    this.registry = options.registry ?? coreRegistry();
    this.offer = options.offer ?? coreOffer(options.app);
    this.local = options.local;
    this.nonce = toB64url(options.random(9));
    const loaded = options.store.load();
    let meta = loaded.meta;
    if (!meta) {
      if (options.invitation !== undefined) {
        const read = typeof options.invitation === 'string' ? parseInvitationText(options.invitation, options.clock()) : { ok: true as const, payload: options.invitation };
        if (!read.ok) throw new Error(read.detail);
        const inv = read.payload;
        meta = { projectId: inv.projectId, host: { peerId: inv.host.peerId, addrs: [...inv.host.addrs], rendezvous: inv.host.rendezvous }, authority: null, basis: 0, cursor: null, joined: false, invitation: inv, ended: null };
      } else if (options.project) {
        const p = options.project;
        meta = { projectId: p.projectId, host: { peerId: p.host.peerId, addrs: [...p.host.addrs], rendezvous: p.host.rendezvous ?? null }, authority: null, basis: 0, cursor: null, joined: true, invitation: null, ended: null };
      } else {
        throw new Error('a replica needs an invitation, a project to reconnect to, or a store that already holds one');
      }
      options.store.saveMeta(meta);
    }
    this.meta = meta;
    this.snapshot = loaded.snapshot;
    this.items = loaded.items;
    this.carried = loaded.carried ?? [];
    this.view = loaded.snapshot ? buildView(loaded.snapshot, loaded.items) : null;
    this.copyBytes = loaded.snapshot ? byteSize(loaded.snapshot) + byteSize(this.carried) : 0;
    this.itemBytes = loaded.items.reduce((n, i) => n + byteSize(i), 0);
    this.outbox = loaded.outbox;
    this.nextSeq = this.outbox.reduce((m, e) => Math.max(m, e.seq), 0) + 1;
    if (meta.ended) this.stateNow = meta.ended.state;
    const t = options.transport;
    this.unsubscribe.push(
      t.onConnect((peer) => this.guard(() => this.onConnect(peer))),
      t.onDisconnect((peer) => this.guard(() => this.onDisconnect(peer))),
      t.onMessage('control', (peer, body) => this.guard(() => this.onControlNotice(peer, body))),
      t.onMessage('events', (peer, body) => this.guard(() => this.onEvents(peer, body))),
      t.onMessage('presence', (peer, body) => this.guard(() => this.onPresence(peer, body))),
      // a host never asks a replica anything: refused, and nothing is done. A device that gave up hosting answers a member
      // still asking it (one away during the move) with where hosting went (package 7A)
      t.onRequest('control', () => encodeMessage(this.redirectReply() ?? { t: 'refused', code: 'not-host', detail: 'This device is not the host.', reconcile: false })),
      t.onRequest('events', () => encodeMessage({ t: 'refused', code: 'not-host', detail: 'This device is not the host.', reconcile: false })),
      t.onRequest('presence', () => encodeMessage({ t: 'refused', code: 'not-host', detail: 'This device is not the host.', reconcile: false })),
    );
  }

  get state(): SyncState { return this.stateNow; }
  get projectId(): SharedProjectId { return this.meta.projectId; }
  get hostPeer(): DeviceId { return this.meta.host.peerId; }
  /** Package 7A: the authority this replica follows (null before its first greeting), and a recovered one it was offered. */
  get authority(): SyncAuthority | null { return this.meta.authority; }
  get offeredAuthority(): SyncAuthority | null { return this.meta.offered ?? null; }
  get hostAddrs(): readonly string[] { return this.meta.host.addrs; }

  private redirectReply(): HostMovedReply | null {
    if (this.halted) return null;
    try { return this.options.redirect?.() ?? null; } catch { return null; }
  }
  /** The member's copy as the page reads it (null before the first snapshot). */
  get copy(): Readonly<SyncSnapshot> | null { return this.view; }
  /** The items applied since the copy's snapshot, in order. */
  get copyItems(): readonly CopyItem[] { return this.items; }
  get commands(): readonly OutboxEntry[] { return this.outbox; }
  /** How much the replica holds of what its host sent, for the diagnostics page and the tests that bound it. */
  diagnostics(): { presence: number; items: number; carried: number; snapshotEntries: number; buffered: number } {
    return { presence: this.presence.size, items: this.items.length, carried: this.carried.length, snapshotEntries: this.sub?.building?.entries ?? 0, buffered: this.sub?.buffer.size ?? 0 };
  }

  /**
   * Closes the session; calling it again changes nothing. From then on (as after `stop`) every method that would write
   * to the store or send refuses with the code `stopped` and touches nothing: `start`, `retry` and `setPresence` return
   * `{ ok: false, code: 'stopped' }`, `submit` and `discardDraft` throw an error with that code, and `tick` does nothing.
   */
  close(): void {
    this.halted = true;
    for (const u of this.unsubscribe.splice(0)) u();
  }

  /** Runs a handler or a continuation; after stop or close it runs nothing, and what it throws is a fault the page shows. */
  private guard(fn: () => void): void {
    if (this.halted) return;
    try { fn(); } catch (error) { this.fail('replica-fault', `The replica failed handling a message: ${(error as Error)?.message ?? String(error)}`); }
  }

  /** The end of a chain started from a handler or a timer: what reached it is noted like a handler's fault, never left unhandled. */
  private caught(error: unknown): void {
    if (this.halted) return;
    this.fail('replica-fault', `The replica failed after a request to the host: ${(error as Error)?.message ?? String(error)}`);
  }

  private fail(code: string, detail: string, floor?: number): void {
    // once the attempt has ended, the reason it ended is what the page keeps showing, not the noise of closing
    if (this.final) return;
    this.lastError = { code, detail, at: this.options.clock(), ...(floor !== undefined ? { floor } : {}) };
  }

  private move(to: SyncState): void {
    if (to === this.stateNow) return;
    if (!canMoveSync(this.stateNow, to)) { this.fail('state-fault', `The session tried to go from ${this.stateNow} to ${to}.`); return; }
    this.stateNow = to;
    if (this.history.length < 1000) this.history.push(to);
  }

  /** Ends the attempt in a state that needs the person; the durable ones survive a restart. */
  private end(state: SyncState, code: string, detail: string, durable: boolean, floor?: number): void {
    this.fail(code, detail, floor);
    this.move(state);
    if (durable) { this.meta.ended = { state, code, detail }; this.saveMeta(); }
    let waiting: OutboxEntry | undefined;
    if (state === 'access-removed') {
      // The command this device has in flight may be the very one that ended its access (a leave): the host accepts it,
      // then tells this device its access is gone, and the notice can arrive before the command's answer (package 7B's
      // finding). So that one command is decided by its own answer, whichever arrives first: the connection is kept until
      // it comes (or the request's own time limit ends it). Every other waiting command is refused now, as before. This
      // changes only what this device does with its own command; nothing is asked of the host and nothing new is sent.
      waiting = this.conn && this.inFlight ? this.outbox.find((e) => e.key === this.inFlight && e.durability !== 'accepted' && e.durability !== 'rejected' && e.durability !== 'reconcile') : undefined;
      for (const e of this.outbox) if (e !== waiting && e.durability !== 'accepted' && e.durability !== 'rejected') this.settle(e, 'rejected', { code, detail });
    }
    if (waiting && this.conn) this.lingering = { key: waiting.key, peer: this.conn.peer, reason: { code, detail } };
    else if (this.conn) this.options.transport.disconnect(this.conn.peer);
    this.conn = null;
    this.sub = null;
  }

  /**
   * The answer (or the lack of one) to the command that was in flight when this device's access ended (package W1): an
   * accepted command is recorded accepted, a rejected one rejected, and with no answer it is refused for the removal's
   * reason, as every other waiting command was. Then the connection kept for it is let go.
   */
  private letGo(entry: OutboxEntry, outcome: WireOutcome | null): void {
    const l = this.lingering;
    if (!l || l.key !== entry.key) return;
    this.lingering = null;
    if (entry.durability !== 'accepted' && entry.durability !== 'rejected' && entry.durability !== 'reconcile') {
      if (outcome?.status === 'accepted') this.settle(entry, 'accepted', null, outcome.revision);
      else if (outcome?.status === 'rejected') this.settle(entry, 'rejected', { code: outcome.code, detail: outcome.detail });
      else this.settle(entry, 'rejected', l.reason);
    }
    this.options.transport.disconnect(l.peer);
  }

  /**
   * The host refused this device's delegation. Below a restore's floor is its own state, with the floor, and asks the
   * identity service (the only holder of the person key) to re-issue; anything else waits for a new delegation.
   */
  private delegationTrouble(code: string, detail: string, floor?: number, floorStatement?: SignedStatement): void {
    if (code !== 'floor-too-low') { this.end('delegation-refused', code, detail, false); return; }
    // A floor is believed only from this person's own signature (package 2D's fix pass): a re-issue above it voids the
    // person's other devices, so a number a host merely names changes nothing and is shown as a refusal.
    const verified = this.verifiedFloor(floor, floorStatement);
    if (!verified) {
      this.end('delegation-refused', 'floor-unverified', 'The host refused this device as below a revocation floor without a floor signed by this person, so nothing was changed.', false);
      return;
    }
    this.end('floor-too-low', code, detail, false, verified.floor);
    try {
      this.options.onFloorTooLow?.({ projectId: this.meta.projectId, personId: this.local.personId, deviceId: this.local.device.deviceId, floor: verified.floor, statement: verified.statement });
    } catch (error) {
      this.lastError = { code: 'floor-too-low', detail: `${detail} (asking for a new delegation failed: ${(error as Error).message})`, at: this.options.clock(), floor: verified.floor };
    }
  }

  /** The floor a host named, if the statement beside it is this person's own signed revocation with exactly that floor, above this device's delegation. */
  private verifiedFloor(floor: number | undefined, statement: SignedStatement | undefined): { floor: number; statement: SignedStatement } | null {
    if (floor === undefined || !statement) return null;
    const opened = openStatement(statement, revocationBodySchema);
    if (!opened.ok || opened.body.personId !== this.local.personId || opened.body.floorSeq !== floor) return null;
    const mine = openStatement(this.local.delegation, delegationBodySchema);
    if (mine.ok && mine.body.seq >= floor) return null;
    return { floor, statement };
  }

  private saveMeta(): void { this.options.store.saveMeta(this.meta); }
  private get final(): boolean { return FINAL_SYNC_STATES.has(this.stateNow); }
  private requestId(): string { return `${this.nonce}-${++this.requestCounter}`; }

  // ---------------------------------------------------------------- connecting

  /** Starts connecting (or reconnecting) to the host. After `stop` or `close` it refuses `stopped` and does nothing. */
  start(): SessionAction {
    if (this.halted) return STOPPED;
    if (this.final) return DONE;
    // package 7A: hosting moved to this very device (a restart between learning it and being opened as the host)
    if (this.meta.authority && this.meta.authority.hostDeviceId === this.local.device.deviceId) { this.hostingHere(this.meta.authority); return DONE; }
    const inv = this.meta.invitation;
    if (!this.meta.joined && inv) {
      const usable = checkInvitationUsable(inv, this.options.clock());
      if (!usable.ok) {
        if (usable.code === 'expired') this.end('invitation-expired', 'invitation-expired', usable.detail, true);
        else this.end('version-incompatible', usable.code, usable.detail, false);
        return DONE;
      }
    }
    this.move(this.everSynced || this.meta.cursor ? 'reconnecting' : 'connecting');
    this.dial();
    return DONE;
  }

  /**
   * Tries again after a state that waits for the person: other addresses for the host, or a new delegation for this
   * device. A new delegation is attached to the waiting commands' unchanged bytes (a command is never signed again).
   * `revocation` is the statement the core's `reissueAboveFloor` returns with the delegation: it is sent to the host as
   * a `device.revoke` command, after the waiting ones, so the project knows the new floor; retrying again with the same
   * statement records nothing more. After `stop` or `close` it refuses `stopped` and writes nothing.
   */
  retry(input: { addrs?: string[]; delegation?: SignedStatement; revocation?: SignedStatement } = {}): SessionAction {
    if (this.halted) return STOPPED;
    if (input.addrs) { this.meta.host.addrs = [...input.addrs]; this.saveMeta(); }
    if (input.delegation) this.local = { ...this.local, delegation: input.delegation };
    if (this.stateNow === 'wrong-peer' || this.stateNow === 'version-incompatible' || this.stateNow === 'delegation-refused' || this.stateNow === 'floor-too-low' || this.stateNow === 'too-large') {
      this.move(this.meta.joined ? 'reconnecting' : 'connecting');
      for (const e of this.outbox) if (e.durability === 'queued') e.retryAt = 0;
      if (input.revocation && this.meta.joined && this.meta.authority) {
        const onceKey = `device.revoke:${input.revocation.signature}`;
        if (!this.outbox.some((e) => e.onceKey === onceKey && e.durability !== 'rejected')) this.record('device.revoke', { revocation: input.revocation }, undefined, onceKey);
      }
      if (this.conn?.negotiated) this.subscribe(); else this.dial();
    }
    return DONE;
  }

  /**
   * Stops the session; calling it again changes nothing. The store's writes are synchronous, so none is in progress once
   * this returns, and the continuations still waiting on the transport check `halted` first: the caller may close the
   * store straight after.
   */
  stop(): void {
    if (this.stateNow === 'stopped') return;
    this.halted = true;
    this.move('stopped');
    if (this.conn) this.options.transport.disconnect(this.conn.peer);
    if (this.lingering) { this.options.transport.disconnect(this.lingering.peer); this.lingering = null; }
    this.conn = null;
    this.sub = null;
  }

  private dial(): void {
    const t = this.options.transport;
    if (this.dialing || this.conn || this.final || !t.connect) return;
    this.dialing = true;
    t.connect(this.meta.host.peerId, this.meta.host.addrs).then(
      () => this.guard(() => { this.dialing = false; this.dialAttempts = 0; }),
      (error) => this.guard(() => {
        this.dialing = false;
        if (this.final || this.conn) return;
        const code = transportCode(error);
        if (code === 'identity-mismatch') { this.end('wrong-peer', 'wrong-peer', 'The device that answered is not the host this invitation names. Nothing was sent to it.', false); return; }
        this.fail(code, 'The host could not be reached.');
        this.dialAttempts++;
        this.nextDialAt = this.options.clock() + Math.min(this.limits.dialBackoffMaxMs, this.limits.dialBackoffMs * 2 ** Math.min(16, this.dialAttempts - 1));
        this.move('waiting-for-host');
      }),
    );
  }

  private onConnect(peer: DeviceId): void {
    // the transport may carry other peers: only the host this project names is ours
    if (peer !== this.meta.host.peerId) return;
    // package 7A: hosting moved here, and the old host now connects to this device as its member: not this replica's to end
    if (this.stateNow === 'hosting-here') return;
    if (this.final) { this.options.transport.disconnect(peer); return; }
    this.conn = { peer, passed: false, negotiated: false, helloInFlight: false, helloAt: 0, mode: 'full', notes: [] };
    if (!this.meta.joined && this.meta.invitation) {
      const check = checkInvitationHost(this.meta.invitation, peer, this.options.clock());
      if (!check.ok) {
        if (check.code === 'expired') this.end('invitation-expired', 'invitation-expired', check.detail, true);
        else this.end(check.code === 'wrong-peer' ? 'wrong-peer' : 'version-incompatible', check.code, check.detail, false);
        return;
      }
      this.move('verifying-invitation');
    }
    this.greet();
  }

  private onDisconnect(peer: DeviceId): void {
    if (peer !== this.meta.host.peerId || !this.conn) return;
    this.conn = null;
    this.sub = null;
    this.inFlight = null;
    this.redeemInFlight = false;
    this.subscribeInFlight = false;
    // the host numbers presence per connection: what it said before is not ordered against what it says next
    this.presence.clear();
    if (this.final) return;
    // a later time the host gave (a busy door) stands; otherwise the usual backoff
    this.nextDialAt = Math.max(this.nextDialAt, this.options.clock() + this.limits.dialBackoffMs);
    this.move(this.meta.joined ? 'reconnecting' : 'connecting');
  }

  /**
   * One request to the host. It never throws: a transport or an encoder that throws at once gives a rejected promise
   * (second fix pass, item 11), so whatever marked the request as in flight is cleared by the same handler that clears it
   * for a lost answer, and nothing stays stuck until the connection drops.
   */
  private request(body: unknown): Promise<ControlReply> {
    const peer = this.meta.host.peerId;
    try {
      return this.options.transport.request(peer, 'control', this.requestId(), encodeMessage(body), { timeoutMs: this.limits.requestTimeoutMs }).then((bytes) => {
        const decoded = decodeMessage(bytes, controlReplySchema, this.offer.bounds.frameBytes + 64 * 1024);
        if (!decoded.ok) throw Object.assign(new Error(`The host's answer is not readable: ${decoded.reason}`), { code: 'malformed-reply' });
        return decoded.value;
      });
    } catch (error) {
      return Promise.reject(error);
    }
  }

  // ---------------------------------------------------------------- following the authority (package 7A)

  /**
   * A device that hosted this project answered with where hosting went. Believed only from the host this replica was
   * talking to, for this project, in the same lineage and a later epoch: the old host is the authority for its own
   * transfer, exactly as it was for every other event in its log.
   */
  private onHostMoved(conn: Conn, reply: HostMovedReply): void {
    if (this.conn !== conn || conn.peer !== this.meta.host.peerId || reply.projectId !== this.meta.projectId) return;
    const known = this.meta.authority;
    if (!this.meta.joined) {
      this.end('invitation-refused', 'host-moved', 'Hosting of this project moved to another device since the invitation was made; ask for a new invitation.', true);
      return;
    }
    if (!known || reply.authority.incarnationId !== known.incarnationId || reply.authority.epoch <= known.epoch) {
      this.fail('host-moved-unbelieved', 'The device that hosted this project says hosting moved, but not to a later epoch of this lineage; nothing was changed.');
      conn.helloAt = this.options.clock() + this.limits.dialBackoffMs * 4;
      return;
    }
    this.followAuthority(reply.authority, reply.host.addrs);
  }

  /**
   * Hosting moved, within this lineage, to a later epoch (from the host's own `hosting.transfer` event, or its redirect).
   * The copy is kept; the next host seals cursors with its own key, so a fresh snapshot is asked for. Commands not yet
   * sent are signed again for the new authority once its greeting gives the basis; a command already sent keeps its
   * bytes, which the new host answers from the deduplication state the move carried.
   */
  private followAuthority(next: SyncAuthority, addrs: string[]): void {
    const known = this.meta.authority;
    if (known && (next.incarnationId !== known.incarnationId || next.epoch <= known.epoch)) return;
    this.meta.authority = { ...next };
    if (next.hostDeviceId === this.local.device.deviceId) { this.saveMeta(); this.hostingHere(next); return; }
    this.meta.host = { peerId: next.hostDeviceId, addrs: [...addrs], rendezvous: null };
    this.saveMeta();
    this.wantSnapshot = true;
    const conn = this.conn;
    this.conn = null;
    this.sub = null;
    this.inFlight = null;
    this.subscribeInFlight = false;
    this.presence.clear();
    if (conn) this.options.transport.disconnect(conn.peer);
    this.nextDialAt = 0;
    if (!this.final) this.move('reconnecting');
    this.tellAuthority({ kind: 'moved', authority: { ...next }, addrs: [...addrs] });
    this.dial();
  }

  /**
   * Hosting moved to this device: the replica stops here and the hosting layer opens the project as its host. The
   * connection to the old host is left open: the move's last step (the old host's fence, which this device's own log
   * must hold before it hosts) travels over it.
   */
  private hostingHere(authority: SyncAuthority): void {
    this.conn = null;
    this.sub = null;
    this.move('hosting-here');
    this.tellAuthority({ kind: 'here', authority: { ...authority } });
  }

  private tellAuthority(change: AuthorityChange): void {
    try { this.options.onAuthority?.(change); } catch (error) { this.fail('authority-hook', `The hosting layer failed to take a change of host: ${(error as Error).message}`); }
  }

  /** The authority a stored command was signed for, read from its own bytes. */
  private signedFor(entry: OutboxEntry): { incarnationId: string; epoch: number } | null {
    if (!entry.command) return null;
    try {
      const c = JSON.parse(Buffer.from(fromB64url(entry.command)!).toString('utf8')) as Command;
      return { incarnationId: c.incarnationId, epoch: c.authorityEpoch };
    } catch { return null; }
  }

  /**
   * Signs a waiting command again for the current authority: the same command id, type, payload, target and causation, a
   * new incarnation or epoch and the current basis. Only for a command no host has taken: never sent, refused for now,
   * or refused by a new host that first looked it up in the deduplication state the move or recovery carried.
   */
  private resign(entry: OutboxEntry): void {
    const a = this.meta.authority;
    if (!a || !entry.command) return;
    const old = JSON.parse(Buffer.from(fromB64url(entry.command)!).toString('utf8')) as Command;
    const command: Command = { ...old, incarnationId: a.incarnationId, authorityEpoch: a.epoch, basisSeq: this.meta.basis, issuedAt: this.options.clock() };
    const envelope = signCommand(command, this.local.device, this.local.delegation);
    const next: OutboxEntry = {
      ...entry, hash: sha256Hex(envelope.command), command: toB64url(envelope.command), signature: toB64url(envelope.signature),
      durability: 'local', unanswered: false, retryAt: 0, reason: null,
    };
    this.options.store.putCommand(next);
    Object.assign(entry, next);
  }

  /**
   * After a greeting from the current authority: every waiting command signed for an earlier one and never possibly
   * taken is signed again. One that may have reached the old host keeps its bytes until a host answers it.
   */
  private resignStale(): void {
    const a = this.meta.authority;
    if (!a) return;
    for (const e of this.outbox) {
      if (e.durability !== 'local' && e.durability !== 'queued' && e.durability !== 'sent') continue;
      if (e.unanswered || e.type === 'invite.redeem') continue;
      const signed = this.signedFor(e);
      if (signed && (signed.incarnationId !== a.incarnationId || signed.epoch !== a.epoch)) this.resign(e);
    }
  }

  /**
   * The person recognises a recovered continuation this device was offered (BRIEF.md 13.4): its host is taken from now
   * on, the copy is replaced by a fresh snapshot of it, waiting commands never sent are signed for it, and a command
   * that may have reached the old host is shown as one to check (it is never sent into the new lineage by itself).
   */
  recognise(incarnationId: string): SessionAction {
    if (this.halted) return STOPPED;
    const offered = this.meta.offered;
    if (this.stateNow !== 'recovered' || !offered || offered.incarnationId !== incarnationId) return DONE;
    this.meta.recognised = incarnationId;
    this.saveMeta();
    this.wantSnapshot = true;
    this.move('reconnecting');
    this.nextDialAt = 0;
    this.dial();
    return DONE;
  }

  /**
   * Package Z2: the host said where it is reached now (a `where` frame, heard only from this project's host): kept, and
   * dialled at once when this device is not connected, instead of after the backoff to the addresses that stopped working.
   */
  hostAddresses(addrs: string[]): void {
    if (this.halted || this.final || !addrs.length) return;
    this.meta.host.addrs = [...addrs].slice(0, 8);
    this.saveMeta();
    if (!this.conn) { this.nextDialAt = 0; this.dial(); }
  }

  /**
   * The person points this device at another host (a member's device that recovered the project, say). Only a device
   * of a member this copy knows; the greeting there still decides, and another lineage still needs `recognise`.
   */
  repoint(host: { peerId: DeviceId; addrs: string[] }): { ok: boolean; code?: string; detail?: string } {
    if (this.halted) return STOPPED;
    const known = (this.view?.members ?? []).some((m) => m.status === 'active' && m.devices.includes(host.peerId));
    if (!known) return { ok: false, code: 'unknown-device', detail: 'That device is not a member\'s device in this project.' };
    if (host.peerId === this.local.device.deviceId) return { ok: false, code: 'this-device', detail: 'This device cannot be its own host.' };
    const conn = this.conn;
    this.conn = null;
    this.sub = null;
    this.inFlight = null;
    this.subscribeInFlight = false;
    if (conn) this.options.transport.disconnect(conn.peer);
    this.meta.host = { peerId: host.peerId, addrs: [...host.addrs], rendezvous: null };
    this.saveMeta();
    if (this.stateNow !== 'recovered') this.wantSnapshot = true;
    if (!FINAL_SYNC_STATES.has(this.stateNow) || this.stateNow === 'recovered') this.move('reconnecting');
    this.nextDialAt = 0;
    this.dial();
    return { ok: true };
  }

  /** Greets the host: through its door first (second fix pass, 2026-11-22), then the hello. */
  private greet(): void {
    const conn = this.conn;
    if (!conn || conn.negotiated) return;
    if (conn.passed) this.hello(); else this.door();
  }

  /** A greeting request's lost answer: asked again after the backoff, by the next tick. */
  private greetingLost(conn: Conn, error: unknown): void {
    if (this.conn !== conn) return;
    conn.helloInFlight = false;
    conn.helloAt = this.options.clock() + this.limits.dialBackoffMs;
    this.fail(transportCode(error), 'The host did not answer the greeting; trying again.');
  }

  /**
   * Asks the host's door what it needs. A device it knows is told to greet. Any other must first prove the invitation it
   * holds (a guest), or present its person's delegation (a member's device the host has not seen): the host takes nothing
   * else from it, and lets it go if it does not within a few seconds.
   */
  private door(): void {
    const conn = this.conn;
    if (!conn || conn.passed || conn.helloInFlight || this.options.clock() < conn.helloAt) return;
    conn.helloInFlight = true;
    this.request({ t: 'door' }).then((reply) => this.guard(() => {
      if (this.conn !== conn) return;
      conn.helloInFlight = false;
      if (reply.t === 'host-moved') { this.onHostMoved(conn, reply); return; }
      if (reply.t !== 'door') {
        this.fail('unexpected-reply', 'The host answered the greeting with something else.');
        conn.helloAt = this.options.clock() + this.limits.dialBackoffMs;
        return;
      }
      if (reply.step === 'hello') { conn.passed = true; this.hello(); return; }
      if (!this.meta.joined && this.meta.invitation) {
        const { key, proof } = proveInvitation(this.meta.invitation, { host: conn.peer, guest: this.local.device.deviceId, nonce: reply.nonce });
        this.passDoor(conn, { t: 'prove', invitationId: this.meta.invitation.invitationId, key, proof });
      } else {
        this.passDoor(conn, { t: 'present', delegation: this.local.delegation });
      }
    }), (error) => this.guard(() => this.greetingLost(conn, error)));
  }

  /** Sends the proof or the delegation the door asked for, and greets once it is taken. */
  private passDoor(conn: Conn, body: { t: 'prove'; invitationId: string; key: string; proof: string } | { t: 'present'; delegation: SignedStatement }): void {
    conn.helloInFlight = true;
    this.request(body).then((reply) => this.guard(() => {
      if (this.conn !== conn) return;
      conn.helloInFlight = false;
      if (reply.t === 'host-moved') { this.onHostMoved(conn, reply); return; }
      if (reply.t === 'proven') { conn.passed = true; this.hello(); return; }
      if (reply.t === 'refused') {
        if (body.t === 'prove' && DOOR_PASSING.has(reply.code)) {
          // asked again after the time the host gave: on this connection if it keeps it, or on the next one
          const at = this.options.clock() + (reply.retryAfterMs ?? this.limits.dialBackoffMs);
          this.fail(reply.code, reply.detail);
          conn.helloAt = at;
          this.nextDialAt = Math.max(this.nextDialAt, at);
          return;
        }
        // a guest's invitation the host does not take ends the attempt, as a refused redeem does: the host says what is
        // true of it (used, cancelled, expired), and anything else is not accepted
        if (body.t === 'prove') this.end(REDEEM_STATES[reply.code] ?? 'invitation-refused', reply.code, reply.detail, true);
        else if (REMOVED_REFUSALS.has(reply.code)) this.end('access-removed', reply.code, reply.detail, true);
        else if (DELEGATION_REFUSALS.has(reply.code)) this.delegationTrouble(reply.code, reply.detail, reply.floor, reply.floorStatement);
        else { this.fail(reply.code, reply.detail); conn.helloAt = this.options.clock() + (reply.retryAfterMs ?? this.limits.dialBackoffMs * 4); }
        return;
      }
      this.fail('unexpected-reply', 'The host answered the greeting with something else.');
      conn.helloAt = this.options.clock() + this.limits.dialBackoffMs;
    }), (error) => this.guard(() => this.greetingLost(conn, error)));
  }

  private hello(): void {
    const conn = this.conn;
    if (!conn || conn.negotiated || conn.helloInFlight || this.options.clock() < conn.helloAt) return;
    conn.helloInFlight = true;
    this.request({ t: 'hello', projectId: this.meta.projectId, offer: this.offer }).then((reply) => this.guard(() => {
      if (this.conn !== conn) return;
      conn.helloInFlight = false;
      if (reply.t === 'host-moved') { this.onHostMoved(conn, reply); return; }
      if (reply.t === 'hello-ok') {
        const n = negotiate(this.offer, reply.offer);
        if (!n.ok) { this.end('version-incompatible', 'version-incompatible', n.reasons.map((r) => r.detail).join(' '), false); return; }
        if (reply.authority.hostDeviceId !== conn.peer) { this.end('wrong-peer', 'wrong-peer', 'The device that answered says another device hosts this project.', false); return; }
        // package 7A: another lineage of this project is a recovered continuation, taken only once the person recognised
        // it; an earlier epoch of this lineage is a host that gave up hosting, never followed back
        const known = this.meta.authority;
        let recovered = false;
        if (this.meta.joined && known && reply.authority.incarnationId !== known.incarnationId) {
          if (this.meta.recognised !== reply.authority.incarnationId) {
            this.meta.offered = { ...reply.authority };
            this.saveMeta();
            this.end('recovered', 'recovered', 'This project was recovered from a replica on another device and carries on there. Recognise it to go on. Work that may have reached the old host is shown for you to check, and is never sent again unless you choose to.', false);
            return;
          }
          this.meta.offered = null;
          this.wantSnapshot = true;
          recovered = true;
        } else if (known && reply.authority.incarnationId === known.incarnationId && reply.authority.epoch < known.epoch) {
          this.fail('stale-host', 'This device hosted the project at an earlier epoch; hosting has moved since, so it is not followed back.');
          conn.helloAt = this.options.clock() + this.limits.dialBackoffMs * 4;
          this.move('waiting-for-host');
          return;
        }
        conn.negotiated = true;
        conn.mode = n.localMode;
        conn.notes = n.notes.map((x) => x.detail);
        this.meta.authority = reply.authority;
        this.meta.basis = reply.basis;
        this.saveMeta();
        if (recovered) this.tellAuthority({ kind: 'recovered', authority: { ...reply.authority } });
        // commands waiting under an earlier authority, never possibly taken, are signed for this one (package 7A)
        this.resignStale();
        if (!this.meta.joined) this.redeem(); else this.subscribe();
        return;
      }
      if (reply.t === 'hello-refused') {
        if (reply.code === 'incompatible') {
          // the reasons as this side words them, so the page says which app to update
          const n = negotiate(this.offer, reply.offer);
          this.end('version-incompatible', 'version-incompatible', n.ok ? reply.detail : n.reasons.map((r) => r.detail).join(' '), false);
        } else if (reply.code === 'unknown-project' && !this.meta.joined) {
          this.end('invitation-refused', 'unknown-project', reply.detail, true);
        } else {
          this.fail(reply.code, reply.detail);
          conn.helloAt = this.options.clock() + this.limits.dialBackoffMs * 4;
          this.move('waiting-for-host');
        }
        return;
      }
      this.fail('unexpected-reply', 'The host answered the greeting with something else.');
      conn.helloAt = this.options.clock() + this.limits.dialBackoffMs;
    }), (error) => this.guard(() => {
      if (this.conn !== conn) return;
      conn.helloInFlight = false;
      conn.helloAt = this.options.clock() + this.limits.dialBackoffMs;
      this.fail(transportCode(error), 'The host did not answer the greeting; trying again.');
    }));
  }

  // ---------------------------------------------------------------- joining

  private redeem(): void {
    const inv = this.meta.invitation, conn = this.conn;
    if (!inv || !conn?.negotiated || this.redeemInFlight || this.final) return;
    let entry = this.outbox.find((e) => e.type === 'invite.redeem' && e.target.id === inv.invitationId && e.durability !== 'rejected');
    // after a passing refusal (a rate limit), wait as long as the host said before asking again
    if (entry && entry.retryAt > this.options.clock()) return;
    this.move('joining');
    // the redeem carries the public half of the invitation's door key, whose hash the log keeps (format 3), never the
    // secret in the text itself
    if (!entry) entry = this.record('invite.redeem', { invitationId: inv.invitationId, secret: invitationRedeemSecret(inv), label: this.local.label });
    const sent = entry;
    this.redeemInFlight = true;
    // sendCommand never throws: what it could not do arrives as a rejection, which clears the flag below
    this.sendCommand(sent).then((outcome) => this.guard(() => {
      this.redeemInFlight = false;
      if (this.conn !== conn || !outcome) return;
      const joined = outcome.status === 'accepted' || (outcome.status === 'rejected' && outcome.code === 'already-member');
      if (joined) {
        this.meta.joined = true;
        this.meta.invitation = null;
        this.saveMeta();
        this.settle(sent, 'accepted', null, outcome.status === 'accepted' ? outcome.revision : null);
        this.subscribe();
        return;
      }
      if (outcome.status === 'rejected') {
        this.settle(sent, 'rejected', { code: outcome.code, detail: outcome.detail });
        this.end(REDEEM_STATES[outcome.code] ?? 'invitation-refused', outcome.code, outcome.detail, true);
        return;
      }
      // refused: nothing was stored on the host; a lasting reason ends the attempt, a passing one is tried again
      if (outcome.code === 'too-old' || DRAFT_REFUSALS.has(outcome.code)) {
        this.settle(sent, 'rejected', { code: outcome.code, detail: outcome.detail });
        this.end('invitation-refused', outcome.code, outcome.detail, true);
      } else if (DELEGATION_REFUSALS.has(outcome.code)) {
        this.delegationTrouble(outcome.code, outcome.detail, outcome.floor, outcome.floorStatement);
      } else {
        this.fail(outcome.code, outcome.detail);
        sent.retryAt = this.options.clock() + (outcome.retryAfterMs ?? this.limits.dialBackoffMs);
      }
    }), (error) => { this.redeemInFlight = false; this.caught(error); });
  }

  // ---------------------------------------------------------------- the stream

  private subscribe(): void {
    const conn = this.conn;
    if (!conn?.negotiated || !this.meta.joined || this.final || this.subscribeInFlight) return;
    const now = this.options.clock();
    const id = toB64url(this.options.random(12));
    this.sub = { id, confirmed: false, appliedPos: 0, buffer: new Map(), building: null, syncedTarget: null, received: 0, lastProgressAt: now, lastAckSent: 0, lastAckAt: now };
    this.move('synchronising');
    const cursor = this.snapshot && !this.wantSnapshot ? this.meta.cursor : null;
    this.wantSnapshot = false;
    this.subscribeInFlight = true;
    this.request({ t: 'subscribe', sub: id, delegation: this.local.delegation, cursor, window: this.limits.deliveryWindow }).then((reply) => this.guard(() => {
      this.subscribeInFlight = false;
      if (this.conn !== conn || this.sub?.id !== id) return;
      if (reply.t === 'host-moved') { this.onHostMoved(conn, reply); return; }
      if (reply.t === 'subscribed') {
        this.sub.confirmed = true;
        if (reply.basis !== this.meta.basis) { this.meta.basis = reply.basis; this.saveMeta(); }
        this.pumpOutbox();
        this.sendPresence();
        return;
      }
      if (reply.t === 'refused') {
        if (REMOVED_REFUSALS.has(reply.code)) this.end('access-removed', reply.code, reply.detail, true);
        else if (DELEGATION_REFUSALS.has(reply.code)) this.delegationTrouble(reply.code, reply.detail, reply.floor, reply.floorStatement);
        else if (reply.code !== 'stale-subscription') {
          // asked again later: after the time the host gave (a rate limit), or after the redial backoff
          this.fail(reply.code, reply.detail);
          this.sub = null;
          this.subscribeAt = this.options.clock() + (reply.retryAfterMs ?? this.limits.dialBackoffMs);
        }
        return;
      }
      this.fail('unexpected-reply', 'The host answered the subscription with something else.');
    }), (error) => this.guard(() => {
      this.subscribeInFlight = false;
      if (this.conn !== conn || this.sub?.id !== id) return;
      // the answer was lost; deliveries may still arrive under this id, and a stall resubscribes
      this.fail(transportCode(error), 'The host did not answer the subscription; it will be asked again.');
      this.sub.confirmed = true;
      this.pumpOutbox();
    }));
  }

  private onEvents(peer: DeviceId, body: Uint8Array): void {
    if (peer !== this.meta.host.peerId || !this.conn) return;
    if (!this.conn.negotiated) { this.fail('off-protocol', 'The host sent a stream before negotiating.'); this.options.transport.disconnect(peer); return; }
    const decoded = decodeMessage(body, eventsFromHostSchema, this.offer.bounds.frameBytes + 64 * 1024);
    if (!decoded.ok) { this.fail('malformed-delivery', decoded.reason); return; }
    const msg = decoded.value, sub = this.sub;
    if (!sub || msg.sub !== sub.id) return; // from a subscription this one replaced
    if (msg.t === 'resync') { this.resubscribe(false); return; }
    if (msg.t === 'synced') {
      sub.syncedTarget = Math.max(sub.syncedTarget ?? 0, msg.pos);
      this.checkSynced();
      return;
    }
    const pendingItems: CopyItem[] = [];
    let pendingCursor: string | null = null, restart = false;
    let follow: { authority: SyncAuthority; addrs: string[] } | null = null;
    const flush = () => {
      if (pendingItems.length && pendingCursor) this.options.store.appendItems(pendingItems.splice(0), pendingCursor);
      pendingItems.length = 0;
    };
    for (const item of msg.items) {
      if (item.pos <= sub.appliedPos) continue;
      if (item.pos - sub.appliedPos > this.limits.reorderBuffer) continue;
      sub.buffer.set(item.pos, item);
    }
    for (let next = sub.buffer.get(sub.appliedPos + 1); next; next = sub.buffer.get(sub.appliedPos + 1)) {
      sub.buffer.delete(next.pos);
      sub.appliedPos = next.pos;
      sub.received++;
      sub.lastProgressAt = this.options.clock();
      if (next.k === 'snap-begin') { flush(); sub.building = { base: next.base, parts: [], entries: 0, bytes: 0 }; continue; }
      if (next.k === 'snap-part') {
        if (!sub.building) { restart = true; break; }
        // a snapshot holds no more than this device accepts, in entries and in bytes, counted as each part arrives: a
        // host that sends more is not believed, and nothing of it is kept (second fix pass, 2026-11-22)
        sub.building.entries += next.entries.length;
        sub.building.bytes += byteSize(next.entries);
        if (sub.building.entries > this.limits.snapshotEntriesMax || sub.building.bytes > this.limits.copyBytesMax || sub.building.parts.length >= this.limits.snapshotEntriesMax / this.limits.snapshotPartEntries + SNAPSHOT_FIELDS.length) {
          flush();
          this.tooLarge('snapshot-too-large', `The host sent a snapshot larger than this device accepts (${this.limits.snapshotEntriesMax} entries, ${this.limits.copyBytesMax} bytes); it was dropped.`);
          return;
        }
        sub.building.parts.push({ field: next.field, entries: next.entries });
        continue;
      }
      if (next.k === 'snap-end') {
        if (!sub.building) { restart = true; break; }
        flush();
        const snapshot = assembleSnapshot(sub.building.base, sub.building.parts);
        const bytes = sub.building.bytes;
        sub.building = null;
        this.options.store.replaceCopy(snapshot, next.cursor);
        this.snapshot = snapshot;
        this.items = [];
        this.carried = [];
        this.copyBytes = bytes;
        this.itemBytes = 0;
        this.view = structuredClone(snapshot);
        this.meta.cursor = next.cursor;
        // package 7A: a snapshot from a host that already gave up hosting names the new one but not where it is reached;
        // the old host answers with that (its redirect) once it has handed over, so nothing is followed from here
        continue;
      }
      if (!this.view || sub.building) { restart = true; break; }
      const exact = applyItem(this.view, next);
      // events grow the copy too: past the bound in entries the item is not kept, the copy goes back to what it held
      // before it, and syncing stops rather than grow (second fix pass, 2026-11-22)
      if (entryCount(this.view) > this.limits.snapshotEntriesMax) {
        flush();
        this.view = buildView(this.snapshot!, this.items);
        this.tooLarge('copy-too-large', `This project grew past what this device accepts (${this.limits.snapshotEntriesMax} entries); syncing stopped.`);
        return;
      }
      this.items.push(next);
      this.itemBytes += byteSize(next);
      pendingItems.push(next);
      pendingCursor = next.cursor;
      this.meta.cursor = next.cursor;
      if (next.k === 'event' && next.event.commandKey) this.noticeAccepted(next.event.commandKey, next.event.revision);
      // package 7A: the host gave up hosting; nothing follows this event from it, and the replica goes to the new host
      if (next.k === 'event' && next.event.type === 'hosting.transfer') {
        const p = next.event.payload as { incarnationId: string; nextEpoch: number; to: string; addrs: string[] };
        follow = { authority: { incarnationId: p.incarnationId, epoch: p.nextEpoch, hostDeviceId: p.to }, addrs: Array.isArray(p.addrs) ? p.addrs.slice(0, 8) : [] };
        break;
      }
      if (!exact) { this.wantSnapshot = true; restart = true; break; }
    }
    flush();
    if (follow) { this.sendAck(); this.followAuthority(follow.authority, follow.addrs); return; }
    if (restart) { this.resubscribe(true); return; }
    // the bytes are checked per message, so the copy passes its byte bound by at most one message before this stops it
    if (this.items.length > this.limits.replicaItemsKept || this.copyBytes + this.itemBytes > this.limits.copyBytesMax) {
      if (!this.foldCopy()) {
        this.tooLarge('copy-too-large', `This project grew past what this device accepts (${this.limits.copyBytesMax} bytes); syncing stopped.`);
        return;
      }
    }
    this.sendAck();
    this.checkSynced();
  }

  /**
   * The copy reached this device's bounds (a hostile host, or a project larger than this device accepts): what would
   * pass them is not kept, the connection is closed and syncing stops in the `too-large` state the page shows. The copy
   * and cursor stay as they were before the item or snapshot that passed the bound; `retry` may try again.
   */
  private tooLarge(code: string, detail: string): void {
    this.end('too-large', code, detail, false);
  }

  private checkSynced(): void {
    const sub = this.sub;
    if (!sub || sub.syncedTarget === null || !this.view || sub.building) return;
    if (sub.appliedPos >= sub.syncedTarget && this.stateNow === 'synchronising') {
      this.everSynced = true;
      this.move('connected');
    }
  }

  private sendAck(): void {
    const sub = this.sub;
    if (!sub || !this.conn) return;
    sub.lastAckSent = sub.appliedPos;
    sub.lastAckAt = this.options.clock();
    void this.options.transport.send(this.conn.peer, 'events', encodeMessage({ t: 'ack', sub: sub.id, pos: sub.appliedPos })).catch(() => {});
  }

  /** Starts a new subscription from the cursor (or, when the copy cannot follow, from a fresh snapshot). */
  private resubscribe(snapshot: boolean): void {
    if (snapshot) this.wantSnapshot = true;
    this.sub = null;
    this.subscribeInFlight = false;
    this.subscribe();
  }

  /**
   * Folds the items into a local snapshot so the copy does not grow without bound. Events of types this build does not
   * know change nothing in the view, so they are stepped over and carried beside the snapshot, the newest
   * `carriedUnknownKept` of them (fix pass, 2026-11-22: one such event used to stop every fold for good). The host keeps
   * them all in its log; the replica's copy is a projection and keeps what it can show and say it holds.
   */
  private foldCopy(): boolean {
    if (!this.view || !this.meta.cursor) return true;
    const unknown = this.items.filter((i) => i.k === 'event' && !this.registry.has(i.event.type));
    const carried = [...this.carried, ...unknown].slice(-this.limits.carriedUnknownKept);
    // measured before anything is written: a copy past the byte bound is not folded into the stored snapshot
    const bytes = byteSize(this.view) + byteSize(carried);
    if (bytes > this.limits.copyBytesMax) return false;
    this.carried = carried;
    this.options.store.replaceCopy(this.view, this.meta.cursor, this.carried);
    this.snapshot = structuredClone(this.view);
    this.items = [];
    this.copyBytes = bytes;
    this.itemBytes = 0;
    return true;
  }

  // ---------------------------------------------------------------- notices and presence

  private onControlNotice(peer: DeviceId, body: Uint8Array): void {
    if (peer !== this.meta.host.peerId || !this.conn?.negotiated) return;
    const removed = decodeMessage(body, accessRemovedSchema, 8192);
    if (removed.ok) {
      // a lapsed or superseded delegation is the person's to renew; removal and revocation are lasting
      if (DELEGATION_REFUSALS.has(removed.value.code)) this.delegationTrouble(removed.value.code, removed.value.detail, removed.value.floor, removed.value.floorStatement);
      else this.end('access-removed', removed.value.code, removed.value.detail, true);
      return;
    }
    const basis = decodeMessage(body, basisNoticeSchema, 1024);
    if (basis.ok) { this.meta.basis = basis.value.basis; this.saveMeta(); }
  }

  private onPresence(peer: DeviceId, body: Uint8Array): void {
    if (peer !== this.meta.host.peerId || !this.conn) return;
    if (!this.conn.negotiated) { this.options.transport.disconnect(peer); return; }
    const decoded = decodeMessage(body, presenceDownSchema, 256 * 1024);
    if (!decoded.ok) return;
    const now = this.options.clock();
    const members = new Set((this.view?.members ?? []).map((m) => m.personId));
    for (const e of decoded.value.entries) {
      // presence is kept only for members of the copy, and for at most `presenceEntriesKept` devices, whatever is sent
      if (!members.has(e.personId)) continue;
      const prev = this.presence.get(e.deviceId);
      if (prev && prev.n >= e.n) continue; // older than what is shown: latest wins
      if (!prev && this.presence.size >= this.limits.presenceEntriesKept) this.presence.delete(this.presence.keys().next().value!);
      this.presence.set(e.deviceId, { personId: e.personId, n: e.n, state: e.state, focus: e.focus, at: now });
    }
  }

  /** This device's presence for the others: ephemeral, latest wins, never written to the log. After `stop` or `close`, refused. */
  setPresence(state: 'active' | 'away', focus: PresenceFocus | null = null): SessionAction {
    if (this.halted) return STOPPED;
    this.myPresence = { state, focus };
    this.sendPresence();
    return DONE;
  }

  private sendPresence(): void {
    if (!this.myPresence || !this.conn?.negotiated || !this.sub?.confirmed) return;
    this.presenceSentAt = this.options.clock();
    void this.options.transport.send(this.conn.peer, 'presence', encodeMessage({ t: 'presence', n: ++this.presenceN, state: this.myPresence.state, focus: this.myPresence.focus })).catch(() => {});
  }

  // ---------------------------------------------------------------- the outbox

  /**
   * Saves a command on this device and sends it when it can. It is signed once, now, with the latest basis from the
   * host; every retry sends exactly these bytes.
   */
  submit(type: string, payload: unknown, over: { expectedRevision?: number } = {}): CommandStatus {
    // after stop or close nothing is recorded or sent: the store may already be closed
    if (this.halted) throw stoppedError();
    if (!this.meta.authority || !this.meta.joined) throw Object.assign(new Error('This device has not joined the project yet.'), { code: 'not-joined' });
    if (this.stateNow === 'access-removed') throw Object.assign(new Error('This device no longer has access to the project.'), { code: 'access-removed' });
    if (this.outbox.filter((e) => e.durability !== 'accepted' && e.durability !== 'rejected').length >= this.limits.outboxPending) {
      throw Object.assign(new Error(`At most ${this.limits.outboxPending} commands wait to be sent; wait for some to be accepted.`), { code: 'limit' });
    }
    const entry = this.record(type, payload, over.expectedRevision);
    this.pumpOutbox();
    return this.commandStatus(entry);
  }

  private record(type: string, payload: unknown, expectedRevision?: number, onceKey?: string, resentFrom?: string): OutboxEntry {
    const authority = this.meta.authority!;
    const now = this.options.clock();
    const command = buildCommand(this.registry, {
      local: this.local, projectId: this.meta.projectId, authority, basisSeq: this.meta.basis, type, payload, now, random: this.options.random,
      ...(expectedRevision !== undefined ? { expectedRevision } : {}),
    });
    const envelope = signCommand(command, this.local.device, this.local.delegation);
    const entry: OutboxEntry = {
      key: commandKey(this.local.device.deviceId, command.commandId), hash: sha256Hex(envelope.command), seq: this.nextSeq++, commandId: command.commandId, type, target: { type: command.target.type, id: command.target.id },
      createdAt: now, command: toB64url(envelope.command), signature: toB64url(envelope.signature), durability: 'local', attempts: 0, reason: null, revision: null,
      payload: scrub(type, payload), retryAt: 0, ...(onceKey ? { onceKey } : {}), ...(expectedRevision !== undefined ? { expectedRevision } : {}), ...(resentFrom ? { resentFrom } : {}),
    };
    // written first: if the store refuses, nothing is in the outbox that the store does not hold
    this.options.store.putCommand(entry);
    this.outbox.push(entry);
    return entry;
  }

  /** Sends the next waiting command, one at a time and in order, so a later command never overtakes the one it follows. */
  private pumpOutbox(): void {
    const conn = this.conn;
    if (!conn?.negotiated || conn.mode === 'read-only' || !this.meta.joined || !this.sub?.confirmed || this.inFlight || this.final) return;
    const now = this.options.clock();
    const next = this.outbox.find((e) => (e.durability === 'local' || e.durability === 'sent' || e.durability === 'queued') && e.type !== 'invite.redeem');
    if (!next || next.retryAt > now) return;
    this.inFlight = next.key;
    // sendCommand never throws (a store or transport that throws at once arrives as a rejection), so the flag is always
    // cleared by one of these two handlers and never stays set until the connection drops (second fix pass, item 11)
    this.sendCommand(next).then((outcome) => this.guard(() => {
      if (this.inFlight === next.key) this.inFlight = null;
      // its access ended while this was in flight: this answer decides it (package W1)
      if (this.lingering?.key === next.key) { this.letGo(next, outcome); return; }
      if (outcome) this.onOutcome(next, outcome);
      if (this.conn === conn) this.pumpOutbox();
    }), (error) => {
      if (this.inFlight === next.key) this.inFlight = null;
      if (this.lingering?.key === next.key) this.guard(() => this.letGo(next, null));
      this.caught(error);
    });
  }

  /**
   * Sends one command's stored bytes with this device's current delegation; resolves to the outcome, or null when no
   * answer came. The send is recorded before the request leaves, in one write that also marks the command `unanswered`
   * (second fix pass, item 2): whatever happens next (a stop, a crash, a lost answer) the store says it may have reached
   * the host. An answer that is a refusal says the host did nothing with this send, so the mark goes back to what earlier
   * sends left; an accepted or rejected outcome settles the command and clears it.
   */
  private sendCommand(entry: OutboxEntry): Promise<WireOutcome | null> {
    if (!entry.command || !entry.signature) return Promise.resolve(null);
    const earlier = entry.unanswered === true;
    try {
      const envelope = encodeEnvelope({ command: fromB64url(entry.command)!, signature: fromB64url(entry.signature)!, delegation: this.local.delegation });
      const sending: OutboxEntry = { ...entry, attempts: entry.attempts + 1, durability: 'sent', unanswered: true };
      // the memory follows the store: if the write fails, nothing changed and nothing was sent
      this.options.store.putCommand(sending);
      Object.assign(entry, sending);
      return this.request({ t: 'command', envelope: toB64url(envelope) }).then((reply) => {
        // answered after stop: nothing is recorded; the command stays sent and unanswered on disk, and the next session
        // sends the same bytes, which the host answers from its record of them
        if (this.halted) return null;
        // a refusal says the host did nothing with this send, except `host-error`: the host may have failed after the
        // event was appended (item 9), so that one leaves the send in doubt until an answer or the event settles it
        const nothingDone = (code: string) => code !== 'host-error';
        // package 7A: the device gave up hosting; nothing was done with this send, and the replica follows where it went
        if (reply.t === 'host-moved') {
          entry.unanswered = earlier;
          const conn = this.conn;
          if (conn) queueMicrotask(() => this.guard(() => this.onHostMoved(conn, reply)));
          return null;
        }
        if (reply.t === 'outcome') {
          if (reply.outcome.status === 'refused' && nothingDone(reply.outcome.code)) entry.unanswered = earlier;
          return reply.outcome;
        }
        if (reply.t === 'refused') {
          if (nothingDone(reply.code)) entry.unanswered = earlier;
          return { status: 'refused' as const, code: reply.code, detail: reply.detail, reconcile: reply.reconcile, ...(reply.retryAfterMs !== undefined ? { retryAfterMs: reply.retryAfterMs } : {}), ...(reply.floor !== undefined ? { floor: reply.floor } : {}), ...(reply.floorStatement ? { floorStatement: reply.floorStatement } : {}) };
        }
        return null;
      }, (error) => {
        // the transport gave up after stop (its deadline, or the connection the stop closed): the store may be closed by
        // now, and the entry is already on disk as sent and unanswered
        if (this.halted) return null;
        // no answer: it may or may not have arrived; it stays sent and unanswered (already on disk), and the same bytes go again
        this.fail(transportCode(error), 'A command got no answer from the host; it will be sent again.');
        entry.retryAt = this.options.clock() + 1;
        return null;
      });
    } catch (error) {
      return Promise.reject(error);
    }
  }

  private onOutcome(entry: OutboxEntry, outcome: WireOutcome): void {
    if (entry.durability === 'accepted' || entry.durability === 'rejected' || entry.durability === 'reconcile') return;
    if (outcome.status === 'accepted') { this.settle(entry, 'accepted', null, outcome.revision); return; }
    if (outcome.status === 'rejected') { this.settle(entry, 'rejected', { code: outcome.code, detail: outcome.detail }); return; }
    if (outcome.code === 'too-old' && entry.unanswered) {
      // an earlier send may have reached the host and been accepted before its outcome was compacted away (its answer
      // lost, or this session stopped or crashed before it came): look for its event in the copy. Found, it is accepted;
      // not found, it may still be in the log, so it is never called "not accepted" (second fix pass, item 2). Its event
      // arriving later in the stream still settles it as accepted
      const event = this.findOwnEvent(entry);
      if (event) { this.settle(entry, 'accepted', null, event.revision); return; }
      this.settle(entry, 'reconcile', { code: 'too-old', detail: 'This may already be in the project: an earlier send got no answer, and the host no longer remembers it. Check before doing it again.' });
      return;
    }
    // package 7A: a command signed for an earlier authority. The host looked its key up first (the move or recovery carried
    // the deduplication state), so the command is not in this log under those bytes
    if (outcome.code === 'stale-epoch' || outcome.code === 'stale-incarnation') {
      const signed = this.signedFor(entry), a = this.meta.authority;
      const newer = !!signed && !!a && (signed.incarnationId !== a.incarnationId || signed.epoch < a.epoch);
      if (outcome.code === 'stale-incarnation' && entry.unanswered) {
        // it may have been taken by the host this project was recovered from, in history the recovery does not hold
        this.settle(entry, 'reconcile', { code: 'stale-incarnation', detail: 'This may have reached the device this project was recovered from, in history the recovered project does not hold. Check, then discard it or send it again.' });
        return;
      }
      if (newer && this.conn?.negotiated) { this.resign(entry); return; }
      // the newer authority is not known here yet: it waits, and following the move signs it again
    } else if (DRAFT_REFUSALS.has(outcome.code)) { this.settle(entry, 'rejected', { code: outcome.code, detail: outcome.detail }); return; }
    // the store first, then the memory (item 7): if the write fails, the entry stays as it was in both
    const queued: OutboxEntry = { ...entry, durability: 'queued', reason: { code: outcome.code, detail: outcome.detail }, retryAt: this.options.clock() + (outcome.retryAfterMs ?? this.limits.dialBackoffMs) };
    this.options.store.putCommand(queued);
    Object.assign(entry, queued);
    this.fail(outcome.code, outcome.detail);
    if (DELEGATION_REFUSALS.has(outcome.code)) this.delegationTrouble(outcome.code, outcome.detail, outcome.floor, outcome.floorStatement);
  }

  /**
   * This command's event in the copy (items since the snapshot, and carried ones): by its deduplication key
   * (`dedupKeyOf`), and with the hash of its bytes too when the entry has one, so only these exact bytes count.
   */
  private findOwnEvent(entry: OutboxEntry): { revision: number } | null {
    for (const item of [...this.items, ...this.carried]) {
      if (item.k !== 'event' || !item.event.commandKey) continue;
      const k = item.event.commandKey;
      if (dedupKeyOf(k) === entry.key && (!entry.hash || k === eventCommandKey(entry.key, entry.hash))) return { revision: item.event.revision };
    }
    return null;
  }

  /**
   * A command's own event arrived before (or instead of) its answer: it is accepted. An event's key is the outcome key
   * and the command's content hash (`<device>/<command>#<hash>`), so the event is matched to these exact bytes.
   */
  private noticeAccepted(eventKey: string, revision: number): void {
    const entry = this.outbox.find((e) => (e.hash ? eventCommandKey(e.key, e.hash) === eventKey : e.key === dedupKeyOf(eventKey)));
    if (entry && entry.durability !== 'accepted') this.settle(entry, 'accepted', null, revision);
  }

  /** Settles a command: its signed bytes are dropped (nothing will send them again); a draft keeps what the person asked for. */
  private settle(entry: OutboxEntry, durability: 'accepted' | 'rejected' | 'reconcile', reason: { code: string; detail: string } | null, revision: number | null = null): void {
    // an answer is stored now: nothing about the command is in doubt any more. The store first, then the memory (item 7)
    const settled: OutboxEntry = {
      ...entry, durability, reason, command: null, signature: null, ...(revision !== null ? { revision } : {}),
      ...(entry.unanswered ? { unanswered: false } : {}), ...(durability === 'accepted' ? { payload: null } : {}),
    };
    this.options.store.putCommand(settled);
    Object.assign(entry, settled);
    const done = this.outbox.filter((e) => e.durability === 'accepted' || e.durability === 'rejected' || e.durability === 'reconcile');
    for (const old of done.slice(0, Math.max(0, done.length - this.limits.outboxSettledKept))) {
      this.options.store.deleteCommand(old.key);
      this.outbox.splice(this.outbox.indexOf(old), 1);
    }
  }

  /**
   * The person throws a draft away: one the host did not accept (`rejected`), or one that may have been accepted
   * (`reconcile`) once they have checked the project (third fix pass, item 4). After `stop` or `close` it throws an error
   * coded `stopped` and deletes nothing.
   */
  discardDraft(key: string): boolean {
    if (this.halted) throw stoppedError();
    const at = this.outbox.findIndex((e) => e.key === key && (e.durability === 'rejected' || e.durability === 'reconcile'));
    if (at < 0) return false;
    this.options.store.deleteCommand(key);
    this.outbox.splice(at, 1);
    return true;
  }

  /**
   * The person asks again for what a draft asked (third fix pass, item 4): a NEW command with a new id, signed now with
   * the latest basis, from the draft's type, payload and expected revision. The draft stays as it was (a `reconcile`
   * entry still says it may have been accepted), so both are visible until the person discards the old one. Throws
   * coded `stopped` after `stop` or `close`, `not-a-draft` for anything that is not a `rejected` or `reconcile` entry,
   * and `not-resendable` for an invitation's redeem, whose secret is never kept; otherwise as `submit` does.
   */
  resend(key: string): CommandStatus {
    if (this.halted) throw stoppedError();
    const draft = this.outbox.find((e) => e.key === key && (e.durability === 'rejected' || e.durability === 'reconcile'));
    if (!draft) throw Object.assign(new Error('There is no draft with that key to send again.'), { code: 'not-a-draft' });
    if (draft.type === 'invite.redeem') throw Object.assign(new Error('An invitation is redeemed by joining again, not by resending.'), { code: 'not-resendable' });
    if (!this.meta.authority || !this.meta.joined) throw Object.assign(new Error('This device has not joined the project yet.'), { code: 'not-joined' });
    if (this.stateNow === 'access-removed') throw Object.assign(new Error('This device no longer has access to the project.'), { code: 'access-removed' });
    if (this.outbox.filter((e) => e.durability !== 'accepted' && e.durability !== 'rejected' && e.durability !== 'reconcile').length >= this.limits.outboxPending) {
      throw Object.assign(new Error(`At most ${this.limits.outboxPending} commands wait to be sent; wait for some to be accepted.`), { code: 'limit' });
    }
    const entry = this.record(draft.type, structuredClone(draft.payload), draft.expectedRevision, undefined, draft.key);
    this.pumpOutbox();
    return this.commandStatus(entry);
  }

  // ---------------------------------------------------------------- time

  /** What depends on time passing: redialling, greeting again, noticing a stalled stream, repeating acknowledgements, retries. */
  tick(): void {
    this.guard(() => {
      if (this.final || this.stateNow === 'idle') return;
      const now = this.options.clock();
      if (!this.conn) {
        if (!this.dialing && now >= this.nextDialAt) this.dial();
        return;
      }
      if (!this.conn.negotiated) { this.greet(); return; }
      if (!this.meta.joined) { this.redeem(); return; }
      const sub = this.sub;
      if (!sub) { if (now >= this.subscribeAt) this.subscribe(); return; }
      const waiting = sub.buffer.size > 0 || sub.building !== null || (sub.syncedTarget !== null && sub.appliedPos < sub.syncedTarget) || this.stateNow === 'synchronising';
      if (waiting && now - sub.lastProgressAt > this.limits.stallMs) { this.resubscribe(false); return; }
      if (sub.appliedPos > sub.lastAckSent || now - sub.lastAckAt >= this.limits.ackRepeatMs) this.sendAck();
      if (this.myPresence && now - this.presenceSentAt >= this.limits.presenceTtlMs / 2) this.sendPresence();
      this.pumpOutbox();
      this.askStored();
    });
  }

  // ---------------------------------------------------------------- what the page shows

  private commandStatus(e: OutboxEntry): CommandStatus {
    return {
      commandKey: e.key, type: e.type, target: { ...e.target }, durability: e.durability, label: COMMAND_DURABILITY_LABEL[e.durability], reason: e.reason ? { ...e.reason } : null, createdAt: e.createdAt, attempts: e.attempts,
      standby: e.durability === 'accepted' ? (e.stored === null ? null : e.stored === true) : false,
    };
  }

  /**
   * Package 7A, the fourth fact: asks the host which of this device's accepted commands its standby holds, for those not
   * known yet (at most `storedAskKeys` at a time, every couple of seconds while connected). A host that does not say
   * (this member does not see every scope) is remembered as not saying for those commands.
   */
  private askStored(): void {
    const conn = this.conn, now = this.options.clock();
    if (!conn?.negotiated || !this.sub?.confirmed || this.storedInFlight || now < this.storedAt) return;
    const asking = this.outbox.filter((e) => e.durability === 'accepted' && (e.stored === undefined || e.stored === false)).slice(0, 64);
    if (!asking.length) return;
    this.storedInFlight = true;
    this.storedAt = now + STORED_ASK_MS;
    this.request({ t: 'stored', keys: asking.map((e) => e.key) }).then((reply) => this.guard(() => {
      this.storedInFlight = false;
      if (reply.t !== 'stored') return;
      const held = new Set(reply.keys);
      for (const e of asking) {
        const stored = reply.shown ? held.has(e.key) : null;
        if (e.stored === stored || (!reply.shown && e.stored === null)) continue;
        if (reply.shown && !stored) continue;
        const next: OutboxEntry = { ...e, stored };
        this.options.store.putCommand(next);
        Object.assign(e, next);
      }
    }), () => { this.storedInFlight = false; });
  }

  status(): ReplicaStatus {
    const now = this.options.clock(), sub = this.sub;
    const progress: SyncProgress | null = this.stateNow === 'synchronising' && sub
      ? { phase: sub.building ? 'snapshot' : 'events', received: sub.received, total: sub.syncedTarget }
      : this.stateNow === 'connected' && sub ? { phase: 'done', received: sub.received, total: sub.syncedTarget } : null;
    const members: MemberRow[] = (this.view?.members ?? []).map((m) => {
      const devices = new Set(m.devices);
      for (const [d, p] of this.presence) if (p.personId === m.personId) devices.add(d);
      if (m.personId === this.local.personId) devices.add(this.local.device.deviceId);
      return {
        personId: m.personId, label: m.label, role: m.role, status: m.status,
        devices: [...devices].sort().map((deviceId) => {
          if (deviceId === this.local.device.deviceId) return { deviceId, connection: (this.stateNow === 'connected' ? 'connected' : 'disconnected') as DeviceConnection, focus: this.myPresence?.focus ?? null };
          const p = this.presence.get(deviceId);
          // the host sends presence for its members' devices, never for its own: while this replica is connected to it,
          // the host's device is connected (package T1, the first live run: the room, the members and the administration
          // tab said the host was not connected while its messages arrived)
          if (deviceId === this.meta.host.peerId && this.stateNow === 'connected' && (!p || p.state === 'disconnected')) return { deviceId, connection: 'connected' as DeviceConnection, focus: null };
          const connection: DeviceConnection = !p || p.state === 'disconnected' ? 'disconnected' : p.state === 'away' || now - p.at > this.limits.presenceTtlMs ? 'away' : 'connected';
          return { deviceId, connection, focus: connection === 'disconnected' ? null : p?.focus ?? null };
        }),
      };
    });
    const pending = this.outbox.filter((e) => e.durability === 'local' || e.durability === 'queued' || e.durability === 'sent');
    return {
      role: 'replica', projectId: this.meta.projectId, host: this.meta.host.peerId, state: this.stateNow, label: SYNC_STATE_LABEL[this.stateNow], progress,
      mode: this.conn?.mode ?? 'full', notes: [...(this.conn?.notes ?? []), ...this.unknownTypeNotes()],
      members,
      commands: this.outbox.map((e) => this.commandStatus(e)),
      pending: { saved: pending.filter((e) => e.durability !== 'sent').length, sent: pending.filter((e) => e.durability === 'sent').length },
      drafts: this.outbox.filter((e) => e.durability === 'rejected').length,
      lastError: this.lastError,
    };
  }

  private unknownTypeNotes(): string[] {
    const unknown = [...new Set([...this.carried, ...this.items].flatMap((i) => (i.k === 'event' && !this.registry.has(i.event.type) ? [i.event.type] : [])))].sort();
    return unknown.length ? [`This copy holds records of types this app does not know (${unknown.join(', ')}); they are kept as they arrived.`] : [];
  }
}

/** What is kept of a command with its draft: an invitation's secret never stays on disk. */
function scrub(type: string, payload: unknown): unknown {
  if (type === 'invite.redeem' && payload && typeof payload === 'object') {
    const { secret: _secret, ...rest } = payload as Record<string, unknown>;
    return rest;
  }
  return structuredClone(payload);
}
