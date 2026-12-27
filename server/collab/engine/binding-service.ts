import fs from 'node:fs';
import { multiaddr } from '@multiformats/multiaddr';
import type { CollabBindingCode, CollabBindingCode2, CollabBindingCode3, CollabBody, CollabOp, CollabResult } from '../../../shared/collab/ipc.js';
import { commandKey as commandKeyOf, type CommandId, type DeviceId, type PersonId, type SharedProjectId } from '../../../shared/collab/ids.js';
import type { DurabilityState, SignedStatement } from '../../../shared/collab/protocol.js';
import type { ProjectState } from '../../../shared/collab/records.js';
import type { InvitationPayload, SyncState } from '../../../shared/collab/sync.js';
import { sha256Hex, type RandomSource } from '../core/bytes.js';
import { coreRegistry } from '../core/commands.js';
import { signCommand } from '../core/envelope.js';
import { cryptoRandom, isRevoked } from '../core/identity.js';
import { ProjectLog } from '../core/log.js';
import { own } from '../core/maps.js';
import { DEFAULT_LIMITS, circuitAddress, createPeerNode, type BackoffOptions, type GateContext, type ModeConfig, type NearbyFactory, type NetLimits, type PeerNode, type PeerNodeEvents } from '../net/index.js';
import { HostSession, ReplicaSession, buildCommand, checkInvitationUsable, parseInvitationText, type FloorRequest, type OutboxEntry, type SyncLimits } from '../session/index.js';
import type { SessionTransport } from '../session/transport.js';
import { CollabStoreError, checkProjectId, projectPaths } from '../store/paths.js';
import { rootFromArgv } from '../store/engine-service.js';
import { ProjectStore } from '../store/project-store.js';
import { EventQueue } from '../binding/events.js';
import { forgetRefusedText, otherActiveMembers, othersField } from '../binding/holders.js';
import { checkReplacement, cursorKeyFor, dropIdentity, openIdentity, type HeldIdentity } from '../binding/identity.js';
import { readKeyedHash, submitHash, writeKeyedHash } from '../binding/keyed-submits.js';
import { KeyJournal, bodyHash, type KeyRecord } from '../binding/keys.js';
import { KEYS_IN_DOUBT_TEXT, KeysDoubt, keysUnreadableText } from '../binding/keys-doubt.js';
import { ProjectMux, type BlobsPart, type DocsLane, type MuxLimits } from '../binding/mux.js';
import { ProjectRegistry } from '../binding/registry.js';
import { replaceEndedCopy } from '../binding/rejoin.js';
import { peoplePage, visibleTo } from '../binding/people.js';
import { invitationIdOf, invitationIdOnly } from '../binding/shown-once.js';
import { dialThroughRelaysWithoutReservation } from '../binding/relay-dial.js';
import { presentGrant } from '../binding/relay-grant.js';
import { checkRendezvousUrl, deleteRecord, getRecord, newHandle, openRecord, putRecord, sealRecord, type Fetch } from '../binding/rendezvous.js';
import { ReachKeeper, readBook, writeBook } from '../binding/reach.js';
import { CODE_ANSWER_MS, CODE_COMPARE_SLOTS, codeKey, decodeAnswer, decodeAsk, encodeAnswer, encodeAsk, guestProof, hostProof, openDetails, sameProof, sealDetails, type CodeAnswer } from '../binding/invite-code.js';
import net from 'node:net';
import { CODE_SECRET_BYTES, canonicalAddress, packInviteCode, readInviteCode } from '../projects/compact.js';
import type { AddressKind } from '../reach/addresses.js';
import type { ScriptRunner } from '../reach/firewall.js';
import { realMapperDeps, type MapperDeps } from '../reach/mapper.js';
import type { CollabReachView } from '../../../shared/collab/ipc.js';
import { SqliteHostMetaStore, SqliteReplicaStore, clearCreating, markCreating, readHostCommands, readProjectRecord, writeHostCommands, writeProjectRecord, type HostCommandRow } from '../binding/stores.js';
import { describeError } from './fatal.js';
import type { EngineRegistrar, EngineService, OpCall } from './host.js';
import { bindRoomPort, type RoomBindingPort } from '../room/port.js';
import { bindLifecyclePort, type LifecycleBindingPort } from '../lifecycle/port.js';
import { HostingNode, type HostingSessions } from '../hosting/node.js';
import { SqliteHostingStore } from '../hosting/store.js';
import { StoreContent } from '../hosting/content.js';
import type { AuthorityChange, HostMovedReply } from '../session/replica.js';

/**
 * The engine binding (Shared projects package 2D): what makes two engine processes hold one shared project. It binds
 * package 2C's sessions to package 2A's peer node, package 1C's project stores and the engine's IPC, all inside the
 * engine process. docs/collab/progress/2D.md lists every op and event, the order the service calls them in, and what
 * each test proves (and its "Fix pass" section what changed after review).
 *
 * - Identity: the service hands over this device's key and delegation (`identity.provide`) when networking is first
 *   needed; it lives in this process's memory only and is dropped when networking goes off. Until then every op that
 *   needs it answers a coded `no-identity`.
 * - One peer node per engine, made from that key and started `off`. Its mode follows what is shared or joined: with no
 *   project open nothing listens and no relay is contacted (architecture decision 12); with one open it takes the mode
 *   the service configured (LAN on named addresses, or relay-only), and when the last one closes it goes off again, the
 *   node stops and the key is dropped. A replica whose attempt or access ended for good is closed at once (fix pass), so
 *   it never keeps the node listening, and is recorded as ended so the page can say why and the person can forget it.
 * - The gate (2A's `allow`) is answered from the open projects (the multiplexer asks each session, 2C's `admits`).
 * - A transport per project over the one node (binding/mux.ts), and each project's state under the engine's data folder
 *   through 1C (`<data folder>/collab/projects/<id>/`), so a restart reopens what was open and loses nothing accepted.
 * - Ops that change projects run one at a time; each checks its own deadline before it writes anything, so an op the
 *   engine already answered DEADLINE never runs later, and create, invite, join and submit take an idempotency key.
 */

export interface BindingServiceOptions {
  /** `<data folder>/collab`; read from `--data-dir` when left out (as the store service does). */
  root?: string | null;
  argv?: readonly string[];
  /** How often sessions tick and events are worked out (1 s). */
  tickMs?: number;
  sessionLimits?: Partial<SyncLimits>;
  netLimits?: Partial<Omit<NetLimits, 'frameCeiling' | 'queueFrames'>>;
  reconnect?: Partial<BackoffOptions>;
  muxLimits?: Partial<MuxLimits>;
  /** Nearby discovery's maker: libp2p's mDNS by default; tests pass a stand-in that sends nothing. */
  nearby?: NearbyFactory;
  fetch?: Fetch;
  now?: () => number;
  random?: RandomSource;
  /** How long an identity handed over with no project open waits for the share or join it was handed over for (60 s). */
  identityIdleMs?: number;
  eventFlushMs?: number;
  /** Where the binding says what it did; never given a key, a grant, an invitation's text or a secret. */
  log?: (line: string) => void;
  /** This build, for negotiation diagnostics. */
  app?: string;
  /** Test seam: how a forgotten project's folder is removed (a test makes it fail as a held file would). */
  removeFolder?: (dir: string) => Promise<void>;
  /**
   * Package Z2: how the router is reached for port forwarding. Left out: this PC's real gateway and SSDP, except inside a
   * test run, where it is null (nothing reaches a real router); tests pass a stand-in router's addresses.
   */
  portMapper?: MapperDeps | null;
  /** Package Z2: Windows Firewall's read-only check (tests pass its output; PowerShell otherwise). */
  firewall?: ScriptRunner;
  /** Package Z2 test seam: what kind an address is (a test treats its loopback stand-in's address as public). */
  classifyAddress?: (address: string) => AddressKind;
}

/** What the documents service (package 4C) reads of one open project: its role, store and session. */
export interface BindingRuntimeView {
  readonly projectId: SharedProjectId;
  readonly role: 'host' | 'replica';
  readonly store: ProjectStore;
  readonly host: HostSession | null;
  readonly replica: ReplicaSession | null;
  readonly closing: boolean;
}

/**
 * The binding as the documents service (package 4C, server/collab/documents/) sees it: the open projects, each project's
 * `docs` channel, this device's identity (ids only, never the key), and a call when a project opens or is about to close,
 * so the documents close before the project's store does. One per engine, found through the registrar both services were
 * registered with (`bindingLinkOf`), so two engines in one test process never share one.
 */
export interface BindingLink {
  readonly root: string | null;
  now(): number;
  random(n: number): Uint8Array;
  local(): { personId: PersonId; deviceId: DeviceId; label: string } | null;
  runtime(projectId: string): BindingRuntimeView | null;
  runtimes(): BindingRuntimeView[];
  docsLane(projectId: string): DocsLane | null;
  /** Package 4D: the project's `blobs` channel, for source proposals' content (server/collab/source/transfer.ts). */
  blobsLane(projectId: string, part: BlobsPart): DocsLane | null;
  /** Package 6B: the project's `tunnel` channel, for offered terminals and previews (binding/mux.ts `tunnelLane`). */
  tunnelLane?(projectId: string): DocsLane | null;
  /** Package 6A: each project's `call` channel (server/collab/call/engine.ts). */
  callLane(projectId: string): DocsLane | null;
  onRuntime(listener: (projectId: string, change: 'opened' | 'closing') => void): () => void;
}
const LINKS = new WeakMap<object, BindingLink>();
/** The binding registered with this registrar (one engine host), or null when there is none. */
export const bindingLinkOf = (registrar: object): BindingLink | null => LINKS.get(registrar) ?? null;

/** A refusal an op answers with its code (shared/collab/ipc.ts, COLLAB_BINDING_CODES and COLLAB_BINDING_CODES_2). */
class Refusal extends Error {
  readonly code: CollabBindingCode | CollabBindingCode2 | CollabBindingCode3;
  /** Fields an op's refusal may carry beside its code (project.forget's `devices`). */
  readonly extra: Record<string, unknown> | null;
  constructor(code: CollabBindingCode | CollabBindingCode2 | CollabBindingCode3, message: string, extra: Record<string, unknown> | null = null) { super(message); this.code = code; this.extra = extra; }
}

interface InvitationHold {
  invitationId: string;
  expiresAt: number;
  handle: string | null;
  /** Kept in memory while a rendezvous record may need publishing again; never written anywhere. */
  secret: string | null;
  publishedUntil: number;
  addrsKey: string;
  /** After a publish that failed, the earliest the next is tried (the service is not asked every tick). */
  retryAt: number;
  /**
   * Where the record was published and the grant that may delete it, kept with the record until it is deleted (second fix
   * pass, item 8): settings cleared meanwhile must not leave a record behind until its time runs out. Memory only.
   */
  deleteWith: { base: URL; grant: string } | null;
  /** A republish waiting in the queue, so the tick does not queue another behind it. */
  republishing: boolean;
  /**
   * Package Z3: an invite code's stretched key and the invitation's text, held in memory only while the invitation is open,
   * so a joiner who proves the code gets the text. Gone when the invitation ends (and with an engine restart: its link and
   * text keep working, the code does not).
   */
  code?: { key: Buffer; text: string } | null;
}

interface Runtime {
  projectId: SharedProjectId;
  role: 'host' | 'replica';
  store: ProjectStore;
  transport: SessionTransport;
  host: HostSession | null;
  replica: ReplicaSession | null;
  label: string | null;
  via: 'invitation' | 'project' | null;
  lastState: string;
  lastCode: string | null;
  joined: boolean;
  /** Known accepted by its host (it only ever becomes true), read from the store (stores.ts, `accepted`). */
  acceptedKnown: boolean;
  commands: Map<string, string>;
  /** The host's own commands (second fix pass, item 4): loaded from the store, written there after each submit. */
  hostCommands: HostCommandRow[];
  invitations: Map<string, InvitationHold>;
  announced: Set<string>;
  closing: boolean;
  /** Set while a replica whose attempt ended is about to try again: the node takes its mode first, then it dials. */
  waking: boolean;
  /**
   * Package 7A: the project's hosting on this device (standby feed or copy, a move's steps, recovery), which may switch the
   * runtime between host and replica through `hostingSessions`.
   */
  hosting: HostingNode | null;
}

/**
 * What each runtime may make the peer node do (second fix pass, item 1), the one table the code and the notes share
 * (docs/collab/progress/2D.md, "Second fix pass"):
 * - `listen`: the node takes the configured mode and may listen for inbound connections (LAN on the configured addresses,
 *   or relay-only). Only a host: its members connect to it.
 * - `dial`: the node may only dial out and keep the connection it dialled; inbound connections are refused at the gate
 *   while nothing listens. A replica connects TO its host, so it never needs to be reached. With a LAN configuration the
 *   node holds a dial mode only while the replica's dial or connection is in progress (2A dials nothing when off, and its
 *   LAN mode needs one listen address, so the dial mode binds 127.0.0.1 with a port the system picks, never a configured
 *   address); between dials it holds nothing. With relay-only there is no inbound listener at all, so a replica that is
 *   still trying keeps the relay mode between dials. What is true today (third fix pass, item 3): a mode that names relays
 *   (relay-only, or LAN with relays) also takes a reservation on each, so for as long as it is held the replica has a
 *   circuit address at each relay and can be reached there; such a connection reaches the gate, which refuses every
 *   inbound connection while no host is open, and no session. binding/relay-dial.ts is the seam that drops the
 *   reservations once 2A can dial through a relay without one.
 * - `none`: nothing. A joined replica in a state that waits for its person (other addresses, a new delegation, an update)
 *   dials again only through project.retry or identity.delegation, which take the dial mode first.
 * - `end`: closed and recorded as ended, durably and before anything else, never reopened. A replica the host never
 *   accepted that reaches any final state ends too (`end-unless-joined`): it never completed a join, so there is nothing to
 *   wait for that a new invitation would not do better.
 * Hosts are `hosting` or `read-only`; a closing, forgetting, creating or ended runtime is `none` whatever its state.
 */
type NetRole = 'listen' | 'dial' | 'none' | 'end' | 'end-unless-joined';
const NET_ROLE: Readonly<Record<SyncState | 'hosting' | 'read-only', NetRole>> = {
  hosting: 'listen', 'read-only': 'listen',
  idle: 'dial', connecting: 'dial', 'waiting-for-host': 'dial', 'verifying-invitation': 'dial', joining: 'dial', synchronising: 'dial', connected: 'dial', reconnecting: 'dial',
  'wrong-peer': 'end-unless-joined', 'version-incompatible': 'end-unless-joined', 'delegation-refused': 'end-unless-joined', 'floor-too-low': 'end-unless-joined',
  // the project is larger than this device accepts (the session layer's bound on a replica's copy): a member who had joined
  // keeps the project and waits for its person, neither listening nor dialling; a join that never completed ends
  'too-large': 'end-unless-joined',
  'invitation-expired': 'end', 'invitation-used': 'end', 'invitation-cancelled': 'end', 'invitation-refused': 'end', 'access-removed': 'end',
  stopped: 'none',
  // package 7A: a recovered continuation waits for its person to recognise it. Hosting moved here: until the transfer event
  // is in this device's own log the move's destination may dial the old host to fetch it, then the project reopens as host
  recovered: 'none', 'hosting-here': 'dial',
};
/** The one listen address of the dial mode on a LAN configuration (see NET_ROLE): loopback, a port the system picks. */
const DIAL_LISTEN = '/ip4/127.0.0.1/tcp/0';

/** How a replica starts: from an invitation, or (another device of a member) from the project and its host. */
interface JoinWith {
  invitation?: InvitationPayload;
  project?: { projectId: SharedProjectId; host: { peerId: string; addrs: string[] } };
}

interface NetSettings {
  lan: { listen: string[]; allowWildcard: boolean } | null;
  relays: string[];
  relayOnly: boolean;
  rendezvous: URL | null;
  grant: string | null;
  /** Package Z2: ask the router to forward the listener's port while listening. */
  map: boolean;
  /** Package Z2: a member's device listens on the LAN addresses too, so its host can tell it where it moved. */
  members: boolean;
}

const MAX_OPEN = 64;
const MAX_INVITATIONS_HELD = 64;
const HOST_COMMANDS_KEPT = 1000;
/** Results kept for idempotency keys, and for how long (memory and keys.json alike). */
const KEYS_KEPT = 512, KEY_TTL_MS = 10 * 60_000;
const FINAL_DURABILITY: ReadonlySet<string> = new Set(['accepted', 'rejected', 'reconcile']);
/** A folder Windows will not let go of yet (a scanner, an indexer): tried this many times, this far apart, then left for later. */
const REMOVE_TRIES = 5, REMOVE_DELAY_MS = 100;
/** The ops that take a requestKey, as keys.json names them. */
type KeyedOp = 'project.create' | 'project.invite' | 'project.join' | 'project.submit';

/**
 * A command id from a request key (second fix pass, item 2): a repeat with the same key is the same command, so the
 * outbox or the log, not a table in memory, says whether it went in. Bound to the project and the device, so one key
 * names one command.
 */
function commandIdFor(projectId: string, deviceId: string, requestKey: string): Uint8Array {
  return Buffer.from(sha256Hex(Buffer.from(`lattice-binding-command-id\0${projectId}\0${deviceId}\0${requestKey}`, 'utf8')), 'hex').subarray(0, 16);
}
/** 2C's command id for 16 bytes (core/envelope.ts, newCommandId), so the derived id has exactly the shape a random one has. */
const commandIdText = (bytes: Uint8Array): CommandId => `c${Buffer.from(bytes).toString('hex')}`;

/** One command as project.commands answers it. */
interface CommandRow { seq: number; commandKey: string; type: string; durability: DurabilityState; code: string | null; createdAt: number; attempts: number }

/**
 * A command's outcome in a project's log, by its key (second fix pass, item 4): the stored outcome, or past compaction the
 * event the log still remembers it by (an accepted command's id is kept for the replay horizon). Null: not in the log.
 */
function outcomeIn(store: ProjectStore, state: Readonly<ProjectState> | null, key: string): { durability: 'accepted' | 'rejected'; code: string | null; type: string | null } | null {
  const stored = store.log.readOutcome(key);
  if (stored) {
    const o = stored.outcome;
    if (o.status === 'accepted') return { durability: 'accepted', code: null, type: store.log.readEvents(o.seq - 1, 1)[0]?.type ?? null };
    return { durability: 'rejected', code: asCode(o.code), type: null };
  }
  const recent = state ? own(state.recentCommands, key) : undefined;
  if (recent) return { durability: 'accepted', code: null, type: store.log.readEvents(recent.seq - 1, 1)[0]?.type ?? null };
  return null;
}

/** Removes a folder, trying again a few times while Windows holds a file in it; false when it is still there. */
/**
 * Removes a project's folder through the store (`ProjectStore.destroy`: refused while a handle is open here, held under
 * the project's process lock, so no other process opens the project while its files go), never by deleting it. Tried a
 * few times, since a handle another caller holds may close in a moment. True when the folder is gone.
 */
async function removeFolder(root: string, projectId: string, remove?: (dir: string) => Promise<void>): Promise<boolean> {
  const dir = projectPaths(root, projectId).dir;
  for (let attempt = 0; attempt < REMOVE_TRIES; attempt++) {
    try {
      if (remove) await remove(dir); else await ProjectStore.destroy(root, projectId);
      if (!fs.existsSync(dir)) return true;
    } catch { /* tried again below */ }
    await sleep(REMOVE_DELAY_MS * (attempt + 1));
  }
  return !fs.existsSync(dir);
}

const asCode = (s: string | null | undefined): string | null => {
  if (!s) return null;
  const c = s.toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 48);
  return c || null;
};
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const hex = (random: RandomSource, n: number) => Buffer.from(random(n)).toString('hex');
const sleep = (ms: number) => new Promise<void>((resolve) => { const t = setTimeout(resolve, ms); t.unref?.(); });
const relayPeerOf = (address: string): string | null => { try { return multiaddr(address).getComponents().filter((c) => c.name === 'p2p').pop()?.value ?? null; } catch { return null; } };
/**
 * A repeat of a made invitation's key (third fix pass, item 7): `already-shown` with the invitation's id, never its text or
 * code. A first run that was refused is passed through as it was.
 */
const shownAlready = (r: unknown): unknown => {
  const id = invitationIdOf(r);
  if (id === null) return r;
  throw new Refusal('already-shown', 'That invitation was already made and its text shown once; it is never shown again. Cancel it by its id if nobody has it, and make a new one.', { invitationId: id });
};

/** A TCP listen address with nothing else in it: an ip4 or ip6 address and a port. */
function checkListen(text: string, allowWildcard: boolean): string {
  let parts: Array<{ name: string; value?: string }>;
  try { parts = multiaddr(text).getComponents(); } catch { throw new Refusal('failed', `Not an address to listen on: ${cut(text, 80)}`); }
  if (parts.length !== 2 || (parts[0]!.name !== 'ip4' && parts[0]!.name !== 'ip6') || parts[1]!.name !== 'tcp') throw new Refusal('failed', 'A listen address names an IP address and a TCP port, and nothing else.');
  const host = parts[0]!.value ?? '';
  const wildcard = host === '0.0.0.0' || host.replace(/[:0]/g, '') === '';
  if (wildcard && !allowWildcard) throw new Refusal('failed', 'Listening on every interface needs allowWildcard; name the addresses instead.');
  return text;
}

/** A relay address: it must end with the relay's peer id and name no circuit. */
function checkRelay(text: string): string {
  let parts: Array<{ name: string; value?: string }>;
  try { parts = multiaddr(text).getComponents(); } catch { throw new Refusal('failed', `Not a relay address: ${cut(text, 80)}`); }
  if (parts.at(-1)?.name !== 'p2p' || parts.some((p) => p.name === 'p2p-circuit')) throw new Refusal('failed', 'A relay address ends with the relay\'s peer id and names no circuit.');
  return text;
}

class BindingEngine {
  private readonly o: BindingServiceOptions;
  private readonly root: string | null;
  private readonly now: () => number;
  private readonly random: RandomSource;
  private readonly registry = coreRegistry();
  private readonly app: string;
  private projects: ProjectRegistry | null = null;
  private events!: EventQueue;
  private held: HeldIdentity | null = null;
  private node: PeerNode | null = null;
  private mux: ProjectMux | null = null;
  private readonly runtimes = new Map<string, Runtime>();
  private settings: NetSettings = { lan: null, relays: [], relayOnly: false, rendezvous: null, grant: null, map: false, members: false };
  /** Package Z2: the router's forwarding, the addresses invitations name, the firewall, and where devices were last reached. */
  private readonly reach: ReachKeeper;
  private announcing = false;
  private appliedKey = 'off';
  private netReason = 'idle';
  private modeChain: Promise<void> = Promise.resolve();
  private queue: Promise<unknown> = Promise.resolve();
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  /** Grant presentation per relay, keyed by the relay's peer id (review item 9: 2A reports its own form of the address). */
  private readonly grantStates = new Map<string, string>();
  private readonly presenting = new Map<string, Promise<void>>();
  private readonly lastPresented = new Map<string, number>();
  /**
   * Idempotency keys this run: the first run's promise with the op and body hash it was for, kept while it runs and after
   * it succeeded (review item 1). The durable record beside it is `journal` (second fix pass, item 2).
   */
  private readonly keyRuns = new Map<string, { at: number; op: KeyedOp; hash: string; result: Promise<unknown> }>();
  private journal!: KeyJournal;
  /** After an unreadable keys.json: keyed creates and joins are in doubt until settled (third fix pass, item 4). */
  private keysDoubt!: KeysDoubt;
  /**
   * The command id the next command a session signs is to have (second fix pass, item 2). Sessions draw a command id as
   * the first 16 random bytes of a submit (core/envelope.ts, newCommandId), and 2C takes no id from its caller; so the
   * sessions' random source hands this over once, inside the synchronous submit that set it, and the binding checks the
   * command's key afterwards.
   */
  private nextCommandId: Uint8Array | null = null;
  private readonly sessionRandom: RandomSource = (n: number) => {
    const forced = this.nextCommandId;
    if (forced && n === forced.byteLength) { this.nextCommandId = null; return new Uint8Array(forced); }
    return this.random(n);
  };
  private stopping = false;
  /** Package 4C: told when a project opens (or its host restarts) and just before one closes. */
  private readonly runtimeListeners = new Set<(projectId: string, change: 'opened' | 'closing') => void>();

  constructor(o: BindingServiceOptions) {
    this.o = o;
    this.root = o.root !== undefined ? o.root : rootFromArgv(o.argv ?? process.argv);
    this.now = o.now ?? Date.now;
    this.random = o.random ?? cryptoRandom;
    this.app = o.app ?? 'lattice-engine';
    const keys = { max: KEYS_KEPT, ttlMs: KEY_TTL_MS, now: this.now };
    try { this.journal = new KeyJournal(this.root, keys); } catch { this.journal = new KeyJournal(null, keys); }
    this.reach = new ReachKeeper({
      mapper: o.portMapper !== undefined ? o.portMapper : realMapperDeps(),
      ...(o.firewall ? { firewall: o.firewall } : {}),
      ...(o.classifyAddress ? { classify: o.classifyAddress } : {}),
      now: this.now,
      onChange: (view, previous) => this.onReach(view, previous),
    });
    this.keysDoubt = new KeysDoubt(this.journal.unreadable, KEY_TTL_MS, this.now);
  }

  // ---------------------------------------------------------------- engine service hooks

  register(engine: EngineRegistrar): void {
    this.events = new EventQueue(engine, this.o.eventFlushMs ?? 50);
    LINKS.set(engine, this.link());
    const on = <O extends CollabOp>(op: O, fn: (body: CollabBody<O>, call: OpCall) => Promise<CollabResult<O>> | CollabResult<O>) => {
      engine.handle(op, async (body, call) => {
        try { return await fn(body, call); } catch (error) { return this.refusalOf(error) as CollabResult<O>; }
      });
    };
    on('identity.provide', (b, call) => this.exclusive(call, () => this.provide(b)));
    on('identity.forget', (_b, call) => this.exclusive(call, () => this.forget()));
    on('identity.delegation', (b, call) => this.exclusive(call, () => this.replaceDelegation(b.delegation, b.revocation)));
    on('net.configure', (b, call) => this.exclusive(call, () => this.configure(b)));
    on('net.status', () => this.netStatus());
    on('net.nearby', (b) => this.nearby(b.enabled));
    on('project.create', (b, call) => this.keyed('project.create', b.requestKey, b, (begin) => this.exclusive(call, () => { begin(); return this.create(b.name, call); })));
    on('project.invite', (b, call) => this.keyed('project.invite', b.requestKey, b, (begin) => this.exclusive(call, () => { begin(); return this.invite(b, call); }), (rec) => this.inviteInDoubt(b.projectId, rec)));
    on('project.invite.cancel', (b, call) => this.exclusive(call, () => this.cancelInvitation(b.projectId, b.invitationId)));
    on('invitation.fetch', (b) => this.fetchByCode(b.code));
    on('project.join', (b, call) => this.keyed('project.join', b.requestKey, b, (begin) => this.exclusive(call, () => { begin(); return this.join(b, call); })));
    on('project.submit', (b, call) => this.keyed('project.submit', b.requestKey, b, async (begin) => this.submit(b, call, begin), () => this.submitFound(b)));
    on('project.retry', (b) => this.retry(b.projectId, b.addrs));
    on('project.commands', (b, call) => this.commandsOf(b.projectId, b.after ?? 0, b.limit ?? 100, call));
    on('project.forget', (b, call) => this.exclusive(call, () => this.forgetProject(b.projectId, b.confirm, b.strand ?? [])));
    on('project.leave', (b, call) => this.exclusive(call, async () => { const r = await this.leaveOrClose(b.projectId, true); return { ok: true as const, left: r.done, ...othersField(r.others) }; }));
    on('project.close', (b, call) => this.exclusive(call, async () => { const r = await this.leaveOrClose(b.projectId, false); return { ok: true as const, closed: r.done, ...othersField(r.others) }; }));
    on('project.open', (b, call) => this.exclusive(call, () => this.openProject(b.projectId)));
    on('project.list', () => this.list());
    on('project.status', (b) => this.status(b.projectId, b.peopleAfter));
    bindRoomPort(engine, this.roomPort()); // package 3B: the room's engine service reads open projects through this (room/port.ts)
    bindLifecyclePort(engine, this.lifecyclePort()); // package 7B: the lifecycle's engine service (lifecycle/port.ts)
    // package 7A: hosting and recovery (server/collab/hosting/); changes run in the queue, one at a time, like every project change
    on('hosting.status', (b) => ({ ok: true as const, status: this.hostingOf(b.projectId).status() as unknown as Record<string, unknown> }));
    on('hosting.ready', (b, call) => this.exclusive(call, async () => this.doneOf(this.hostingOf(b.projectId).offerDevice())));
    on('hosting.standby', (b, call) => this.exclusive(call, async () => this.doneOf(this.hostingOf(b.projectId).chooseStandby(b.deviceId))));
    on('hosting.move', (b, call) => this.exclusive(call, async () => { const r = await this.hostingOf(b.projectId).moveTo(b.to); return { ...this.doneOf(r), moveId: r.moveId as `mv_${string}` | null }; }));
    on('hosting.move.cancel', (b, call) => this.exclusive(call, async () => this.doneOf(this.hostingOf(b.projectId).cancelMove())));
    on('recovery.inspect', async (b) => ({ ok: true as const, report: (await this.hostingOf(b.projectId).inspectRecovery()) as unknown as Record<string, unknown> }));
    on('recovery.recover', (b, call) => this.exclusive(call, async () => {
      const r = this.hostingOf(b.projectId).recover();
      return r.ok ? { ok: true as const, done: true, reasons: [], incarnationId: r.incarnationId } : { ok: true as const, done: false, reasons: r.reasons.slice(0, 16).map((x) => cut(x, 500)), incarnationId: null };
    }));
    on('recovery.recognise', (b, call) => this.exclusive(call, async () => this.doneOf(this.hostingOf(b.projectId).recognise(b.incarnationId))));
    on('recovery.repoint', (b, call) => this.exclusive(call, async () => { const r = this.hostingOf(b.projectId).repoint({ peerId: b.peerId, addrs: b.addrs }); await this.applyMode(); return this.doneOf(r); }));
    on('recovery.reconcile', (b) => ({ ok: true as const, items: this.hostingOf(b.projectId).reconcileItems().slice(0, 2000) as unknown as Array<Record<string, unknown>> }));
    on('recovery.reconcile.decide', (b, call) => this.exclusive(call, async () => {
      const r = this.hostingOf(b.projectId).decideReconcile(b.id, b.accept);
      return { ok: true as const, done: r.ok, code: r.ok ? null : 'not-decided', detail: r.detail ? cut(r.detail, 500) : null, item: r.item as unknown as Record<string, unknown> | null };
    }));
    on('recovery.join', (b, call) => this.exclusive(call, () => this.joinRecovered(b.projectId)));
  }

  /** Package 7A: an open project's hosting on this device. */
  private hostingOf(projectId: string): HostingNode {
    const rt = this.runtime(projectId);
    if (!rt.hosting) throw new Refusal('failed', 'Hosting is not available for this project on this device.');
    return rt.hosting;
  }

  /** A hosting action's answer: done, or not with the reason's code and words (the op itself succeeded either way). */
  private doneOf(r: { ok: boolean; code?: string | null; detail?: string | null }): { ok: true; done: boolean; code: string | null; detail: string | null } {
    return { ok: true, done: r.ok, code: r.ok ? null : asCode(r.code ?? 'refused') ?? 'refused', detail: r.ok ? null : cut(r.detail ?? 'Not done.', 500) };
  }

  /**
   * Package 7A: a device told its hosting was superseded by a recovery elsewhere (its runtime closed and recorded as ended)
   * joins the recovered continuation as a replica of the device that recovered it.
   */
  private async joinRecovered(projectId: string): Promise<{ ok: true; done: boolean; code: string | null; detail: string | null }> {
    const held = this.requireIdentity();
    const { registry } = this.requireRoot();
    const entry = registry.get(projectId);
    if (!entry || entry.forgetting) throw new Refusal('not-found', 'This engine holds no such shared project.');
    const open = this.runtimes.get(projectId);
    if (open && !open.closing) return this.doneOf(open.hosting?.role === 'superseded' && open.replica ? { ok: true } : { ok: false, code: 'not-superseded', detail: 'This device was not superseded.' });
    if (entry.ended && entry.ended.state !== 'superseded') throw new Refusal('not-open', 'That project ended on this device for another reason.');
    const store = await this.openStore(projectId);
    let rt: Runtime;
    try {
      const rec = new SqliteHostingStore(store).load();
      const s = rec?.superseded;
      if (!s) { store.close(); return this.doneOf({ ok: false, code: 'not-superseded', detail: 'This device was not superseded.' }); }
      const replicas = new SqliteReplicaStore(store), loaded = replicas.load().meta;
      if (loaded) replicas.saveMeta({ ...loaded, host: { peerId: s.byDevice, addrs: [...s.byAddrs], rendezvous: null }, authority: null, recognised: s.by, offered: null, joined: true, invitation: null, ended: null, cursor: null });
      const label = readProjectRecord(store)?.label ?? null;
      writeProjectRecord(store, { v: 1, projectId, role: 'replica', deviceId: held.local.device.deviceId, label, addedAt: this.now(), via: 'project' });
      registry.put({ projectId, role: 'replica', active: true, ended: null });
      rt = this.openReplica(held, store, label, 'project', { project: { projectId: projectId as SharedProjectId, host: { peerId: s.byDevice, addrs: [...s.byAddrs] } } });
    } catch (error) {
      if (!this.runtimes.has(projectId)) { try { store.close(); } catch { /* closing anyway */ } }
      throw error;
    }
    await this.applyMode();
    rt.replica!.start();
    this.observe(rt);
    return this.doneOf({ ok: true });
  }

  start(): void {
    if (this.root) {
      try { this.projects = new ProjectRegistry(this.root); } catch { this.projects = null; }
    }
    const unreadable = this.journal.unreadable;
    if (unreadable) this.events.now({ event: 'collab-error', code: 'keys-unreadable', message: keysUnreadableText(unreadable.movedTo), projectId: null });
    this.background(this.exclusive(null, async () => {
      // a forget a crash (or a held file) interrupted is finished, and a creation completed or undone, so what is
      // reopened is whole and nothing being forgotten is ever opened again (second fix pass, item 3)
      await this.finishForgets();
      await this.finishCreations();
      this.keysDoubt.startDone();
      const active = this.projects?.list().filter((e) => e.active).length ?? 0;
      // projects to reopen: the service hands the identity over, then they open and reconnect
      if (active > 0) this.events.now({ event: 'identity-needed', reason: 'reopen', revocationSeq: 0, projects: active });
    }), 'start-failed');
    this.tickTimer = setInterval(() => this.tick(), Math.max(20, this.o.tickMs ?? 1000));
    this.tickTimer.unref?.();
  }

  async stop(signal: AbortSignal): Promise<void> {
    this.stopping = true;
    if (this.tickTimer) { clearInterval(this.tickTimer); this.tickTimer = null; }
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
    const cleanups = [...this.runtimes.values()].map((rt) => this.closeRuntime(rt, 'stopped', false));
    const quiet = Promise.allSettled(cleanups).then(() => this.quiet('stopped'));
    await Promise.race([quiet, new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))]);
    this.events?.close();
  }

  // ---------------------------------------------------------------- the documents service's view (package 4C)

  private link(): BindingLink {
    return {
      root: this.root,
      now: () => this.now(),
      random: (n) => this.random(n),
      local: () => (this.held ? { personId: this.held.local.personId, deviceId: this.held.local.device.deviceId, label: this.held.local.label } : null),
      runtime: (projectId) => { const rt = this.runtimes.get(projectId); return rt && !rt.closing ? rt : null; },
      runtimes: () => [...this.runtimes.values()].filter((rt) => !rt.closing),
      docsLane: (projectId) => this.mux?.docsLane(projectId) ?? null,
      blobsLane: (projectId, part) => this.mux?.blobsLane(projectId, part) ?? null,
      tunnelLane: (projectId) => this.mux?.tunnelLane(projectId) ?? null, // package 6B
      callLane: (projectId) => this.mux?.callLane(projectId) ?? null,
      onRuntime: (listener) => { this.runtimeListeners.add(listener); return () => { this.runtimeListeners.delete(listener); }; },
    };
  }

  /** Synchronous, so the documents service finishes its own writes before the binding closes the project's store. */
  private tellRuntime(projectId: string, change: 'opened' | 'closing'): void {
    for (const listener of [...this.runtimeListeners]) { try { listener(projectId, change); } catch { /* the documents service's own fault */ } }
  }

  // ---------------------------------------------------------------- helpers

  /**
   * Project changes run one at a time, in order. Work that waited past its own deadline (the engine has answered it
   * DEADLINE by then) is not started at all, so nothing runs that the service believes did not (review item 1).
   */
  private exclusive<T>(call: OpCall | null, fn: () => Promise<T>): Promise<T> {
    const work = async () => {
      if (this.expired(call)) throw new Refusal('failed', 'The deadline passed before this could start, so nothing was done.');
      return fn();
    };
    const run = this.queue.then(work, work);
    this.queue = run.catch(() => undefined);
    return run;
  }

  /**
   * Whether an op's deadline has passed: its abort, or the clock itself (second fix pass, item 6). The abort is a timer, and
   * a timer runs only when the event loop gets to it: after a long block, work queued behind it starts before that timer
   * fires, so the clock is read as well. Date.now, as the engine host reads it to set `deadline`.
   */
  private expired(call: OpCall | null): boolean {
    return !!call && (call.signal.aborted || Date.now() >= call.deadline);
  }

  /** Before a write that follows an await: refuse if the op's deadline has passed meanwhile. */
  private alive(call: OpCall | null): void {
    if (this.expired(call)) throw new Refusal('failed', 'The deadline passed before this could finish, so the rest was not done.');
  }

  /**
   * One run per idempotency key (review item 1; second fix pass, item 2). A key is kept with its op and the hash of its
   * canonical body: the same key with another op or body is refused `key-reused` and nothing is done. A retry gets the first
   * run's result (or waits for it while it runs) and makes nothing new. `run` calls `begin` at the moment it starts
   * changing things (after its deadline check in the queue), which records the key durably first; a run that succeeds is
   * recorded done with its answer (nothing secret), a refused one is dropped and may be asked again. After a restart a key
   * found started and never finished is settled by `settle` from what exists (a command's id in the outbox or the log),
   * and is otherwise `in-doubt`: never run a second time. Bounded and expiring, in memory and on disk alike.
   */
  private async keyed<T>(op: KeyedOp, key: string | undefined, body: unknown, run: (begin: () => void) => Promise<T>, settle?: (rec: KeyRecord) => Promise<T | null> | T | null): Promise<T> {
    if (!key) return run(() => undefined);
    const hash = bodyHash(op, body), now = this.now();
    for (const [k, v] of this.keyRuns) if (now - v.at > KEY_TTL_MS) this.keyRuns.delete(k);
    const reused = () => new Refusal('key-reused', 'That request key was already used for another request; nothing was done. Use a new key for a new request.');
    const known = this.keyRuns.get(key);
    if (known) {
      if (known.op !== op || known.hash !== hash) throw reused();
      // an invitation's text is given out once (third fix pass, item 7): a repeat learns its id and that it was shown
      if (op === 'project.invite') return known.result.then(shownAlready) as Promise<T>;
      return known.result as Promise<T>;
    }
    const rec = this.journal.get(key);
    // keys.json was unreadable at start: a key not seen since may be one it held, whose work may already be done
    if (!rec && this.keysDoubt.holds(op)) throw new Refusal('in-doubt', KEYS_IN_DOUBT_TEXT);
    if (rec) {
      if (rec.op !== op || rec.hash !== hash) throw reused();
      if (rec.state === 'done' && rec.result) return { ok: true, ...rec.result } as T;
      const settled = settle ? await settle(rec) : null;
      if (settled) return settled;
      // a submit whose command is in neither the outbox nor the log never went in: running it now is its first run
      if (op !== 'project.submit') throw new Refusal('in-doubt', 'The first request with this key began and was never recorded as finished (the engine stopped in the middle), so it is not run again. Read the projects and their commands to see what exists.');
    }
    let begun = false;
    const begin = () => { this.journal.begin(key, op, hash); begun = true; };
    const result = run(begin);
    // for an invitation, only its id is kept for repeats, never the text or the code the first caller alone receives
    const held = op === 'project.invite' ? result.then(invitationIdOnly) : result;
    void held.catch(() => undefined);
    this.keyRuns.set(key, { at: now, op, hash, result: held });
    while (this.keyRuns.size > KEYS_KEPT) this.keyRuns.delete(this.keyRuns.keys().next().value!);
    void result.then((r) => {
      const ok = !!r && typeof r === 'object' && (r as { ok?: unknown }).ok === true;
      if (!ok) { this.keyRuns.delete(key); if (begun) this.safely(() => this.journal.drop(key)); return; }
      const kept = this.recordable(op, r as Record<string, unknown>);
      this.safely(() => this.journal.finish(key, kept.result, kept.ref));
    }, () => { this.keyRuns.delete(key); if (begun) this.safely(() => this.journal.drop(key)); });
    return result;
  }

  /** What of a run's answer keys.json keeps: never an invitation's text or code (those stay in memory only). */
  private recordable(op: KeyedOp, r: Record<string, unknown>): { result: Record<string, unknown> | null; ref: string | null } {
    if (op === 'project.invite') return { result: null, ref: typeof r.invitationId === 'string' ? r.invitationId : null };
    const { ok: _ok, ...rest } = r;
    return { result: rest, ref: null };
  }

  /** A write that is not the op's own (a record kept beside it): its failure is said, never thrown into the op's answer. */
  private safely(fn: () => void): void {
    try { fn(); } catch (error) { this.say(`A record beside an op could not be written: ${describeError(error)}`); }
  }

  private refusalOf(error: unknown): { ok: false; code: CollabBindingCode | CollabBindingCode2 | CollabBindingCode3; message: string } {
    if (error instanceof Refusal) return { ok: false, code: error.code, message: cut(error.message, 500), ...(error.extra ?? {}) };
    if (error instanceof CollabStoreError) return { ok: false, code: error.code === 'read-only' ? 'read-only' : 'failed', message: cut(error.message, 500) };
    // never the error's own text: it may hold anything (second fix pass, item 5)
    this.say(`An op failed: ${describeError(error)}`);
    return { ok: false, code: 'failed', message: 'The engine could not do that.' };
  }

  /**
   * Work started from a timer or an event, which no op waits for: what it throws is said as a coded event, never left as a
   * rejection nobody handles (in the engine that ends the process).
   */
  private background(work: Promise<unknown>, code: string, projectId: string | null = null): void {
    work.catch((error: unknown) => {
      try { this.events?.now({ event: 'collab-error', code, message: cut(this.refusalOf(error).message, 300), projectId: projectId as SharedProjectId | null }); } catch { /* nowhere to say it */ }
    });
  }

  private say(line: string): void {
    try { (this.o.log ?? ((l: string) => process.stderr.write(`${l}\n`)))(`[collab-binding] ${cut(line, 400)}`); } catch { /* nowhere to say it */ }
  }

  private requireIdentity(): HeldIdentity {
    if (this.stopping) throw new Refusal('failed', 'The engine is stopping.');
    if (!this.held) throw new Refusal('no-identity', 'The engine has no identity yet: the service hands it over with identity.provide.');
    return this.held;
  }

  private requireRoot(): { root: string; registry: ProjectRegistry } {
    if (!this.root || !this.projects) throw new Refusal('failed', 'The engine was not given its data folder, so it holds no shared project.');
    return { root: this.root, registry: this.projects };
  }

  private runtime(projectId: string, role?: 'host' | 'replica'): Runtime {
    const rt = this.runtimes.get(projectId);
    if (!rt || rt.closing) {
      const entry = this.projects?.get(projectId);
      if (!entry || entry.forgetting) throw new Refusal('not-found', 'This engine holds no such shared project.');
      if (entry.ended?.state === 'access-removed') throw new Refusal('access-removed', 'This device no longer has access to that project; project.list says why.');
      throw new Refusal('not-open', entry.ended ? 'That attempt to join ended; project.list says why.' : 'That shared project is not open in this engine.');
    }
    if (role && rt.role !== role) throw new Refusal('wrong-role', role === 'host' ? 'Only the project\'s host can do that.' : 'Only a joined member can do that.');
    return rt;
  }

  // ---------------------------------------------------------------- identity

  private async provide(body: CollabBody<'identity.provide'>): Promise<CollabResult<'identity.provide'>> {
    if (this.stopping) throw new Refusal('failed', 'The engine is stopping.');
    const opened = openIdentity(body);
    if (!opened.ok) throw new Refusal(opened.code, opened.message);
    const next = opened.held;
    if (this.held && this.held.local.device.deviceId === next.local.device.deviceId) {
      // the same device again: keep what is held (the node runs on it), take the label and a newer delegation
      this.held.local.label = next.local.label;
      this.held.revocations = next.revocations;
      const newer = next.delegationSeq > this.held.delegationSeq ? next.local.delegation : null;
      dropIdentity(next);
      if (newer) await this.replaceDelegation(newer, null);
      return { ok: true, deviceId: this.held.local.device.deviceId };
    }
    if (this.held) {
      // another device's identity: everything open under the old one closes first
      await Promise.allSettled([...this.runtimes.values()].map((rt) => this.closeRuntime(rt, 'identity-changed', false)));
      await this.quiet('identity-changed');
    }
    this.held = next;
    try {
      await this.ensureNode(next);
    } catch (error) {
      this.held = null;
      dropIdentity(next);
      throw new Refusal('network', `The peer node could not start (${describeError(error)}).`);
    }
    await this.reopenActive();
    if (this.runtimes.size === 0) this.armIdle();
    return { ok: true, deviceId: next.local.device.deviceId };
  }

  private async forget(): Promise<CollabResult<'identity.forget'>> {
    const had = !!this.held;
    await Promise.allSettled([...this.runtimes.values()].map((rt) => this.closeRuntime(rt, 'identity-forgotten', false)));
    await this.quiet('identity-forgotten');
    return { ok: true, dropped: had };
  }

  /**
   * A delegation re-issued above a floor (after the person confirmed it): replicas send their waiting commands again with
   * it. A host reopens with it only where its own delegation is now below the floor that project knows; elsewhere its
   * delegation still holds and nothing is restarted (review item 3).
   */
  private async replaceDelegation(delegation: SignedStatement, revocation: SignedStatement | null): Promise<CollabResult<'identity.delegation'>> {
    const held = this.requireIdentity();
    const seq = checkReplacement(held, delegation);
    if (seq === null) throw new Refusal('identity-mismatch', 'That is not a newer delegation for this device.');
    const before = held.delegationSeq;
    held.local = { ...held.local, delegation };
    held.delegationSeq = seq;
    let retried = 0;
    const replicas = [...this.runtimes.values()].filter((rt) => !rt.closing && rt.replica);
    await this.wake(replicas, (rt) => rt.replica!.retry({ delegation, ...(revocation ? { revocation } : {}) }));
    retried += replicas.length;
    for (const rt of [...this.runtimes.values()]) {
      if (rt.closing) continue;
      if (rt.host) {
        const floor = own(rt.host.state.revocations, held.local.personId)?.floorSeq ?? 0;
        if (before >= floor) continue;
        if (!this.restartHost(rt, held)) continue;
        if (revocation) rt.host!.submitLocal('device.revoke', { revocation });
        retried++;
      }
    }
    await this.applyMode();
    return { ok: true, retried };
  }

  private armIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      this.background(this.exclusive(null, async () => { if (this.runtimes.size === 0 && this.held) await this.quiet('identity-idle'); }), 'idle-failed');
    }, this.o.identityIdleMs ?? 60_000);
    this.idleTimer.unref?.();
  }

  // ---------------------------------------------------------------- the node and its mode

  private async ensureNode(held: HeldIdentity): Promise<void> {
    if (this.node) return;
    const node = await createPeerNode({
      privateKey: held.libp2pKey,
      allow: (peer, context) => this.gate(peer, context),
      ...(this.o.netLimits ? { limits: this.o.netLimits } : {}),
      ...(this.o.reconnect ? { reconnect: this.o.reconnect } : {}),
      ...(this.o.nearby ? { nearby: this.o.nearby } : {}),
    });
    this.node = node;
    this.mux = new ProjectMux({
      node, now: this.now, ...(this.o.muxLimits ? { limits: this.o.muxLimits } : {}),
      frameCeiling: { control: DEFAULT_LIMITS.frameCeiling.control, events: DEFAULT_LIMITS.frameCeiling.events, presence: DEFAULT_LIMITS.frameCeiling.presence },
      onPeer: (projectId, peer, connected, route) => this.onPeer(projectId, peer, connected, route),
      beforeDial: (projectId) => this.beforeDial(projectId),
      afterDial: () => this.afterDial(),
      onWhere: (projectId, peer, addrs) => this.onWhere(projectId, peer, addrs),
      onCode: (peer, body) => this.onCode(peer, body),
    });
    node.on('relay', (e) => this.onRelay(e));
    this.appliedKey = 'off';
  }

  /** The projects that keep the node and the identity: every open one but those being closed. */
  private liveCount(): number {
    let n = 0;
    for (const rt of this.runtimes.values()) if (!rt.closing) n++;
    return n;
  }

  /** Whether the settings reach peers through relays alone, which opens no inbound listener at all. */
  private relayOnlySettings(): boolean {
    const s = this.settings;
    return s.relayOnly || (!s.lan && s.relays.length > 0);
  }

  /**
   * What one runtime may make the node do now (NET_ROLE, second fix pass, item 1): `listen`, `dial` or `none`. A replica
   * that is to end (`end`, or `end-unless-joined` for one never accepted) is closed by `observe`; until then it holds nothing.
   */
  private netRole(rt: Runtime): 'listen' | 'dial' | 'none' {
    if (rt.closing) return 'none';
    if (rt.role === 'host') return rt.host ? 'listen' : 'none';
    const replica = rt.replica;
    if (!replica) return 'none';
    // package 7A: a device that gave up hosting keeps listening, so a member away during the move learns where it went
    if (rt.hosting?.role === 'retired') return 'listen';
    if (rt.waking) return 'dial';
    if (NET_ROLE[replica.state] !== 'dial') return 'none';
    // relay-only listens nowhere, so a replica still trying keeps it; on a LAN the dial mode holds a listener, so it is
    // held only while this replica's dial or connection is in progress. Package Z2: a member that listens for its host
    // (`members`) keeps its listener while it is in the project, so its host can reach it after moving
    return this.relayOnlySettings() || (this.settings.members && !!this.settings.lan) || this.mux?.busy(rt.projectId) ? 'dial' : 'none';
  }

  /** The strongest role of the open runtimes: one listening host makes the node listen; a dialling replica, dial. */
  private netNeed(): 'listen' | 'dial' | 'none' {
    // package Z3: an invite code being read dials its host
    let need: 'listen' | 'dial' | 'none' = this.fetching > 0 ? 'dial' : 'none';
    for (const rt of this.runtimes.values()) {
      const role = this.netRole(rt);
      if (role === 'listen') return 'listen';
      if (role === 'dial') need = 'dial';
    }
    return need;
  }

  /**
   * 2A's gate. With no host open nothing here is to be reached, so an inbound connection is refused whoever it is from (a
   * replica's own connections are outbound); otherwise the open projects decide (the multiplexer asks each session).
   */
  private gate(peer: string, context: GateContext): boolean {
    const mux = this.mux;
    if (!mux) return false;
    // package Z3: the one address an invite code names, while it is being read: whoever answers there is asked to prove
    // the code before anything is trusted (binding/invite-code.ts)
    if (context.direction === 'outbound' && this.probingAddrs.has(context.remoteAddr.replace(/\/p2p\/[^/]+$/, ''))) return true;
    // package Z2: a member that listens for its host lets its host in (the multiplexer asks: a replica admits its host only)
    if (context.direction === 'inbound' && this.netNeed() !== 'listen' && !this.settings.members) return false;
    return mux.allow(peer);
  }

  /**
   * The mode the configuration asks for, given what the open runtimes need (NET_ROLE): the configured mode for a host; for
   * dialling only, relay-only as configured or, on a LAN, the dial mode bound to loopback alone; off for nothing.
   */
  private desired(): { config: ModeConfig; key: string; reason: string } {
    const s = this.settings;
    const need = this.netNeed();
    if (need === 'none') return { config: { mode: 'off' }, key: 'off', reason: this.liveCount() === 0 ? 'idle' : 'waiting' };
    let config: ModeConfig;
    if (this.relayOnlySettings()) {
      if (s.relays.length === 0) return { config: { mode: 'off' }, key: 'off', reason: 'no-relay' };
      config = { mode: 'relay-only', relays: [...s.relays] };
    } else if (s.lan) {
      const listen = need === 'listen' || s.members ? [...s.lan.listen] : [DIAL_LISTEN];
      const wildcard = need === 'listen' && s.lan.allowWildcard;
      config = { mode: 'lan', listen, ...(s.relays.length ? { relays: [...s.relays] } : {}), ...(wildcard ? { allowWildcard: true } : {}) };
    } else {
      return { config: { mode: 'off' }, key: 'off', reason: 'not-configured' };
    }
    // a replica that only dials asks for no reservation on its relays; 2A cannot do that yet, so today this is the mode as
    // it is and the replica holds reservations (third fix pass, item 3: binding/relay-dial.ts says what 2A would need)
    if (need === 'dial') config = dialThroughRelaysWithoutReservation(this.node, config);
    return { config, key: JSON.stringify(config), reason: need === 'dial' && config.mode === 'lan' && !s.members ? 'dial-only' : config.mode };
  }

  /** For the multiplexer, before a replica dials its host: the node takes a mode that can dial (it may be off). */
  private beforeDial(projectId: string): Promise<void> {
    const rt = this.runtimes.get(projectId);
    if (!rt || rt.closing) return Promise.reject(new Error('That project is closing.'));
    return this.applyMode();
  }

  /** And after: a replica whose dial failed and now waits lets the node go, if nothing else needs it. */
  private afterDial(): void {
    if (!this.stopping) this.background(this.applyMode(), 'mode-failed');
  }

  private applyMode(force = false): Promise<void> {
    const run = this.modeChain.then(() => this.applyModeNow(force));
    this.modeChain = run.catch(() => undefined);
    return run;
  }

  private async applyModeNow(force: boolean): Promise<void> {
    const node = this.node;
    if (!node) return;
    const want = this.desired();
    if (want.key === this.appliedKey && !force) return;
    try {
      await node.setMode(want.config);
      this.appliedKey = want.key;
      this.netReason = want.reason;
      // the node listens on the addresses that opened; the ones that did not are said, with the system's reason
      const failed = node.listenFailures?.() ?? [];
      if (failed.length) this.events.now({ event: 'collab-error', code: 'listen-failed', message: cut(`Listening on the other addresses; could not listen on ${failed.map((f) => `${f.address} (${f.error})`).join(', ')}.`, 300), projectId: null });
    } catch (error) {
      this.appliedKey = 'off';
      this.netReason = asCode((error as { code?: string }).code) ?? 'mode-failed';
      // a listen that failed everywhere names this PC's own addresses and the system's reasons (peer-node.ts setMode)
      const said = this.netReason === 'listen-failed' && error instanceof Error ? error.message : describeError(error);
      this.events.now({ event: 'collab-error', code: this.netReason, message: cut(`The peer node could not take its mode (${said}).`, 300), projectId: null });
      try { await node.setMode({ mode: 'off' }); } catch { /* already off */ }
    }
    this.emitNetState();
    if (node.mode !== 'off' && this.settings.grant && this.settings.relays.length) await this.presentAll(node);
    // package Z2: the router's forwarding follows the listener (made while listening for other networks, removed otherwise)
    const need = this.netNeed(), listening = want.config.mode === 'lan' && (need === 'listen' || (need === 'dial' && this.settings.members));
    await this.reach.follow(node.mode === 'off' ? null : node, { map: this.settings.map, listening });
    this.reach.recheck();
  }

  /** Coalesced per mode, so a short spell of listening is still said (and its addresses) when it ends within one flush. */
  private emitNetState(): void {
    const node = this.node, mode = node?.mode ?? 'off';
    this.events.push(`net:${mode}`, { event: 'net-state', mode, reason: this.netReason, listen: (node?.listenAddresses() ?? []).slice(0, 16).map((a) => cut(a, 300)) });
  }

  /** Networking goes off: the mode, the node, the multiplexer and the key, in that order. */
  private quiet(reason: string): Promise<void> {
    const run = this.modeChain.then(async () => {
      if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
      const node = this.node, mux = this.mux, held = this.held;
      this.node = null; this.mux = null; this.held = null; this.appliedKey = 'off'; this.netReason = reason;
      this.grantStates.clear(); this.presenting.clear(); this.lastPresented.clear();
      // package Z2: the router's forwarding goes with the listener
      await this.reach.stop().catch(() => undefined);
      mux?.close();
      if (node) {
        try { await node.setMode({ mode: 'off' }); } catch { /* stopping anyway */ }
        try { await node.stop(); } catch { /* stopping anyway */ }
      }
      if (held) dropIdentity(held);
      if (node || held) this.events?.push('net:off', { event: 'net-state', mode: 'off', reason, listen: [] });
    });
    this.modeChain = run.catch(() => undefined);
    return run;
  }

  private async configure(body: CollabBody<'net.configure'>): Promise<CollabResult<'net.configure'>> {
    const lan = body.lan ? { listen: body.lan.listen.map((a) => checkListen(a, body.lan!.allowWildcard)), allowWildcard: body.lan.allowWildcard } : null;
    const relays = body.relays.map(checkRelay);
    if (body.relayOnly && relays.length === 0) throw new Refusal('no-route', 'Relay-only needs at least one relay.');
    let rendezvous: URL | null = null;
    if (body.rendezvous) {
      const checked = checkRendezvousUrl(body.rendezvous);
      if (!checked.ok) throw new Refusal('rendezvous', checked.message);
      rendezvous = checked.url;
    }
    const grantChanged = body.grant !== this.settings.grant;
    this.settings = { lan, relays, relayOnly: body.relayOnly, rendezvous, grant: body.grant, map: body.map ?? false, members: body.members ?? false };
    if (this.node) {
      await this.applyMode();
      if (grantChanged && this.node && this.node.mode !== 'off' && this.settings.grant && relays.length) await this.presentAll(this.node);
    }
    const mode = this.desired().config.mode;
    return { ok: true, mode };
  }

  // ---------------------------------------------------------------- the relay's grant

  private presentAll(node: PeerNode): Promise<void> {
    const all = this.settings.relays.map((relay) => relayPeerOf(relay)).filter((p): p is string => !!p).map((peer) => this.presentOne(node, peer, true));
    return Promise.race([Promise.allSettled(all).then(() => undefined), sleep(8_000)]);
  }

  /**
   * Presents the grant to one configured relay, named by its peer id (review item 9: 2A reports a relay by its own form of
   * the address, so the id is what both sides agree on); at most one at a time per relay, not again within two seconds
   * unless forced.
   */
  private presentOne(node: PeerNode, relayPeer: string, force = false): Promise<void> {
    const grant = this.settings.grant;
    if (!grant || node !== this.node || node.mode === 'off' || !this.settings.relays.some((r) => relayPeerOf(r) === relayPeer)) return Promise.resolve();
    const inflight = this.presenting.get(relayPeer);
    if (inflight) return inflight;
    if (!force && this.now() - (this.lastPresented.get(relayPeer) ?? 0) < 2_000) return Promise.resolve();
    this.lastPresented.set(relayPeer, this.now());
    this.setGrantState(relayPeer, 'presenting');
    const run = presentGrant(node, relayPeer, grant).then((outcome) => {
      if (node !== this.node) return;
      this.setGrantState(relayPeer, outcome.ok ? (outcome.budgetSpent ? 'budget-spent' : 'accepted') : outcome.code);
    }).finally(() => { this.presenting.delete(relayPeer); });
    this.presenting.set(relayPeer, run);
    return run;
  }

  private setGrantState(relayPeer: string, state: string): void {
    const code = asCode(state) ?? 'unknown';
    this.grantStates.set(relayPeer, code);
    const address = this.settings.relays.find((r) => relayPeerOf(r) === relayPeer) ?? relayPeer;
    this.events.push(`grant:${relayPeer}`, { event: 'relay-state', address: cut(address, 300), state: 'grant', code });
  }

  private onRelay(e: PeerNodeEvents['relay']): void {
    this.events.push(`relay:${e.peer}`, { event: 'relay-state', address: cut(e.address, 300), state: e.state, code: e.error ? 'error' : null });
    // the relay binds a grant to a connection: after a reconnect (a lost relay, a retried reservation) it is shown again
    if (e.state === 'reserving' && this.node) this.background(this.presentOne(this.node, e.peer), 'grant-failed');
  }

  // ---------------------------------------------------------------- projects: opening and closing

  private async openStore(projectId: string): Promise<ProjectStore> {
    const { root, registry } = this.requireRoot();
    // a project being forgotten is never opened again: opening would make its folder anew (second fix pass, item 3)
    if (registry.get(projectId)?.forgetting) throw new Refusal('not-found', 'That shared project is being forgotten on this device.');
    if (this.runtimes.size >= MAX_OPEN) throw new Refusal('too-many', `At most ${MAX_OPEN} shared projects are open at once.`);
    return ProjectStore.open(root, checkProjectId(projectId));
  }

  private emptyRuntime(projectId: SharedProjectId, role: 'host' | 'replica', store: ProjectStore, label: string | null, via: Runtime['via'] = null): Runtime {
    return {
      projectId, role, store, transport: null as unknown as SessionTransport, host: null, replica: null, label, via, lastState: '', lastCode: null, joined: role === 'host',
      acceptedKnown: role === 'host', commands: new Map(), hostCommands: [], invitations: new Map(), announced: new Set(), closing: false, waking: false,
      hosting: null,
    };
  }

  private openHost(held: HeldIdentity, store: ProjectStore, label: string | null): Runtime {
    const rt = this.emptyRuntime(store.projectId as SharedProjectId, 'host', store, label);
    rt.hostCommands = readHostCommands(store);
    rt.transport = this.mux!.attach(rt.projectId, { acceptsOpen: true, admits: (peer) => rt.host?.admits(peer) ?? false, passed: (peer) => rt.host?.passedDoor(peer as DeviceId) ?? false });
    try {
      rt.host = this.makeHost(rt, held);
    } catch (error) {
      this.mux!.detach(rt.projectId, 'failed');
      throw error;
    }
    // invitations that ended before this run are history, not news
    for (const inv of Object.values(rt.host.state.invitations)) if (inv.status !== 'open' || inv.expiresAt < this.now()) rt.announced.add(inv.id);
    rt.label = rt.host.state.name || label;
    this.runtimes.set(rt.projectId, rt);
    this.attachHosting(rt, held);
    this.clearIdle();
    this.tellRuntime(rt.projectId, 'opened');
    return rt;
  }

  private makeHost(rt: Runtime, held: HeldIdentity): HostSession {
    return HostSession.open({
      transport: rt.transport, store: rt.store.log, clock: this.now, random: this.sessionRandom, local: held.local, cursorKey: cursorKeyFor(held, rt.projectId),
      app: this.app, meta: new SqliteHostMetaStore(rt.store), ...(this.o.sessionLimits ? { limits: this.o.sessionLimits } : {}),
    });
  }

  /**
   * A host reopened on the same store with this device's current delegation; its peers are told and open again. If the
   * new session cannot be made, the old one is already closed: the project is closed whole (second fix pass, item 9), so
   * a host that holds nothing never keeps the node listening. True when it restarted.
   */
  private restartHost(rt: Runtime, held: HeldIdentity): boolean {
    rt.host?.close();
    rt.host = null;
    this.mux?.detach(rt.projectId, 'restarted');
    try {
      rt.transport = this.mux!.attach(rt.projectId, { acceptsOpen: true, admits: (peer) => rt.host?.admits(peer) ?? false, passed: (peer) => rt.host?.passedDoor(peer as DeviceId) ?? false });
      rt.host = this.makeHost(rt, held);
      // a new transport is a new `docs` lane: the documents service takes it up again, and the hosting lane (package 7A)
      rt.hosting?.adoptSessions({ host: rt.host, replica: null });
      this.bindHostingLane(rt);
      this.tellRuntime(rt.projectId, 'opened');
      return true;
    } catch (error) {
      this.events.now({ event: 'collab-error', code: 'restart-failed', message: cut(`The project could not be opened again with the new delegation, so it was closed (${describeError(error)}).`, 300), projectId: rt.projectId });
      this.background(this.closeRuntime(rt, 'restart-failed', false).then(() => this.afterClose()), 'restart-failed', rt.projectId);
      return false;
    }
  }

  private openReplica(held: HeldIdentity, store: ProjectStore, label: string | null, via: 'invitation' | 'project', join: JoinWith = {}): Runtime {
    const rt = this.emptyRuntime(store.projectId as SharedProjectId, 'replica', store, label, via);
    rt.transport = this.mux!.attach(rt.projectId, this.replicaProject(rt));
    try {
      rt.replica = this.makeReplica(rt, held, join, (c) => rt.hosting?.onAuthority(c), () => rt.hosting?.redirect() ?? null);
    } catch (error) {
      this.mux!.detach(rt.projectId, 'failed');
      throw error;
    }
    this.runtimes.set(rt.projectId, rt);
    this.attachHosting(rt, held);
    this.clearIdle();
    this.tellRuntime(rt.projectId, 'opened');
    return rt;
  }

  /**
   * A replica's place on the multiplexer: it opens the project only with its host, except a device that gave up hosting
   * (package 7A), which also lets the project's members reach it, so one who was away during the move is told where
   * hosting went. Read at each open, so it follows the runtime's hosting role.
   */
  private replicaProject(rt: Runtime): { acceptsOpen: boolean; admits(peer: string): boolean } {
    return {
      get acceptsOpen() { return rt.hosting?.role === 'retired'; },
      admits: (peer) => !!rt.replica && !rt.closing && (peer === rt.replica.hostPeer || (rt.hosting?.role === 'retired' && rt.hosting.knowsDevice(peer))),
    };
  }

  private makeReplica(rt: Runtime, held: HeldIdentity, join: JoinWith, onAuthority: (c: AuthorityChange) => void, redirect: () => HostMovedReply | null): ReplicaSession {
    return new ReplicaSession({
      transport: rt.transport, store: new SqliteReplicaStore(rt.store), clock: this.now, random: this.sessionRandom, local: held.local, app: this.app,
      ...(this.o.sessionLimits ? { limits: this.o.sessionLimits } : {}),
      ...(join.invitation ? { invitation: join.invitation } : {}),
      ...(join.project ? { project: join.project } : {}),
      onFloorTooLow: (request) => this.onFloor(rt, request),
      onAuthority, redirect,
    });
  }

  // ---------------------------------------------------------------- package 7A: hosting

  /** The project's hosting on this device, taking the session the runtime just opened, and its lane. */
  private attachHosting(rt: Runtime, held: HeldIdentity): void {
    try {
      rt.hosting = new HostingNode({
        projectId: rt.projectId, sessions: this.hostingSessions(rt, held), logStore: rt.store.log, replicaStore: new SqliteReplicaStore(rt.store),
        hostingStore: new SqliteHostingStore(rt.store), clock: this.now, random: this.sessionRandom, local: held.local, app: this.app,
        adopt: { host: rt.host, replica: rt.replica }, ticksSessions: false, addrs: () => this.hostingAddresses(),
        // package 7C: the project's documents (4C's log and records) and files (the blob store) cross a move with the log
        content: new StoreContent(rt.store),
      });
      this.bindHostingLane(rt);
    } catch (error) {
      rt.hosting = null;
      this.say(`Hosting could not be set up for a project: ${describeError(error)}`);
    }
  }

  private bindHostingLane(rt: Runtime): void {
    this.mux?.hostingLane(rt.projectId)?.onRequest((peer, _id, body) => (rt.hosting && !rt.closing ? rt.hosting.onLane(peer, body) : new Uint8Array(0)));
  }

  /**
   * Where this device will be reached once it hosts: its configured listen addresses (not a wildcard or a port the system
   * picks), its relays' circuit addresses, and what it listens on now when it already listens. Named to members in a move.
   */
  private hostingAddresses(): string[] {
    const node = this.node;
    if (!node) return [];
    const out: string[] = [];
    if (this.settings.lan && !this.relayOnlySettings()) {
      for (const a of this.settings.lan.listen) if (!/\/tcp\/0$/.test(a) && !a.startsWith('/ip4/0.0.0.0') && !a.startsWith('/ip6/::/')) out.push(`${a}/p2p/${node.peerId}`);
    }
    for (const relay of this.settings.relays) out.push(circuitAddress(relay, node.peerId));
    if (this.netNeed() === 'listen') out.push(...this.inviteAddresses());
    return [...new Set(out)].filter((a) => a.length <= 300).slice(0, 8);
  }

  /**
   * How the hosting layer switches this runtime between host and replica: the open session closes, the project's
   * transport is attached again (every peer is told the project closed here and opens it again with whichever session now
   * answers, as when a host restarts), the new session opens, the project's record and the registry say the new role, and
   * the documents service is told it opened again.
   */
  private hostingSessions(rt: Runtime, held: HeldIdentity): HostingSessions {
    const reattach = (project: { acceptsOpen: boolean; admits(peer: string): boolean; passed?(peer: string): boolean }, prepare?: () => void) => {
      const wasHost = !!rt.host;
      try { rt.replica?.stop(); rt.replica?.close(); } catch { /* switching anyway */ }
      try { rt.host?.close(); } catch { /* switching anyway */ }
      rt.host = null;
      rt.replica = null;
      this.tellRuntime(rt.projectId, 'closing');
      // package 7C: a device that stops hosting retires the rendezvous records its open invitations published (they name
      // it as the host; a guest holding one is told hosting moved and asks for a new invitation)
      if (wasHost) {
        const records = [...rt.invitations.values()].filter((h) => h.handle).map((h) => this.unpublish(h));
        rt.invitations.clear();
        void Promise.allSettled(records);
      }
      try { prepare?.(); } catch (error) { this.say(`A switch of hosting could not prepare the project: ${describeError(error)}`); }
      this.mux?.detach(rt.projectId, 'hosting-moved');
      rt.transport = this.mux!.attach(rt.projectId, project);
    };
    const record = (role: 'host' | 'replica') => {
      rt.role = role;
      this.safely(() => writeProjectRecord(rt.store, { v: 1, projectId: rt.projectId, role, deviceId: held.local.device.deviceId, label: rt.label, addedAt: this.now(), ...(role === 'replica' ? { via: 'project' as const } : {}) }));
      this.safely(() => this.projects?.put({ projectId: rt.projectId, role, active: true, ended: null }));
    };
    return {
      openHost: (prepare) => {
        reattach({ acceptsOpen: true, admits: (peer) => rt.host?.admits(peer) ?? false, passed: (peer) => rt.host?.passedDoor(peer as DeviceId) ?? false }, prepare);
        rt.host = this.makeHost(rt, held);
        rt.hostCommands = readHostCommands(rt.store);
        rt.joined = true;
        rt.acceptedKnown = true;
        record('host');
        this.bindHostingLane(rt);
        this.tellRuntime(rt.projectId, 'opened');
        this.background(this.applyMode(), 'mode-failed', rt.projectId);
        return rt.host;
      },
      openReplica: (input) => {
        reattach(this.replicaProject(rt));
        // the hosting layer only ever follows a project and its host here (never an invitation's text)
        const replica = this.makeReplica(rt, held, input.join?.project ? { project: input.join.project } : {}, input.onAuthority, input.redirect);
        rt.replica = replica;
        rt.via = 'project';
        rt.joined = true;
        rt.acceptedKnown = true;
        record('replica');
        this.bindHostingLane(rt);
        this.tellRuntime(rt.projectId, 'opened');
        this.background(this.applyMode().then(() => { if (rt.replica === replica && !rt.closing) replica.start(); }), 'mode-failed', rt.projectId);
        return replica;
      },
      closeAll: () => {
        // a superseded old host: closed, and recorded so it is not reopened as a host (recovery.join joins the continuation)
        this.recordEnded(rt, 'superseded', 'superseded');
        this.background(this.exclusive(null, async () => { await this.closeRuntime(rt, 'superseded', false); await this.afterClose(); }), 'close-failed', rt.projectId);
      },
      lane: () => this.mux?.hostingLane(rt.projectId) ?? null,
    };
  }

  private clearIdle(): void {
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
  }

  /** Opens every project the registry says is to be open, then sets the node's mode, then starts the replicas. */
  private async reopenActive(): Promise<void> {
    const held = this.held;
    if (!held || !this.projects) return;
    for (const entry of this.projects.list()) {
      if (!entry.active || this.runtimes.has(entry.projectId)) continue;
      try { this.openFromStore(held, await this.openStore(entry.projectId)); }
      catch (error) { this.events.now({ event: 'collab-error', code: 'reopen-failed', message: cut(this.refusalOf(error).message, 300), projectId: entry.projectId as SharedProjectId }); }
    }
    await this.applyMode();
    for (const rt of this.runtimes.values()) if (rt.replica && rt.replica.state === 'idle') rt.replica.start();
  }

  /** A project's runtime from what its store says it is. The device that holds it must be this one. */
  private openFromStore(held: HeldIdentity, store: ProjectStore): Runtime {
    const record = readProjectRecord(store);
    try {
      if (!record) throw new Refusal('not-found', 'This project\'s store holds no record of how this engine holds it.');
      if (record.deviceId !== held.local.device.deviceId) throw new Refusal('identity-mismatch', 'This project is held by another device\'s identity on this installation.');
      return record.role === 'host' ? this.openHost(held, store, record.label) : this.openReplica(held, store, record.label, record.via ?? 'invitation');
    } catch (error) {
      store.close();
      throw error;
    }
  }

  /**
   * Closes a project's session, transport and store; the runtime stops counting toward listening at once. `forget`: also
   * take it off the list of projects to reopen. Resolves once the rendezvous records it held are deleted (bounded), so a
   * close is total (review item 6).
   */
  private closeRuntime(rt: Runtime, reason: string, forget: boolean): Promise<void> {
    // this runtime, not a newer one for the same project that replaced it
    if (this.runtimes.get(rt.projectId) !== rt) return Promise.resolve();
    rt.closing = true;
    // the documents service writes what it holds and lets the project go before the store below is closed
    this.tellRuntime(rt.projectId, 'closing');
    const records = [...rt.invitations.values()].filter((h) => h.handle).map((h) => this.unpublish(h));
    rt.invitations.clear();
    try { rt.hosting?.close(); } catch { /* closing anyway */ }
    try { rt.replica?.stop(); rt.replica?.close(); } catch { /* closing anyway */ }
    try { rt.host?.close(); } catch { /* closing anyway */ }
    this.mux?.detach(rt.projectId, reason);
    try { rt.store.close(); } catch { /* closing anyway */ }
    this.runtimes.delete(rt.projectId);
    if (forget) this.projects?.setActive(rt.projectId, false);
    this.events?.push(`sync:${rt.projectId}`, { event: 'sync-state', projectId: rt.projectId, role: rt.role, state: 'closed', joined: rt.joined, code: asCode(reason) }, true);
    return Promise.race([Promise.allSettled(records).then(() => undefined), sleep(6_000)]);
  }

  private async afterClose(): Promise<void> {
    if (this.liveCount() === 0) await this.quiet('idle');
    else await this.applyMode();
  }

  /**
   * A replica whose attempt or access ended for good (review item 2): closed, recorded as ended with its reason (not
   * reopened at start), and no longer counted toward listening, so a node held only for it goes off at once. The
   * identity then waits as one handed over for nothing does (`identityIdleMs`), since the person is likely to try again
   * with another invitation, and is dropped if they do not.
   */
  private async endRuntime(rt: Runtime, state: string, code: string | null): Promise<void> {
    if (this.runtimes.get(rt.projectId) !== rt) return;
    // recorded already by observe, before anything acted on it; again here only if that write failed
    if (!this.projects?.get(rt.projectId)?.ended) this.recordEnded(rt, state, code);
    await this.closeRuntime(rt, state, false);
    this.events.push(`sync:${rt.projectId}`, { event: 'sync-state', projectId: rt.projectId, role: 'replica', state, joined: rt.joined, code }, true);
    await this.applyMode();
    if (this.liveCount() === 0 && this.held) this.armIdle();
  }

  /**
   * Writes that a replica ended, with its reason, to the registry: durably, and before the runtime is closed or the node
   * let go (second fix pass, item 1), so a restart reads the same answer (ended, not reopened) whatever happens next.
   */
  private recordEnded(rt: Runtime, state: string, code: string | null): void {
    try { this.projects?.setEnded(rt.projectId, { state, code, at: this.now() }); }
    catch (error) { this.events.now({ event: 'collab-error', code: 'end-unrecorded', message: cut(`That the project ended could not be recorded (${describeError(error)}); it is closed for this run.`, 300), projectId: rt.projectId }); }
  }

  /**
   * Whether the host ever accepted this replica (stores.ts, `accepted`: a redeem accepted, or a permitted snapshot for
   * another device of a member). It only ever becomes true, so it is read from the store until it does. A store that
   * cannot be read counts as accepted: a joined project is never ended on a guess.
   */
  private accepted(rt: Runtime): boolean {
    if (rt.acceptedKnown) return true;
    try { rt.acceptedKnown = new SqliteReplicaStore(rt.store).accepted(rt.via ?? 'invitation'); } catch { return true; }
    return rt.acceptedKnown;
  }

  /**
   * Forgets a crash or a held file interrupted (second fix pass, item 3): the folder removed (with a few tries while
   * Windows holds a file), then the entry. One still held is left marked and tried again at the next start or forget;
   * it is never reopened, listened for or listed meanwhile.
   */
  private async finishForgets(): Promise<void> {
    if (!this.projects || !this.root) return;
    for (const entry of this.projects.list().filter((e) => e.forgetting)) {
      if (!(await this.finishForget(entry.projectId))) this.events.now({ event: 'collab-error', code: 'forget-unfinished', message: 'A forgotten project\'s folder could not be removed yet (a file in use); it is tried again at the next start.', projectId: entry.projectId as SharedProjectId });
    }
  }

  /** The folder, then the registry entry, in that order; true once both are gone. */
  private async finishForget(projectId: string): Promise<boolean> {
    if (!this.projects || !this.root) return false;
    try { checkProjectId(projectId); projectPaths(this.root, projectId); } catch { this.projects.remove(projectId); return true; }
    if (!(await removeFolder(this.root, projectId, this.o.removeFolder))) return false;
    this.projects.remove(projectId);
    return true;
  }

  /**
   * Creations a crash interrupted (review item 7), at start: one whose first command reached the log is completed (its
   * record written, its creation mark cleared, made active); one that never got that far is undone (its folder removed).
   */
  private async finishCreations(): Promise<void> {
    if (!this.projects || !this.root) return;
    for (const entry of this.projects.list().filter((e) => e.creating)) {
      let store: ProjectStore | null = null;
      try {
        store = await ProjectStore.open(this.root, entry.projectId);
        const first = store.log.readEvents(0, 1)[0];
        if (first?.type === 'project.create') {
          if (!readProjectRecord(store)) writeProjectRecord(store, { v: 1, projectId: entry.projectId, role: 'host', deviceId: first.actor.deviceId, label: null, addedAt: first.issuedAt });
          if (!new SqliteHostMetaStore(store).load()) new SqliteHostMetaStore(store).save({ lastAdvanceAt: this.now(), publicSinceAdvance: false });
          clearCreating(store);
          store.close(); store = null;
          this.projects.put({ projectId: entry.projectId, role: 'host', active: true, ended: null });
        } else {
          store.close(); store = null;
          if (!(await removeFolder(this.root, entry.projectId))) throw new Refusal('failed', 'The folder of a project that was never created could not be removed; the next start tries again.');
          this.projects.remove(entry.projectId);
        }
      } catch (error) {
        store?.close();
        this.events.now({ event: 'collab-error', code: 'creation-unfinished', message: cut(this.refusalOf(error).message, 300), projectId: entry.projectId as SharedProjectId });
      }
    }
  }

  // ---------------------------------------------------------------- projects: ops

  private async create(name: string, call: OpCall): Promise<CollabResult<'project.create'>> {
    const held = this.requireIdentity();
    const { registry } = this.requireRoot();
    const projectId = `sp_${hex(this.random, 16)}` as SharedProjectId;
    this.alive(call);
    // the intent first: a crash from here on is completed or undone at the next start
    registry.put({ projectId, role: 'host', active: false, creating: true });
    let store: ProjectStore | null = null;
    try {
      store = await this.openStore(projectId);
      this.alive(call);
      markCreating(store, this.now());
      const log = ProjectLog.open(store.log, { localDeviceId: held.local.device.deviceId });
      const now = this.now();
      // the same first command HostSession.create signs, for a project id chosen before its store is opened
      const command = buildCommand(this.registry, {
        local: held.local, projectId, authority: { incarnationId: `inc_${hex(this.random, 16)}`, epoch: 1 }, basisSeq: 0,
        type: 'project.create', payload: { name, creatorLabel: held.local.label }, now, random: this.random,
      });
      const result = log.submit({ envelope: signCommand(command, held.local.device, held.local.delegation), transportPeer: held.local.device.deviceId, now });
      if (result.kind !== 'outcome' || result.outcome.status !== 'accepted') throw new Refusal('failed', 'The project could not be created.');
      new SqliteHostMetaStore(store).save({ lastAdvanceAt: now, publicSinceAdvance: false });
      writeProjectRecord(store, { v: 1, projectId, role: 'host', deviceId: held.local.device.deviceId, label: name, addedAt: now });
      clearCreating(store);
      registry.put({ projectId, role: 'host', active: true, ended: null });
      this.openHost(held, store, name);
    } catch (error) {
      if (!this.runtimes.has(projectId)) {
        // nothing reached the log: undo the intent now rather than at the next start; otherwise the next start completes it
        let empty = !store;
        try { if (store) empty = store.log.readEvents(0, 1).length === 0; } catch { empty = false; }
        try { store?.close(); } catch { /* closing anyway */ }
        if (empty) { try { if (await removeFolder(this.root!, projectId)) registry.remove(projectId); } catch { /* the next start undoes it */ } }
      }
      throw error;
    }
    await this.applyMode();
    this.observe(this.runtimes.get(projectId)!);
    return { ok: true, projectId };
  }

  /** Where a guest can reach this host now: the addresses it listens on (lan) and a circuit through each relay. */
  /**
   * Where a guest reaches this device (package Z2: reach.ts orders them): the router's public address first, then the
   * global and private addresses listened on, then the relays' circuit addresses.
   */
  private inviteAddresses(): string[] {
    const node = this.node;
    if (!node || node.mode === 'off') return [];
    const out: string[] = [...this.reach.addresses(node)];
    for (const relay of this.settings.relays) out.push(circuitAddress(relay, node.peerId));
    return [...new Set(out)].filter((a) => a.length <= 256).slice(0, 8);
  }

  // ---------------------------------------------------------------- package Z2: where devices are reached

  private onReach(view: CollabReachView, previous: CollabReachView | null): void {
    this.events?.push('reach', { event: 'reach-state', reach: view });
    // this device is reached somewhere else now: its other devices are told (dialled where they were last reached)
    if (previous && view.addresses.length && view.addresses.join(' ') !== previous.addresses.join(' ')) this.background(this.announce(), 'where-failed');
  }

  /** A peer the project admits said where it is now: a host keeps a member's addresses; a replica follows its host there. */
  private onWhere(projectId: string, peer: string, addrs: string[]): void {
    const rt = this.runtimes.get(projectId);
    if (!rt || rt.closing) return;
    const clean = addrs.map((a) => canonicalAddress(a, peer)).filter((a): a is string => !!a);
    if (!clean.length) return;
    if (rt.host) { writeBook(rt.store, peer, clean, this.now()); return; }
    if (rt.replica && peer === rt.replica.hostPeer) {
      writeBook(rt.store, peer, clean, this.now());
      rt.replica.hostAddresses(clean);
    }
  }

  /**
   * Tells every open project's other devices where this one is reached now: a host each member device it kept an address
   * for (dialling those not connected), a member its host when it is connected. One run at a time.
   */
  private async announce(): Promise<void> {
    if (this.announcing || !this.mux) return;
    this.announcing = true;
    try {
      const mine = this.reach.addresses();
      if (!mine.length) return;
      const work: Promise<boolean>[] = [];
      for (const rt of this.runtimes.values()) {
        if (rt.closing || !this.mux) continue;
        if (rt.host) {
          for (const [device, entry] of Object.entries(readBook(rt.store)).slice(0, 16)) work.push(this.mux.tellWhere(rt.projectId, device, mine, entry.addrs));
        } else if (rt.replica && this.settings.members) work.push(this.mux.tellWhere(rt.projectId, rt.replica.hostPeer, mine));
      }
      await Promise.allSettled(work);
    } finally { this.announcing = false; }
  }

  /** In the queue (review item 6): a close or forget cannot run while an invitation is being made and published. */
  private async invite(body: CollabBody<'project.invite'>, call: OpCall): Promise<CollabResult<'project.invite'>> {
    this.requireIdentity();
    const rt = this.runtime(body.projectId, 'host');
    const addrs = this.inviteAddresses();
    if (addrs.length === 0) throw new Refusal('no-route', 'This device cannot be reached yet: set how it may be reached first.');
    let handle: string | null = null;
    if (body.internet) {
      if (!this.settings.rendezvous || !this.settings.grant) throw new Refusal('rendezvous', 'No relay service is set up for invitations over the internet.');
      handle = newHandle(this.random);
    }
    this.alive(call);
    // package Z2: an invitation made while the router is being asked names the public address it gives
    if (this.settings.map) { await this.reach.settled(8_000); this.alive(call); }
    const made = rt.host!.invite({ role: body.role, ...(body.lifetimeMs ? { lifetimeMs: body.lifetimeMs } : {}), ...(body.note ? { note: body.note } : {}), addrs, rendezvous: handle });
    if (made.result.kind !== 'outcome' || made.result.outcome.status !== 'accepted') {
      const detail = made.result.kind === 'outcome' && made.result.outcome.status === 'rejected' ? made.result.outcome.detail : made.result.kind === 'refused' ? made.result.refusal.detail : '';
      throw new Refusal('failed', cut(`The invitation could not be made. ${detail}`, 400));
    }
    const hold: InvitationHold = { invitationId: made.invitationId, expiresAt: made.payload.expiresAt, handle, secret: handle ? made.payload.secret : null, publishedUntil: 0, addrsKey: addrs.join(' '), retryAt: 0, deleteWith: null, republishing: false };
    // held before the record is published, so a later close deletes it whatever happens next
    rt.invitations.set(hold.invitationId, hold);
    while (rt.invitations.size > MAX_INVITATIONS_HELD) {
      const oldest = rt.invitations.values().next().value!;
      rt.invitations.delete(oldest.invitationId);
      if (oldest.handle) void this.unpublish(oldest);
    }
    if (handle) {
      const put = await this.publish(rt, hold, addrs);
      if (!put.ok) {
        // the invitation is cancelled, and the cancel itself is total: a refusal of it is said, never thrown past here
        const cancelled = this.cancelOnHost(rt, made.invitationId);
        rt.invitations.delete(made.invitationId);
        await this.unpublish(hold);
        throw new Refusal('rendezvous', `The relay service did not take the invitation's record (${put.code}), so the invitation was ${cancelled ? 'cancelled' : 'not usable, and cancelling it failed: cancel it again'}.`);
      }
    }
    // package Z3: the invite code: where to reach this device and a secret; its key and the text kept with the invitation
    let codes: { inviteCode?: string; inviteCodeLocal?: string } = {};
    if (body.inviteCode) {
      const ends = this.reach.codeEndpoints(addrs);
      if (ends.primary.length) {
        const secret = this.random(CODE_SECRET_BYTES);
        const key = await codeKey(secret);
        const primary = packInviteCode(ends.primary, secret), local = ends.local ? packInviteCode(ends.local, secret) : null;
        if (primary && rt.invitations.get(made.invitationId) === hold) {
          hold.code = { key, text: made.text };
          codes = { inviteCode: primary, ...(local ? { inviteCodeLocal: local } : {}) };
        }
      }
    }
    return { ok: true, invitationId: made.invitationId, text: made.text, code: made.code, expiresAt: made.payload.expiresAt, rendezvous: !!handle, ...codes };
  }

  // ---------------------------------------------------------------- package Z3: invite codes

  private fetching = 0;
  private readonly probingAddrs = new Set<string>();
  /** When code attempts reached this host: per peer and in all (bounded maps of recent times). */
  private readonly codeTries: number[] = [];
  private readonly codeTriesByPeer = new Map<string, number[]>();
  /** A key no code has, compared against when fewer codes are open than CODE_COMPARE_SLOTS. */
  private readonly standInKey = Buffer.alloc(32, 7);

  /** Whether one more code attempt is allowed now: at most 5 a minute from one peer, 30 a minute in all. */
  private codeAttemptAllowed(peer: string): boolean {
    const now = this.now(), minute = now - 60_000;
    while (this.codeTries.length && this.codeTries[0]! < minute) this.codeTries.shift();
    const mine = (this.codeTriesByPeer.get(peer) ?? []).filter((t) => t >= minute);
    if (this.codeTriesByPeer.size > 1024) this.codeTriesByPeer.clear();
    if (this.codeTries.length >= 30 || mine.length >= 5) return false;
    this.codeTries.push(now); mine.push(now); this.codeTriesByPeer.set(peer, mine);
    return true;
  }

  /**
   * The host's side of an invite code (binding/invite-code.ts): the joiner's proof compared with every open code (and
   * stand-ins up to a fixed count), constant-time; the host's proof and the sealed text for a match; one refusal for
   * anything else (a wrong, used, cancelled, expired or unknown code, a malformed ask, too many attempts); and the answer
   * always after the same delay.
   */
  private async onCode(peer: string, body: Uint8Array): Promise<Uint8Array> {
    const started = Date.now();
    const node = this.node;
    let answer: CodeAnswer = { ok: false };
    try {
      const ask = decodeAsk(body);
      if (ask && node && this.codeAttemptAllowed(peer)) {
        const now = this.now(), me = node.peerId;
        const open: Array<{ key: Buffer; text: string } | null> = [];
        for (const rt of this.runtimes.values()) {
          if (rt.closing || !rt.host) continue;
          const invitations = rt.host.state.invitations;
          for (const hold of rt.invitations.values()) {
            const inv = own(invitations, hold.invitationId);
            if (hold.code && hold.expiresAt > now && inv && inv.status === 'open') open.push(hold.code);
          }
        }
        while (open.length < CODE_COMPARE_SLOTS) open.push(null);
        let found: { key: Buffer; text: string } | null = null;
        for (const entry of open) {
          const match = sameProof(guestProof(entry?.key ?? this.standInKey, me, peer, ask.nonce), ask.proof);
          if (match && entry && !found) found = entry;
        }
        if (found) answer = { ok: true, proof: hostProof(found.key, me, peer, ask.nonce), sealed: sealDetails(found.key, found.text, this.random) };
      }
    } catch { answer = { ok: false }; }
    const wait = CODE_ANSWER_MS - (Date.now() - started);
    if (wait > 0) await sleep(wait);
    return encodeAnswer(answer);
  }

  /**
   * The joiner's side: dials each address the code names, and from whoever answers takes the invitation's text only after
   * it proved it knows the code. `invitation-unknown` for every way a code does not lead to an open invitation; `network`
   * when nothing answered at any of its addresses.
   */
  private async fetchByCode(text: string): Promise<CollabResult<'invitation.fetch'>> {
    const held = this.requireIdentity();
    const unknown = { ok: false as const, code: 'invitation-unknown' as const, message: 'That invite code does not lead to an open invitation. Check it, or ask for a new one.' };
    const read = readInviteCode(text);
    if (!read || !read.ok) return unknown;
    const key = await codeKey(read.secret);
    const me = held.local.device.deviceId;
    this.fetching++;
    let reached = false;
    try {
      await this.applyMode();
      for (const e of read.endpoints) {
        const node = this.node, mux = this.mux;
        if (!node || !mux) break;
        const address = net.isIPv6(e.ip) ? `/ip6/${e.ip}/tcp/${e.port}` : `/ip4/${e.ip}/tcp/${e.port}`;
        let peer: string;
        this.probingAddrs.add(address);
        try { peer = await node.probe(address); } catch { continue; } finally { this.probingAddrs.delete(address); }
        reached = true;
        const nonce = this.random(16);
        const reply = await mux.requestCode(peer, encodeAsk({ nonce, proof: guestProof(key, peer, me, nonce) }), 10_000);
        const answer = reply ? decodeAnswer(reply) : null;
        if (!answer || !answer.ok || !sameProof(answer.proof, hostProof(key, peer, me, nonce))) continue;
        const details = openDetails(key, answer.sealed);
        const parsed = details ? parseInvitationText(details, this.now()) : null;
        // the text must name the device that proved the code as its host: nothing else from it is believed
        if (!details || !parsed?.ok || parsed.payload.host.peerId !== peer) continue;
        return { ok: true, text: details };
      }
    } finally {
      this.fetching--;
      this.background(this.applyMode(), 'mode-failed');
    }
    return reached ? unknown : { ok: false, code: 'network', message: 'Nothing answered at the address in this invite code: the host’s PC may be off, or not reachable from this network.' };
  }

  /** Cancels an invitation on the host's own log; false (said, never thrown) when the host could not. */
  private cancelOnHost(rt: Runtime, invitationId: string): boolean {
    try {
      const r = rt.host?.submitLocal('invite.cancel', { invitationId });
      return !!r && r.kind === 'outcome' && r.outcome.status === 'accepted';
    } catch {
      return false;
    }
  }

  /** Publishes (or replaces) an invitation's sealed record with the host's current addresses, for no longer than the invitation lasts. */
  private async publish(rt: Runtime, hold: InvitationHold, addrs: string[]): Promise<{ ok: true } | { ok: false; code: string }> {
    const s = this.settings, node = this.node;
    if (!hold.handle || !hold.secret || !s.rendezvous || !s.grant || !node) return { ok: false, code: 'not-configured' };
    const now = this.now();
    const ttl = Math.ceil((hold.expiresAt - now) / 1000);
    if (ttl <= 0) return { ok: false, code: 'expired' };
    const blob = sealRecord({ secret: hold.secret, projectId: rt.projectId, invitationId: hold.invitationId, handle: hold.handle, random: this.random }, { v: 1, peerId: node.peerId, addrs, at: now });
    hold.retryAt = now + 30_000;
    const base = s.rendezvous, grant = s.grant;
    // the service moved since the last publish: the record there is deleted first, with what was kept for it
    if (hold.deleteWith && hold.deleteWith.base.href !== base.href) await this.deleteAt(hold.deleteWith, hold.handle);
    // kept before the PUT goes out, so a close that follows deletes it however the PUT ends (item 8)
    hold.deleteWith = { base, grant };
    const put = await putRecord({ base, grant, ...(this.o.fetch ? { fetch: this.o.fetch } : {}) }, hold.handle, blob, ttl);
    if (!put.ok) return put;
    hold.publishedUntil = Math.min(put.expiresAt, hold.expiresAt);
    hold.addrsKey = addrs.join(' ');
    hold.retryAt = 0;
    return { ok: true };
  }

  /**
   * Deletes an invitation's record where it was published, with the grant it was published under (second fix pass, item
   * 8): both are kept with the record until it is deleted, so settings cleared or changed meanwhile do not leave it at the
   * service until its time runs out.
   */
  private async unpublish(hold: InvitationHold): Promise<void> {
    const handle = hold.handle, where = hold.deleteWith;
    hold.handle = null;
    hold.secret = null;
    hold.deleteWith = null;
    if (handle && where) await this.deleteAt(where, handle);
  }

  private deleteAt(where: { base: URL; grant: string }, handle: string): Promise<void> {
    return deleteRecord({ base: where.base, grant: where.grant, ...(this.o.fetch ? { fetch: this.o.fetch } : {}) }, handle).then(() => undefined, () => undefined);
  }

  /**
   * A finished invitation asked again with its key after a restart (second fix pass, item 2): its text and code were never
   * kept, so they cannot be answered again. Third fix pass, item 7 (superseding the second pass's cancel and `in-doubt`):
   * the same answer as a repeat within the run, `already-shown` with the invitation's id; the invitation is left as it is,
   * and the caller, who has its id, cancels it if nobody holds its text.
   */
  private async inviteInDoubt(_projectId: string, rec: KeyRecord): Promise<null> {
    if (rec.state !== 'done' || !rec.ref) return null;
    shownAlready({ ok: true, invitationId: rec.ref });
    return null;
  }

  /** In the queue; total: a host that cannot record the cancel says so as a refusal, and a held record is deleted either way. */
  private async cancelInvitation(projectId: string, invitationId: string): Promise<CollabResult<'project.invite.cancel'>> {
    this.requireIdentity();
    const rt = this.runtime(projectId, 'host');
    const cancelled = this.cancelOnHost(rt, invitationId);
    const hold = rt.invitations.get(invitationId);
    if (hold) { rt.invitations.delete(invitationId); await this.unpublish(hold); }
    if (cancelled) this.endInvitation(rt, invitationId, 'cancelled');
    return { ok: true, cancelled };
  }

  private endInvitation(rt: Runtime, invitationId: string, state: 'used' | 'expired' | 'cancelled'): void {
    if (rt.announced.has(invitationId)) return;
    rt.announced.add(invitationId);
    if (rt.announced.size > 2048) rt.announced.delete(rt.announced.values().next().value!);
    const hold = rt.invitations.get(invitationId);
    // the delete waits in the queue behind any republish already running, so it is the last word at the service
    if (hold) { rt.invitations.delete(invitationId); if (hold.handle) this.background(this.exclusive(null, () => this.unpublish(hold)), 'rendezvous', rt.projectId); }
    this.events.now({ event: 'invitation-state', projectId: rt.projectId, invitationId, state });
  }

  private async join(body: CollabBody<'project.join'>, call: OpCall): Promise<CollabResult<'project.join'>> {
    const held = this.requireIdentity();
    const { registry } = this.requireRoot();
    const now = this.now();
    let projectId: SharedProjectId, hostPeer: string, addrs: string[], label: string | null = null;
    let join: JoinWith;
    const via: 'invitation' | 'project' = 'text' in body ? 'invitation' : 'project';
    if ('text' in body) {
      const parsed = parseInvitationText(body.text, now);
      if (!parsed.ok) throw new Refusal(parsed.code === 'malformed' ? 'invitation-malformed' : parsed.code === 'unsupported' ? 'invitation-unsupported' : 'invitation-code-mismatch', parsed.detail);
      const inv = parsed.payload;
      const usable = checkInvitationUsable(inv, now);
      if (!usable.ok) throw new Refusal(usable.code === 'expired' ? 'invitation-expired' : 'invitation-unsupported', usable.detail);
      projectId = inv.projectId;
      hostPeer = inv.host.peerId;
      addrs = [...inv.host.addrs];
      label = inv.projectLabel ?? null;
      // a handle in the invitation: the host's current addresses from its sealed record, ahead of those in the text
      if (inv.host.rendezvous && this.settings.rendezvous) {
        const got = await getRecord({ base: this.settings.rendezvous, ...(this.o.fetch ? { fetch: this.o.fetch } : {}) }, inv.host.rendezvous);
        const record = got.ok ? openRecord({ secret: inv.secret, projectId: inv.projectId, invitationId: inv.invitationId, handle: inv.host.rendezvous }, got.blob) : null;
        if (record && record.peerId === inv.host.peerId) addrs = [...new Set([...record.addrs, ...addrs])].slice(0, 8);
      }
      join = { invitation: inv };
    } else {
      projectId = body.projectId;
      hostPeer = body.host.peerId;
      addrs = [...body.host.addrs];
      join = { project: { projectId, host: { peerId: hostPeer, addrs } } };
    }
    // the rendezvous lookup above may have taken its time: nothing is written once the deadline has passed
    this.alive(call);
    if (hostPeer === held.local.device.deviceId) throw new Refusal('exists', 'This device is that project\'s host.');
    let known = registry.get(projectId);
    // a copy the person forgot whose folder was still held: finished first, so the join starts on nothing
    if (known?.forgetting) {
      if (!(await this.finishForget(projectId))) throw new Refusal('failed', 'This device\'s earlier copy of that project is still being removed (a file in use); try again in a moment.');
      this.alive(call);
      known = undefined;
    }
    if (known && known.role !== 'replica') throw new Refusal('exists', 'This engine already holds that project.');
    const rejoin = via === 'invitation' && known?.ended?.state === 'access-removed';
    let keptDrafts = 0;
    // an earlier attempt the host never accepted (an invitation refused, used, expired, a wrong host) gives way to this one
    const before = this.runtimes.get(projectId);
    if (before) {
      if (new SqliteReplicaStore(before.store).accepted(before.via ?? 'invitation')) throw new Refusal('exists', 'This device already joined that project.');
      await this.closeRuntime(before, 'replaced', false);
    }
    let store: ProjectStore;
    try {
      // the close and the store's opening took their time: nothing is opened or written once the deadline passed (item 9)
      this.alive(call);
      store = await this.openStore(projectId);
    } catch (error) {
      await this.afterClose();
      throw error;
    }
    let rt: Runtime;
    try {
      this.alive(call);
      // a copy that ended because access was removed gives way to a new invitation, its drafts kept (third fix pass, item 6)
      if (known && rejoin) keptDrafts = replaceEndedCopy(store);
      else if (known) {
        const previous = readProjectRecord(store)?.via ?? 'invitation';
        if (!new SqliteReplicaStore(store).resetUnaccepted(previous)) throw new Refusal('exists', 'This device already joined that project.');
      }
      writeProjectRecord(store, { v: 1, projectId, role: 'replica', deviceId: held.local.device.deviceId, label, addedAt: now, via });
      rt = this.openReplica(held, store, label, via, join);
      if (join.invitation && addrs.join(' ') !== join.invitation.host.addrs.join(' ')) rt.replica!.retry({ addrs });
      registry.put({ projectId, role: 'replica', active: true, ended: null });
    } catch (error) {
      // every failure path closes what it opened and lets the node go off when nothing else holds it (review item 8)
      const opened = this.runtimes.get(projectId);
      if (opened) await this.closeRuntime(opened, 'failed', false); else { try { store.close(); } catch { /* closing anyway */ } }
      await this.afterClose();
      throw error;
    }
    await this.applyMode();
    rt.replica!.start();
    this.observe(rt);
    return { ok: true, projectId, state: asCode(rt.replica!.state) ?? 'idle', ...(rejoin ? { keptDrafts } : {}) };
  }

  private async openProject(projectId: string): Promise<CollabResult<'project.open'>> {
    // what the registry alone answers (no such project, one being forgotten, one ended) needs no identity
    const { registry } = this.requireRoot();
    const entry = registry.get(projectId);
    if (!entry || entry.forgetting) throw new Refusal('not-found', 'This engine holds no such shared project.');
    // an ended attempt or access stays ended: opening it would clear the record of why (second fix pass, item 7)
    if (entry.ended) {
      if (entry.ended.state === 'access-removed') throw new Refusal('access-removed', 'This device no longer has access to that project; it cannot be opened again. Forget it, or ask for a new invitation.');
      throw new Refusal('not-open', `That attempt to join ended (${entry.ended.state}); it cannot be opened again. Join with a new invitation, or forget it.`);
    }
    const held = this.requireIdentity();
    let rt = this.runtimes.get(projectId);
    if (!rt) {
      rt = this.openFromStore(held, await this.openStore(projectId));
      registry.setActive(projectId, true);
      await this.applyMode();
      if (rt.replica && rt.replica.state === 'idle') rt.replica.start();
      this.observe(rt);
    }
    return { ok: true, state: this.stateOf(rt).state };
  }

  /**
   * Leave: close it and take it off the list to reopen (membership and data stay). Close: for this run only. A hosted
   * project that other members hold through this device is closed all the same, and the answer says how many are left
   * without their host (third fix pass, item 1): read before the close, from the open host or the store.
   */
  private async leaveOrClose(projectId: string, leave: boolean): Promise<{ done: boolean; others: number }> {
    const rt = this.runtimes.get(projectId);
    if (!rt) {
      // left while closed: nothing to close, and it is no longer reopened
      if (leave && this.projects?.get(projectId)) { const others = await this.othersHosted(null, projectId); this.projects.setActive(projectId, false); return { done: false, others }; }
      throw new Refusal('not-found', 'That shared project is not open in this engine.');
    }
    const others = await this.othersHosted(rt, projectId);
    await this.closeRuntime(rt, leave ? 'left' : 'closed', leave);
    await this.afterClose();
    return { done: true, others };
  }

  /** For leave and close: other active members of a project this device hosts (0 for a replica, or when it cannot be read). */
  private async othersHosted(rt: Runtime | null, projectId: string): Promise<number> {
    if (rt ? rt.role !== 'host' : this.projects?.get(projectId)?.role !== 'host') return 0;
    if (!this.root) return 0;
    try { return (await this.holdersOf(rt, this.root, projectId)).others; } catch { return 0; }
  }

  /**
   * Removes a project's local copy (review item 5), only on the person's explicit choice (`confirm` repeats the id) and
   * never a hosted project with other members, whose log is the project's record for them all.
   */
  private async forgetProject(projectId: string, confirm: string, strand: readonly string[]): Promise<CollabResult<'project.forget'>> {
    const { root, registry } = this.requireRoot();
    if (confirm !== projectId) throw new Refusal('confirm-required', 'Forgetting a project removes its copy from this device: repeat its id to confirm.');
    const entry = registry.get(projectId);
    if (!entry) throw new Refusal('not-found', 'This engine holds no such shared project.');
    // asked again after a removal Windows held up: finish it
    if (entry.forgetting) return { ok: true, forgotten: await this.finishForget(projectId) };
    const rt = this.runtimes.get(projectId);
    if (entry.role === 'host') {
      const { others, devices } = await this.holdersOf(rt ?? null, root, projectId);
      // anyone else active, whatever options are passed (third fix pass, item 1): this log is their project's only record
      if (others > 0) throw new Refusal('has-members', forgetRefusedText(others), { otherMembers: others });
      // counted by device too: this person's other devices hold the project through this host and would be stranded
      const unnamed = devices.filter((d) => !strand.includes(d));
      if (unnamed.length > 0) {
        throw new Refusal('devices-stranded', `${devices.length === 1 ? 'Another of your devices holds' : `${devices.length} of your other devices hold`} this project through this device; forgetting it here strands ${devices.length === 1 ? 'it' : 'them'}. Confirm by naming ${devices.length === 1 ? 'it' : 'them'}.`, { devices: devices.slice(0, 64) });
      }
    }
    // the intent first (second fix pass, item 3): from here a crash or a held file leaves a project that is never
    // reopened, listened for or listed, and the next start or forget finishes what this began
    registry.markForgetting(projectId);
    if (rt) await this.closeRuntime(rt, 'forgotten', false);
    const forgotten = await this.finishForget(projectId);
    await this.afterClose();
    return { ok: true, forgotten };
  }

  /**
   * Who else holds a hosted project: its active members (by person), and this person's other devices that acted in it or
   * presented themselves to it and are not revoked. Read from the open host, or else from the store, which only reads
   * (opening a log replays it and writes nothing).
   */
  private async holdersOf(rt: Runtime | null, root: string, projectId: string): Promise<{ others: number; devices: string[] }> {
    const count = (state: Readonly<ProjectState> | null, introduced: Record<string, { personId: PersonId; seq: number }> | undefined, thisDevice: string) => {
      if (!state) return { others: 0, devices: [] };
      const me = own(state.devices, thisDevice as DeviceId)?.personId ?? null;
      // every active member but this device's own person (third fix pass, item 1): the person may have left, or handed
      // ownership on, and still host it; with this person unknown, everyone active counts
      const others = otherActiveMembers(state, me);
      const devices = new Set<string>();
      if (me) {
        const revocations = own(state.revocations, me);
        for (const d of Object.values(state.devices)) if (d.deviceId !== thisDevice && d.personId === me && !isRevoked(revocations, d.deviceId, d.delegationSeq)) devices.add(d.deviceId);
        for (const [id, d] of Object.entries(introduced ?? {})) if (id !== thisDevice && d.personId === me && !isRevoked(revocations, id as DeviceId, d.seq)) devices.add(id);
      }
      return { others, devices: [...devices].sort() };
    };
    if (rt?.host) return count(rt.host.state, new SqliteHostMetaStore(rt.store).load()?.introduced, readProjectRecord(rt.store)?.deviceId ?? '');
    if (!fs.existsSync(projectPaths(root, checkProjectId(projectId)).db)) return { others: 0, devices: [] };
    const store = await ProjectStore.open(root, checkProjectId(projectId));
    try {
      const thisDevice = readProjectRecord(store)?.deviceId ?? '';
      const log = ProjectLog.open(store.log, { localDeviceId: thisDevice as DeviceId });
      return count(log.state, new SqliteHostMetaStore(store).load()?.introduced, thisDevice);
    } finally { store.close(); }
  }

  private submit(body: CollabBody<'project.submit'>, call: OpCall, begin: () => void = () => undefined): CollabResult<'project.submit'> {
    const held = this.requireIdentity();
    this.alive(call);
    const rt = this.runtime(body.projectId);
    const spec = this.registry.get(body.type);
    if (!spec) throw new Refusal('invalid-command', 'That is not a project action this app knows.');
    const parsed = spec.payload.safeParse(body.payload);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new Refusal('invalid-command', cut(`The action's details are not valid${issue ? ` (${issue.path.join('.') || 'payload'}: ${issue.message})` : ''}.`, 400));
    }
    const over = body.expectedRevision !== undefined ? { expectedRevision: body.expectedRevision } : {};
    // the key recorded first (its op and body), also when the command turns out to exist already
    begin();
    // with a key, the command's id comes from it (second fix pass, item 2): a repeat is the same command, and if that
    // command is already in the outbox or the log, its state is the answer and nothing new is made
    let forced: Uint8Array | null = null, expectedKey: string | null = null;
    if (body.requestKey) {
      forced = commandIdFor(rt.projectId, held.local.device.deviceId, body.requestKey);
      expectedKey = commandKeyOf(held.local.device.deviceId, commandIdText(forced));
      const asked = submitHash(body.type, body.payload, body.expectedRevision);
      const found = this.commandByKey(rt, expectedKey);
      if (found) {
        if (found.type !== null && found.type !== body.type) throw new Refusal('key-reused', 'That request key was already used for another request; nothing was done. Use a new key for a new request.');
        // the command outlives the key journal: the same key and type with another payload is a new request, never the
        // old command's answer with the new payload dropped (third fix pass, item 5)
        const kept = readKeyedHash(rt.store, commandIdText(forced));
        if (kept !== null && kept !== asked) throw new Refusal('key-reused', 'That request key was already used for another request with other details; nothing was done. Use a new key for a new request.');
        return found.answer;
      }
      this.safely(() => writeKeyedHash(rt.store, commandIdText(forced!), asked));
    }
    const signed = <T>(fn: () => T): T => {
      this.nextCommandId = forced;
      try { return fn(); } finally { this.nextCommandId = null; }
    };
    if (rt.host) {
      const r = signed(() => rt.host!.submitLocal(body.type, body.payload, over));
      if (r.kind === 'refused') throw new Refusal(r.refusal.code === 'read-only' ? 'read-only' : 'failed', cut(r.refusal.detail, 400));
      this.checkDerived(expectedKey, r.outcome.commandKey);
      const durability = r.outcome.status === 'accepted' ? 'accepted' as const : 'rejected' as const;
      const code = r.outcome.status === 'rejected' ? asCode(r.outcome.code) : null;
      const key = cut(r.outcome.commandKey, 240);
      this.noteHostCommand(rt, r.outcome.commandKey, body.type, durability, code);
      this.events.push(`cmd:${rt.projectId}:${key}`, { event: 'command-state', projectId: rt.projectId, commandKey: key, durability, code }, true);
      return { ok: true, commandKey: key, durability, code };
    }
    let status;
    try { status = signed(() => rt.replica!.submit(body.type, body.payload, over)); }
    catch (error) {
      const c = (error as { code?: string }).code;
      // the session's own refusals say why in its words; anything else is described by what it is, never its text
      if (c === 'not-joined' || c === 'access-removed' || c === 'limit') throw new Refusal(c, cut((error as Error).message, 400));
      throw new Refusal('failed', `The action could not be saved (${describeError(error)}).`);
    }
    this.checkDerived(expectedKey, status.commandKey);
    this.observe(rt);
    return { ok: true, commandKey: cut(status.commandKey, 240), durability: status.durability, code: asCode(status.reason?.code) };
  }

  /** The session took the id the key gave (the seam above): said if it ever does not, since a repeat would then not be the same command. */
  private checkDerived(expected: string | null, got: string): void {
    if (expected && got !== expected) this.say('A command keyed by its request was not given the id its key names; a repeat of it may not be recognised.');
  }

  /**
   * The host's own command, written to the store's list (second fix pass, item 4) right after the log took it: the log is
   * the truth, and a crash between the two is settled by the command's key (`commandByKey`), which adds it to the list.
   */
  private noteHostCommand(rt: Runtime, key: string, type: string, durability: 'accepted' | 'rejected', code: string | null): void {
    const id = key.slice(key.indexOf('/') + 1);
    if (rt.hostCommands.some((c) => c.id === id)) return;
    rt.hostCommands.push({ seq: (rt.hostCommands.at(-1)?.seq ?? 0) + 1, id, type, durability, code, createdAt: this.now() });
    if (rt.hostCommands.length > HOST_COMMANDS_KEPT) rt.hostCommands.splice(0, rt.hostCommands.length - HOST_COMMANDS_KEPT);
    this.safely(() => writeHostCommands(rt.store, rt.hostCommands));
  }

  /**
   * This device's command with this key, as the outbox (a replica) or the log (a host) has it, and the answer project.submit
   * gives for it; null when it is in neither, so it never went in. `type` is null when the log no longer says it.
   */
  private commandByKey(rt: Runtime, key: string): { type: string | null; answer: Extract<CollabResult<'project.submit'>, { ok: true }> } | null {
    if (rt.replica) {
      const e = rt.replica.commands.find((x) => x.key === key);
      return e ? { type: e.type, answer: { ok: true, commandKey: cut(e.key, 240), durability: e.durability, code: asCode(e.reason?.code) } } : null;
    }
    if (!rt.host) return null;
    const outcome = this.hostOutcome(rt, key);
    if (!outcome) return null;
    const id = key.slice(key.indexOf('/') + 1);
    const listed = rt.hostCommands.find((c) => c.id === id);
    const type = listed?.type ?? outcome.type;
    if (!listed && type) this.noteHostCommand(rt, key, type, outcome.durability, outcome.code);
    return { type, answer: { ok: true, commandKey: cut(key, 240), durability: outcome.durability, code: outcome.code } };
  }

  /** A command's outcome in a host's log by its key: the stored outcome, or (past compaction) the event it appended. */
  private hostOutcome(rt: Runtime, key: string): { durability: 'accepted' | 'rejected'; code: string | null; type: string | null } | null {
    return outcomeIn(rt.store, rt.host?.state ?? null, key);
  }

  /** For keys.json: a submit that began and was never recorded finished is settled from the outbox or the log. */
  private submitFound(body: CollabBody<'project.submit'>): CollabResult<'project.submit'> | null {
    const held = this.held, rt = this.runtimes.get(body.projectId);
    if (!held || !rt || rt.closing || !body.requestKey) return null;
    const found = this.commandByKey(rt, commandKeyOf(held.local.device.deviceId, commandIdText(commandIdFor(rt.projectId, held.local.device.deviceId, body.requestKey))));
    if (!found) return null;
    if (found.type !== null && found.type !== body.type) throw new Refusal('key-reused', 'That request key was already used for another request; nothing was done. Use a new key for a new request.');
    return found.answer;
  }

  /** A replica tries again: with other addresses for its host when given (2C's `retry`), after a refusal that waited for the person. */
  private async retry(projectId: string, addrs: string[] | undefined): Promise<CollabResult<'project.retry'>> {
    this.requireIdentity();
    const rt = this.runtime(projectId, 'replica');
    await this.wake([rt], (r) => r.replica!.retry(addrs ? { addrs: addrs.slice(0, 8) } : {}));
    this.observe(rt);
    return { ok: true, state: this.stateOf(rt).state };
  }

  /** Replicas about to try again after an ended attempt: the node takes its mode first (it may be off), then they dial. */
  private async wake(rts: Runtime[], fn: (rt: Runtime) => void): Promise<void> {
    for (const rt of rts) rt.waking = true;
    try { await this.applyMode(); } finally { for (const rt of rts) rt.waking = false; }
    for (const rt of rts) if (!rt.closing) fn(rt);
    await this.applyMode();
  }

  /**
   * This device's commands in a project, oldest first, a page after `after` (review item 4: what the events only hint at).
   * An open project answers from its session; a closed, left or ended one from its store, reading only (second fix pass,
   * item 4), in the queue so a forget never removes the folder under the read. A host's own commands are its list, each
   * outcome read from the log by its key.
   */
  private async commandsOf(projectId: string, after: number, limit: number, call: OpCall): Promise<CollabResult<'project.commands'>> {
    const rt = this.runtimes.get(projectId);
    const rowsOf = (r: Runtime) => (r.host ? this.hostRows(r.store, r.host.state, r.hostCommands) : this.replicaRows(r.replica?.commands ?? []));
    if (rt && !rt.closing) return this.commandsPage(rowsOf(rt), after, limit);
    return this.exclusive(call, async () => {
      const { root, registry } = this.requireRoot();
      const entry = registry.get(projectId);
      const open = this.runtimes.get(projectId);
      if (open && !open.closing) return this.commandsPage(rowsOf(open), after, limit);
      if (!entry || entry.forgetting || entry.creating) throw new Refusal('not-found', 'This engine holds no such shared project.');
      // never made anew by reading it: a project with no database has no commands
      if (!fs.existsSync(projectPaths(root, checkProjectId(projectId)).db)) return { ok: true as const, commands: [], next: null };
      const store = await ProjectStore.open(root, checkProjectId(projectId));
      try {
        if (entry.role === 'host') {
          const record = readProjectRecord(store);
          const log = ProjectLog.open(store.log, { localDeviceId: (record?.deviceId ?? '') as DeviceId });
          return this.commandsPage(this.hostRows(store, log.state, readHostCommands(store)), after, limit);
        }
        const outbox = new SqliteReplicaStore(store).load().outbox;
        return this.commandsPage(this.replicaRows(outbox), after, limit);
      } finally { store.close(); }
    });
  }

  private replicaRows(entries: readonly OutboxEntry[]): CommandRow[] {
    return entries.map((e) => ({ seq: e.seq, commandKey: cut(e.key, 240), type: e.type, durability: e.durability, code: asCode(e.reason?.code), createdAt: e.createdAt, attempts: e.attempts }));
  }

  /** A host's own commands: which keys from its list, each outcome as the log has it (the list's own where the log no longer says). */
  private hostRows(store: ProjectStore, state: Readonly<ProjectState> | null, rows: readonly HostCommandRow[]): CommandRow[] {
    const deviceId = (readProjectRecord(store)?.deviceId ?? this.held?.local.device.deviceId ?? '') as DeviceId;
    return rows.map((r) => {
      const key = commandKeyOf(deviceId, r.id);
      const truth = outcomeIn(store, state, key);
      return { seq: r.seq, commandKey: cut(key, 240), type: r.type, durability: truth?.durability ?? r.durability, code: truth ? truth.code : r.code, createdAt: r.createdAt, attempts: 1 };
    });
  }

  private commandsPage(all: CommandRow[], after: number, limit: number): Extract<CollabResult<'project.commands'>, { ok: true }> {
    const page = all.filter((c) => c.seq > after).slice(0, limit);
    const more = all.some((c) => c.seq > (page.at(-1)?.seq ?? after)) && page.length === limit;
    return { ok: true, commands: page, next: more ? page.at(-1)!.seq : null };
  }

  // ---------------------------------------------------------------- reading

  private stateOf(rt: Runtime): { state: string; code: string | null } {
    if (rt.host) return { state: rt.host.log.readOnlyReason ? 'read-only' : 'hosting', code: null };
    const r = rt.replica!;
    const s = r.status();
    return { state: asCode(r.state) ?? 'idle', code: asCode(s.lastError?.code) };
  }

  private list(): CollabResult<'project.list'> {
    this.keysDoubt.listed();
    const projects = (this.projects?.list() ?? []).filter((e) => !e.creating && !e.forgetting).slice(0, 256).map((e) => {
      const rt = this.runtimes.get(e.projectId);
      const ended = e.ended ? { state: asCode(e.ended.state) ?? 'ended', code: asCode(e.ended.code), at: e.ended.at } : null;
      return {
        projectId: e.projectId as SharedProjectId, role: e.role, active: e.active, open: !!rt && !rt.closing,
        state: rt ? this.stateOf(rt).state : ended?.state ?? 'closed', label: rt?.label ? cut(rt.label, 120) : null, ended,
      };
    });
    return { ok: true, projects };
  }

  private status(projectId: string, peopleAfter?: string): CollabResult<'project.status'> {
    const rt = this.runtime(projectId);
    const peers = (this.mux?.peersOf(projectId) ?? []).slice(0, 64);
    const err = (e: { code: string; detail: string; floor?: number } | null) => (e ? { code: asCode(e.code) ?? 'error', detail: cut(e.detail, 300), ...(e.floor !== undefined ? { floor: e.floor } : {}) } : null);
    if (rt.host) {
      const s = rt.host.status();
      return {
        ok: true, status: {
          projectId: rt.projectId, role: 'host', state: this.stateOf(rt).state, label: rt.label ? cut(rt.label, 120) : null, members: s.members.length,
          peers: peers.map((p) => ({ deviceId: p.peer, personId: s.peers.find((x) => x.peer === p.peer)?.personId ?? null, route: p.route })),
          pending: 0, drafts: 0, lastError: err(s.lastError),
          // only those the local person's permitted snapshot holds (third fix pass, item 8)
          ...peoplePage(s.members, visibleTo(rt.host.state, this.held?.local.personId ?? null), peopleAfter),
        },
      };
    }
    const s = rt.replica!.status();
    return {
      ok: true, status: {
        projectId: rt.projectId, role: 'replica', state: this.stateOf(rt).state, label: rt.label ? cut(rt.label, 120) : null, members: s.members.length,
        peers: peers.map((p) => ({ deviceId: p.peer, personId: null, route: p.route })),
        pending: s.pending.saved + s.pending.sent, drafts: s.drafts, lastError: err(s.lastError),
        // the host's view for this person is already what this person may see (third fix pass, item 8)
        ...peoplePage(s.members, null, peopleAfter),
      },
    };
  }

  private netStatus(): CollabResult<'net.status'> {
    const node = this.node, mux = this.mux;
    const diag = node?.diagnostics();
    const peerRe = /^12D3KooW[1-9A-HJ-NP-Za-km-z]{44}$/;
    return {
      ok: true,
      mode: node?.mode ?? 'off', reason: this.netReason, identity: !!this.held, peerId: node?.peerId ?? null,
      listen: (node?.listenAddresses() ?? []).slice(0, 16).map((a) => cut(a, 300)),
      relays: (diag?.relays ?? []).slice(0, 8).map((r) => ({ address: cut(r.address, 300), state: asCode(r.state) ?? 'idle', grant: this.grantStates.get(r.peer) ?? 'none' })),
      peers: (node?.peers() ?? []).filter((p) => peerRe.test(p.peer)).slice(0, 64).map((p) => ({ peer: p.peer, state: asCode(p.state) ?? 'closed', route: p.route === 'none' ? null : p.route, projects: mux?.projectsOf(p.peer) ?? 0 })),
      nearby: diag?.discovery.enabled ?? false,
      counters: { strikes: mux?.counters.strikes ?? 0, dropped: mux?.counters.dropped ?? 0, bans: mux?.counters.bans ?? 0, eventsDropped: this.events.dropped },
      configured: { lan: !!this.settings.lan, relayOnly: this.settings.relayOnly, relays: this.settings.relays.length, rendezvous: !!this.settings.rendezvous, grant: !!this.settings.grant },
      reach: this.reach.view(),
    };
  }

  private async nearby(enabled: boolean): Promise<CollabResult<'net.nearby'>> {
    const node = this.node;
    if (!node) throw new Refusal('no-identity', 'The peer node is not running.');
    // only a host listens on the local network; the dial mode's loopback listener is nothing to announce (NET_ROLE)
    if (enabled && (node.mode !== 'lan' || this.netNeed() !== 'listen')) throw new Refusal('wrong-mode', 'Nearby discovery runs only while this device listens on the local network.');
    try { await node.setNearby(enabled); }
    catch (error) { throw new Refusal((error as { code?: string }).code === 'wrong-mode' ? 'wrong-mode' : 'network', `Nearby discovery could not change (${describeError(error)}).`); }
    return { ok: true, enabled: node.diagnostics().discovery.enabled };
  }

  // ---------------------------------------------------------------- time and events

  private tick(): void {
    if (this.stopping) return;
    for (const rt of [...this.runtimes.values()]) {
      if (rt.closing) continue;
      try { rt.host?.tick(); rt.replica?.tick(); } catch { /* the session notes its own faults */ }
      // package 7A: the standby feed or copy, a move's steps and a recovered host's notice; it may switch the runtime's role
      try { rt.hosting?.tick(); } catch (error) { this.say(`Hosting failed on a tick: ${describeError(error)}`); }
      if (rt.closing) continue;
      try { this.observe(rt); } catch { /* reading only */ }
    }
  }

  /** Works out what changed in a project since it was last looked at, and queues an event for each change. */
  private observe(rt: Runtime): void {
    if (rt.closing) return;
    const { state, code } = this.stateOf(rt);
    if (rt.replica) rt.joined = rt.replica.copy !== null || rt.replica.state === 'connected' || rt.joined;
    if (state !== rt.lastState || code !== rt.lastCode) {
      const moved = state !== rt.lastState;
      rt.lastState = state;
      rt.lastCode = code;
      this.events.push(`sync:${rt.projectId}`, { event: 'sync-state', projectId: rt.projectId, role: rt.role, state, joined: rt.joined, code });
      // an attempt that ended (or started again) changes whether the node listens; a no-op when the mode stays the same
      if (moved && rt.replica && !rt.waking) this.background(this.applyMode(), 'mode-failed');
    }
    if (rt.replica) {
      const seen = new Set<string>();
      for (const e of rt.replica.commands) {
        seen.add(e.key);
        if (rt.commands.get(e.key) === e.durability) continue;
        rt.commands.set(e.key, e.durability);
        this.events.push(`cmd:${rt.projectId}:${e.key}`, { event: 'command-state', projectId: rt.projectId, commandKey: cut(e.key, 240), durability: e.durability, code: asCode(e.reason?.code) }, FINAL_DURABILITY.has(e.durability));
      }
      for (const key of [...rt.commands.keys()]) if (!seen.has(key)) rt.commands.delete(key);
      // an attempt or access that can only end is closed now, never left holding the node (review item 2); so is any
      // final state of an attempt the host never accepted (second fix pass, item 1). The end is recorded durably first,
      // then the runtime stops counting, so a restart reads the same answer whatever happens in between
      const role = NET_ROLE[rt.replica.state];
      if (role === 'end' || (role === 'end-unless-joined' && !this.accepted(rt))) {
        this.recordEnded(rt, state, code);
        rt.closing = true;
        this.background(this.exclusive(null, () => this.endRuntime(rt, state, code)), 'end-failed', rt.projectId);
        return;
      }
    }
    if (rt.host) this.observeInvitations(rt);
  }

  private observeInvitations(rt: Runtime): void {
    const now = this.now(), invitations = rt.host!.state.invitations;
    for (const inv of Object.values(invitations)) {
      if (rt.announced.has(inv.id)) continue;
      if (inv.status === 'redeemed') this.endInvitation(rt, inv.id, 'used');
      else if (inv.status === 'cancelled') this.endInvitation(rt, inv.id, 'cancelled');
      else if (inv.expiresAt < now) this.endInvitation(rt, inv.id, 'expired');
    }
    // records held for invitations still open: published again when the host's addresses changed or the service's time runs short
    const addrs = this.inviteAddresses(), key = addrs.join(' ');
    for (const hold of rt.invitations.values()) {
      if (!hold.handle || hold.republishing || !own(invitations, hold.invitationId) || now < hold.retryAt) continue;
      const stale = hold.addrsKey !== key && addrs.length > 0;
      const short = hold.publishedUntil < hold.expiresAt && hold.publishedUntil - now < 60_000;
      if (!stale && !short) continue;
      // in the queue (second fix pass, item 8), so it never lands after a close or cancel already deleted the record
      hold.republishing = true;
      this.background(this.exclusive(null, async () => {
        try {
          if (rt.closing || this.runtimes.get(rt.projectId) !== rt || rt.invitations.get(hold.invitationId) !== hold || !hold.handle) return;
          await this.publish(rt, hold, this.inviteAddresses());
        } finally { hold.republishing = false; }
      }), 'rendezvous', rt.projectId);
    }
  }

  private onPeer(projectId: string, peer: string, connected: boolean, route: 'direct' | 'relay' | null): void {
    const rt = this.runtimes.get(projectId);
    if (!rt) return;
    let personId: PersonId | null = null;
    if (rt.host) { try { personId = rt.host.status().peers.find((p) => p.peer === peer)?.personId ?? null; } catch { personId = null; } }
    this.events.push(`peer:${projectId}:${peer}`, { event: 'peer-state', projectId: rt.projectId, deviceId: peer, personId, connection: connected ? 'connected' : 'disconnected', route: connected ? route : null });
    // package Z2: once connected, each side says where it is reached (a member only when it listens for its host)
    if (connected && this.mux && (rt.host || this.settings.members)) {
      const mine = this.reach.addresses();
      if (mine.length) this.background(this.mux.tellWhere(rt.projectId, peer, mine).then(() => undefined), 'where-failed', rt.projectId);
    }
    // a replica whose host went holds nothing until it dials again (NET_ROLE): the node may go off
    if (!connected && rt.replica && !this.stopping) this.background(this.applyMode(), 'mode-failed');
  }

  /** The replica verified the person's own signature on the floor before asking; the page shows it and the person decides. */
  private onFloor(rt: Runtime, request: FloorRequest): void {
    this.events.now({ event: 'floor-too-low', projectId: rt.projectId, personId: request.personId, deviceId: request.deviceId, floor: request.floor, statement: request.statement });
  }

  // ---------------------------------------------------------------- package 3B: what the room's engine service reads
  /**
   * The open projects as the room's engine service reads them (server/collab/room/port.ts), and submit through this
   * binding's own keyed path, so a room op's request key is one command exactly as project.submit's is. Reading only.
   */
  private roomPort(): RoomBindingPort {
    return {
      projects: () => {
        const held = this.held;
        if (!held || this.stopping) return [];
        return [...this.runtimes.values()].filter((rt) => !rt.closing && (rt.host || rt.replica)).map((rt) => ({
          projectId: rt.projectId, role: rt.role, personId: held.local.personId, deviceId: held.local.device.deviceId as DeviceId, store: rt.store, host: rt.host, replica: rt.replica,
        }));
      },
      submit: async (b, call) => {
        try {
          return await this.keyed('project.submit', b.requestKey, b, async (begin) => this.submit(b, call, begin), () => this.submitFound(b));
        } catch (error) { return this.refusalOf(error) as CollabResult<'project.submit'>; }
      },
    };
  }

  // ---------------------------------------------------------------- package 7B: what the lifecycle's engine service reads
  /**
   * The open projects, and leave, forget, status and submit through this binding's own paths (the same work, queue and
   * refusals as the ops of those names), for the lifecycle's engine service (server/collab/lifecycle/port.ts).
   */
  private lifecyclePort(): LifecycleBindingPort {
    const guarded = async <T>(fn: () => Promise<T>): Promise<T> => { try { return await fn(); } catch (error) { return this.refusalOf(error) as T; } };
    return {
      root: this.root,
      local: () => (this.held ? { personId: this.held.local.personId, deviceId: this.held.local.device.deviceId as DeviceId } : null),
      projects: () => (this.held && !this.stopping ? [...this.runtimes.values()].filter((rt) => !rt.closing && (rt.host || rt.replica)).map((rt) => ({ projectId: rt.projectId, role: rt.role, store: rt.store, host: rt.host, replica: rt.replica })) : []),
      submit: (b, call) => guarded(() => this.keyed('project.submit', b.requestKey, b, async (begin) => this.submit(b, call, begin), () => this.submitFound(b))),
      leave: (projectId, call) => guarded(() => this.exclusive(call, async () => { const r = await this.leaveOrClose(projectId, true); return { ok: true as const, left: r.done, ...othersField(r.others) }; })),
      forget: (b, call) => guarded(() => this.exclusive(call, () => this.forgetProject(b.projectId, b.confirm, b.strand ?? []))),
      status: (projectId) => guarded(async () => this.status(projectId, undefined)),
      // package 7C: "stop hosting" by moving it to another device is Move hosting itself
      moveHosting: (projectId, to, call) => this.exclusive(call, async () => this.hostingOf(projectId).moveTo(to as DeviceId)),
    };
  }
}

/** The engine binding as an engine service (package 1B's pattern): one per engine process. */
export const bindingService = (o: BindingServiceOptions = {}): EngineService & { readonly engine: unknown } => {
  const engine = new BindingEngine(o);
  return {
    name: 'binding',
    engine,
    register: (registrar) => engine.register(registrar),
    start: () => engine.start(),
    stop: (_reason, signal) => engine.stop(signal),
  };
};
