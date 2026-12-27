import type { Role } from '../../../shared/collab/access.js';
import { COLLAB_LIMITS } from '../../../shared/collab/limits.js';
import type { DeviceId, PersonId } from '../../../shared/collab/ids.js';
import { delegationBodySchema, revocationBodySchema, type DelegationBody, type LogEvent, type ProtocolOffer, type RefuseCode, type SignedStatement } from '../../../shared/collab/protocol.js';
import type { ProjectState } from '../../../shared/collab/records.js';
import {
  ackSchema, controlRequestSchema, presenceUpSchema,
  type ControlReply, type ControlRequest, type HostPeerPhase, type HostStatus, type MemberRow, type PresenceFocus, type SyncError, type UnplacedItem, type WireItem, type WireOutcome,
} from '../../../shared/collab/sync.js';
import { activeMember, deviceAuthorised, holdsScope } from '../core/access.js';
import { fromB64url, hmac, parseBoundedJson, sha256Hex, toB64url, utf8, type Clock, type RandomSource } from '../core/bytes.js';
import { decodeEnvelope, signCommand } from '../core/envelope.js';
import { SIGNING_DOMAINS, isRevoked, openStatement, personKeyFromSeed, signBytes, verifyBytes, type DelegationCheck } from '../core/identity.js';
import { ProjectLog, type SubmitResult } from '../core/log.js';
import { own } from '../core/maps.js';
import { coreOffer, negotiate, type Negotiation } from '../core/negotiate.js';
import { eventVisible, projectEvents, projectSnapshot, recipientView, type ProjectedEvent, type RecipientView } from '../core/projection.js';
import { hostingExt } from '../core/commands-hosting.js';
import { isHostingCommand } from '../../../shared/collab/hosting.js';
import type { CommandRegistry } from '../core/registry.js';
import type { CollabLogStore } from '../core/store.js';
import { decodeMessage, encodeMessage } from './codec.js';
import { CursorSealer } from './cursor.js';
import { checkInvitationProof, draftInvitation } from './invitation.js';
import { syncLimits, type SyncLimits } from './limits.js';
import { buildCommand, type LocalIdentity } from './local.js';
import { ExpiringMap, SlidingWindow, TokenBucket } from './rate.js';
import type { SessionTransport } from './transport.js';
import { VisibleIndex, eventTag, type Anchor } from './visible.js';
import { snapshotItems, toWireEvent, toWireOutcome, toWireSnapshot, wireRefusal } from './wire.js';

/**
 * The host side of a shared project (package 2C; docs/collab/ARCHITECTURE.md, decisions 8, 9, 10 and 12). The one
 * authority for the project's log: it takes signed commands from connected members, runs each through the core's log
 * (which authenticates the envelope against the transport's peer, authorises it with the effective-access function,
 * deduplicates it and appends it), answers the sender, and sends every member the events they may have, as the core
 * projects them for that member, without the log's global sequence.
 *
 * It owns no socket, file or timer: a transport, a store, a clock and a random source come in, and the binding calls
 * `tick()` now and then (about once a second) for the things that depend on time passing.
 *
 * THE RULE (third fix pass, 2026-11-22). Everything the host does for a member or sends to a member (bytes, lengths,
 * counts, order, which code path runs, and how long it takes, to within the per-event costs stated in
 * docs/collab/progress/2C.md) is a function only of that member's own visible history (what the core's projection
 * sends them, under their own access), that member's own requests, and the public schedule (the clock and `tick`);
 * never of the log's global head, of events in scopes they do not see, or of other members' access outside their view.
 * Three reviews found the same kind of leak in three places (a cursor's length, a notice's timing, a cache key); this
 * pass made it a property of the design and tests it as one (`__tests__/property.test.ts`). In practice that means:
 * a member's cursor names their place by their own lists (`visible.ts`) and is sealed deterministically (`cursor.ts`);
 * a member's snapshot is cached by their own place and revision, for them alone; whatever is kept per member (the
 * verified delegation, the work counters, rate buckets, strikes) is kept for that member alone, never in a table other
 * peers can push them out of; members are re-checked when their own standing changed or on the tick, never because an
 * event they cannot see happened; and the global sequence is used only inside the host, to find places in the log.
 */

/** What the host keeps beside the log: when it last started a deduplication generation, and whether one may start. */
export interface HostMeta {
  lastAdvanceAt: number;
  /** An event every member received has been appended since the last generation started. */
  publicSinceAdvance: boolean;
  /**
   * Devices of active members that presented a delegation the project accepted but never acted, so the log does not know
   * them (a member's second device): the door greets them as known (package 2D's fix pass). Oldest first. They count
   * toward their person's `devicesPerPerson`, and a person's entries are bounded by it, so one member's churn only ever
   * pushes out that member's own oldest (third fix pass, item 5).
   */
  introduced?: Record<string, { personId: PersonId; seq: number }>;
}

/**
 * Kept for callers that waited it out. Since the third fix pass the door answers a valid proof of an invitation that
 * ended with what the log says (used, cancelled, expired), whenever it ended and across restarts, so nothing waits on it.
 */
export const INVITATION_GRACE_MS = 10 * 60_000;

/**
 * Where the binding keeps `HostMeta` (a row in the project's store). Without it the schedule restarts with each start,
 * and a host restarted more often than a generation lasts would never compact (fix pass, 2026-11-22).
 */
export interface HostMetaStore {
  load(): HostMeta | null;
  save(meta: HostMeta): void;
}

export class MemoryHostMetaStore implements HostMetaStore {
  private meta: HostMeta | null = null;
  load(): HostMeta | null { return this.meta ? { ...this.meta } : null; }
  save(meta: HostMeta): void { this.meta = { ...meta }; }
}

export interface HostSessionOptions {
  transport: SessionTransport;
  store: CollabLogStore;
  clock: Clock;
  random: RandomSource;
  local: LocalIdentity;
  /** The host's secret for cursors, at least 32 bytes, kept by the binding: the same one after a restart keeps replicas' cursors good. */
  cursorKey: Uint8Array;
  /** This build, for diagnostics in negotiation. */
  app: string;
  /** Where the generation schedule survives a restart (strongly advised; see `HostMetaStore`). */
  meta?: HostMetaStore;
  registry?: CommandRegistry;
  /** What this host speaks (the core's offer by default). */
  offer?: ProtocolOffer;
  limits?: Partial<SyncLimits>;
  snapshotEvery?: number;
}

interface Queued {
  item: WireItem;
  bytes: number;
}

/** One member's stream: positions count only what was given to this member in this subscription. */
interface Sub {
  id: string;
  personId: PersonId;
  accessRevision: number;
  /** This member's view at `accessRevision` (what they hold and may have), worked out once per revision. */
  view: RecipientView | null;
  viewRevision: number;
  window: number;
  /** The last position given out, the last handed to the transport, and the newest the replica acknowledged. */
  pos: number;
  sentPos: number;
  ackedPos: number;
  lastAck: number;
  /** How far through the log this member's stream has been worked out (global sequence, never sent). */
  scanSeq: number;
  /** True once the stream reached the head and `synced` was sent. */
  live: boolean;
  queue: Queued[];
}

/**
 * Where a connection stands at the door (second fix pass, 2026-11-22): `known`, a device of an active member the project
 * knows (or one that presented an accepted delegation on this connection); `presenting`, any other device, which may
 * only ask the door and then prove an invitation or present a delegation; `proven`, a device that proved it holds an
 * invitation's secret and may now redeem that invitation.
 */
type DoorStage = 'known' | 'presenting' | 'proven';

interface Peer {
  peer: DeviceId;
  connectedAt: number;
  stage: DoorStage;
  /** This connection's challenge, made when it first asked the door. */
  nonce: string | null;
  /** What this connection used at the door, each allowed once (or a few times for asking): never kept by peer id. */
  doorAsks: number;
  /** Door attempts answered `rate-limited` (the door's budget was used up), each costing nothing; a few are allowed. */
  doorWaits: number;
  proveTried: boolean;
  presentTried: boolean;
  /**
   * Rate buckets and the redeem window of a connection that is not a known device's (a proven guest): kept on the
   * connection and gone with it, never in a table keyed by its peer id (third fix pass, item 6). A known device's are
   * kept by peer id so that reconnecting does not refill them.
   */
  ownBuckets: Buckets | null;
  redeems: SlidingWindow | null;
  /** The invitation this connection proved it holds; the only one it may redeem. */
  provenInvitation: string | null;
  negotiation: Extract<Negotiation, { ok: true }> | null;
  personId: PersonId | null;
  /** The delegation this connection presented and the host verified (on subscribing, or at the door). */
  delegation: SignedStatement | null;
  sub: Sub | null;
  recentSubs: string[];
  removed: { code: string; detail: string } | null;
  closeAt: number | null;
  presence: TokenBucket;
  /** The last presence of each device this peer was sent, as projected for it. */
  presenceSent: Map<DeviceId, string>;
  /**
   * This peer's own count of presence updates sent to it, which orders them for it (latest wins). A count shared by
   * every recipient would go up on updates some of them are never sent, telling them that something they cannot see moved.
   */
  presenceSeq: number;
}

/** A peer's rate buckets, kept by peer id across reconnections (a reconnection must not refill them). */
interface Buckets {
  commands: TokenBucket;
  subscribes: TokenBucket;
  signatures: TokenBucket;
}

/** A device's presence as the host shares it. */
interface PresenceView {
  personId: PersonId;
  state: 'active' | 'away' | 'disconnected';
  focus: PresenceFocus | null;
}

interface PresenceEntry extends PresenceView {
  state: 'active' | 'away';
  /** The sender's own counter, to drop an older update that arrives late. */
  srcN: number;
  at: number;
}

/** What the host reads from a command's bytes before running it, trusting none of it (the log checks everything again). */
function peekCommand(bytes: Uint8Array): { type: string | null; basisSeq: number | null; invitationId: string | null; personId: string | null } {
  const parsed = parseBoundedJson(bytes, COLLAB_LIMITS.commandBytes, COLLAB_LIMITS.depth + 4);
  const c = parsed.ok && parsed.value && typeof parsed.value === 'object' ? (parsed.value as { type?: unknown; basisSeq?: unknown; payload?: { invitationId?: unknown } | null; actor?: { personId?: unknown } | null }) : {};
  return {
    type: typeof c.type === 'string' ? c.type : null,
    basisSeq: typeof c.basisSeq === 'number' ? c.basisSeq : null,
    invitationId: c.payload && typeof c.payload === 'object' && typeof c.payload.invitationId === 'string' ? c.payload.invitationId.slice(0, COLLAB_LIMITS.id) : null,
    personId: c.actor && typeof c.actor === 'object' && typeof c.actor.personId === 'string' ? c.actor.personId.slice(0, 200) : null,
  };
}

/** A delegation's fields read without checking its signature: only to decide whether it is worth checking at all. */
function peekDelegation(statement: SignedStatement): DelegationBody | null {
  const bytes = fromB64url(statement.body);
  if (!bytes) return null;
  const parsed = parseBoundedJson(bytes, COLLAB_LIMITS.statementBytes, 4);
  if (!parsed.ok) return null;
  const body = delegationBodySchema.safeParse(parsed.value);
  return body.success ? body.data : null;
}

/** Refusals that are a peer misbehaving rather than a member's ordinary mistake: each one is a strike. */
const STRIKE_REFUSALS = new Set(['malformed', 'bad-signature', 'wrong-peer', 'agent-mismatch', 'protocol-major', 'not-member']);
const REMOVAL_CODE: Record<string, string> = { revoked: 'device-revoked', expired: 'delegation-expired' };
/** Signature checks: a command costs two (the command and its delegation, both checked by the core's log). */
const COMMAND_SIGNATURES = 2;
/**
 * A member's last projected snapshot is kept for them alone, keyed by their own place and access revision, for this
 * long, if it is at most this many stream items: a repeated subscription with nothing new for them reuses it. Kept per
 * member, it is never pushed out by anyone else's subscriptions; the item bound keeps the memory of all of them bounded.
 */
const SNAPSHOT_KEPT_MS = 60_000;
const SNAPSHOT_CACHE_ITEMS = 16;
/** Verified delegations kept per member (by a hash of their bytes), so re-checking a member never verifies again. */
const VERIFIED_PER_PERSON = 64;
/** The most a device at the door may send in one frame: a door request, a proof or a delegation are all far smaller. */
const DOOR_FRAME_BYTES = 8 * 1024;
/** How often a device at the door may ask it (a lost answer is asked again), or wait on the door's budget; past it the device is let go. */
const DOOR_ASKS = 3;

/**
 * What the host did on one member's behalf (third fix pass): events read from the store for them, snapshots built or
 * reused for them, signatures verified for them, cursors opened. The property test compares these between runs with and
 * without hidden activity; they must be equal.
 */
export interface MemberWork {
  eventsRead: number;
  snapshotsBuilt: number;
  snapshotsReused: number;
  signaturesVerified: number;
  cursorsOpened: number;
}
const noWork = (): MemberWork => ({ eventsRead: 0, snapshotsBuilt: 0, snapshotsReused: 0, signaturesVerified: 0, cursorsOpened: 0 });

/**
 * The core's `projectEvents` (server/collab/core/projection.ts), the same steps with the core's own `eventVisible` and
 * projection hooks, on a view the host already holds for the member: the core's works the view out again on every call,
 * over every scope (0.1 ms per call with 1,000 scopes the member does not hold, measured), which put a cost per hidden
 * scope on every delivery. The view is the member's at their current access revision, which is what the core would
 * compute: it holds the same scopes, and the only capability an event's audience can name is project-wide.
 */
function projectWithView(view: RecipientView, state: Readonly<ProjectState>, events: readonly LogEvent[], registry: CommandRegistry): ProjectedEvent[] {
  if (!view.active) return [];
  const out: ProjectedEvent[] = [];
  for (const e of events) {
    if (eventVisible(view, e)) {
      let event: LogEvent | null = e, redacted = false;
      const spec = registry.get(e.type);
      if (spec?.project) {
        event = spec.project(e, view, state);
        if (!event) continue;
        redacted = event !== e;
      }
      if (event.withdrawFrom && !view.held.has(event.withdrawFrom)) { event = { ...event, withdrawFrom: null }; redacted = true; }
      out.push({ kind: 'event', event, redacted });
    } else if (e.withdrawFrom && view.held.has(e.withdrawFrom)) {
      out.push({ kind: 'withdrawn', seq: e.seq, target: { ...e.target } });
    }
  }
  return out;
}

/** A fixed, valid statement signature: verified in place of a presented delegation too malformed to reach the core's verification. */
const STAND_IN = personKeyFromSeed(new Uint8Array(32).fill(7));
const STAND_IN_KEY = STAND_IN.publicKey;
const STAND_IN_BYTES = utf8('lattice-collab/door/stand-in\n');
const STAND_IN_SIGNATURE = signBytes(STAND_IN.seed, SIGNING_DOMAINS.statement, STAND_IN_BYTES);

type DelegationTrouble = Extract<DelegationCheck, { ok: false }>;

/**
 * Why a delegation that failed its check fails, as the core's log would say it: one below the revocation floor the
 * project knows for its person is `floor-too-low` and carries that floor (the person key's holder re-issues above it);
 * a device revoked by name is `device-revoked`; a lapsed one `delegation-expired`.
 */
function delegationRefusal(state: Readonly<ProjectState>, personId: PersonId, check: DelegationTrouble, body: DelegationBody | null): { code: string; detail: string; floor?: number } {
  if (check.code === 'revoked' && body) {
    const known = own(state.revocations, personId);
    if (known && body.seq < known.floorSeq) {
      return { code: 'floor-too-low', detail: 'This device\'s delegation is below the floor this project knows for its person; the person must issue a new one above it.', floor: known.floorSeq };
    }
  }
  return { code: REMOVAL_CODE[check.code] ?? 'bad-delegation', detail: check.detail };
}

/** What a closed session answers in place of doing anything: a coded refusal, and nothing is written or sent. */
const STOPPED_DETAIL = 'This project\'s session is stopped; nothing was done.';
const stoppedResult = (): SubmitResult => ({ kind: 'refused', refusal: { status: 'refused', code: 'stopped' as RefuseCode, detail: STOPPED_DETAIL, reconcile: false } });

export class HostSession {
  readonly log: ProjectLog;
  readonly limits: SyncLimits;
  private readonly offer: ProtocolOffer;
  private readonly sealer: CursorSealer;
  private readonly peers = new Map<DeviceId, Peer>();
  /**
   * Strikes, bans and rate buckets of known devices (members' devices the log knows or that introduced themselves), by
   * peer id. A device at the door or a proven guest never has an entry (its strikes end its connection, its buckets live
   * on it), and known devices are bounded by members times `devicesPerPerson`, so the tables are sized to hold every
   * one of them: no peer can push another's entry out (third fix pass, item 6 and the rule above).
   */
  private readonly strikes: ExpiringMap<{ count: number; at: number }>;
  private readonly bans: ExpiringMap<true>;
  private readonly buckets: ExpiringMap<Buckets>;
  /** Kept for `recordCounts()`; since the third fix pass a proven guest's redeem window lives on its connection, so this stays empty. */
  private readonly redeemPerPeer: ExpiringMap<SlidingWindow>;
  private readonly redeemPerInvitation: ExpiringMap<number>;
  private readonly redeemAll: SlidingWindow;
  /** The door's verification budget, in two shares (`doorProofsPerSecond`, `doorPresentsPerSecond`). */
  private readonly doorProofs: TokenBucket;
  private readonly doorPresents: TokenBucket;
  private readonly presence = new Map<DeviceId, PresenceEntry>();
  /**
   * Resources by scope, each with its place in the state's own order (the order `Object.values(state.resources)` gives:
   * a new resource goes last, a moved one keeps its place). A member's snapshot is projected from only the resources in
   * the scopes they hold, so building it costs nothing per resource they cannot see (the core's `projectSnapshot` reads
   * every resource: 2 ms more with 10,000 in a hidden scope, measured on the host's PC).
   */
  private readonly resourcesByScope = new Map<string, Map<string, number>>();
  private readonly resourcePlace = new Map<string, { scope: string; order: number }>();
  private resourceOrder = 0;
  /** Each member's last snapshot, for them alone: keyed by their place and revision, dropped after `SNAPSHOT_KEPT_MS`. */
  private readonly snapshots = new Map<PersonId, { key: string; items: UnplacedItem[]; at: number }>();
  private readonly unsubscribe: Array<() => void> = [];
  /** The events each member may see, by scope (see `VisibleIndex`): catch-ups read only their own. */
  private readonly index: VisibleIndex;
  /** Each member's delegation bodies whose signatures checked, by a hash of the statement's bytes (bounded per member). */
  private readonly verified = new Map<PersonId, Map<string, DelegationBody>>();
  /** What the host did for each member (see `MemberWork`). */
  private readonly work = new Map<PersonId, MemberWork>();
  /** The key this run makes door challenges with: drawn once, so a challenge costs an HMAC and no draw on the shared source. */
  private readonly nonceKey: Uint8Array;
  private meta: HostMeta;
  /** A meta save failed after an event was appended: tried again on the next tick (the event stands either way). */
  private metaDirty = false;
  private maxQueued = 0;
  private readonly counters = { signatureChecks: 0, snapshotsBuilt: 0, snapshotsReused: 0, rateLimited: 0, strikes: 0, delegationsVerified: 0, doorRefused: 0, doorVerifications: 0 };
  private lastError: SyncError | null = null;
  private closed = false;
  /** Package 7A: the standby's last stored sequence, as the hosting layer last heard it (null: no standby heard). */
  private standbyAt: number | null = null;
  // an explicit field, not a parameter property: the engine runs from source with type stripping alone (package 2D)
  private readonly options: HostSessionOptions;

  private constructor(options: HostSessionOptions) {
    this.options = options;
    this.limits = syncLimits(options.limits);
    this.log = ProjectLog.open(options.store, { localDeviceId: options.local.device.deviceId, ...(options.registry ? { registry: options.registry } : {}), ...(options.snapshotEvery ? { snapshotEvery: options.snapshotEvery } : {}) });
    this.offer = options.offer ?? coreOffer(options.app);
    this.sealer = new CursorSealer(options.cursorKey, options.random);
    this.nonceKey = options.random(32);
    const kept = this.limits.peerRecordsKept;
    // every known device fits: members times the devices each may act from, or the stated bound if that is larger
    const knownKept = Math.max(kept, COLLAB_LIMITS.members * this.limits.devicesPerPerson);
    this.strikes = new ExpiringMap(knownKept);
    this.bans = new ExpiringMap(knownKept);
    this.buckets = new ExpiringMap(knownKept);
    this.redeemPerPeer = new ExpiringMap(kept);
    this.redeemPerInvitation = new ExpiringMap(kept);
    this.redeemAll = new SlidingWindow(this.limits.redeemAllPerMinute, 60_000);
    const now = options.clock();
    this.doorProofs = new TokenBucket(this.limits.doorProofsPerSecond, this.limits.doorProofBurst, now);
    this.doorPresents = new TokenBucket(this.limits.doorPresentsPerSecond, this.limits.doorPresentBurst, now);
    this.meta = options.meta?.load() ?? { lastAdvanceAt: options.clock(), publicSinceAdvance: false };
    this.index = this.buildIndex();
    for (const id of Object.keys(this.log.state?.resources ?? {})) this.placeResource(id);
    const t = options.transport;
    this.unsubscribe.push(
      t.onConnect((peer) => this.guard(() => this.onConnect(peer))),
      t.onDisconnect((peer) => this.guard(() => this.onDisconnect(peer))),
      t.onRequest('control', (peer, _id, body) => this.onControlRequest(peer, body)),
      t.onRequest('events', (peer) => this.offProtocol(peer)),
      t.onRequest('presence', (peer) => this.offProtocol(peer)),
      t.onMessage('control', (peer) => this.guard(() => { this.offProtocol(peer); })),
      t.onMessage('events', (peer, body) => this.guard(() => this.onEventsMessage(peer, body))),
      t.onMessage('presence', (peer, body) => this.guard(() => this.onPresence(peer, body))),
    );
  }

  /**
   * Reads the log once, as the host opens and before any peer is served: the index of who may see what, and the signed
   * statements behind revocation floors. Nothing on a peer's reply path ever reads the whole log again.
   */
  private buildIndex(): VisibleIndex {
    this.floorProofs = new Map();
    let index: VisibleIndex | null = null;
    for (let after = 0; ;) {
      const page = this.log.events(after, 500);
      if (page.length === 0) break;
      // a store that no longer holds the first events: the index starts where the store does
      index ??= new VisibleIndex(page[0]!.seq - 1);
      for (const e of page) { index.add(e); this.noteFloor(e); }
      after = page[page.length - 1]!.seq;
    }
    return index ?? new VisibleIndex(this.log.state?.head.seq ?? 0);
  }

  /** Opens the host for a project whose log is in `store` (it must already exist; see `create`). */
  static open(options: HostSessionOptions): HostSession {
    const host = new HostSession(options);
    if (!host.log.state) throw new Error('the store holds no project; create it first');
    return host;
  }

  /** Creates a new shared project on this device, which is its first host, and opens the session for it. */
  static create(options: HostSessionOptions, project: { name: string }): HostSession {
    const host = new HostSession(options);
    if (host.log.state) throw new Error('the store already holds a project');
    const hex = (n: number) => Buffer.from(options.random(n)).toString('hex');
    const command = buildCommand(host.registry, {
      local: options.local, projectId: `sp_${hex(16)}`, authority: { incarnationId: `inc_${hex(16)}`, epoch: 1 }, basisSeq: 0,
      type: 'project.create', payload: { name: project.name, creatorLabel: options.local.label }, now: options.clock(), random: options.random,
    });
    const result = host.log.submit({ envelope: signCommand(command, options.local.device, options.local.delegation), transportPeer: options.local.device.deviceId, now: options.clock() });
    if (result.kind !== 'outcome' || result.outcome.status !== 'accepted') throw new Error('the project could not be created');
    if (result.event) host.index.add(result.event);
    host.saveMeta();
    return host;
  }

  get registry(): CommandRegistry { return this.log.registry; }
  get state(): Readonly<ProjectState> { return this.log.state as ProjectState; }

  /**
   * What replicas put in a command's `basisSeq`: a deduplication generation, not a log sequence (which would tell a
   * member how many events they did not see). It is the deduplication floor plus one, kept within the head, so a command
   * signed in this generation or the one before is accepted and one from two generations ago is refused as too old.
   */
  basis(): number {
    const floor = this.log.dedupFloorSeq, head = this.state.head.seq;
    return Math.max(floor, Math.min(floor + 1, head));
  }

  /** Closes the session; calling it again changes nothing. Every method that would write or send then refuses `stopped`. */
  close(): void {
    this.closed = true;
    for (const u of this.unsubscribe.splice(0)) u();
  }

  private saveMeta(): void { this.options.meta?.save({ ...this.meta }); }

  // ---------------------------------------------------------------- local commands

  /** Signs and runs a command from this device's own person (the host's owner, or whoever uses this installation). */
  submitLocal(type: string, payload: unknown, over: { expectedRevision?: number } = {}): SubmitResult {
    if (this.closed) return stoppedResult();
    const state = this.state;
    const command = buildCommand(this.registry, {
      local: this.options.local, projectId: state.projectId, authority: state.authority, basisSeq: this.basis(), type, payload,
      now: this.options.clock(), random: this.options.random, ...(over.expectedRevision !== undefined ? { expectedRevision: over.expectedRevision } : {}),
    });
    return this.runCommand(this.options.local.device.deviceId, signCommand(command, this.options.local.device, this.options.local.delegation));
  }

  /** Makes an invitation from this device and records it in the log; the text goes to the guest, the code is read out loud. */
  invite(input: { role: Role; lifetimeMs?: number; invitee?: PersonId | null; note?: string; addrs?: string[]; rendezvous?: string | null }) {
    const draft = draftInvitation({
      random: this.options.random, projectId: this.state.projectId, projectLabel: this.state.name || undefined,
      inviter: { personId: this.options.local.personId, deviceId: this.options.local.device.deviceId },
      host: { peerId: this.options.transport.localPeer, addrs: input.addrs ?? [], rendezvous: input.rendezvous ?? null },
      role: input.role, now: this.options.clock(), lifetimeMs: input.lifetimeMs, invitee: input.invitee ?? null, note: input.note,
    });
    // after close nothing is recorded: the result says `stopped`, and the text names an invitation the log never held
    const result = this.closed ? stoppedResult() : this.submitLocal('invite.create', draft.invitation.payload);
    return { text: draft.text, code: draft.payload.code, invitationId: draft.payload.invitationId, payload: draft.payload, result };
  }

  /**
   * Package 7A: how far the standby replica holds this log (its last stored sequence), told by the hosting layer as the
   * standby asks for more. Only `stored` answers read it, and only for members who see every scope.
   */
  setStandbyPosition(seq: number | null): void { this.standbyAt = seq; }

  /**
   * Package 7A: which of this member's own accepted commands the standby holds. Said only to another device of the host
   * device's own person, who can read the whole log on the host anyway: the standby's progress depends on every event,
   * hidden ones included, and whether someone sees every scope would itself tell them whether a hidden scope exists, so
   * every other member gets the same `shown: false` whatever the project holds.
   */
  private onStored(p: Peer, keys: string[]): ControlReply {
    const state = this.state;
    if (!p.personId || p.personId !== this.options.local.personId || !activeMember(state, p.personId)) return { t: 'stored', keys: [], shown: false };
    // each question reads up to 64 outcomes: charged like a command
    const rate = this.bucketsOf(p).commands.take(this.options.clock());
    if (!rate.ok) return this.rateLimited('Too many questions; wait and try again.', rate.retryAfterMs);
    const at = this.standbyAt ?? 0;
    const held = keys.filter((key) => {
      // only this device's own commands: a key names its device
      if (!key.startsWith(`${p.peer}/`)) return false;
      const o = this.options.store.readOutcome(key);
      const seq = o && o.outcome.status === 'accepted' ? o.outcome.seq : own(state.recentCommands, key)?.seq;
      return seq !== undefined && seq <= at;
    });
    return { t: 'stored', keys: held, shown: true };
  }

  /** Runs a command and, if it appended an event, sends that event on to every member who may have it. */
  private runCommand(peer: DeviceId, envelope: Parameters<ProjectLog['submit']>[0]['envelope']): SubmitResult {
    // package 7A: while a planned move holds the final-acceptance barrier, only hosting commands are taken; the others are
    // refused for now (nothing stored) and their senders keep them pending for the new host. The barrier is the log's own
    // state, so it holds across a restart
    if (hostingExt(this.state).move) {
      const type = peekCommand(envelope.command).type;
      if (!type || !isHostingCommand(type)) return { kind: 'refused', refusal: { status: 'refused', code: 'moving' as RefuseCode, detail: 'Hosting is moving to another device; this change waits and is sent to the new host.', reconcile: false } };
    }
    const result = this.log.submit({ envelope, transportPeer: peer, now: this.options.clock() });
    if (result.kind === 'outcome' && !result.duplicate && result.event) this.afterAppend(result.event);
    return result;
  }

  // ---------------------------------------------------------------- the door

  /**
   * The device the log knows (or one that introduced itself), with the person it acts for, if any. A device revoked by
   * name is reported as such: it is refused at the gate for good (a new device key is the way back).
   */
  private knownDevice(peer: DeviceId): { personId: PersonId; revoked: boolean } | null {
    const state = this.state;
    const rec = own(state.devices, peer);
    const known = rec ? { personId: rec.personId, seq: rec.delegationSeq } : this.meta.introduced?.[peer] ?? null;
    if (!known) return null;
    const named = own(own(state.revocations, known.personId)?.devices ?? {}, peer);
    return { personId: known.personId, revoked: named !== undefined && known.seq < named };
  }

  /**
   * For the transport's gate (2A's `allow`), decided from the log's state alone, the same whether or not any invitation
   * is open (second fix pass, 2026-11-22). A banned peer is refused, and so is a device its person revoked by name. Any
   * other device is admitted: a device of an active member the project knows goes straight in (a lapsed delegation may
   * still be renewed on the connection, and one below a restore's floor re-issued); any other reaches the door, where it
   * must prove an invitation or present a delegation within `presentingDeadlineMs`, and the oldest device still at the
   * door makes room for a newer one. Proven guests never hold the last `memberDeviceReserved` slots and each invitation
   * holds at most one at a time (third fix pass, item 2), so there is always room at the door and the gate needs no count:
   * one invitation's secret no longer shuts out a member's second device.
   */
  admits(peer: DeviceId): boolean {
    if (this.closed) return false;
    const now = this.options.clock();
    if (this.bans.get(peer, now)) return false;
    return !this.knownDevice(peer)?.revoked;
  }

  /**
   * Whether a connected device is past the door: known to the project, or it proved an invitation or presented a member's
   * delegation. A device still `presenting` is not: the transport delivers it nothing but the door (binding/mux.ts).
   */
  passedDoor(peer: DeviceId): boolean {
    const p = this.peers.get(peer);
    return !this.closed && !!p && p.stage !== 'presenting';
  }

  /** Whether the door greets this device as known: the project knows it, its person is active, and it is not revoked by name. */
  private knownAtDoor(peer: DeviceId): boolean {
    const known = this.knownDevice(peer);
    return !!known && !known.revoked && !!activeMember(this.state, known.personId);
  }

  /** Proven guests that are not members yet: the connections holding the non-member slots past the door. */
  private provenCount(except?: Peer): number {
    let n = 0;
    for (const p of this.peers.values()) if (p !== except && p.stage === 'proven' && p.closeAt === null && !this.isMemberPeer(p)) n++;
    return n;
  }

  /** The most proven guests at once: the non-member slots but those kept for members' devices at the door. */
  private provenCap(): number {
    return Math.max(1, this.limits.nonMemberConnections - this.limits.memberDeviceReserved);
  }

  /**
   * Room at the door for one more device: devices still presenting may hold the non-member slots but the reserved ones,
   * and those proven guests hold, and a newcomer lets the oldest of them go when there is no room. A device that holds
   * an invitation, or a member's device with its delegation, passes within a round trip of asking, so strangers who
   * cannot prove anything only hold the door by opening connections faster than that, which the transport's gate bounds.
   */
  private makeRoomAtDoor(): void {
    const n = this.limits.nonMemberConnections, reserved = Math.max(0, Math.min(this.limits.nonMemberReserved, n - 1));
    for (;;) {
      let presenting = 0, oldest: Peer | null = null;
      for (const p of this.peers.values()) if (p.stage === 'presenting') { presenting++; oldest ??= p; }
      if (!oldest || (presenting < n - reserved && presenting + this.provenCount() < n)) return;
      this.letGo(oldest, 'made room for a newer device at the door', false);
    }
  }

  /**
   * Ends a connection at the door. What it did is counted on the connection and in the host's totals only, never in a
   * table keyed by its peer id: a peer id costs a stranger nothing, so such a table would be theirs to fill.
   */
  private letGo(p: Peer, why: string, strike: boolean): void {
    this.counters.doorRefused++;
    if (strike) this.counters.strikes++;
    this.note('door', `A device was let go at the door: ${why}.`);
    this.disconnect(p.peer);
  }

  /** This connection's challenge: an HMAC under this run's key, over the peer and the moment it connected. */
  private nonceFor(p: Peer): string {
    p.nonce ??= toB64url(hmac(this.nonceKey, utf8(`lattice-collab/door/v1\n${p.peer}\n${p.connectedAt}`)));
    return p.nonce;
  }

  /**
   * A device at the door (stage `presenting`). It may ask the door (a few times, for lost answers), then prove an
   * invitation or present a delegation, each once, within the door's verification budget (item 10: past it the answer
   * is `rate-limited` with a retry time, nothing is verified, and the device may try again on the same connection a few
   * times). Anything else, anything malformed, anything larger than a door frame, or anything after it was refused, ends
   * the connection at once. Each proof and each delegation costs exactly one signature verification, whatever it holds
   * (items 3 and 8); nothing costs a rate bucket, a redeem attempt or a record kept by its peer id.
   */
  private atDoor(p: Peer, body: Uint8Array): ControlReply {
    const now = this.options.clock();
    const refuse = (why: string): ControlReply => { this.letGo(p, why, true); return { t: 'refused', code: 'not-proven', detail: 'Prove an invitation or present a delegation first.', reconcile: false }; };
    if (p.closeAt !== null) return refuse('a frame after it was refused');
    if (body.byteLength > DOOR_FRAME_BYTES) return refuse('a frame too large for the door');
    const decoded = decodeMessage(body, controlRequestSchema, DOOR_FRAME_BYTES);
    if (!decoded.ok) return refuse('a malformed frame');
    const req = decoded.value;
    if (req.t === 'door') {
      if (++p.doorAsks > DOOR_ASKS) return refuse('asked the door too often');
      return { t: 'door', nonce: this.nonceFor(p), step: 'present' };
    }
    if (req.t !== 'prove' && req.t !== 'present') return refuse(`${req.t} before proving anything`);
    if (p.proveTried || p.presentTried) return refuse('a second attempt');
    // the door's own budget, taken before anything is verified: an attempt past it costs nothing and may come again
    const taken = (req.t === 'prove' ? this.doorProofs : this.doorPresents).take(now);
    if (!taken.ok) {
      if (++p.doorWaits > DOOR_ASKS) return refuse('waited on the door too often');
      this.counters.rateLimited++;
      return { t: 'refused', code: 'rate-limited', detail: 'The door is busy; try again in a moment.', reconcile: false, retryAfterMs: taken.retryAfterMs };
    }
    return req.t === 'prove' ? this.onProve(p, req, now) : this.onPresent(p, req, now);
  }

  /**
   * A proof that the device holds an invitation's secret (third fix pass, item 2): the door key's public half and its
   * signature over this connection's challenge (`checkInvitationProof`: one SHA-256 and one verification, a known
   * invitation and an unknown one alike). A wrong proof, or one for an invitation the log does not hold, is
   * `invitation-invalid`. A right proof for an invitation that ended is told what the log says (used, expired,
   * cancelled, in the core's order), whenever it ended and across restarts (item 8), and let go after the notice. A right
   * proof for an open invitation another connection already proved, or when the guests' share of the door is full, is
   * `busy` with a retry time (item 2, ii). Otherwise the device is proven and may redeem that invitation, within the
   * redeem budgets, for `presentDeadlineMs`.
   */
  private onProve(p: Peer, req: Extract<ControlRequest, { t: 'prove' }>, now: number): ControlReply {
    p.proveTried = true;
    this.counters.doorVerifications++;
    const state = this.state, inv = own(state.invitations, req.invitationId) ?? null;
    const right = checkInvitationProof({
      storedHash: inv?.secretHash ?? null, projectId: state.projectId, invitationId: req.invitationId,
      host: this.options.transport.localPeer, guest: p.peer, nonce: p.nonce ?? '', key: req.key, proof: req.proof,
    });
    if (!inv || !right || !p.nonce) {
      this.counters.doorRefused++;
      this.counters.strikes++;
      p.closeAt = now;
      return { t: 'refused', code: 'invitation-invalid', detail: 'This invitation is not valid for this project.', reconcile: false };
    }
    const ended = inv.status === 'redeemed' ? { code: 'invitation-used', detail: 'This invitation has already been used.' }
      : now > inv.expiresAt ? { code: 'invitation-expired', detail: 'This invitation has expired; ask for a new one.' }
        : inv.status === 'cancelled' ? { code: 'invitation-cancelled', detail: 'The person who sent this invitation cancelled it.' } : null;
    if (ended) {
      this.counters.doorRefused++;
      p.closeAt = now + this.limits.removeLingerMs;
      return { t: 'refused', ...ended, reconcile: false };
    }
    let holder: Peer | null = null;
    for (const q of this.peers.values()) if (q !== p && q.provenInvitation === inv.id && q.stage === 'proven' && q.closeAt === null && !this.isMemberPeer(q)) holder = q;
    if (holder || this.provenCount(p) >= this.provenCap()) {
      this.counters.doorRefused++;
      p.closeAt = now;
      // a holder has `presentDeadlineMs` from when it connected; past that it is let go and the place is free again
      const retryAfterMs = holder ? Math.max(1000, holder.connectedAt + this.limits.presentDeadlineMs - now) : this.limits.presentingDeadlineMs;
      return { t: 'refused', code: 'busy', detail: 'Someone is already joining with this invitation, or the door is full; try again shortly.', reconcile: false, retryAfterMs };
    }
    p.stage = 'proven';
    p.provenInvitation = inv.id;
    return { t: 'proven' };
  }

  /**
   * A member's other device presenting its delegation (item 4 of the second fix pass). Its signature is verified first,
   * for every delegation presented, without the cache of verified ones (third fix pass, item 3): every `present` costs
   * exactly one verification, and every delegation that is forged, for another device, or from someone who never was a
   * member gets the same answer, so the door tells a stranger nothing about who is or was a member. Only a delegation
   * signed by its person, for this device, says more: a current or former member's device that cannot come in is told
   * why, as on a subscription, and let go after the notice.
   */
  private onPresent(p: Peer, req: Extract<ControlRequest, { t: 'present' }>, now: number): ControlReply {
    p.presentTried = true;
    this.counters.doorVerifications++;
    const refusal = (code: string, detail: string, extra: { floor?: number; floorStatement?: SignedStatement } = {}): ControlReply => {
      this.counters.doorRefused++;
      p.closeAt = now + this.limits.removeLingerMs;
      return { t: 'refused', code, detail, reconcile: false, ...extra };
    };
    const opened = this.verifyDelegation(req.delegation);
    const body = opened && opened.deviceId === p.peer ? opened : null;
    const member = body ? own(this.state.members, body.personId) : undefined;
    if (!body || !member) {
      this.letGo(p, 'a delegation that is not accepted here', true);
      return { t: 'refused', code: 'not-proven', detail: 'This delegation is not accepted here.', reconcile: false };
    }
    const personId = body.personId;
    if (member.status !== 'active') return refusal('not-member', 'This person is not a member of the project.');
    const checked = this.delegationStatus(body, personId, p.peer, now);
    if (!checked.ok) {
      const why = delegationRefusal(this.state, personId, checked, body);
      return refusal(why.code, why.detail, this.floorFields(personId, why));
    }
    const rec = own(this.state.devices, p.peer);
    if (rec && rec.personId !== personId) { this.letGo(p, 'a device acting for another person', true); return { t: 'refused', code: 'not-proven', detail: 'This delegation is not accepted here.', reconcile: false }; }
    if (rec && body.seq < rec.delegationSeq) return refusal('bad-delegation', 'A newer delegation for this device is known here; send that one.');
    if (!rec && this.devicesOf(personId, p.peer) >= this.limits.devicesPerPerson) return refusal('too-many-devices', 'This person already acts from as many devices as a project allows.');
    this.remember(personId, req.delegation, body);
    p.stage = 'known';
    p.personId = personId;
    p.delegation = req.delegation;
    this.introduce(p.peer, personId, body.seq);
    return { t: 'proven' };
  }

  /** A device past the door asking it again (a replica always asks first): it is told to greet; proofs change nothing. */
  private pastDoor(p: Peer, req: Extract<ControlRequest, { t: 'door' | 'prove' | 'present' }>): ControlReply {
    if (req.t === 'door') return { t: 'door', nonce: this.nonceFor(p), step: 'hello' };
    return { t: 'proven' };
  }

  // ---------------------------------------------------------------- delegations

  /** What the host did for one member: an entry only for active members, so no stranger can add one. */
  private workOf(personId: PersonId | null): MemberWork | null {
    if (!personId) return null;
    let w = this.work.get(personId);
    if (!w) {
      if (!activeMember(this.state, personId)) return null;
      this.work.set(personId, (w = noWork()));
    }
    return w;
  }

  /**
   * What the host did on one member's behalf so far (third fix pass): events read for them, snapshots built or reused,
   * signatures verified, cursors opened. For diagnostics and for the property test, which requires it to be the same
   * with and without hidden activity.
   */
  workFor(personId: PersonId): MemberWork {
    return { ...(this.work.get(personId) ?? noWork()) };
  }

  private statementKey(statement: SignedStatement): string {
    return sha256Hex(utf8(`${statement.body}.${statement.signature}`));
  }

  /**
   * Verifies a delegation's signature now, without looking at what was verified before: the door uses it for every
   * delegation presented, so each `present` costs exactly one verification (item 3). A statement too malformed to reach
   * the core's verification costs one verification of a fixed stand-in instead.
   */
  private verifyDelegation(statement: SignedStatement): DelegationBody | null {
    this.counters.delegationsVerified++;
    const opened = openStatement(statement, delegationBodySchema);
    if (!opened.ok && opened.code === 'malformed') verifyBytes(STAND_IN_KEY, SIGNING_DOMAINS.statement, STAND_IN_BYTES, STAND_IN_SIGNATURE);
    return opened.ok ? opened.body : null;
  }

  /** Keeps a verified delegation for its member alone (members only, a bounded number each), so nobody else's can push it out. */
  private remember(personId: PersonId, statement: SignedStatement, body: DelegationBody): void {
    if (!activeMember(this.state, personId) || body.personId !== personId) return;
    let mine = this.verified.get(personId);
    if (!mine) this.verified.set(personId, (mine = new Map()));
    const key = this.statementKey(statement);
    mine.delete(key);
    mine.set(key, body);
    while (mine.size > VERIFIED_PER_PERSON) mine.delete(mine.keys().next().value!);
  }

  /** A delegation this member already had verified, by the hash of its exact bytes, or null. */
  private knownDelegation(statement: SignedStatement, personId: string | null): DelegationBody | null {
    if (!personId) return null;
    return this.verified.get(personId as PersonId)?.get(this.statementKey(statement)) ?? null;
  }

  /**
   * A delegation's body if its signature checks. Each distinct statement of a member is verified once and then kept for
   * that member by a hash of its bytes (item 8 of the second fix pass; per member since the third), so re-checking a
   * connected member after an event, or on every tick, verifies nothing again; what can change (expiry, revocation) is
   * read from the state each time. A verification that checks is counted as work for the member it names.
   */
  private openDelegation(statement: SignedStatement, claimedPerson: string | null): DelegationBody | null {
    const known = this.knownDelegation(statement, claimedPerson);
    if (known) return known;
    const body = this.verifyDelegation(statement);
    if (!body) return null;
    const work = this.workOf(body.personId);
    if (work) work.signaturesVerified++;
    this.remember(body.personId, statement, body);
    return body;
  }

  /** The core's delegation checks other than the signature (`checkDelegation`), on a body already verified, against the state now. */
  private delegationStatus(body: DelegationBody, personId: PersonId, peer: DeviceId, now: number): DelegationCheck {
    const skew = COLLAB_LIMITS.clockSkewMs;
    if (body.personId !== personId) return { ok: false, code: 'person-mismatch', detail: 'The delegation is for another person.' };
    if (body.deviceId !== peer) return { ok: false, code: 'device-mismatch', detail: 'The delegation is for another device.' };
    if (now + skew < body.notBefore) return { ok: false, code: 'not-yet-valid', detail: 'The delegation is not valid yet.' };
    if (body.notAfter !== null && now - skew > body.notAfter) return { ok: false, code: 'expired', detail: 'The delegation has expired.' };
    if (isRevoked(own(this.state.revocations, personId), body.deviceId, body.seq)) return { ok: false, code: 'revoked', detail: 'The person revoked this device.' };
    return { ok: true, body };
  }

  // ---------------------------------------------------------------- connections

  /**
   * Remembers a device that presented an accepted delegation but is unknown to the log, so the door greets it as known.
   * A person's entries are bounded by `devicesPerPerson` and only their own oldest make room (item 5); entries of people
   * who are no longer members go when the table is next written.
   */
  private introduce(peer: DeviceId, personId: PersonId, seq: number): void {
    if (own(this.state.devices, peer)) return;
    const had = this.meta.introduced ?? {};
    if (had[peer]?.personId === personId && had[peer]!.seq >= seq) return;
    const introduced: Record<string, { personId: PersonId; seq: number }> = {};
    for (const [device, entry] of Object.entries(had)) if (device !== peer && activeMember(this.state, entry.personId) && !own(this.state.devices, device)) introduced[device] = entry;
    introduced[peer] = { personId, seq };
    const mine = Object.keys(introduced).filter((d) => introduced[d]!.personId === personId);
    for (const d of mine.slice(0, Math.max(0, mine.length - this.limits.devicesPerPerson))) delete introduced[d];
    this.meta = { ...this.meta, introduced };
    this.saveMeta();
  }

  /**
   * The person-signed revocation statement that set the floor this project knows for a person (package 2D's fix pass):
   * a host's `floor-too-low` carries it, and a replica believes no floor without its own person's signature. Floors enter
   * the state only through `device.revoke` events, which keep the statement; they are read when the host opens and kept
   * up to date as events are appended, so answering with one never reads the log.
   */
  private floorProofs: Map<string, { floorSeq: number; statement: SignedStatement }> = new Map();

  private floorProof(personId: string): SignedStatement | null {
    const known = own(this.state.revocations, personId as PersonId);
    const proof = this.floorProofs.get(personId);
    return known && proof && proof.floorSeq === known.floorSeq ? proof.statement : null;
  }

  private noteFloor(event: LogEvent): void {
    if (event.type !== 'device.revoke') return;
    const statement = (event.payload as { revocation?: SignedStatement } | null)?.revocation;
    if (!statement) return;
    const opened = openStatement(statement, revocationBodySchema);
    if (!opened.ok || opened.body.floorSeq <= 0) return;
    const had = this.floorProofs.get(opened.body.personId);
    if (!had || opened.body.floorSeq > had.floorSeq) this.floorProofs.set(opened.body.personId, { floorSeq: opened.body.floorSeq, statement });
  }

  /** A refusal's fields with the floor's signed statement beside it, when the refusal is `floor-too-low` and the statement is known. */
  private floorFields(personId: string | null, why: { floor?: number; code: string }): { floor?: number; floorStatement?: SignedStatement } {
    if (why.floor === undefined) return {};
    const statement = why.code === 'floor-too-low' && personId ? this.floorProof(personId) : null;
    return { floor: why.floor, ...(statement ? { floorStatement: statement } : {}) };
  }

  /** A device the log knows, of an active member, neither revoked nor expired. */
  private isAuthorisedDevice(peer: DeviceId): boolean {
    const rec = own(this.state.devices, peer);
    return !!rec && !!activeMember(this.state, rec.personId) && deviceAuthorised(this.state, rec.personId, peer, this.options.clock());
  }

  /** A connected peer that counts as a member's: a device the log knows, or one whose delegation this connection verified. */
  private isMemberPeer(p: Peer): boolean {
    return this.isAuthorisedDevice(p.peer) || (!!p.personId && !!p.delegation && !p.removed && !!activeMember(this.state, p.personId));
  }

  /**
   * The devices a person acts from here, but `except`: those the log knows, those introduced (connected or not, and not
   * revoked by name; item 5: they used not to count while disconnected, so one member could churn the table), and those
   * connected with a verified delegation.
   */
  private devicesOf(personId: PersonId, except: DeviceId): number {
    const devices = new Set(Object.values(this.state.devices).filter((d) => d.personId === personId).map((d) => d.deviceId));
    const named = own(this.state.revocations, personId)?.devices ?? {};
    for (const [device, entry] of Object.entries(this.meta.introduced ?? {})) {
      const revokedAt = own(named, device as DeviceId);
      if (entry.personId === personId && !(revokedAt !== undefined && entry.seq < revokedAt)) devices.add(device);
    }
    for (const p of this.peers.values()) if (p.personId === personId && p.delegation) devices.add(p.peer);
    devices.delete(except);
    return devices.size;
  }

  private newBuckets(now: number): Buckets {
    const l = this.limits;
    return {
      commands: new TokenBucket(l.commandsPerSecond, l.commandBurst, now),
      subscribes: new TokenBucket(l.subscribesPerSecond, l.subscribeBurst, now),
      signatures: new TokenBucket(l.signatureChecksPerSecond, l.signatureChecksBurst, now),
    };
  }

  /**
   * A peer's rate buckets: a known device's by its peer id (reconnecting must not refill them), a proven guest's on its
   * connection (item 6: nothing kept by a peer id a stranger can mint).
   */
  private bucketsOf(p: Peer): Buckets {
    const now = this.options.clock();
    if (p.stage !== 'known') return (p.ownBuckets ??= this.newBuckets(now));
    const b = this.buckets.get(p.peer, now) ?? this.newBuckets(now);
    // kept ten minutes past its last use, long enough that reconnecting does not refill it
    this.buckets.set(p.peer, b, now + 10 * 60_000);
    return b;
  }

  /**
   * Takes tokens for signature checks before any is run; false when the peer is over its budget. With `attribute`, the
   * checks are counted as work for the peer's member (a command's two, which the core's log runs); a delegation's is
   * counted where it is verified.
   */
  private chargeSignatures(p: Peer, count: number, attribute: boolean): { ok: true } | { ok: false; retryAfterMs: number } {
    const bucket = this.bucketsOf(p).signatures, now = this.options.clock();
    for (let i = 0; i < count; i++) {
      const taken = bucket.take(now);
      if (!taken.ok) { this.counters.rateLimited++; return taken; }
    }
    this.counters.signatureChecks += count;
    const work = attribute ? this.workOf(p.personId) : null;
    if (work) work.signaturesVerified += count;
    return { ok: true };
  }

  private onConnect(peer: DeviceId): void {
    const now = this.options.clock();
    // the same rule as the gate, again: the gate may have been asked a moment before the state changed
    this.dropPeerState(peer);
    if (!this.admits(peer)) { this.options.transport.disconnect(peer); return; }
    const stage: DoorStage = this.knownAtDoor(peer) ? 'known' : 'presenting';
    if (stage === 'presenting') this.makeRoomAtDoor();
    this.peers.set(peer, {
      peer, connectedAt: now, stage, nonce: null, doorAsks: 0, doorWaits: 0, proveTried: false, presentTried: false, ownBuckets: null, redeems: null, provenInvitation: null,
      negotiation: null, personId: null, delegation: null, sub: null, recentSubs: [], removed: null, closeAt: null,
      presence: new TokenBucket(this.limits.presencePerSecond, this.limits.presenceBurst, now),
      presenceSent: new Map(),
      presenceSeq: 0,
    });
  }

  private onDisconnect(peer: DeviceId): void {
    this.dropPeerState(peer);
  }

  private dropPeerState(peer: DeviceId): void {
    const had = this.peers.get(peer);
    if (!had) return;
    this.peers.delete(peer);
    const entry = this.presence.get(peer);
    if (entry || had.sub) {
      this.presence.delete(peer);
      if (had.personId) this.fanPresence(peer, { personId: had.personId, state: 'disconnected', focus: null });
    }
  }

  private disconnect(peer: DeviceId): void {
    this.dropPeerState(peer);
    this.options.transport.disconnect(peer);
  }

  /**
   * A refused message. A known device's strikes are kept by its peer id and, past the limit, ban it for a while. Any
   * other connection (a device at the door, a proven guest, one the host holds nothing for) is let go at its first strike
   * and nothing is kept about it (item 6: proven guests that never sent hello left 448 records in the review's probe).
   */
  private strike(peer: DeviceId, why: string): void {
    const now = this.options.clock();
    this.counters.strikes++;
    const p = this.peers.get(peer);
    if (!p) { this.options.transport.disconnect(peer); return; }
    if (p.stage === 'presenting') { this.letGo(p, why, false); return; }
    if (p.stage === 'proven') {
      // the answer to what it sent still goes out; then it is let go, at the tick or at once on anything more it sends
      this.counters.doorRefused++;
      this.note('door', `A proven guest was let go: ${why}.`);
      p.closeAt = Math.min(p.closeAt ?? now, now);
      return;
    }
    const s = this.strikes.get(peer, now);
    const count = (s?.count ?? 0) + 1;
    this.strikes.set(peer, { count, at: now }, now + this.limits.strikeWindowMs);
    if (count >= this.limits.strikesToDisconnect) {
      this.bans.set(peer, true, now + this.limits.banMs);
      this.note('peer-banned', `A peer was disconnected after ${count} refused messages (last: ${why}).`);
      this.disconnect(peer);
    }
  }

  /** A message outside the protocol: before negotiation it ends the connection at once; after it, it is a strike. */
  private offProtocol(peer: DeviceId): Uint8Array {
    const p = this.peers.get(peer);
    if (!p || !p.negotiation) {
      this.strike(peer, 'spoke before negotiating');
      this.disconnect(peer);
    } else {
      this.strike(peer, 'a message outside the protocol');
    }
    return encodeMessage({ t: 'refused', code: 'not-negotiated', detail: 'Negotiate first.', reconcile: false });
  }

  private guard(fn: () => void): void {
    if (this.closed) return;
    try { fn(); } catch (error) { this.note('host-fault', `The host failed handling a message: ${(error as Error).message}`); }
  }

  private note(code: string, detail: string): void {
    this.lastError = { code, detail, at: this.options.clock() };
  }

  private rateLimited(detail: string, retryAfterMs: number): ControlReply {
    this.counters.rateLimited++;
    return { t: 'refused', code: 'rate-limited', detail, reconcile: false, retryAfterMs };
  }

  // ---------------------------------------------------------------- control requests

  /**
   * Requests are handled to the end, one at a time, before the next is read: there is never more than one in flight per
   * peer, so no concurrency limit is kept (the transport bounds what waits). The limits are rates (fix pass, 2026-11-22).
   */
  private onControlRequest(peer: DeviceId, body: Uint8Array): Uint8Array {
    if (this.closed) return encodeMessage({ t: 'refused', code: 'busy', detail: 'The host is closing.', reconcile: false });
    const p = this.peers.get(peer);
    if (!p) return encodeMessage({ t: 'refused', code: 'not-negotiated', detail: 'Connect first.', reconcile: false });
    try {
      return encodeMessage(this.handleControl(p, body));
    } catch (error) {
      this.note('host-fault', `The host failed handling a request: ${(error as Error).message}`);
      return encodeMessage({ t: 'refused', code: 'host-error', detail: 'The host could not handle this request.', reconcile: false });
    }
  }

  private handleControl(p: Peer, body: Uint8Array): ControlReply {
    // a device the project does not know speaks only to the door, in frames the door bounds
    if (p.stage === 'presenting') return this.atDoor(p, body);
    // a proven guest that was struck is let go at its next frame (item 6: struck, it is never kept by its peer id)
    if (p.stage === 'proven' && p.closeAt !== null) { this.letGo(p, 'a frame after it was struck', false); return { t: 'refused', code: 'not-proven', detail: 'This connection is closing.', reconcile: false }; }
    const decoded = decodeMessage(body, controlRequestSchema, this.offer.bounds.frameBytes);
    const req = decoded.ok ? decoded.value : null;
    if (req && (req.t === 'door' || req.t === 'prove' || req.t === 'present')) return this.pastDoor(p, req);
    if (!req || (!p.negotiation && req.t !== 'hello')) {
      this.offProtocol(p.peer);
      return { t: 'refused', code: req ? 'not-negotiated' : 'malformed', detail: req ? 'Negotiate first.' : 'The request is not in the expected form.', reconcile: false };
    }
    if (req.t === 'hello') return this.onHello(p, req);
    if (p.removed) return { t: 'refused', code: p.removed.code, detail: p.removed.detail, reconcile: false };
    if (req.t === 'subscribe') return this.onSubscribe(p, req);
    if (req.t === 'stored') return this.onStored(p, req.keys);
    return { t: 'outcome', outcome: this.onCommand(p, req.envelope) };
  }

  private onHello(p: Peer, req: Extract<ControlRequest, { t: 'hello' }>): ControlReply {
    const now = this.options.clock();
    if (req.projectId !== this.state.projectId) {
      p.closeAt = now + this.limits.removeLingerMs;
      return { t: 'hello-refused', code: 'unknown-project', detail: 'This device does not host that project.' };
    }
    const n = negotiate(this.offer, req.offer);
    if (!n.ok) {
      p.closeAt = now + this.limits.removeLingerMs;
      return { t: 'hello-refused', code: 'incompatible', detail: n.reasons.map((r) => r.detail).join(' '), offer: this.offer };
    }
    const a = this.state.authority;
    // package 7A: this device's log names another host now (it wrote its fence and waits for the new host to take it): a
    // member greeting it is told where hosting went, never greeted as if this device still hosted
    if (a.hostDeviceId !== this.options.local.device.deviceId) {
      const last = this.log.events(Math.max(0, this.state.head.seq - 1), 1)[0];
      const addrs = last?.type === 'hosting.transfer' && Array.isArray((last.payload as { addrs?: unknown }).addrs) ? ((last.payload as { addrs: string[] }).addrs).slice(0, 8) : [];
      return { t: 'host-moved', projectId: this.state.projectId, authority: { incarnationId: a.incarnationId, epoch: a.epoch, hostDeviceId: a.hostDeviceId }, host: { peerId: a.hostDeviceId, addrs }, detail: 'Hosting of this project moved to another device.' };
    }
    p.negotiation = n;
    return { t: 'hello-ok', offer: this.offer, authority: { incarnationId: a.incarnationId, epoch: a.epoch, hostDeviceId: a.hostDeviceId }, basis: this.basis(), mode: n.remoteMode };
  }

  private onSubscribe(p: Peer, req: Extract<ControlRequest, { t: 'subscribe' }>): ControlReply {
    const now = this.options.clock(), state = this.state;
    if (p.sub?.id === req.sub) return { t: 'subscribed', sub: req.sub, from: 'cursor', reason: 'duplicate', basis: this.basis() };
    if (p.recentSubs.includes(req.sub)) return { t: 'refused', code: 'stale-subscription', detail: 'That subscription was replaced.', reconcile: false };
    // each subscription builds a snapshot or reads the log and sends up to a window: limited like commands
    const rate = this.bucketsOf(p).subscribes.take(now);
    if (!rate.ok) return this.rateLimited('Too many subscriptions; wait and try again.', rate.retryAfterMs);
    // who this device acts for: the person whose delegation it shows, checked against what the project knows now. Its
    // signature is verified once per distinct statement (charged to the peer then); a forged or malformed delegation, or
    // one for another device, is abuse; one that merely lapsed is a member's ordinary trouble, answered without a strike
    const peeked = peekDelegation(req.delegation);
    if (!peeked || peeked.deviceId !== p.peer) {
      this.strike(p.peer, 'a delegation that does not check');
      return { t: 'refused', code: 'bad-delegation', detail: peeked ? 'The delegation is for another device.' : 'The delegation is not in the expected form.', reconcile: false };
    }
    if (!this.knownDelegation(req.delegation, peeked.personId)) {
      const signatures = this.chargeSignatures(p, 1, false);
      if (!signatures.ok) return this.rateLimited('Too many signatures to check; wait and try again.', signatures.retryAfterMs);
    }
    const body = this.openDelegation(req.delegation, peeked.personId);
    if (!body) {
      this.strike(p.peer, 'a delegation that does not check');
      return { t: 'refused', code: 'bad-delegation', detail: 'The statement was not signed by the person it names.', reconcile: false };
    }
    const personId = body.personId;
    const checked = this.delegationStatus(body, personId, p.peer, now);
    if (!checked.ok) {
      const why = delegationRefusal(state, personId, checked, body);
      return { t: 'refused', code: why.code, detail: why.detail, reconcile: false, ...this.floorFields(personId, why) };
    }
    if (!activeMember(state, personId)) {
      // a connection that never acted for a member, asking as a stranger, is probing
      if (!p.personId) this.strike(p.peer, 'subscribing as a stranger');
      return { t: 'refused', code: 'not-member', detail: 'This person is not a member of the project.', reconcile: false };
    }
    const rec = own(state.devices, p.peer);
    if (rec && rec.personId !== personId) { this.strike(p.peer, 'a device acting for another person'); return { t: 'refused', code: 'bad-delegation', detail: 'This device acts for another person in this project.', reconcile: false }; }
    if (rec && body.seq < rec.delegationSeq) return { t: 'refused', code: 'bad-delegation', detail: 'A newer delegation for this device is known here; send that one.', reconcile: false };
    if (!rec && this.devicesOf(personId, p.peer) >= this.limits.devicesPerPerson) return { t: 'refused', code: 'too-many-devices', detail: 'This person already acts from as many devices as a project allows.', reconcile: false };

    p.personId = personId;
    p.delegation = req.delegation;
    this.introduce(p.peer, personId, body.seq);
    if (p.sub) p.recentSubs = [...p.recentSubs, p.sub.id].slice(-8);
    const member = activeMember(state, personId)!;
    const sub: Sub = { id: req.sub, personId, accessRevision: member.accessRevision, view: null, viewRevision: -1, window: req.window, pos: 0, sentPos: 0, ackedPos: 0, lastAck: -1, scanSeq: state.head.seq, live: false, queue: [] };
    p.sub = sub;
    let from: 'cursor' | 'snapshot' = 'snapshot', reason: string | null = 'no-cursor';
    if (req.cursor) {
      const cursor = this.openCursor(sub, req.cursor);
      if (cursor.ok) { from = 'cursor'; reason = null; sub.scanSeq = cursor.seq; }
      else reason = cursor.code;
    }
    if (from === 'snapshot') this.queueSnapshot(sub);
    this.sendPresenceTo(p);
    this.pump(p);
    return { t: 'subscribed', sub: sub.id, from, reason, basis: this.basis() };
  }

  private onCommand(p: Peer, envelopeText: string): WireOutcome {
    const now = this.options.clock();
    const refusedRate = (detail: string, retryAfterMs: number): WireOutcome => { this.counters.rateLimited++; return { status: 'refused', code: 'rate-limited', detail, reconcile: false, retryAfterMs }; };
    const rate = this.bucketsOf(p).commands.take(now);
    if (!rate.ok) return refusedRate('Too many commands; slow down.', rate.retryAfterMs);
    const bytes = fromB64url(envelopeText);
    const decoded = bytes ? decodeEnvelope(bytes) : null;
    if (!decoded?.ok) { this.strike(p.peer, 'a malformed envelope'); return decoded ? wireRefusal(decoded.refusal) : { status: 'refused', code: 'malformed', detail: 'The envelope is not in the expected form.', reconcile: false }; }
    const peek = peekCommand(decoded.envelope.command);
    // an older app may join and read, but changes nothing until it is updated (negotiation said so)
    if (p.negotiation?.remoteMode === 'read-only' && peek.type !== 'invite.redeem') {
      return { status: 'refused', code: 'read-only', detail: 'Your app is older than this project needs for changes; it can read the project until it is updated.', reconcile: false };
    }
    // a member may claim no later generation than the host's: a higher basis would keep its outcome past every compaction
    if (peek.basisSeq !== null && peek.basisSeq > this.basis()) {
      return { status: 'refused', code: 'basis-ahead', detail: 'The command names a later deduplication generation than this host has; take the basis this host gives.', reconcile: false };
    }
    const member = this.isMemberPeer(p);
    if (!member) {
      // a device that proved an invitation at the door may redeem that invitation and nothing else
      if (p.stage === 'proven' && (peek.type !== 'invite.redeem' || peek.invitationId !== p.provenInvitation)) {
        this.strike(p.peer, 'a command other than redeeming the invitation it proved');
        return { status: 'refused', code: 'not-proven', detail: 'This connection may only redeem the invitation it proved.', reconcile: false };
      }
      // someone who is not a member may only redeem an invitation, and only so often: each try costs signature checks,
      // so tries are bounded per connection (kept on it, item 6), for all non-members together, and for each invitation
      // however many devices are used. Only a device that proved it holds the invitation's secret gets this far
      p.redeems ??= new SlidingWindow(this.limits.redeemPerPeer, this.limits.redeemPerPeerWindowMs);
      const mine = p.redeems.take(now);
      const all = mine.ok ? this.redeemAll.take(now) : mine;
      if (!all.ok) return refusedRate('Too many attempts to join; wait and try again.', all.retryAfterMs);
      if (peek.type === 'invite.redeem' && peek.invitationId) {
        const tries = (this.redeemPerInvitation.get(peek.invitationId, now) ?? 0) + 1;
        this.redeemPerInvitation.set(peek.invitationId, tries, now + COLLAB_LIMITS.invitationLifetimeMs);
        if (tries > this.limits.redeemPerInvitation) return refusedRate('This invitation has been tried too often; ask for a new one.', this.limits.redeemPerPeerWindowMs);
      }
    }
    const signatures = this.chargeSignatures(p, COMMAND_SIGNATURES, true);
    if (!signatures.ok) return refusedRate('Too many signatures to check; wait and try again.', signatures.retryAfterMs);
    const result = this.runCommand(p.peer, decoded.envelope);
    // a member's device whose membership just ended may still have commands on the way: those are not abuse
    if (result.kind === 'refused' && STRIKE_REFUSALS.has(result.refusal.code) && !(result.refusal.code === 'not-member' && p.personId)) this.strike(p.peer, result.refusal.code);
    if (result.kind === 'outcome' && !member && result.outcome.status === 'rejected' && result.outcome.code === 'invitation-invalid') this.strike(p.peer, 'a wrong invitation secret');
    // a guest that redeemed is a member's device from now on: known, with its buckets and strikes kept by its peer id
    if (result.kind === 'outcome' && result.outcome.status === 'accepted' && result.event?.type === 'invite.redeem' && result.event.actor.deviceId === p.peer) {
      p.personId = result.event.actor.personId;
      p.stage = 'known';
    }
    const wire = toWireOutcome(result);
    // the core says floor-too-low with a number; the replica is given the person's own signed statement behind it
    if (wire.status === 'refused' && wire.code === 'floor-too-low') return { ...wire, ...this.floorFields(peek.personId, { code: wire.code, ...(wire.floor !== undefined ? { floor: wire.floor } : {}) }) };
    return wire;
  }

  // ---------------------------------------------------------------- streams

  private onEventsMessage(peer: DeviceId, body: Uint8Array): void {
    const p = this.peers.get(peer);
    if (!p?.negotiation) { this.offProtocol(peer); return; }
    const decoded = decodeMessage(body, ackSchema, 4096);
    if (!decoded.ok) { this.strike(peer, 'a malformed acknowledgement'); return; }
    const ack = decoded.value, sub = p.sub;
    if (!sub) {
      if (p.personId && !p.removed) void this.options.transport.send(peer, 'events', encodeMessage({ t: 'resync', sub: ack.sub, reason: 'no-subscription' })).catch(() => {});
      return;
    }
    if (ack.sub !== sub.id) return; // an acknowledgement for a subscription this one replaced
    const repeated = ack.pos === sub.lastAck;
    sub.lastAck = ack.pos;
    sub.ackedPos = Math.max(sub.ackedPos, Math.min(ack.pos, sub.sentPos));
    // the same acknowledgement again, below what was sent, with nothing left to send: items were lost on the way
    if (repeated && ack.pos < sub.sentPos && sub.queue.length === 0 && sub.live) this.sendEvents(p, { t: 'synced', sub: sub.id, pos: sub.sentPos });
    this.pump(p);
  }

  /**
   * After an event is appended: index it, re-check the connected members whose own standing it changed, then hand it to
   * those who may have it. A member is re-checked when their access revision moved (the core moves it only when what
   * they hold or may do changed, their removal included) or when a `device.revoke` names their person; an event that
   * changes someone else's access, or anything in a scope they cannot see, costs them nothing but a look at whether it
   * is theirs (third fix pass: re-checking everyone on every access event noticed a lapsed delegation at the moment of a
   * hidden event instead of at the tick). The re-check verifies no signature (item 8 of the second fix pass).
   */
  private afterAppend(event: LogEvent): void {
    const keys = this.index.add(event);
    if (event.target.type === 'resource') this.placeResource(event.target.id);
    this.noteFloor(event);
    if (!this.meta.publicSinceAdvance && this.everyMemberReceives(event)) {
      this.meta.publicSinceAdvance = true;
      // the event is in the log whatever happens to this write: a failure is noted and the write tried again on the tick,
      // never turned into an error for the command that was accepted (item 9)
      try { this.saveMeta(); this.metaDirty = false; } catch (error) { this.metaDirty = true; this.note('meta-save', `Saving the host's schedule failed: ${(error as Error).message}`); }
    }
    const state = this.state;
    const named = event.type === 'device.revoke' ? this.touches(event) : null;
    for (const p of this.peers.values()) {
      if (!p.sub || !p.personId) continue;
      const member = activeMember(state, p.personId);
      if (!member || member.accessRevision !== p.sub.accessRevision || (named instanceof Set && named.has(p.personId))) this.recheck(p);
    }
    for (const p of this.peers.values()) {
      const sub = p.sub;
      if (!sub) continue;
      // a stream at the head takes the event straight away; one still catching up reaches it by reading its own index
      if (sub.scanSeq === event.seq - 1) {
        sub.scanSeq = event.seq;
        // the index already said which lists the event is in: the member gets it if their view selects one of them
        const view = this.viewOf(sub);
        const key = view ? this.index.primaryKey(view, keys) : null;
        if (key) this.enqueue(sub, this.itemsFor(sub, [event], new Map([[event.seq, { key, ordinal: this.index.ordinalOf(key, event.seq), seq: event.seq }]])));
      }
      this.pump(p);
    }
  }

  /** Whose standing an event may change: everyone's (it changes access, or its type is unknown here), named persons' (their devices), or nobody's. */
  private touches(event: LogEvent): 'all' | Set<string> | null {
    if (event.type === 'device.revoke') {
      const named = (event.payload as { body?: { personId?: unknown } } | null)?.body?.personId;
      return new Set([event.actor.personId, ...(typeof named === 'string' ? [named] : [])]);
    }
    const spec = this.registry.get(event.type);
    return !spec || spec.affectsAccess ? 'all' : null;
  }

  /** Whether every active member is sent something for this event (the event itself, or a note that a resource left). */
  private everyMemberReceives(event: LogEvent): boolean {
    const state = this.state;
    return Object.values(state.members).every((m) => m.status !== 'active' || projectEvents(state, m.personId, [event], this.registry).length > 0);
  }

  /** Keeps a resource's scope in `resourcesByScope` as the state has it: new resources go last, a move keeps the order. */
  private placeResource(id: string): void {
    const r = own(this.state.resources, id), had = this.resourcePlace.get(id);
    if (!r) { if (had) { this.resourcesByScope.get(had.scope)?.delete(id); this.resourcePlace.delete(id); } return; }
    if (had?.scope === r.scopeId) return;
    const order = had?.order ?? this.resourceOrder++;
    if (had) this.resourcesByScope.get(had.scope)?.delete(id);
    let inScope = this.resourcesByScope.get(r.scopeId);
    if (!inScope) this.resourcesByScope.set(r.scopeId, (inScope = new Map()));
    inScope.set(id, order);
    this.resourcePlace.set(id, { scope: r.scopeId, order });
  }

  /**
   * The core's projected snapshot for a member, projected from a copy of the state that holds only the resources in the
   * scopes they hold, in the state's own order: the result is the one the core gives on the whole state (it would drop
   * every other resource), at no cost per resource the member cannot see.
   */
  private snapshotOf(personId: PersonId, view: RecipientView) {
    const state = this.state, picked: Array<[string, number]> = [];
    for (const scope of view.held) for (const entry of this.resourcesByScope.get(scope) ?? []) picked.push(entry);
    picked.sort((a, b) => a[1] - b[1]);
    const resources: Record<string, ProjectState['resources'][string]> = Object.create(null);
    for (const [id] of picked) { const r = own(state.resources, id); if (r) resources[id] = r; }
    // the scopes they hold, too: the core works out their view again over every scope (0.1 ms per 1,000 hidden ones)
    const scopes: Record<string, ProjectState['scopes'][string]> = Object.create(null);
    for (const id of view.held) { const s = own(state.scopes, id); if (s) scopes[id] = s; }
    return projectSnapshot({ ...state, resources, scopes } as ProjectState, personId);
  }

  /** A member's view at their current access revision, worked out once per revision; null for someone who is not an active member. */
  private viewOf(sub: Sub): RecipientView | null {
    const member = activeMember(this.state, sub.personId);
    if (!member) return null;
    if (!sub.view || sub.viewRevision !== member.accessRevision) {
      sub.view = recipientView(this.state, sub.personId);
      sub.viewRevision = member.accessRevision;
    }
    return sub.view;
  }

  /**
   * Whether a connected member may still have what they are subscribed to. Removed, or their device revoked or expired:
   * their stream ends at once, nothing waiting for them is sent, and they are told. What they may see changed: what was
   * waiting is thrown away and a fresh permitted snapshot takes its place, before the next event. The delegation's
   * signature was verified when it was presented and is not verified again.
   */
  private recheck(p: Peer): void {
    const state = this.state, now = this.options.clock();
    if (!p.personId || !p.delegation || p.removed) return;
    const member = activeMember(state, p.personId);
    if (!member) { this.removeAccess(p, 'not-member', 'You are no longer a member of this project.'); return; }
    const body = this.openDelegation(p.delegation, p.personId);
    const d: DelegationCheck = body ? this.delegationStatus(body, p.personId, p.peer, now) : { ok: false, code: 'bad-signature', detail: 'The delegation does not check.' };
    // the delegation it subscribed with lapsed, but the project already knows a newer one for this device that holds
    const renewed = !d.ok && d.code === 'expired' && deviceAuthorised(state, p.personId, p.peer, now);
    if (!d.ok && !renewed) {
      const why = delegationRefusal(state, p.personId, d, body);
      this.removeAccess(p, why.code, why.detail, this.floorFields(p.personId, why));
      return;
    }
    if (p.sub && p.sub.accessRevision !== member.accessRevision) {
      this.restartWithSnapshot(p.sub);
      this.sendPresenceTo(p);
    }
  }

  private removeAccess(p: Peer, code: string, detail: string, floor: { floor?: number; floorStatement?: SignedStatement } = {}): void {
    p.sub = null;
    p.removed = { code, detail };
    p.closeAt = this.options.clock() + this.limits.removeLingerMs;
    this.presence.delete(p.peer);
    void this.options.transport.send(p.peer, 'control', encodeMessage({ t: 'access-removed', code, detail, ...floor })).catch(() => {});
    if (p.personId) this.fanPresence(p.peer, { personId: p.personId, state: 'disconnected', focus: null });
  }

  /** The sealed cursor for a member at an anchor of theirs (or at the start of their lists): their place, nothing else. */
  private cursorAt(personId: PersonId, accessRevision: number, anchor: Anchor | null, tag: string | null): string {
    const state = this.state;
    return this.sealer.seal({
      projectId: state.projectId, incarnationId: state.authority.incarnationId, personId, accessRevision,
      anchor: anchor && tag ? { k: this.index.idOf(anchor.key), o: anchor.ordinal, t: tag } : null,
    });
  }

  /**
   * A member's cursor back to a place in the log (the global sequence after which their stream resumes, used inside the
   * host only). Anything that is not exactly a place this host gave this member under their current access is a reason
   * for a fresh snapshot: unreadable, forged, for another project, member or incarnation, an older access revision, a
   * list or position this index does not hold, or a position whose event is not the one the cursor was made at (the
   * store changed under it). Opening a cursor reads that one event, for the member alone.
   */
  private openCursor(sub: Sub, sealed: string): { ok: true; seq: number } | { ok: false; code: string } {
    const state = this.state, work = this.workOf(sub.personId);
    if (work) work.cursorsOpened++;
    const opened = this.sealer.unseal(sealed);
    if (!opened.ok) return opened;
    const c = opened.body;
    if (c.projectId !== state.projectId) return { ok: false, code: 'other-project' };
    if (c.personId !== sub.personId) return { ok: false, code: 'other-recipient' };
    if (c.incarnationId !== state.authority.incarnationId) return { ok: false, code: 'incarnation-changed' };
    const member = activeMember(state, sub.personId);
    if (!member) return { ok: false, code: 'not-member' };
    if (c.accessRevision !== member.accessRevision) return { ok: false, code: 'access-changed' };
    if (this.index.broken) return { ok: false, code: 'stale' };
    if (!c.anchor) return this.index.from === 0 ? { ok: true, seq: 0 } : { ok: false, code: 'stale' };
    const key = this.index.keyOf(c.anchor.k), view = this.viewOf(sub);
    if (!key || !view || !this.index.selects(view, key)) return { ok: false, code: 'stale' };
    const seq = this.index.at(key, c.anchor.o);
    if (seq === null) return { ok: false, code: 'ahead' };
    const event = this.readOne(sub, seq);
    if (!event || eventTag(event) !== c.anchor.t) return { ok: false, code: 'stale' };
    return { ok: true, seq };
  }

  /**
   * The events one member may have, as stream items without positions, each with the sealed cursor of its own place in
   * their lists (`anchors`, by the event's sequence).
   */
  private itemsFor(sub: Sub, events: readonly LogEvent[], anchors: ReadonlyMap<number, Anchor>): Array<UnplacedItem> {
    const state = this.state, bySeq = new Map(events.map((e) => [e.seq, e]));
    const cursor = (seq: number) => {
      const anchor = anchors.get(seq), event = bySeq.get(seq);
      // every event handed here comes with its place: a cursor without one would replay the member's whole stream
      if (!anchor || !event) throw new Error('an event reached a member without its place in their lists');
      return this.cursorAt(sub.personId, sub.accessRevision, anchor, eventTag(event));
    };
    const view = this.viewOf(sub);
    return (view ? projectWithView(view, state, events, this.registry) : []).map((pe) => pe.kind === 'event'
      ? { k: 'event' as const, event: toWireEvent(pe.event), redacted: pe.redacted, cursor: cursor(pe.event.seq) }
      : { k: 'withdrawn' as const, target: pe.target, cursor: cursor(pe.seq) });
  }

  /**
   * Queues a fresh permitted snapshot. Its cursor is the member's newest event in their own lists (third fix pass, item
   * 1), and the built snapshot is kept for this member alone, keyed by that place and their access revision, for
   * `SNAPSHOT_KEPT_MS`: a repeated subscription with nothing new for them reuses it, and since the cursor is a
   * deterministic function of the same place, a reused snapshot and a rebuilt one send the very same bytes. The key
   * names nothing anyone else did: the global head, which keyed it before, changed with every hidden event.
   */
  private queueSnapshot(sub: Sub): void {
    const state = this.state, now = this.options.clock();
    const member = activeMember(state, sub.personId), view = this.viewOf(sub);
    if (!member || !view) return;
    sub.accessRevision = member.accessRevision;
    const anchor = this.index.newest(this.index.keysFor(view));
    const key = `${member.accessRevision}|${anchor ? `${this.index.idOf(anchor.key)}:${anchor.ordinal}` : '-'}`;
    const work = this.workOf(sub.personId);
    const kept = this.snapshots.get(sub.personId);
    let items: UnplacedItem[];
    if (kept && kept.key === key && now - kept.at < SNAPSHOT_KEPT_MS) {
      items = kept.items;
      this.counters.snapshotsReused++;
      if (work) work.snapshotsReused++;
    } else {
      const snapshot = this.snapshotOf(sub.personId, view);
      if (!snapshot) return;
      const tagged = anchor ? this.readOne(sub, anchor.seq) : null;
      if (anchor && !tagged) { this.note('snapshot', 'A member\'s newest event could not be read for their cursor.'); return; }
      items = snapshotItems(toWireSnapshot(snapshot), this.cursorAt(sub.personId, member.accessRevision, anchor, tagged ? eventTag(tagged) : null));
      this.counters.snapshotsBuilt++;
      if (work) work.snapshotsBuilt++;
      if (items.length <= SNAPSHOT_CACHE_ITEMS) this.snapshots.set(sub.personId, { key, items, at: now });
      else this.snapshots.delete(sub.personId);
    }
    sub.scanSeq = state.head.seq;
    sub.live = false;
    // a snapshot may go over the ceiling by its own parts, and only into an empty queue
    for (const item of items) this.push(sub, item);
  }

  /** Throws away what was waiting (its positions never left, so they are given out again) and starts again from a snapshot. */
  private restartWithSnapshot(sub: Sub): void {
    sub.queue = [];
    sub.pos = sub.sentPos;
    this.queueSnapshot(sub);
  }

  private push(sub: Sub, item: UnplacedItem): void {
    const full = { ...item, pos: ++sub.pos } as WireItem;
    sub.queue.push({ item: full, bytes: encodeMessage(full).byteLength });
    if (sub.queue.length > this.maxQueued) this.maxQueued = sub.queue.length;
  }

  /** Queues items; a member whose waiting items would pass the ceiling gets a fresh snapshot instead of the backlog. */
  private enqueue(sub: Sub, items: Array<UnplacedItem>): void {
    if (items.length === 0) return;
    if (sub.queue.length + items.length > this.limits.memberQueueItems) { this.restartWithSnapshot(sub); return; }
    for (const item of items) this.push(sub, item);
  }

  /**
   * Catches a member up from where their stream stands to the head, reading only the events their own view selects from
   * the index (item 5 of the second fix pass), each with its place in their lists for its cursor. It stops when what
   * waits for them would pass the ceiling, and they get a snapshot instead; it never counts events they cannot see.
   * The core's projection still decides every event it reads.
   */
  private scan(sub: Sub): void {
    const head = this.state.head.seq;
    if (sub.scanSeq >= head) return;
    // the store no longer has the events after this member's cursor (or the index lost its order): a snapshot replaces them
    if (this.index.broken || sub.scanSeq < this.index.from) { this.restartWithSnapshot(sub); return; }
    const view = this.viewOf(sub);
    if (!view) { sub.scanSeq = head; return; }
    const keys = this.index.keysFor(view);
    for (let after = sub.scanSeq; ;) {
      const room = this.limits.memberQueueItems - sub.queue.length;
      const picked = this.index.after(keys, after, room + 1);
      if (picked.length === 0) break;
      const events = this.readEvents(sub, picked.map((a) => a.seq));
      if (!events) { this.restartWithSnapshot(sub); return; }
      const items = this.itemsFor(sub, events, new Map(picked.map((a) => [a.seq, a])));
      if (sub.queue.length + items.length > this.limits.memberQueueItems) { this.restartWithSnapshot(sub); return; }
      for (const item of items) this.push(sub, item);
      after = picked[picked.length - 1]!.seq;
      // fewer than asked for: that was all of them
      if (picked.length <= room) break;
    }
    sub.scanSeq = head;
  }

  /** One event read for a member (counted as their work); null when the store no longer holds it. */
  private readOne(sub: Sub, seq: number): LogEvent | null {
    return this.readEvents(sub, [seq])?.[0] ?? null;
  }

  /** The events at these sequences, read in runs for one member (counted as their work); null when the store no longer holds one of them. */
  private readEvents(sub: Sub, seqs: readonly number[]): LogEvent[] | null {
    const out: LogEvent[] = [];
    const work = this.workOf(sub.personId);
    if (work) work.eventsRead += seqs.length;
    for (let i = 0; i < seqs.length;) {
      let j = i;
      while (j + 1 < seqs.length && seqs[j + 1] === seqs[j]! + 1) j++;
      const page = this.log.events(seqs[i]! - 1, j - i + 1);
      if (page.length !== j - i + 1 || page[0]!.seq !== seqs[i]) return null;
      out.push(...page);
      i = j + 1;
    }
    return out;
  }

  /** Works a member's stream forward: reads its own events if it is behind, sends what its credit allows, says when it is caught up. */
  private pump(p: Peer): void {
    const sub = p.sub;
    if (!sub) return;
    if (sub.scanSeq < this.state.head.seq) this.scan(sub);
    while (sub.queue.length && sub.queue[0]!.item.pos <= sub.ackedPos + sub.window) {
      const items: WireItem[] = [];
      let bytes = 0;
      while (sub.queue.length && items.length < this.limits.batchItems && sub.queue[0]!.item.pos <= sub.ackedPos + sub.window) {
        const next = sub.queue[0]!;
        if (items.length > 0 && bytes + next.bytes > this.limits.batchBytes) break;
        items.push(next.item);
        bytes += next.bytes;
        sub.queue.shift();
      }
      sub.sentPos = items[items.length - 1]!.pos;
      this.sendEvents(p, { t: 'deliver', sub: sub.id, items });
    }
    if (!sub.live && sub.scanSeq === this.state.head.seq) {
      sub.live = true;
      this.sendEvents(p, { t: 'synced', sub: sub.id, pos: sub.pos });
    }
  }

  private sendEvents(p: Peer, message: unknown): void {
    void this.options.transport.send(p.peer, 'events', encodeMessage(message)).catch(() => {});
  }

  // ---------------------------------------------------------------- presence

  private onPresence(peer: DeviceId, body: Uint8Array): void {
    const p = this.peers.get(peer);
    if (!p?.negotiation) { this.offProtocol(peer); return; }
    if (!p.sub || !p.personId) return; // only a subscribed member's presence is shared
    const decoded = decodeMessage(body, presenceUpSchema, 4096);
    if (!decoded.ok) { this.strike(peer, 'malformed presence'); return; }
    const now = this.options.clock();
    if (!p.presence.take(now).ok) return; // too often: dropped, the next one carries the latest state anyway
    const msg = decoded.value, state = this.state;
    const prev = this.presence.get(peer);
    if (prev && msg.n <= prev.srcN) return; // older than the one already shown
    // a focus the sender may not name is dropped rather than passed on
    let focus = msg.focus;
    if (focus && (!holdsScope(state, p.personId, focus.scopeId) || (focus.resourceId !== null && own(state.resources, focus.resourceId)?.scopeId !== focus.scopeId))) focus = null;
    const entry: PresenceEntry = { personId: p.personId, srcN: msg.n, state: msg.state, focus, at: now };
    this.presence.set(peer, entry);
    this.fanPresence(peer, entry);
  }

  /** What one recipient may see of a device's presence: no focus on anything outside the scopes they hold. */
  private projectPresence(recipient: PersonId, e: PresenceView): PresenceView {
    const state = this.state;
    const focus = e.focus && holdsScope(state, recipient, e.focus.scopeId) && (e.focus.resourceId === null || own(state.resources, e.focus.resourceId)?.scopeId === e.focus.scopeId) ? e.focus : null;
    return { personId: e.personId, state: e.state, focus };
  }

  /** Sends a device's presence to every other subscribed member whose projection of it changed (so hidden moves send nothing). */
  private fanPresence(source: DeviceId, e: PresenceView): void {
    for (const q of this.peers.values()) {
      if (q.peer === source || !q.sub || !q.personId) continue;
      this.sendPresenceEntry(q, source, e);
    }
  }

  private sendPresenceEntry(q: Peer, source: DeviceId, e: PresenceView): void {
    const projected = this.projectPresence(q.personId!, e);
    const key = JSON.stringify([projected.state, projected.focus]);
    if (q.presenceSent.get(source) === key) return;
    q.presenceSent.set(source, key);
    const entry = { personId: projected.personId, deviceId: source, n: ++q.presenceSeq, state: projected.state, focus: projected.focus };
    void this.options.transport.send(q.peer, 'presence', encodeMessage({ t: 'presence-list', entries: [entry] })).catch(() => {});
  }

  /** On subscribing, and after a recipient's access changed: every device's presence as they may see it now. */
  private sendPresenceTo(q: Peer): void {
    for (const [device, e] of this.presence) if (device !== q.peer) this.sendPresenceEntry(q, device, e);
  }

  // ---------------------------------------------------------------- time

  /** What depends on time passing: deadlines, lingering removals, expired delegations and presence, the basis generation. */
  tick(): void {
    if (this.closed) return;
    const now = this.options.clock();
    this.guard(() => {
      for (const p of [...this.peers.values()]) {
        if (p.closeAt !== null && now >= p.closeAt) { this.disconnect(p.peer); continue; }
        // a device at the door has a few seconds to prove or present, then gives its place back; nothing is kept about it
        if (p.stage === 'presenting' && now - p.connectedAt > this.limits.presentingDeadlineMs) { this.letGo(p, 'nothing proved before the deadline', false); continue; }
        if (!p.negotiation && now - p.connectedAt > this.limits.helloDeadlineMs) { this.strike(p.peer, 'no hello'); this.disconnect(p.peer); continue; }
        // a peer past the door that is not a member's yet has a while to redeem or subscribe, then gives the slot back
        if (!this.isMemberPeer(p) && now - p.connectedAt > this.limits.presentDeadlineMs) { this.disconnect(p.peer); continue; }
        if (p.sub) this.recheck(p);
      }
      for (const [device, e] of this.presence) {
        if (e.state === 'active' && now - e.at > this.limits.presenceTtlMs) {
          e.state = 'away';
          this.fanPresence(device, e);
        }
      }
      this.strikes.prune(now);
      this.bans.prune(now);
      this.buckets.prune(now);
      this.redeemPerPeer.prune(now);
      this.redeemPerInvitation.prune(now);
      for (const [personId, kept] of this.snapshots) if (now - kept.at >= SNAPSHOT_KEPT_MS) this.snapshots.delete(personId);
      for (const personId of this.work.keys()) if (!activeMember(this.state, personId)) this.work.delete(personId);
      for (const personId of this.verified.keys()) if (!activeMember(this.state, personId)) this.verified.delete(personId);
      if (this.metaDirty) { this.saveMeta(); this.metaDirty = false; }
      this.generationTick(now);
      for (const p of this.peers.values()) this.pump(p);
    });
  }

  /**
   * Deduplication generations start on the host's own schedule, every `basisGenerationMs` from the last scheduled
   * moment, and at a scheduled moment only if an event every member received has been appended since the last one (fix
   * pass, 2026-11-22: waiting for the head to pass the basis let the first hidden event in a quiet project start a
   * generation on the next tick, and the notice told every member something hidden had just happened). Members know
   * the schedule and every event they received, so whether and when a generation starts tells them nothing more. Such
   * an event also guarantees the head is past the basis, so a basis is never ahead of the log.
   *
   * The schedule is saved before the log is compacted (item 7 of the second fix pass): a crash between the two then
   * costs one generation of slack (the next scheduled moment compacts), never a second compaction for the same moment
   * after the restart, which would have made commands in flight too old a generation early.
   */
  private generationTick(now: number): void {
    const due = this.meta.lastAdvanceAt + this.limits.basisGenerationMs;
    if (now < due) return;    // the scheduled moment, not the tick that noticed it, so a late tick does not move the schedule
    const at = due + Math.floor((now - due) / this.limits.basisGenerationMs) * this.limits.basisGenerationMs;
    const b = this.basis();
    const advance = this.meta.publicSinceAdvance && this.state.head.seq >= b + 1 && !this.log.readOnlyReason;
    this.meta = { ...this.meta, lastAdvanceAt: at, ...(advance ? { publicSinceAdvance: false } : {}) };
    this.saveMeta();
    if (!advance) return;
    this.log.compact(b);
    const notice = encodeMessage({ t: 'basis', basis: this.basis() });
    for (const p of this.peers.values()) if (p.negotiation && !p.removed) void this.options.transport.send(p.peer, 'control', notice).catch(() => {});
  }

  // ---------------------------------------------------------------- what the page shows

  status(): HostStatus {
    const state = this.state, local = this.options.local.device.deviceId, now = this.options.clock();
    const members: MemberRow[] = Object.values(state.members).map((m) => {
      const devices = new Set(Object.values(state.devices).filter((d) => d.personId === m.personId).map((d) => d.deviceId));
      for (const p of this.peers.values()) if (p.personId === m.personId && !p.removed) devices.add(p.peer);
      return {
        personId: m.personId, label: m.label, role: m.role, status: m.status,
        devices: [...devices].sort().map((deviceId) => {
          const p = this.peers.get(deviceId), pres = this.presence.get(deviceId);
          const connection = deviceId === local ? 'connected' as const : !p?.sub ? 'disconnected' as const : pres?.state === 'away' ? 'away' as const : 'connected' as const;
          return { deviceId, connection, focus: deviceId === local ? null : pres?.focus ?? null };
        }),
      };
    }).sort((a, b) => a.personId.localeCompare(b.personId));
    const phase = (p: Peer): HostPeerPhase => (p.removed ? 'removed' : p.stage === 'presenting' ? 'presenting' : !p.negotiation ? 'negotiating' : !p.sub ? 'negotiated' : p.sub.live ? 'live' : 'synchronising');
    let queued = 0;
    for (const p of this.peers.values()) queued = Math.max(queued, p.sub?.queue.length ?? 0);
    return {
      role: 'host', projectId: state.projectId, state: this.log.readOnlyReason ? 'read-only' : 'hosting', readOnlyReason: this.log.readOnlyReason,
      members,
      peers: [...this.peers.values()].map((p) => ({ peer: p.peer, personId: p.personId, phase: phase(p), queued: p.sub?.queue.length ?? 0, strikes: this.strikes.get(p.peer, now)?.count ?? 0 })),
      queues: { queued, maxQueued: this.maxQueued, ceiling: this.limits.memberQueueItems },
      basis: this.basis(),
      counters: { ...this.counters },
      lastError: this.lastError,
    };
  }

  /** How many records the host keeps about peers (strikes, bans, buckets, redeem counts), for the tests that bound them. */
  recordCounts(): { strikes: number; bans: number; buckets: number; redeemPerPeer: number; redeemPerInvitation: number } {
    return { strikes: this.strikes.size, bans: this.bans.size, buckets: this.buckets.size, redeemPerPeer: this.redeemPerPeer.size, redeemPerInvitation: this.redeemPerInvitation.size };
  }
}
