import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { loadedIdentity } from '../system/build-records.js';
import { SecretStore } from '../lib/secret-store.js';
import type { SecretProtector } from '../lib/dpapi.js';
import type { Project } from '../../shared/types.js';
import { CollabEngineSupervisor, collabBuildOf, type CollabSupervisorOptions } from './supervisor.js';
import { IdentityError, IdentityService, type IdentityServiceOptions } from './identity/service.js';
import { provideIdentity, reportFloorTooLow, type EngineRequester } from './binding/service-side.js';
import { checkInvitationUsable } from './session/invitation.js';
import { ensureMarker } from './store/paths.js';
import { CollabRouteError } from './projects/errors.js';
import { automaticListen, automaticPort, checkChosenAddresses, checkConnection, classifyAddress, configureBody, interfaceAddresses, ipOf, isAutomatic, listenAddress, rendezvousProblem, type NetworkNeed, type RendezvousRules } from './projects/network.js';
import { decodeInvitation, invitationCodeAsync, readInvitationText } from './projects/invitation-read.js';
import { compactCode, compactLink, packInvitation, packReconnect, readJoinInput } from './projects/compact.js';
import { encodeInvitationText } from './session/invitation.js';
import { notices, type CollabNotice } from './projects/notices.js';
import { ConnectionStore, GRANT_ENTROPY, GRANT_FILE, NO_CONNECTION, SideTable, isOsError, osRefusal, type SharedProjectRecord } from './projects/store.js';
import { ChangeFeed, CollabView, durabilityLabel, endedReason, isFinalState, netReasonLabel, stateLabel, type CollabChange, type PersonItem, type ProjectEntry } from './projects/view.js';
import { cleanLabel, displayLabel, type IdentityStatus } from '../../shared/collab/identity-api.js';
import {
  COLLAB_CONTENT_NOTE, type CollabApiCode, type CollabCommandsAnswer, type CollabConnectionInput, type CollabConnectionView, type CollabFloorView,
  type CollabAttachAnswer, type CollabForgetAnswer, type CollabIdentityGate, type CollabInDoubtView, type CollabInterfaceAddress, type CollabInvitationAnswer, type CollabInvitationView, type CollabInviteInput,
  type CollabJoinAnswer, type CollabJoinInput, type CollabJoinPreview, type CollabJoinPreviewInput, type CollabLeaveAnswer, type CollabNearbyState, type CollabOpenAnswer, type CollabPersonView, type CollabProjectDetail, type CollabProjectsAnswer,
  type CollabProjectSummary, type CollabShareAnswer, type CollabShareInput, type CollabSharePreview, type CollabSharePreviewInput,
  type CollabReachSummary, type CollabReconnectAnswer, type CollabReconnectInput, type CollabReconnectLink,
} from '../../shared/collab/api.js';
import type { CollabReachView } from '../../shared/collab/ipc.js';
import {
  COLLAB_IPC_PROTOCOL, COLLAB_OP_DEADLINE_MS, CollabIpcError,
  type CollabBindingCode, type CollabBindingCode2, type CollabBindingCode3, type CollabBindingCode4, type CollabBody, type CollabEngineState, type CollabEngineStatus, type CollabEvent, type CollabOp, type CollabResult,
} from '../../shared/collab/ipc.js';
import { INVITATION_FORMAT, type InvitationPayload } from '../../shared/collab/sync.js';
import { COLLAB_PROTOCOL } from '../../shared/collab/protocol.js';
import { COLLAB_SCHEMA_VERSION } from './engine/data-schema.js';
import { STORE_SCHEMA_VERSION } from './store/database.js';
import { buildDiagnosticsExport, type DiagnosticsExport } from './projects/diagnostics-export.js';

/**
 * The collaboration module's service (docs/collab/ARCHITECTURE.md, decisions 1, 12, 16 and 17). Made through the module
 * registry, so while the module is off there is none. It holds the engine's supervisor (package 1B), the identity service
 * (package 1D, the only place a private key is handled) and, since package 2E, the service side of sharing and joining:
 *
 * - It listens to the engine's events (supervisor.on) and keeps a small view of each project (projects/view.ts). Events
 *   are hints: each marks its project to be read again with `project.status`, and after an engine restart everything is
 *   read again (`project.list`, `project.status`, `project.commands`). The page hears ids only, through one live message.
 * - It hands the engine this device's identity when the engine asks and the identity is set up and not locked
 *   (binding/service-side.ts provideIdentity), drops it when the identity is locked or replaced, and surfaces a host's
 *   `floor-too-low` with the verified number for the person to confirm (the identity route raise-floor does the rest).
 * - It keeps the side table (projects/store.ts): which local project each shared one is attached to. Local projects are
 *   made only through createProject (the ports below); workspace.json and the project record keep their schema.
 * - It keeps the connection settings and the relay grant (SecretStore, never returned or logged), and tells the engine
 *   the settings only while a project needs the network (needsNetwork): saved settings alone open nothing.
 *
 * The service never asks the engine to listen by itself: the engine listens only while a project it holds needs it, and
 * this service sends listen addresses only while a hosted project has an invitation open or a member, or a joined project
 * is held. With the module on and nothing set up, starting it writes nothing, makes no secret-store entry and hands the
 * engine no identity (A01).
 */

export interface CollabServiceOptions {
  dataDir: string;
  /** Tests only: what the supervisor is started with (a stand-in engine, stand-in jobs, short times). */
  supervisor?: Partial<Omit<CollabSupervisorOptions, 'dataDir'>>;
  /** Tests only: what the identity service is made with (a stand-in for DPAPI, a clock, a cheap backup cost, a logger). */
  identity?: Partial<Omit<IdentityServiceOptions, 'dataDir'>>;
  /** Tests only: the stand-in for DPAPI the relay grant is kept with (the identity's when left out). */
  protector?: SecretProtector;
  /** Tests only: shorter deadlines for engine ops than COLLAB_OP_DEADLINE_MS. */
  deadlines?: Partial<Record<CollabOp, number>>;
  /** Tests only: this PC's addresses, the clock, the live window. */
  interfaces?: () => CollabInterfaceAddress[];
  now?: () => number;
  changeWindowMs?: number;
  /** Tests only: how often the network configuration is checked against what it should be (2 s by default). */
  reconcileMs?: number;
  /** Tests only: the routes that read an invitation (join preview, join, invite) take at most this many in a window. */
  rate?: { max: number; windowMs: number };
  /**
   * Package Z2, tests with the stand-in engine only: whether the engine is told to ask the router to forward a port. Left
   * out, it follows the person's setting, except inside a test run, where it is never told to (a real engine in a test
   * would otherwise ask this PC's real router).
   */
  routerMapping?: boolean;
}

/** Package Z2: whether the engine may be told to ask the router at all (never inside a test run, never when switched off by the environment). */
const routerAllowed = (): boolean => !process.env.VITEST && process.env.AGENTIC_OS_COLLAB_ROUTER !== 'off';

/** What the service needs of the rest of the app, read at the moment it is used (the module's start passes them). */
export interface CollabPorts {
  /** The local projects (data/workspace.json), never changed here. */
  projects(): readonly Project[];
  /** Makes a local project for a join: server/projects/create.ts createProject, the one way a project is made. */
  createProject(input: { name: string; rootPath: string }): Project;
  /** Why a folder may not be a project's (server/projects/roots.ts), allowing one that is not there yet. */
  rootProblem(folder: string): string | undefined;
  /** The notification center's Shared projects notices; nothing while the notifications module is off. */
  notify(due: CollabNotice[]): void;
  /** The ports Lattice Aspect itself listens on (the running configuration): never a relay service, never an invitation's host. */
  ownPorts?(): number[];
  /** Whether the development switch allows a relay service on this PC. */
  devLoopback?(): boolean;
}

/** The identity service, telling this service when its keys are locked or the identity is replaced (so the engine drops it). */
class WatchedIdentity extends IdentityService {
  hooks: { locked?: () => void; replaced?: () => void } = {};
  override lock(): Promise<void> { return super.lock().then(() => { this.hooks.locked?.(); }); }
  override fresh(...a: Parameters<IdentityService['fresh']>): ReturnType<IdentityService['fresh']> { return super.fresh(...a).then((out) => { this.hooks.replaced?.(); return out; }); }
  override prepareDevice(...a: Parameters<IdentityService['prepareDevice']>): ReturnType<IdentityService['prepareDevice']> { return super.prepareDevice(...a).then((out) => { this.hooks.replaced?.(); return out; }); }
  override restore(...a: Parameters<IdentityService['restore']>): ReturnType<IdentityService['restore']> { return super.restore(...a).then((out) => { this.hooks.replaced?.(); return out; }); }
  override recoverDevice(...a: Parameters<IdentityService['recoverDevice']>): ReturnType<IdentityService['recoverDevice']> { return super.recoverDevice(...a).then((out) => { this.hooks.replaced?.(); return out; }); }
  override importDelegation(...a: Parameters<IdentityService['importDelegation']>): ReturnType<IdentityService['importDelegation']> { return super.importDelegation(...a).then((out) => { this.hooks.replaced?.(); return out; }); }
}

type Ok<O extends CollabOp> = Extract<CollabResult<O>, { ok: true }>;

const KEYS_KEPT = 256, KEY_MS = 10 * 60_000, STOP_CLOSE_MS = 3000, STATUS_WINDOW_MS = 100;
const LOCKED_TEXT = 'Your Shared projects identity is locked. Unlock it to share, join or reconnect.';
const NOT_RUNNING_TEXT = 'The Shared projects engine is not running. Lattice Aspect starts it with the module; if it stopped, its status says why.';
const KEY_REUSED_TEXT = 'That request key was already used for a different request, so nothing was done. Send a new request with a new key.';
const NEARBY_WAITING_TEXT = 'Nearby discovery runs only while a shared project you host listens on the local network.';
const FORGET_DEFERRED_TEXT = 'This PC\'s copy is closed and will not be opened again, but its folder is still in use, so it could not be removed yet. Lattice Aspect finishes removing it when the Shared projects engine next starts.';
const ALREADY_SHOWN_TEXT = 'This invitation was already shown once, and its text and code are never shown again. If they were lost, cancel it and make a new one.';
const RATE_TEXT = 'Too many invitations were read here in a short time. Wait a few seconds and try again.';
const ONCE_TEXT = 'This is the only time the invitation\'s text and code are shown. Send the text to the person you invite, and read the code to them over another channel.';
/**
 * A hosted project others still hold (the binding's third fix pass counts them): this PC is their only host, so its copy
 * is not forgotten. Says truthfully that the two ways out do not exist yet.
 */
export const hasMembersText = (n: number | undefined): string => `${n === 1 ? 'One other person is still a member' : n ? `${n} other people are still members` : 'Other people are still members'} of this project, and this PC is its only host, so its copy cannot be forgotten. Move hosting to another member's device first (the project's Hosting tab), or, if the project is no longer needed, delete it for everyone (Administration; an export can be taken first).`;
/** A hosted project left (or closed) while others hold it through this PC: they wait until it is opened again here. */
export const othersWaitText = (n: number): string => `${n === 1 ? 'One other member holds' : `${n} other members hold`} this project through this PC and cannot sync until you open it again here.`;

/**
 * A binding refusal (shared/collab/ipc.ts COLLAB_BINDING_CODES, _2 and _3) as the route answers it. Every code the engine's
 * schemas can answer has its own row (projects/__tests__/followon.test.ts reads the schemas to check), so a new code fails
 * that test instead of falling through to ENGINE_FAILED.
 */
/** Package Z3: the least time an invite code's refusal takes, whatever the reason. */
const CODE_REFUSAL_MS = 1_500;

export const COLLAB_REFUSAL: Record<CollabBindingCode | CollabBindingCode2 | CollabBindingCode3 | CollabBindingCode4, [CollabApiCode | 'BAD_REQUEST', CollabRouteError['status']]> = {
  // the third fix pass's: a repeated invite whose text was already given out (only the invitation's id comes back)
  'already-shown': ['ALREADY_SHOWN', 409],
  // package Z3: an invite code that leads to no open invitation (wrong, used, cancelled, expired, never made: one answer)
  'invitation-unknown': ['INVITATION_UNKNOWN', 400],
  // the second fix pass's codes: a key sent again with another body; a keyed request begun and never recorded finished
  // (settled by reading what exists, never run again); a forget that strands this person's other devices
  'key-reused': ['KEY_REUSED', 409], 'in-doubt': ['IN_DOUBT', 409], 'devices-stranded': ['DEVICES_STRANDED', 409],
  'no-identity': ['IDENTITY_NEEDED', 409], 'identity-mismatch': ['IDENTITY_MISMATCH', 409], 'not-found': ['NOT_FOUND', 404], exists: ['ALREADY_JOINED', 409],
  'wrong-role': ['NOT_HOST', 409], 'not-open': ['NOT_OPEN', 409], 'too-many': ['LIMIT', 409], 'no-route': ['NO_ROUTE', 409], 'wrong-mode': ['NO_ROUTE', 409],
  'invitation-malformed': ['INVITATION_MALFORMED', 400], 'invitation-unsupported': ['INVITATION_UNSUPPORTED', 400], 'invitation-code-mismatch': ['INVITATION_CHANGED', 400],
  'invitation-expired': ['INVITATION_EXPIRED', 400], 'not-joined': ['NOT_JOINED', 409], 'access-removed': ['ACCESS_REMOVED', 409], 'invalid-command': ['BAD_REQUEST', 400],
  limit: ['LIMIT', 429], 'read-only': ['READ_ONLY', 403], network: ['NETWORK', 502], rendezvous: ['RELAY_NOT_SET_UP', 409], relay: ['NETWORK', 502],
  failed: ['ENGINE_FAILED', 502], 'has-members': ['HAS_MEMBERS', 409], 'confirm-required': ['CONFIRM_REQUIRED', 409],
};

const IDENTITY_CODE: Record<string, [CollabApiCode, CollabRouteError['status']]> = {
  NOT_SET_UP: ['IDENTITY_NEEDED', 409], KEYS_UNREADABLE: ['IDENTITY_UNREADABLE', 409], BUSY: ['BUSY', 503],
};

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export class CollabService {
  readonly supervisor: CollabEngineSupervisor;
  /** Reads nothing and writes nothing until the owner sets up an identity or asks for its state. */
  readonly identity: IdentityService;
  readonly view: CollabView;
  readonly feed: ChangeFeed;
  readonly table: SideTable;
  readonly connection: ConnectionStore;
  private readonly o: CollabServiceOptions;
  private readonly now: () => number;
  private ports?: CollabPorts;
  private grantStore?: SecretStore;
  private engineState: CollabEngineState = 'off';
  private engineReason: string | null = null;
  /** How many times the engine became ready since this service started (the diagnostics export's restarts). */
  private engineStarts = 0;
  private locked = false;
  private stopping?: Promise<void>;
  private identityWanted = false;
  private identityProblem: CollabApiCode | null = null;
  private providing?: Promise<void>;
  private chain: Promise<unknown> = Promise.resolve();
  private configuredKey: string | null = null;
  private configuredStamp: string | null = null;
  /** Package Z2: the engine's last word on how this PC is reached from other networks (its `reach-state` events). */
  private reachLast: CollabReachView | null = null;
  /** Package Z2: how many times the automatic port was found taken (each moves it). */
  private portBump = 0;
  private nearbyApplied: boolean | null = null;
  private readonly dirty = new Set<string>();
  private dirtyTimer: ReturnType<typeof setTimeout> | null = null;
  /** Request keys: in flight (`pending`), or done with what is kept of the answer (for an invitation, only its id). */
  private readonly keyed = new Map<string, { at: number; body: string; pending?: Promise<unknown>; done: boolean; kept?: unknown }>();
  /** The addresses chosen for an invitation being made, by project: listened on until it is made or refused. */
  private readonly pendingListen = new Map<string, string[]>();
  private reconcileTimer: ReturnType<typeof setInterval> | null = null;
  private reconcileQueued = false;
  /** When each invitation-reading route was last asked, for its small rate limit. */
  private readonly rates = new Map<string, number[]>();
  /** One change at a time per local project (or folder): two shares or attaches never claim the same one. */
  private readonly localLocks = new Map<string, Promise<unknown>>();
  /** Nearby discovery as it last went: the connection route says it (waiting while no hosted project listens, refused). */
  private nearbyStatus: { state: CollabNearbyState; note: string | null } = { state: 'off', note: null };
  /** Projects an invitation is being made for, and joins, opens and retries in progress: the network is wanted for them. */
  private readonly inviting = new Set<string>();
  private intent = 0;
  /** The floor values each project's "needs you" notification has been said for (onFloor). */
  private readonly floorsNoticed = new Map<string, number[]>();

  constructor(o: CollabServiceOptions) {
    this.o = o;
    this.now = o.now ?? Date.now;
    const outer = o.supervisor?.onState;
    // the build is read when the engine first starts, from the identity the service fixed at its own start
    this.supervisor = new CollabEngineSupervisor({
      dataDir: o.dataDir, build: () => collabBuildOf(loadedIdentity()), ...o.supervisor,
      onState: (s) => { try { outer?.(s); } catch { /* the test's own */ } this.onEngineState(s); },
    });
    const identity = new WatchedIdentity({ dataDir: o.dataDir, ...o.identity });
    identity.hooks = { locked: () => this.onIdentityLocked(), replaced: () => this.onIdentityReplaced() };
    this.identity = identity;
    this.view = new CollabView(this.now);
    this.feed = new ChangeFeed(o.changeWindowMs ?? 100);
    this.table = new SideTable(o.dataDir, this.now);
    this.connection = new ConnectionStore(o.dataDir, this.now);
    this.listen();
  }

  /** Package 5B: what stops with this service (the shared runs' adapter and scheduler side, agents/attach.ts). */
  private readonly stopHooks = new Set<() => void>();
  onStop(fn: () => void): () => void { this.stopHooks.add(fn); return () => { this.stopHooks.delete(fn); }; }

  /** What the service reads of the rest of the app; the first one given is kept (the module's start, or a route's first call). */
  attach(ports: CollabPorts): void {
    this.ports ??= ports;
  }

  /** The module's start: the engine runs only in the real service. */
  start(opts: { real: boolean }): void {
    if (!opts.real) return;
    this.supervisor.start();
    // the network configuration is checked against what it should be on a short timer as well as after every engine
    // event and every route that changed what is needed, so no path can leave the engine listening when nothing needs it
    this.reconcileTimer ??= setInterval(() => this.reconcile(), this.o.reconcileMs ?? 2000);
    this.reconcileTimer.unref?.();
  }

  /**
   * Sends the network configuration when what it should be (worked out from this service's own state: configure,
   * networkNeed) differs from the last one sent. Coalesced: many asks while one waits make one more check.
   */
  private reconcile(): void {
    if (this.reconcileQueued || this.stopping || this.engineState !== 'ready') return;
    this.reconcileQueued = true;
    void this.serial(async () => { this.reconcileQueued = false; await this.configure(); }).catch((error) => this.noteError(error));
  }

  status(): CollabEngineStatus {
    return this.supervisor.status();
  }

  /** The page's live stream follows this (ids and kinds only, coalesced); returns the call that stops following. */
  onChange(listener: (change: CollabChange) => void): () => void {
    return this.feed.on(listener);
  }

  // ---------------------------------------------------------------- the engine: events, identity, configuration

  private listen(): void {
    const s = this.supervisor;
    // every handler is guarded: an event this build does not expect (a new code, a peer the network layer shut out as
    // misbehaving, the engine's own fault report) is shown or ignored, never allowed to throw into the supervisor
    const on = <K extends CollabEvent['event']>(kind: K, fn: (e: Extract<CollabEvent, { event: K }>) => void) => {
      s.on(kind, (e) => { try { fn(e); } catch (error) { this.noteError(error); } this.reconcile(); });
    };
    on('identity-needed', (e) => this.onIdentityNeeded(e));
    on('net-state', (e) => {
      this.view.applyEvent(e); this.feed.change('connection'); void this.applyNearby(e.mode, e.reason);
      // package Z2: the automatic port is taken by another program: the next one is tried (a few times at most)
      if (e.reason === 'listen-failed' && isAutomatic(this.connection.read()) && this.portBump < 8) { this.portBump++; this.reconcile(); }
    });
    on('reach-state', (e) => { this.reachLast = e.reach; this.feed.change('connection'); });
    on('relay-state', () => this.feed.change('connection'));
    on('sync-state', (e) => this.onSync(e));
    on('peer-state', (e) => this.onPeer(e));
    on('command-state', (e) => { this.view.applyEvent(e); this.feed.change('project', e.projectId); });
    on('invitation-state', (e) => this.onInvitation(e));
    on('floor-too-low', (e) => { void this.onFloor(e); });
    on('collab-error', (e) => this.onEngineError(e));
  }

  /**
   * The engine's coded errors: each becomes the project's or the engine's last error with a plain sentence (view.ts
   * ENGINE_ERROR_TEXT). Two also change what the service does: a forget the engine could not finish at its start keeps
   * the project out of the list with its record marked, and events dropped under load mean everything is read again.
   */
  private onEngineError(e: Extract<CollabEvent, { event: 'collab-error' }>): void {
    const p = this.view.applyEvent(e);
    if (e.code === 'forget-unfinished' && e.projectId) {
      this.table.update(e.projectId, (r) => ({ ...r, forgetting: true }));
      this.view.projects.delete(e.projectId);
    }
    if (e.code === 'events-dropped' && this.engineState === 'ready') void this.serial(() => this.refresh());
    this.feed.change(p && this.view.projects.has(p) ? 'project' : 'projects', p && this.view.projects.has(p) ? p : null);
  }

  /** One thing at a time against the engine's configuration and the view's re-reads, so they never interleave. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  private onEngineState(s: CollabEngineStatus): void {
    const was = this.engineState;
    this.engineState = s.state;
    this.engineReason = s.reason ?? null;
    if (s.state === 'ready' && was !== 'ready') this.engineStarts += 1;
    if (s.state === 'ready' && was !== 'ready') {
      // a new engine knows nothing this service told the one before: configure it, read everything again, then hand it
      // the identity if it asked while it was starting
      this.configuredKey = null;
      this.nearbyApplied = null;
      void this.serial(async () => {
        await this.configure().catch((error) => this.noteError(error));
        await this.refresh();
        // the engine asks for the identity once, as it starts; that one ask can come before this service listens for it.
        // A project the engine holds but has not opened is waiting for exactly that, so the identity is handed over for
        // it too: without this a host stopped serving after every restart until the person did something that asked
        // the engine (seen in the installed app, 2026-11-23: the laptop could not reconnect)
        if (this.identityWanted || this.heldUnopened()) { if (await this.handOver()) await this.refresh(); }
      });
    } else if (s.state !== 'ready' && was === 'ready') {
      this.view.engineGone();
      this.nearbyStatus = { state: 'off', note: null };
    }
    this.feed?.change('engine');
  }

  /** Whether the engine holds a project it has not opened: it opens what it holds once it has the identity. */
  private heldUnopened(): boolean {
    if (this.locked) return false;
    for (const e of this.view.projects.values()) if (e.active && !e.ended && !e.open) return true;
    return false;
  }

  private onIdentityNeeded(e: Extract<CollabEvent, { event: 'identity-needed' }>): void {
    if (this.stopping) return;
    if (e.reason === 'reopen' && e.projects === 0) return;
    if (this.locked) { this.identityProblem = 'IDENTITY_LOCKED'; this.feed.change('identity'); return; }
    this.identityWanted = true;
    // while the engine is still starting, onEngineState hands it over once it answers
    if (this.engineState === 'ready') void this.serial(() => this.handOver());
  }

  /** Hands the engine the identity when it is set up and not locked; says why not otherwise. Never throws. */
  private async handOver(): Promise<boolean> {
    if (this.locked || this.stopping) return false;
    let pub;
    try { pub = this.identity.publicIdentity(); } catch { this.identityProblem = 'BUSY'; this.feed.change('identity'); return false; }
    if (!pub?.delegation) { this.identityProblem = pub ? 'IDENTITY_PENDING' : 'IDENTITY_NEEDED'; this.feed.change('identity'); return false; }
    try {
      await this.provide();
      this.identityWanted = false;
      return true;
    } catch (error) {
      this.identityProblem = error instanceof CollabRouteError && (error.code as string) !== 'FORBIDDEN' ? error.code as CollabApiCode : 'ENGINE_FAILED';
      this.feed.change('identity');
      return false;
    }
  }

  /** identity.provide with engineIdentity(), once at a time; the key goes over the engine's IPC channel and nowhere else. */
  private provide(): Promise<void> {
    this.providing ??= (async () => {
      try {
        const r = await provideIdentity(this.identity, this.engine(), 0);
        if (!r.ok) throw this.refusal(r.code, r.message);
        this.identityProblem = null;
        this.feed.change('identity');
      } catch (error) {
        throw this.mapError(error);
      } finally {
        this.providing = undefined;
      }
    })();
    return this.providing;
  }

  private engine(): EngineRequester {
    return { request: (op, body, ms) => this.supervisor.request(op, body, this.deadline(op) ?? ms) };
  }

  private deadline(op: CollabOp): number | undefined {
    return this.o.deadlines?.[op] ?? (COLLAB_OP_DEADLINE_MS as Partial<Record<CollabOp, number>>)[op];
  }

  private onIdentityLocked(): void {
    if (this.stopping) return;
    this.locked = true;
    this.identityWanted = false;
    if (this.engineState === 'ready') void this.serial(() => this.supervisor.request('identity.forget', { reason: 'The identity was locked.' }, this.deadline('identity.forget')).catch(() => undefined));
    this.feed.change('identity');
    this.feed.change('projects');
  }

  private onIdentityReplaced(): void {
    if (this.stopping) return;
    this.identityProblem = null;
    // the engine may hold the identity that was replaced: it drops it, and asks again for the new one when it needs one
    if (this.engineState === 'ready') void this.serial(() => this.supervisor.request('identity.forget', { reason: 'The identity on this PC changed.' }, this.deadline('identity.forget')).catch(() => undefined));
    this.feed.change('identity');
  }

  /**
   * Whether a project needs the engine to be reachable now: a hosted one with an invitation open or someone else in it, a
   * joined one that is held, or an invitation, join, open or retry in progress. A hosted project nobody else is in needs
   * nothing, so sharing alone opens nothing.
   */
  private networkNeed(): NetworkNeed {
    const need: NetworkNeed = { reached: this.inviting.size > 0, dial: this.intent > 0 };
    const now = this.now();
    // the listen addresses invitations carry (their own port): an open one's guest and a used one's member reach this
    // PC there; they belong to the invitation, never to the saved settings (the first review, item E)
    const listen: string[] = [];
    for (const r of this.table.list()) {
      if (r.forgetting) continue;
      const e = this.view.projects.get(r.sharedProjectId);
      // a record the engine has not listed yet (it is starting) counts as held; the engine opens only what it holds
      if (e && (!e.active || e.ended)) continue;
      if (r.role === 'replica') { if (!e || !isFinalState(e.state)) need.dial = true; continue; }
      if (r.othersJoined || (e && e.members > 1) || r.invitations.some((i) => i.state === 'open' && i.expiresAt > now)) need.reached = true;
      for (const i of r.invitations) if ((i.state === 'open' && i.expiresAt > now) || i.state === 'used') listen.push(...(i.listen ?? []));
    }
    // an invitation being made listens on its chosen addresses; an address an invitation already names keeps its port
    // in automatic mode that is the automatic port (the same on every start), never port 0: a random port a member learned
    // from the invitation would be gone after a restart
    const saved = this.connection.read();
    const port = isAutomatic(saved) ? this.automaticPortNow() : saved?.lan.port ?? 0;
    for (const ips of this.pendingListen.values()) for (const ip of ips) if (!listen.some((a) => ipOf(a) === ip.toLowerCase())) listen.push(listenAddress(ip, port));
    need.listen = [...new Set(listen)];
    for (const e of this.view.projects.values()) {
      if (this.table.get(e.projectId) || !e.active || e.ended) continue;
      if (e.role === 'replica' && !isFinalState(e.state)) need.dial = true;
      if (e.role === 'host' && e.members > 1) need.reached = true;
    }
    return need;
  }

  /** Package Z2: the port the app listens on by itself now (its device's own, moved past ports that would not open). */
  private automaticPortNow(): number {
    return automaticPort(this.thisDevice(), this.portBump);
  }

  private needsNetwork(): boolean {
    const need = this.networkNeed();
    return need.reached || need.dial;
  }

  /**
   * Tells the engine how it may be reached: the saved settings while a project needs the network, nothing otherwise
   * (projects/network.ts configureBody). Nothing is sent before settings were ever saved (the engine's own defaults are
   * the same), and the same configuration is not sent twice to one engine. The grant is read only when it is sent.
   */
  private async configure(): Promise<void> {
    if (this.engineState !== 'ready' || this.stopping) return;
    const saved = this.connection.read();
    // a service address saved before the rules that refuse this PC's own ports (or loopback outside development) is not
    // sent: the grant would go to it
    const settings = saved?.rendezvous && rendezvousProblem(saved.rendezvous, this.rendezvousRules()) ? { ...saved, rendezvous: null } : saved;
    const need = this.networkNeed();
    const needed = need.reached || need.dial;
    if (!settings && !needed && this.configuredKey === null) return;
    // package Z2: with no Advanced settings the app chooses how it is reached; asking the router follows its switch
    const automatic = isAutomatic(settings) ? automaticListen(this.interfaces(), this.automaticPortNow()) : null;
    // the cheap comparison first, so the timer's checks never decrypt the grant to find nothing changed: the grant's file
    // stamp stands in for its value until something else differs. The automatic addresses are part of it: without them a
    // port moved after a failed listen, or this PC's addresses changing, was never sent, and a host whose first listen
    // after a restart failed listened on nothing for good (2026-11-23)
    const stamp = JSON.stringify({ settings, need, automatic, grant: needed && settings && (settings.relays.length || settings.rendezvous) ? this.grantStamp() : null });
    if (stamp === this.configuredStamp && this.configuredKey !== null) return;
    const grant = needed && settings && (settings.relays.length || settings.rendezvous) ? await this.grantValue() : null;
    const body = configureBody(settings, need, grant, { automatic, map: this.mapWanted(settings) });
    const key = JSON.stringify({ ...body, grant: body.grant ? createHash('sha256').update(body.grant).digest('hex') : null });
    if (key !== this.configuredKey) await this.ask('net.configure', body);
    this.configuredKey = key;
    this.configuredStamp = stamp;
  }

  /** Package Z2: whether the engine is told to ask the router: the person's switch (on unless turned off), never in a test run. */
  private mapWanted(settings: { routerMapping?: boolean } | null): boolean {
    if (settings?.routerMapping === false) return false;
    return this.o.routerMapping ?? routerAllowed();
  }

  /** Package Z2: how this PC is reached from other networks, for the Share dialog and Connection. */
  reachSummary(): CollabReachSummary {
    const saved = this.connection.read(), r = this.reachLast;
    const live = r && this.needsNetwork() ? r : null;
    return {
      automatic: isAutomatic(saved), mapping: this.mapWanted(saved),
      state: live?.state ?? 'off', protocol: live?.protocol ?? null, external: live?.external ?? null, reason: live?.reason ?? null,
      routerAddress: live?.routerAddress ?? null, firewall: r?.firewall ?? 'unknown',
      globalIpv6: live?.ipv6.length ?? 0, pinholes: live?.ipv6.filter((x) => x.pinhole).length ?? 0,
      sameNetwork: this.interfaces().filter((i) => i.selectable && !i.loopback && !i.linkLocal && classifyAddress(listenAddress(i.address, 1)).kind === 'private').length,
    };
  }

  private grantStamp(): string | null {
    try { return String(fs.statSync(path.join(this.o.dataDir, GRANT_FILE)).mtimeMs); } catch { return null; }
  }

  private rendezvousRules(): RendezvousRules {
    return { ownPorts: this.ports?.ownPorts?.() ?? [], allowLoopback: this.ports?.devLoopback?.() ?? false };
  }

  /**
   * Nearby discovery follows the setting while this device listens on the local network for a hosted project; it stops
   * with the listener. The engine refuses it (`wrong-mode`) while this PC only connects out (`dial-only`, still LAN mode),
   * so it is not asked then, and the connection route says it waits; any other refusal is said there too, with why.
   */
  private async applyNearby(mode: string, reason: string | null): Promise<void> {
    const want = this.connection.read()?.nearby ?? false;
    const set = (state: CollabNearbyState, note: string | null) => {
      if (this.nearbyStatus.state !== state || this.nearbyStatus.note !== note) { this.nearbyStatus = { state, note }; this.feed.change('connection'); }
    };
    if (mode !== 'lan' || reason === 'dial-only') { this.nearbyApplied = false; set(want ? 'waiting' : 'off', want ? NEARBY_WAITING_TEXT : null); return; }
    if (want === (this.nearbyApplied ?? false)) { this.nearbyApplied = want; set(want ? 'on' : 'off', null); return; }
    try {
      const r = await this.supervisor.request('net.nearby', { enabled: want }, this.deadline('net.nearby'));
      if (r.ok) { this.nearbyApplied = r.enabled; if (this.view.network) this.view.network.nearby = r.enabled; set(r.enabled ? 'on' : 'off', null); this.feed.change('connection'); }
      else if (r.code === 'wrong-mode') { this.nearbyApplied = false; set(want ? 'waiting' : 'off', want ? NEARBY_WAITING_TEXT : null); }
      else { this.nearbyApplied = false; set('refused', cut(r.message || 'Nearby discovery could not be started.', 300)); }
    } catch {
      // the next listening spell tries again; until then the route says it did not start
      set(want ? 'refused' : 'off', want ? 'The Shared projects engine did not answer about nearby discovery. It is tried again the next time this PC listens.' : null);
    }
  }

  private onSync(e: Extract<CollabEvent, { event: 'sync-state' }>): void {
    this.view.applyEvent(e);
    const name = this.displayName(e.projectId);
    if (e.state === 'access-removed') this.notify(notices.removed(e.projectId, name));
    if (e.state === 'delegation-refused') this.notify(notices.refused(e.projectId, name));
    this.markDirty(e.projectId);
    // a replica that connected, ended or closed changes whether this device needs to be reachable
    if (e.state === 'connected' || e.state === 'closed' || isFinalState(e.state)) void this.serial(() => this.configure()).catch((error) => this.noteError(error));
    this.feed.change('project', e.projectId);
  }

  private onPeer(e: Extract<CollabEvent, { event: 'peer-state' }>): void {
    this.view.applyEvent(e);
    const record = this.table.get(e.projectId);
    if (e.connection === 'connected' && record) {
      let me: string | null = null;
      try { me = this.identity.publicIdentity()?.personId ?? null; } catch { me = null; }
      const other = !!e.personId && e.personId !== me;
      const joinedBefore = record.othersJoined;
      this.table.seeDevice(e.projectId, e.deviceId, other);
      if (other && !joinedBefore) void this.serial(() => this.configure()).catch((error) => this.noteError(error));
    }
    this.markDirty(e.projectId);
    this.feed.change('project', e.projectId);
  }

  private onInvitation(e: Extract<CollabEvent, { event: 'invitation-state' }>): void {
    const ended = this.table.endInvitation(e.projectId, e.invitationId, e.state);
    const name = this.displayName(e.projectId);
    if (e.state === 'used') this.notify(notices.joined(e.projectId, name, e.invitationId, ended?.role ?? null));
    if (e.state === 'expired') this.notify(notices.expired(e.projectId, name, e.invitationId));
    this.markDirty(e.projectId);
    void this.serial(() => this.configure()).catch((error) => this.noteError(error));
    this.feed.change('invitations', e.projectId);
    this.feed.change('project', e.projectId);
  }

  /** A host refused this device below a restore's floor: checked here (changing nothing) and shown for the person to confirm. */
  private async onFloor(e: Extract<CollabEvent, { event: 'floor-too-low' }>): Promise<void> {
    let floor: CollabFloorView;
    let notice = false;
    try {
      const r = await reportFloorTooLow(this.identity, e);
      floor = { floor: r.floor, verified: true, devicesVoided: r.devicesVoided, confirm: r.confirm, statement: e.statement, problem: null };
      // the identity service says whether a raise is really needed (a floor already met needs none) and says it once per
      // floor value; this service adds its own once per floor value per project, so a host repeating the refusal (it does,
      // on every reconnect) never repeats the notification
      notice = r.notice && this.firstFloorNotice(e.projectId, r.floor);
    } catch (error) {
      // a floor that is not this person's signature, or one this installation cannot check, needs no raise from here: it
      // is shown in the project's detail with why, and no notification says it needs the person
      floor = { floor: e.floor, verified: false, devicesVoided: [], confirm: null, statement: e.statement, problem: cut(String((error as Error)?.message ?? error), 300) };
    }
    this.view.setFloor(e.projectId, floor);
    if (notice) this.notify(notices.floor(e.projectId, this.displayName(e.projectId), floor.floor));
    this.feed.change('project', e.projectId);
  }

  /** True the first time a floor value is noticed for a project (the last 16 kept per project, 256 projects at most). */
  private firstFloorNotice(projectId: string, floor: number): boolean {
    const seen = this.floorsNoticed.get(projectId) ?? [];
    if (seen.includes(floor)) return false;
    this.floorsNoticed.delete(projectId);
    this.floorsNoticed.set(projectId, [...seen, floor].slice(-16));
    while (this.floorsNoticed.size > 256) this.floorsNoticed.delete(this.floorsNoticed.keys().next().value!);
    return true;
  }

  /** A project an event named is read again shortly, several events for it coalesced into one read. */
  private markDirty(projectId: string): void {
    this.dirty.add(projectId);
    if (this.dirtyTimer || this.stopping) return;
    this.dirtyTimer = setTimeout(() => {
      this.dirtyTimer = null;
      const ids = [...this.dirty];
      this.dirty.clear();
      void this.serial(async () => { for (const id of ids) await this.readStatus(id); });
    }, STATUS_WINDOW_MS);
    this.dirtyTimer.unref?.();
  }

  /** The engine's answer about one project replaces what the events said. */
  private async readStatus(projectId: string): Promise<void> {
    if (this.engineState !== 'ready') return;
    try {
      const r = await this.supervisor.request('project.status', { projectId }, this.deadline('project.status'));
      if (r.ok) {
        this.view.applyStatus(r.status);
        if (r.status.role === 'host' && r.status.members > 1) {
          const before = this.table.get(projectId)?.othersJoined;
          this.table.update(projectId, (rec) => ({ ...rec, othersJoined: true }));
          if (before === false) await this.configure().catch((error) => this.noteError(error));
        }
      } else if (r.code === 'not-open' || r.code === 'not-found' || r.code === 'access-removed') {
        this.view.markClosed(projectId);
        await this.refreshList();
      }
    } catch { /* the engine went away or was slow: its next event, or its restart, reads it again */ }
    this.feed.change('project', projectId);
  }

  private async refreshList(): Promise<Ok<'project.list'>['projects'] | null> {
    const r = await this.supervisor.request('project.list', {}, this.deadline('project.list'));
    if (!r.ok) return null;
    this.view.applyList(r.projects);
    for (const rec of this.table.list()) if (this.view.projects.has(rec.sharedProjectId)) this.view.remember(rec.sharedProjectId, rec.role, rec.devices);
    return r.projects;
  }

  /** Everything read again from the engine (after it started): the list, each open project's status, and pending commands. */
  private async refresh(): Promise<void> {
    if (this.engineState !== 'ready') return;
    try {
      const listed = await this.refreshList();
      if (listed) this.repair(listed);
      await this.finishForgets();
      for (const e of [...this.view.projects.values()]) {
        if (!e.open) continue;
        await this.readStatus(e.projectId);
        if (this.view.projects.get(e.projectId)?.pending) await this.readCommands(e.projectId);
      }
      await this.configure();
    } catch (error) {
      this.noteError(error);
    }
    this.feed.change('projects');
  }

  private async readCommands(projectId: string): Promise<void> {
    const r = await this.supervisor.request('project.commands', { projectId, limit: 200 }, this.deadline('project.commands'));
    if (!r.ok) return;
    for (const c of r.commands) this.view.applyEvent({ kind: 'event', event: 'command-state', projectId, commandKey: c.commandKey, durability: c.durability, code: c.code });
  }

  private noteError(error: unknown): void {
    // an operating-system error's message carries paths: the view says busy instead
    const e = this.mapError(osRefusal(error));
    this.view.lastError = { code: e instanceof CollabRouteError ? e.code : 'ENGINE_FAILED', message: cut(String((e as Error)?.message ?? e), 300), at: this.now() };
    this.view.recordError(this.view.lastError.code, null);
    this.feed.change('projects');
  }

  private notify(notice: CollabNotice): void {
    try { this.ports?.notify([notice]); } catch { /* a notification is a courtesy; the view says the same */ }
  }

  // ---------------------------------------------------------------- asking the engine

  /** One op; a coded refusal becomes the route's answer. `provide`: an op refused `no-identity` is asked again once after the identity is handed over. */
  private async ask<O extends CollabOp>(op: O, body: CollabBody<O>, opts: { provide?: boolean } = {}): Promise<Ok<O>> {
    for (let attempt = 0; ; attempt++) {
      let r: CollabResult<O>;
      try { r = await this.supervisor.request(op, body, this.deadline(op)); } catch (error) { throw this.mapError(error); }
      const answer = r as { ok?: boolean; code?: CollabBindingCode | CollabBindingCode2 | CollabBindingCode3; message?: string; devices?: string[]; invitationId?: string; otherMembers?: number };
      if (answer.ok !== false) return r as Ok<O>;
      if (answer.code === 'no-identity' && opts.provide && attempt === 0) {
        if (this.locked) throw new CollabRouteError(LOCKED_TEXT, 'IDENTITY_LOCKED', 409);
        await this.provide();
        continue;
      }
      throw this.refusal(answer.code ?? 'failed', answer.message ?? '', { devices: answer.devices, invitationId: answer.invitationId, otherMembers: answer.otherMembers });
    }
  }

  private refusal(code: CollabBindingCode | CollabBindingCode2 | CollabBindingCode3, message: string, more: { devices?: readonly string[]; invitationId?: string; otherMembers?: number } = {}): CollabRouteError {
    const [api, status] = COLLAB_REFUSAL[code] ?? ['ENGINE_FAILED', 502];
    // the devices a forget would strand go to the page as they are (ids only, at most 64 by the engine's schema), so it
    // can ask the person a second time and send them back in `strand`
    if (code === 'devices-stranded' && more.devices?.length) return new CollabRouteError(cut(message || 'The Shared projects engine refused that.', 500), api, status, { devices: more.devices.slice(0, 64) });
    // a repeated invite: the engine's answer and the service's own request-key record say the same, in the same words, and
    // neither carries the text or the code (the binding's third fix pass); only the invitation's id, to cancel it
    if (code === 'already-shown') return new CollabRouteError(ALREADY_SHOWN_TEXT, api, status, more.invitationId ? { invitationId: more.invitationId } : {});
    // a hosted project others hold through this PC: how many, and the ways out (move hosting, or delete for everyone)
    if (code === 'has-members') return new CollabRouteError(hasMembersText(more.otherMembers), api, status, more.otherMembers !== undefined ? { otherMembers: more.otherMembers } : {});
    return new CollabRouteError(cut(message || 'The Shared projects engine refused that.', 500), api, status);
  }

  /**
   * A keyed request the engine refused `in-doubt` (it began before the engine stopped and was never recorded finished):
   * never sent again by itself. `settle` reads what exists and says whether the work was made; made, the request answers
   * its ordinary success; otherwise the refusal says plainly that it was not made, or that this could not be told.
   */
  private async inDoubt<T>(request: CollabInDoubtView['request'], projectId: string | null, run: () => Promise<T>, settle: () => Promise<'not-made' | 'unknown' | { made: T }>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (!(error instanceof CollabRouteError) || error.code !== 'IN_DOUBT') throw error;
      let outcome: Awaited<ReturnType<typeof settle>>;
      try { outcome = await settle(); } catch { outcome = 'unknown'; }
      if (typeof outcome === 'object') return outcome.made;
      const text = outcome === 'unknown'
        ? 'This request began before the Shared projects engine stopped, and Lattice Aspect could not tell whether it was done. Look at your shared projects before trying again, and use a new request if it is not there.'
        : request === 'invite'
          ? 'The invitation begun with this request before the Shared projects engine stopped cannot be shown again, so it is not usable (if it was made, it was cancelled). Make a new invitation.'
          : 'This request began before the Shared projects engine stopped and was not done: nothing was made. Send it again as a new request.';
      throw new CollabRouteError(text, 'IN_DOUBT', 409, { inDoubt: { request, outcome, projectId } });
    }
  }

  /** Any failure as the route answers it: never a 500 for a state the page can show. */
  private mapError(error: unknown): unknown {
    if (error instanceof CollabRouteError) return error;
    if (error instanceof IdentityError) {
      const [code, status] = IDENTITY_CODE[error.code] ?? ['IDENTITY_UNREADABLE', 409];
      return new CollabRouteError(error.message, code, status);
    }
    if (error instanceof CollabIpcError) {
      if (error.code === 'NOT_READY' || error.code === 'ENGINE_GONE' || error.code === 'STOPPING') return new CollabRouteError(NOT_RUNNING_TEXT, 'ENGINE_NOT_RUNNING', 503);
      if (error.code === 'DEADLINE') return new CollabRouteError('The Shared projects engine did not answer in time. Send the same request again: it will not be done twice.', 'ENGINE_TIMEOUT', 504);
      if (error.code === 'BUSY') return new CollabRouteError('The Shared projects engine is busy. Try again in a moment.', 'BUSY', 503);
      return new CollabRouteError(cut(`The Shared projects engine could not do that: ${error.message}`, 500), 'ENGINE_FAILED', 502);
    }
    return error;
  }

  // ---------------------------------------------------------------- identity, as routes need it

  /** Whether the identity can be used now, read without decrypting anything (for reads). */
  private gateQuick(): CollabIdentityGate {
    if (this.locked) return 'locked';
    let pub;
    try { pub = this.identity.publicIdentity(); } catch { return 'busy'; }
    if (!pub) return fs.existsSync(path.join(this.o.dataDir, 'collab', 'identity', 'identity.json')) ? 'unreadable' : 'none';
    if (!pub.delegation) return 'pending';
    if (this.identityProblem === 'IDENTITY_UNREADABLE') return 'unreadable';
    return 'ready';
  }

  /**
   * Before a deliberate share, invitation, join, open or retry: the identity is set up, readable and not locked.
   * `unlocking`: the unlock route's own check, which asks everything but the lock it is about to lift.
   */
  private async gate(o: { unlocking?: boolean } = {}): Promise<void> {
    if (this.locked && !o.unlocking) throw new CollabRouteError(LOCKED_TEXT, 'IDENTITY_LOCKED', 409);
    let s: IdentityStatus;
    try { s = await this.identity.status(); } catch (error) { throw this.mapError(error); }
    if (s.state === 'none') throw new CollabRouteError('Set up your Shared projects identity first.', 'IDENTITY_NEEDED', 409);
    if (s.state === 'pending') throw new CollabRouteError('This device waits for its authorisation from your identity on your other device.', 'IDENTITY_PENDING', 409);
    // a file another program holds open (the identity service's third fix pass): the keys may be fine, so it is a passing
    // refusal with the identity service's own sentence, never "unreadable"
    if (s.state === 'held') throw new CollabRouteError(s.note ?? 'A file of your Shared projects identity is held open by another program. Close it, then try again.', 'BUSY', 503);
    if ((s.state !== 'ready' && s.state !== 'partial') || s.keys?.device !== 'readable') {
      throw new CollabRouteError(s.note ?? 'Your Shared projects identity cannot be read on this Windows sign-in. Restore it from your backup, or set up again.', 'IDENTITY_UNREADABLE', 409);
    }
  }

  private thisDevice(): string | null {
    try { return this.identity.publicIdentity()?.deviceId ?? null; } catch { return null; }
  }

  /** The person locked the identity: unlocking hands it to the engine again when a project waits for it. */
  async unlock(): Promise<{ unlocked: true; handedOver: boolean }> {
    // the check first: an unlock whose identity cannot be read (or whose status fails) leaves the lock as it was (the
    // first review, item B: it used to clear the flag before checking)
    await this.gate({ unlocking: true });
    this.locked = false;
    this.identityProblem = null;
    const waiting = [...this.view.projects.values()].some((p) => p.active && !p.ended) || this.table.list().length > 0;
    const handedOver = this.engineState === 'ready' && waiting ? await this.serial(() => this.handOver()) : false;
    this.feed.change('identity');
    return { unlocked: true, handedOver };
  }

  // ---------------------------------------------------------------- reads

  private localProjects(): Map<string, Project> {
    return new Map((this.ports?.projects() ?? []).map((p) => [p.id, p]));
  }

  private localProject(id: string): Project {
    const p = this.localProjects().get(id);
    if (!p) throw new CollabRouteError('There is no such project in Lattice Aspect.', 'NOT_FOUND', 404);
    return p;
  }

  private displayName(projectId: string): string {
    return this.table.get(projectId)?.name ?? this.view.projects.get(projectId)?.label ?? 'a shared project';
  }

  private summary(projectId: string, record: SharedProjectRecord | undefined, local: Map<string, Project>, thisDevice: string | null): CollabProjectSummary {
    const e: ProjectEntry | undefined = this.view.projects.get(projectId);
    const now = this.now();
    const role = e?.role ?? record?.role ?? 'replica';
    const state = e?.state ?? 'closed';
    const others = this.view.devicesOf(projectId, thisDevice).filter((d) => !d.thisDevice);
    const connected = others.filter((d) => d.connection === 'connected');
    const routes = new Set(connected.map((d) => d.route));
    const active = e?.active ?? true;
    const needsYou = e?.floor || state === 'floor-too-low' ? 'floor-too-low' as const : state === 'access-removed' ? 'access-removed' as const : state === 'delegation-refused' ? 'delegation-refused' as const
      : this.identityProblem && active && !(e?.open ?? false) && !e?.ended ? 'identity' as const : null;
    return {
      projectId, name: record?.name ?? e?.label ?? null,
      localProjectId: record?.localProjectId ?? null, localName: record?.localProjectId ? local.get(record.localProjectId)?.name ?? null : null,
      role, memberRole: record?.memberRole ?? (role === 'host' ? 'owner' : null),
      hostDeviceId: role === 'host' ? thisDevice ?? record?.hostDeviceId ?? null : record?.hostDeviceId ?? null, thisDeviceHosts: role === 'host',
      state, stateLabel: stateLabel(state, e), joined: e?.joined ?? role === 'host', open: e?.open ?? false, active, ended: e?.ended ?? null,
      endedReason: endedReason(e?.ended ?? null), endedAction: e?.ended ? 'forget' : null,
      members: e?.members ?? 0, connectedDevices: connected.length,
      connection: connected.length === 0 ? 'none' : routes.size > 1 ? 'mixed' : routes.has('relay') ? 'relay' : 'direct',
      pending: { commands: e?.pending ?? 0, drafts: e?.drafts ?? 0 },
      openInvitations: record?.invitations.filter((i) => i.state === 'open' && i.expiresAt > now).length ?? 0,
      // the session's own error first; else the last one the engine reported about this project
      needsYou, lastError: e?.lastError ?? e?.engineError ?? null, updatedAt: Math.max(e?.updatedAt ?? 0, record?.updatedAt ?? 0),
    };
  }

  /** GET /api/collab/projects. */
  projects(): CollabProjectsAnswer {
    const thisDevice = this.thisDevice(), local = this.localProjects(), all = this.table.list();
    // a project being forgotten leaves the list at once, though its record waits for the engine to confirm the removal
    const gone = new Set(all.filter((r) => r.forgetting).map((r) => r.sharedProjectId));
    // a join intent is not a project yet: it shows once the engine holds it (in the view) or the next start adopts it
    const records = all.filter((r) => !r.forgetting && (!r.intent || this.view.projects.has(r.sharedProjectId)));
    const ids = new Set([...this.view.projects.keys(), ...records.map((r) => r.sharedProjectId)].filter((id) => !gone.has(id)));
    const projects = [...ids].map((id) => this.summary(id, records.find((r) => r.sharedProjectId === id), local, thisDevice))
      .sort((a, b) => (a.name ?? '').localeCompare(b.name ?? '') || a.projectId.localeCompare(b.projectId));
    return {
      engine: { state: this.engineState, reason: this.engineReason }, identity: this.gateQuick(), network: this.view.network ? { ...this.view.network } : null, projects,
      live: { sessions: projects.filter((p) => p.open && p.connectedDevices > 0).length, unsent: projects.reduce((n, p) => n + p.pending.commands, 0) },
      lastError: this.view.lastError,
    };
  }

  /** A project this PC holds; one being forgotten is gone for every route but forget itself (which may finish it). */
  private known(projectId: string, o: { forgetting?: boolean } = {}): { entry?: ProjectEntry; record?: SharedProjectRecord } {
    const entry = this.view.projects.get(projectId), record = this.table.get(projectId);
    if ((!entry && (!record || record.intent)) || (record?.forgetting && !o.forgetting)) throw new CollabRouteError('There is no such shared project on this PC.', 'NOT_FOUND', 404);
    return { entry, record };
  }

  private invitationViews(record: SharedProjectRecord | undefined): CollabInvitationView[] {
    const now = this.now();
    return (record?.invitations ?? []).map((i) => ({ invitationId: i.invitationId, role: i.role, route: i.route, createdAt: i.createdAt, expiresAt: i.expiresAt, state: i.state === 'open' && i.expiresAt <= now ? 'expired' as const : i.state }))
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  /**
   * Members as the page shows them. Each label is the name that person chose (the engine already cut it and took out
   * control and direction characters); it is cleaned again here with the identity service's display rules, marked as
   * self-chosen, and used for nothing but showing: no decision anywhere reads it.
   */
  private personViews(people: readonly PersonItem[], thisDevice: string | null): CollabPersonView[] {
    let me: string | null = null;
    try { me = this.identity.publicIdentity()?.personId ?? null; } catch { me = null; }
    return people.slice(0, 64).map((p) => {
      const shown = displayLabel(p.label);
      return {
        personId: p.personId, role: p.role, status: p.status, label: shown.value, labelChosenBy: 'self' as const,
        labelHint: { ...(shown.needsNewName ? { needsNewName: true as const } : {}), ...(shown.mixedScript ? { mixedScript: true as const } : {}) },
        you: p.personId === me,
        devices: p.devices.slice(0, 16).map((d) => ({ deviceId: d.deviceId, connection: d.connection, thisDevice: d.deviceId === thisDevice })),
      };
    });
  }

  /**
   * GET /api/collab/projects/:id. The members' first page comes from the last status read; `peopleAfter` (the previous
   * page's `peopleNext`) asks the engine for the next page now, which only an open project can answer.
   */
  async project(projectId: string, peopleAfter?: string): Promise<CollabProjectDetail> {
    const { entry, record } = this.known(projectId);
    const thisDevice = this.thisDevice();
    let people = entry?.people ?? null, peopleNext = entry?.peopleNext ?? null;
    if (peopleAfter) {
      const r = await this.ask('project.status', { projectId, peopleAfter });
      people = r.status.people ?? [];
      peopleNext = r.status.peopleNext ?? null;
    }
    return {
      ...this.summary(projectId, record, this.localProjects(), thisDevice),
      devices: this.view.devicesOf(projectId, thisDevice),
      people: people ? this.personViews(people, thisDevice) : null, peopleNext,
      invitations: this.invitationViews(record),
      floor: entry?.floor ? { ...entry.floor, devicesVoided: [...entry.floor.devicesVoided] } : null,
      durability: [...(entry?.durability.entries() ?? [])].slice(-50).reverse().map(([commandKey, d]) => ({ commandKey, ...d, label: durabilityLabel(d.durability) })),
      content: COLLAB_CONTENT_NOTE,
    };
  }

  /** GET /api/collab/projects/:id/invitations: ids, roles, times and states; never a text, secret or code. */
  invitations(projectId: string): { invitations: CollabInvitationView[] } {
    return { invitations: this.invitationViews(this.known(projectId).record) };
  }

  /**
   * GET /api/collab/projects/:id/commands: this device's commands and their durability, from the engine (the record). The
   * engine answers for closed, left and ended projects too (second fix pass), reading the project's store, so nothing
   * here asks whether the project is open: an ended project's commands stay readable until it is forgotten.
   */
  async commands(projectId: string, after: number | undefined, limit: number | undefined): Promise<CollabCommandsAnswer> {
    this.known(projectId);
    const r = await this.ask('project.commands', { projectId, ...(after !== undefined ? { after } : {}), ...(limit !== undefined ? { limit } : {}) });
    return { commands: r.commands.map((c) => ({ ...c, label: durabilityLabel(c.durability) })), next: r.next };
  }

  private interfaces(): CollabInterfaceAddress[] {
    return this.o.interfaces?.() ?? interfaceAddresses();
  }

  /** The grant's store, made the first time something asks about the grant (making it reads the file, if there is one). */
  private grant(): SecretStore {
    this.grantStore ??= new SecretStore(this.o.dataDir, {
      file: GRANT_FILE, entropy: GRANT_ENTROPY, label: 'The relay service\'s grant',
      ...(this.o.protector ?? this.o.identity?.protector ? { protector: this.o.protector ?? this.o.identity!.protector! } : {}),
      validate: (v) => (/^[\x21-\x7e]{8,2048}$/.test(v) ? undefined : 'A grant is 8 to 2048 printable characters with no spaces.'),
    });
    return this.grantStore;
  }

  private async grantValue(): Promise<string | null> {
    if (!fs.existsSync(path.join(this.o.dataDir, GRANT_FILE))) return null;
    try { return (await this.grant().get()) ?? null; } catch { return null; }
  }

  private grantView(): { grant: CollabConnectionView['grant']; note: string | null } {
    if (!this.grantStore && !fs.existsSync(path.join(this.o.dataDir, GRANT_FILE))) return { grant: 'not set', note: null };
    const v = this.grant().view();
    return { grant: v.state === 'saved' ? 'set' : v.state === 'none' ? 'not set' : v.state, note: v.note ?? null };
  }

  /** GET /api/collab/connection. */
  connectionView(): CollabConnectionView {
    const saved = this.connection.read();
    const g = this.grantView();
    return {
      settings: saved ?? NO_CONNECTION, saved: !!saved, grant: g.grant, grantNote: g.note, interfaces: this.interfaces(),
      network: this.view.network ? { ...this.view.network } : null,
      note: 'Saving these settings opens nothing. Lattice Aspect listens on these addresses only while a shared project has an invitation open or a member, or while you are in someone else\'s project.',
      nearbyState: this.nearbyView(saved?.nearby ?? false),
      reach: this.reachSummary(),
    };
  }

  private nearbyView(want: boolean): CollabConnectionView['nearbyState'] {
    if (!want) return { state: 'off', note: null };
    // wanted but not running yet: it waits for a hosted project to listen on the local network
    return this.nearbyStatus.state === 'off' ? { state: 'waiting', note: NEARBY_WAITING_TEXT } : { ...this.nearbyStatus };
  }

  /** GET /api/collab/diagnostics: the engine's network state and per-peer routes beside this service's view; no key, grant or invitation secret. */
  async diagnostics(): Promise<Record<string, unknown>> {
    let network: unknown = null, networkError: string | null = null;
    // plain sentences beside the figures: why the network is in its mode, peers the network layer shut out for breaking
    // the protocol's limits (2A closes such a peer as `misbehaving` and the binding bans it for a while), nearby discovery
    const notes: string[] = [];
    if (this.engineState === 'ready') {
      try {
        const r = await this.supervisor.request('net.status', {}, this.deadline('net.status'));
        if (r.ok) {
          const { ok: _ok, ...rest } = r;
          network = rest;
          notes.push(netReasonLabel(r.reason));
          if (r.counters.bans > 0) notes.push(`${r.counters.bans === 1 ? 'One device was' : `${r.counters.bans} devices were`} shut out for a while for breaking the protocol's limits again and again (closed as misbehaving).`);
          if (r.counters.strikes > 0) notes.push(`${r.counters.strikes} protocol ${r.counters.strikes === 1 ? 'violation was' : 'violations were'} refused from other devices.`);
        } else networkError = r.code;
      } catch (error) { networkError = (error as CollabIpcError)?.code ?? 'failed'; }
    }
    const saved = this.connection.read() ?? NO_CONNECTION, thisDevice = this.thisDevice();
    const nearby = this.nearbyView(saved.nearby);
    if (nearby.note) notes.push(nearby.note);
    return {
      engine: { state: this.engineState, reason: this.engineReason },
      identity: this.gateQuick(), identityProblem: this.identityProblem,
      network, networkError,
      connection: { lan: { ...saved.lan, addresses: [...saved.lan.addresses] }, nearby: saved.nearby, relayOnly: saved.relayOnly, relays: saved.relays.length, rendezvous: !!saved.rendezvous, grant: this.grantView().grant, listeningWanted: this.needsNetwork() },
      view: { network: this.view.network, projects: [...this.view.projects.values()].map((p) => ({ projectId: p.projectId, role: p.role, state: p.state, open: p.open, members: p.members, devices: this.view.devicesOf(p.projectId, thisDevice), lastError: p.lastError })) },
      nearby, notes,
      lastError: this.view.lastError,
    };
  }

  /**
   * GET /api/collab/diagnostics/export (package 8A): the sanitized document a person saves and hands on. Gathers what the
   * service already holds and the engine's `net.status`; projects/diagnostics-export.ts decides what of it may leave.
   */
  async diagnosticsExport(): Promise<DiagnosticsExport> {
    let network: Extract<CollabResult<'net.status'>, { ok: true }> | null = null, networkError: string | null = null;
    if (this.engineState === 'ready') {
      try {
        const r = await this.supervisor.request('net.status', {}, this.deadline('net.status'));
        if (r.ok) network = r; else networkError = r.code;
      } catch (error) { networkError = (error as CollabIpcError)?.code ?? 'failed'; }
    } else networkError = 'engine-not-ready';
    const answer = this.projects();
    return buildDiagnosticsExport({
      now: this.now(),
      versions: { appBuild: collabBuildOf(loadedIdentity()), collabProtocol: COLLAB_PROTOCOL, ipcProtocol: COLLAB_IPC_PROTOCOL, storeSchema: STORE_SCHEMA_VERSION, dataSchema: COLLAB_SCHEMA_VERSION, invitationFormat: INVITATION_FORMAT },
      engine: this.supervisor.status(), engineStarts: this.engineStarts,
      identity: this.gateQuick(), network, networkError,
      connection: this.connection.read() ?? NO_CONNECTION, grant: this.grantView().grant, listeningWanted: this.needsNetwork(),
      projects: answer.projects.map((summary) => ({
        summary,
        durability: this.view.projects.get(summary.projectId)?.durability.values() ?? [],
        invitations: this.table.get(summary.projectId)?.invitations ?? [],
      })),
      errors: this.view.recentErrors,
    });
  }

  // ---------------------------------------------------------------- changes

  /**
   * A request key's first result, kept 10 minutes: the same request again answers it and makes nothing new. The same key
   * with a different body is refused KEY_REUSED (as the engine refuses it), never answered with another request's result.
   */
  private once<T>(kind: string, requestKey: string, input: unknown, make: () => Promise<T>, o: { keep?: (value: T) => unknown; replay?: (kept: unknown) => T } = {}): Promise<T> {
    const key = `${kind}:${requestKey}`, now = this.now();
    const body = createHash('sha256').update(JSON.stringify(input)).digest('hex');
    for (const [k, v] of this.keyed) if (v.done && now - v.at > KEY_MS) this.keyed.delete(k);
    const known = this.keyed.get(key);
    if (known && known.body !== body) return Promise.reject(new CollabRouteError(KEY_REUSED_TEXT, 'KEY_REUSED', 409));
    if (known) {
      // the same request while the first still runs waits for it, then gets what is kept (never a second run, and for an
      // invitation never its text again); a first that failed lets this one run as the first
      const after = known.done ? Promise.resolve() : (known.pending ?? Promise.resolve()).then(() => undefined, () => undefined);
      return after.then(() => {
        const now2 = this.keyed.get(key);
        if (!now2?.done) return this.once(kind, requestKey, input, make, o);
        return o.replay ? o.replay(now2.kept) : now2.kept as T;
      });
    }
    const pending = make();
    this.keyed.set(key, { at: now, body, pending, done: false });
    return pending.then((value) => {
      // only what a replay needs is kept: for an invitation, its id (the first review, item C), never its text or code
      this.keyed.set(key, { at: this.now(), body, done: true, kept: o.keep ? o.keep(value) : value });
      while (this.keyed.size > KEYS_KEPT) this.keyed.delete(this.keyed.keys().next().value!);
      return value;
    }, (error: unknown) => {
      this.keyed.delete(key);
      throw error;
    });
  }

  /** At most `max` asks of one invitation-reading route in its window: each may cost a 32 MiB derivation (item D). */
  private rateLimit(route: string): void {
    const { max, windowMs } = this.o.rate ?? { max: 10, windowMs: 10_000 };
    const now = this.now();
    const recent = (this.rates.get(route) ?? []).filter((t) => now - t < windowMs);
    if (recent.length >= max) throw new CollabRouteError(RATE_TEXT, 'LIMIT', 429);
    recent.push(now);
    this.rates.set(route, recent);
  }

  /** One change at a time per local project or folder, so a check made before an await still holds after it (item F). */
  private withLocal<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const before = this.localLocks.get(key) ?? Promise.resolve();
    const run = before.then(fn, fn);
    const tail = run.catch(() => undefined);
    this.localLocks.set(key, tail);
    void tail.then(() => { if (this.localLocks.get(key) === tail) this.localLocks.delete(key); });
    return run;
  }

  private defaultName(local: Project): string {
    const checked = cleanLabel([...local.name].slice(0, 120).join(''));
    return checked.ok ? checked.value : 'Shared project';
  }

  /** POST /api/collab/projects/preview: what sharing would do. Changes nothing. */
  previewShare(input: CollabSharePreviewInput): CollabSharePreview {
    const local = this.localProject(input.localProjectId);
    const name = input.name ?? this.defaultName(local);
    return {
      localProjectId: local.id, localName: local.name, name, memberRole: 'owner', alreadyShared: this.table.byLocal(local.id)?.sharedProjectId ?? null,
      identity: this.gateQuick(), listens: false,
      what: [
        `A new shared project named “${name}” is made on this PC, with you as its owner and this PC as its host.`,
        // package T2: since Z2 the Share dialog makes the invitation straight after sharing, so nothing waits for a later step
        'Once it is shared an invitation is made: this PC then listens for the people you invite, while the invitation is open and while they are members, and sends nothing to anyone else.',
        `“${local.name}” stays as it is: its conversations, agents and history stay private to you.`,
        COLLAB_CONTENT_NOTE.note,
      ],
      content: COLLAB_CONTENT_NOTE,
    };
  }

  /** POST /api/collab/projects: a new shared project hosted here, attached to an existing local project. */
  share(input: CollabShareInput): Promise<CollabShareAnswer> {
    // one share at a time per local project: the "already shared" check below must still hold when the record is written
    // after the engine's answer, so two shares with different keys never attach two shared projects to one (item F)
    return this.once('share', input.requestKey, input, () => this.withLocal(`local:${input.localProjectId}`, async () => {
      const local = this.localProject(input.localProjectId);
      const name = input.name ?? this.defaultName(local);
      const existing = this.table.byLocal(local.id);
      const answer = (projectId: string): CollabShareAnswer => ({ projectId, localProjectId: local.id, name, role: 'host', memberRole: 'owner', listening: this.needsNetwork(), content: COLLAB_CONTENT_NOTE });
      if (existing) {
        if (existing.requestKey === input.requestKey) return answer(existing.sharedProjectId);
        throw new CollabRouteError(`“${local.name}” is already shared.`, 'ALREADY_SHARED', 409);
      }
      await this.gate();
      this.table.assertWritable();
      let recovered = false;
      const made = await this.inDoubt('share', null, () => this.ask('project.create', { name, requestKey: input.requestKey }, { provide: true }), async () => {
        // the engine's start already finished or undid an interrupted creation: a hosted project with this name that no
        // record here claims is the one this request made; none is "not made"; more than one cannot be told apart
        const listed = await this.supervisor.request('project.list', {}, this.deadline('project.list'));
        if (!listed.ok) return 'unknown';
        // a project the start adopted from the engine's list (no local project yet) is unclaimed: it may be this one
        const claimed = new Set(this.table.list().filter((r) => !(r.adopted && !r.localProjectId)).map((r) => r.sharedProjectId));
        const found = listed.projects.filter((p) => p.role === 'host' && p.label === name && !claimed.has(p.projectId));
        if (found.length === 1) { recovered = true; return { made: { ok: true as const, projectId: found[0]!.projectId } }; }
        return found.length === 0 ? 'not-made' : 'unknown';
      });
      this.table.put({ sharedProjectId: made.projectId, localProjectId: local.id, role: 'host', memberRole: 'owner', name, hostDeviceId: this.thisDevice(), requestKey: input.requestKey });
      await this.serial(async () => { await this.refreshList().catch(() => undefined); await this.configure().catch((error) => this.noteError(error)); });
      this.feed.change('projects');
      return recovered ? { ...answer(made.projectId), recovered } : answer(made.projectId);
    }));
  }

  private hostOf(projectId: string): SharedProjectRecord | undefined {
    const { entry, record } = this.known(projectId);
    if ((entry?.role ?? record?.role) !== 'host') throw new CollabRouteError('Only the project\'s host makes invitations for it here.', 'NOT_HOST', 409);
    return record;
  }

  /**
   * POST /api/collab/projects/:id/invitations: the text and comparison code, answered this once. The same request again
   * is refused ALREADY_SHOWN with the invitation's id: only that id is kept of the answer (the first review, item C).
   */
  invite(projectId: string, input: CollabInviteInput): Promise<CollabInvitationAnswer> {
    return this.once(`invite:${projectId}`, input.requestKey, input, async () => {
      this.hostOf(projectId);
      this.rateLimit('invite');
      await this.gate();
      this.table.assertWritable();
      let chosen: string[] = [];
      if (input.route.kind === 'lan') {
        chosen = checkChosenAddresses(input.route.addresses, this.interfaces());
        const saved = this.connection.read() ?? NO_CONNECTION;
        if (saved.relayOnly) throw new CollabRouteError('Relay-only is on, so this PC opens no listener on the local network. Invite through the relay, or turn relay-only off.', 'NO_ROUTE', 409);
        // the chosen addresses belong to this invitation, never to the saved settings (item E): listened on while it is
        // being made, then kept with it in the side table, beside what other open invitations and members need
      } else if (input.route.kind === 'relay') {
        const saved = this.connection.read();
        if (!saved?.relays.length || !saved.rendezvous) throw new CollabRouteError('Set up a relay and the relay service\'s address in the connection settings first.', 'RELAY_NOT_SET_UP', 409);
        if (!(await this.grantValue())) throw new CollabRouteError('Set the relay service\'s grant in the connection settings first.', 'RELAY_NOT_SET_UP', 409);
      } else if ((this.connection.read() ?? NO_CONNECTION).relayOnly) {
        // package Z2, automatic: relay-only (set under Advanced) opens no listener here, so only the relay can carry it
        throw new CollabRouteError('Relay-only is on under Advanced, so this PC opens no listener. Invite through the relay, or turn relay-only off.', 'NO_ROUTE', 409);
      }
      this.inviting.add(projectId);
      if (chosen.length) this.pendingListen.set(projectId, chosen);
      let made: Ok<'project.invite'>;
      try {
        await this.serial(() => this.configure());
        made = await this.inDoubt('invite', projectId, () => this.ask('project.invite', {
          projectId, role: input.role, lifetimeMs: input.lifetimeMinutes * 60_000, ...(input.note ? { note: input.note } : {}), internet: input.route.kind === 'relay', requestKey: input.requestKey,
          // package Z3: an invite code beside the text whenever this device is reached directly
          ...(input.route.kind !== 'relay' ? { inviteCode: true } : {}),
        }, { provide: true }), async () => {
          // an invitation's text is never kept, so one begun before the engine stopped can never be answered: the engine
          // cancelled it if it was made (package 2D's second fix pass). The engine is read once more so the answer is what
          // it says now: any answer means no usable invitation came of this request; no answer means it could not be told
          await this.supervisor.request('project.status', { projectId }, this.deadline('project.status'));
          return 'not-made';
        });
        // the engine's own text names where it listens now: those listen addresses (port included) are kept with the
        // invitation, so a later invitation on other addresses never moves the listener off this one's (item E). Read
        // without the code's derivation: the engine just made this text
        const reachableAt = decodeInvitation(made.text)?.host.addrs.slice(0, 8) ?? [];
        const listen = reachableAt.map((a) => a.replace(/\/p2p\/[^/]+$/, '')).filter((a) => /^\/ip[46]\/[0-9A-Fa-f:.]{2,64}\/tcp\/\d{1,5}$/.test(a) && chosen.some((ip) => ip.toLowerCase() === ipOf(a)));
        this.table.addInvitation(projectId, { invitationId: made.invitationId, role: input.role, route: input.route.kind === 'relay' ? 'relay' : 'lan', expiresAt: made.expiresAt, ...(listen.length ? { listen } : {}) });
        this.feed.change('invitations', projectId);
        this.feed.change('project', projectId);
        // package Z2: the same invitation as a link (everything joining needs); package Z3: the invite code the engine made
        // (where to reach this PC and a secret), and one holding this PC's same-network address too when the first is public
        const payload = decodeInvitation(made.text);
        const packed = payload ? packInvitation(payload) : null;
        return {
          invitationId: made.invitationId, text: made.text, code: made.code, expiresAt: made.expiresAt, role: input.role, route: input.route.kind,
          reachableAt, rendezvous: made.rendezvous, connectionChanged: false, once: ONCE_TEXT,
          link: packed ? compactLink(packed) : `lattice-aspect://join/${made.text}`, inviteCode: made.inviteCode ?? null, inviteCodeLocal: made.inviteCodeLocal ?? null, reach: this.reachSummary(),
        };
      } finally {
        // what is needed went down whether the invitation was made or not: the configuration follows at once, awaited, so
        // a refused or timed-out invitation never leaves the engine listening (the first review, item A)
        this.inviting.delete(projectId);
        this.pendingListen.delete(projectId);
        await this.serial(() => this.configure()).catch((error) => this.noteError(error));
      }
    }, {
      keep: (answer) => ({ invitationId: answer.invitationId }),
      replay: (kept) => { throw new CollabRouteError(ALREADY_SHOWN_TEXT, 'ALREADY_SHOWN', 409, { invitationId: (kept as { invitationId: string }).invitationId }); },
    });
  }

  /** DELETE /api/collab/projects/:id/invitations/:invitationId. */
  async cancelInvitation(projectId: string, invitationId: string): Promise<{ cancelled: boolean }> {
    this.hostOf(projectId);
    // no hand-over here: a cancel takes access away (the remote door may ask it), and must never be what makes the
    // engine reopen projects and listen; an engine that has no identity yet gets it when it asks for one
    const r = await this.ask('project.invite.cancel', { projectId, invitationId });
    if (r.cancelled) this.table.endInvitation(projectId, invitationId, 'cancelled');
    void this.serial(() => this.configure()).catch((error) => this.noteError(error));
    this.feed.change('invitations', projectId);
    return { cancelled: r.cancelled };
  }

  /**
   * A pasted invitation, read as package 2C's strict parser reads it at this PC's clock, but with the comparison code
   * derived off the service's thread (projects/invitation-read.ts; the first review, item D); never repeated back in a
   * refusal. An invitation whose host addresses are Lattice Aspect's own ports on this PC is refused (item H).
   */
  private async readInvitation(input: string, route: string): Promise<InvitationPayload> {
    this.rateLimit(route);
    const now = this.now();
    const text = await this.longText(input);
    const parsed = await readInvitationText(text, now);
    if (!parsed.ok) {
      // the check could not run (a busy PC), which says nothing about the text: its own code, and try again
      if (parsed.code === 'busy') throw new CollabRouteError(parsed.detail, 'INVITATION_BUSY', 503);
      if (parsed.code === 'unsupported') throw new CollabRouteError(parsed.detail, 'INVITATION_UNSUPPORTED', 400);
      if (parsed.code === 'code-mismatch') throw new CollabRouteError(parsed.detail, 'INVITATION_CHANGED', 400);
      throw new CollabRouteError(parsed.detail, 'INVITATION_MALFORMED', 400);
    }
    const usable = checkInvitationUsable(parsed.payload, now);
    if (!usable.ok) throw new CollabRouteError(usable.detail, usable.code === 'expired' ? 'INVITATION_EXPIRED' : 'VERSION_INCOMPATIBLE', 400);
    const own = new Set(this.ports?.ownPorts?.() ?? []);
    const mine = new Set(this.interfaces().map((i) => i.address.toLowerCase()));
    for (const a of parsed.payload.host.addrs) {
      const c = classifyAddress(a);
      if (c.port !== null && own.has(c.port) && (c.kind === 'loopback' || (c.ip !== null && mine.has(c.ip)))) {
        throw new CollabRouteError('This invitation points at Lattice Aspect\'s own ports on this PC, so it is refused. Ask for a new invitation.', 'INVITATION_UNSAFE', 400);
      }
    }
    return parsed.payload;
  }

  /**
   * Package Z2: what a person pasted or typed into Join (a link, the long text, the compact text or the typed code) as the
   * long text everything after reads. A compact invitation's comparison code is worked out here, off the service's thread.
   * A reconnect link is refused with RECONNECT_LINK and its project, so the page offers to reconnect instead.
   */
  private async longText(input: string): Promise<string> {
    const read = readJoinInput(input);
    if (!read.ok) throw new CollabRouteError(read.detail, read.code === 'typo' ? 'INVITATION_TYPO' : 'INVITATION_MALFORMED', 400);
    if (read.kind === 'long') return read.text;
    if (read.kind === 'reconnect') throw new CollabRouteError('This is a reconnect link from a project\'s host, not an invitation: reconnect with it instead.', 'RECONNECT_LINK', 409, { projectId: read.projectId });
    if (read.kind === 'code') return this.fetchByCode(input);
    return encodeInvitationText({ ...read.payload, code: await invitationCodeAsync(read.payload) });
  }

  /** Package Z3: invite codes read in the last ten minutes (at most 16), so the join after a preview does not read it again. */
  private readonly codeTexts = new Map<string, { text: string; at: number }>();

  /**
   * Package Z3: an invite code: the engine dials the address it names and takes the invitation's text from whoever proves
   * the code there (binding/invite-code.ts). Every way a code leads nowhere (wrong, used, cancelled, expired, never made)
   * is one answer, INVITATION_UNKNOWN, and takes at least CODE_REFUSAL_MS, so neither the words nor the time tell them apart.
   */
  private async fetchByCode(input: string): Promise<string> {
    const started = Date.now();
    const id = createHash('sha256').update(input.toUpperCase().replace(/[^0-9A-Z]/g, '').replace(/[IL]/g, '1').replace(/O/g, '0')).digest('hex');
    const kept = this.codeTexts.get(id);
    if (kept && this.now() - kept.at < 10 * 60_000) return kept.text;
    await this.gate();
    this.intent += 1;
    try {
      await this.serial(() => this.configure());
      const r = await this.ask('invitation.fetch', { code: input.trim().slice(0, 120) }, { provide: true });
      this.codeTexts.set(id, { text: r.text, at: this.now() });
      while (this.codeTexts.size > 16) this.codeTexts.delete(this.codeTexts.keys().next().value!);
      return r.text;
    } catch (error) {
      const wait = CODE_REFUSAL_MS - (Date.now() - started);
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      throw error;
    } finally {
      this.intent -= 1;
      await this.serial(() => this.configure()).catch((error) => this.noteError(error));
    }
  }

  /**
   * Package Z2, GET /api/collab/projects/:id/reconnect-link: where this PC hosts the project now, as a link and a code, for
   * a member whose address changed while this PC's did too (so neither side can find the other by itself).
   */
  async reconnectLink(projectId: string): Promise<CollabReconnectLink> {
    this.hostOf(projectId);
    const read = async () => {
      const r = await this.supervisor.request('net.status', {}, this.deadline('net.status')).catch(() => null);
      return { addrs: r?.ok ? r.reach?.addresses ?? [] : [], peer: r?.ok ? r.peerId : null };
    };
    let { addrs, peer } = await read();
    if (!addrs.length && this.needsNetwork() && this.engineState === 'ready') {
      // nothing listens though the project needs it (a listen that failed): the configuration is sent again, which makes
      // the engine try its listen again, and the answer is read once more, for a few seconds, before refusing
      this.configuredKey = null;
      this.configuredStamp = null;
      await this.serial(() => this.configure()).catch((error) => this.noteError(error));
      for (let i = 0; i < 12 && !addrs.length; i++) { await new Promise((r) => setTimeout(r, 500)); ({ addrs, peer } = await read()); }
    }
    const packed = peer && addrs.length ? packReconnect(projectId, peer, addrs) : null;
    if (!packed) throw new CollabRouteError('This PC is not reachable right now (nothing is listening for this project), so there is no reconnect link to give. Open the project, then try again.', 'NO_ROUTE', 409);
    return { link: compactLink(packed), code: compactCode(packed), addresses: Math.min(addrs.length, 8) };
  }

  /** Package Z2, POST /api/collab/join/reconnect: a host's reconnect link for a project this PC holds: tries the host there now. */
  async reconnect(input: CollabReconnectInput): Promise<CollabReconnectAnswer> {
    this.rateLimit('join-preview');
    const read = readJoinInput(input.text);
    if (!read.ok) throw new CollabRouteError(read.detail, read.code === 'typo' ? 'INVITATION_TYPO' : 'INVITATION_MALFORMED', 400);
    if (read.kind !== 'reconnect') throw new CollabRouteError('This is an invitation, not a reconnect link: join with it instead.', 'BAD_REQUEST', 400);
    const { entry, record } = this.known(read.projectId);
    if ((entry?.role ?? record?.role) !== 'replica' || (record?.hostDeviceId && record.hostDeviceId !== read.host.peerId)) {
      throw new CollabRouteError('This PC is not a member of that project through that host, so the link cannot be used here.', 'NOT_JOINED', 409);
    }
    return this.retry(read.projectId, read.host.addrs);
  }

  /** POST /api/collab/join/preview: what joining would do. Connects to nothing and keeps nothing. */
  async previewJoin(input: CollabJoinPreviewInput): Promise<CollabJoinPreview> {
    const inv = await this.readInvitation(input.text, 'join-preview');
    const held = this.view.projects.get(inv.projectId)?.role ?? this.table.get(inv.projectId)?.role ?? null;
    const name = inv.projectLabel ?? null;
    return {
      projectId: inv.projectId, name, inviter: { ...inv.inviter }, hostDeviceId: inv.host.peerId, role: inv.role, expiresAt: inv.expiresAt, code: inv.code,
      routes: { addresses: inv.host.addrs.length, relay: !!inv.host.rendezvous },
      // each host address with what kind it is, so one aimed at this PC's own loopback looks different (item H)
      hostAddresses: inv.host.addrs.slice(0, 8).map((a) => { const c = classifyAddress(a); return { address: c.address, kind: c.kind }; }),
      alreadyHeld: held, identity: this.gateQuick(),
      what: [
        `Lattice Aspect connects to the host this invitation names${inv.host.rendezvous ? ', finding it through the relay service if it is not reachable directly' : ''}, and joins${name ? ` “${name}”` : ''} as a ${inv.role}.`,
        'Compare the code with the one the person who invited you reads out. If they differ, do not join.',
        'The project\'s shared record is kept on this PC, beside the local project you choose. Nothing in that folder is changed or run, and nothing of yours is shared.',
        COLLAB_CONTENT_NOTE.note,
      ],
    };
  }

  private checkDestination(d: CollabJoinInput['destination']): { kind: 'new'; name: string; folder: string; missing: boolean } | { kind: 'attach'; project: Project } {
    if (d.kind === 'attach') {
      const project = this.localProject(d.localProjectId);
      const attached = this.table.byLocal(project.id);
      if (attached) throw new CollabRouteError(`“${project.name}” is already attached to a shared project.`, 'ALREADY_ATTACHED', 409);
      return { kind: 'attach', project };
    }
    const problem = this.ports?.rootProblem(d.folder);
    if (problem) throw new CollabRouteError(problem, 'BAD_REQUEST', 400);
    const abs = path.resolve(d.folder);
    const missing = !fs.existsSync(abs);
    if (missing && !fs.existsSync(path.dirname(abs))) throw new CollabRouteError(`The folder that would hold ${abs} does not exist. Choose a folder that exists, or one inside it.`, 'BAD_REQUEST', 400);
    return { kind: 'new', name: d.name, folder: d.folder, missing };
  }

  /** POST /api/collab/join: starts the join and answers at once; nothing local is made unless the engine took the join. */
  join(input: CollabJoinInput): Promise<CollabJoinAnswer> {
    return this.once('join', input.requestKey, input, async () => {
      const inv = await this.readInvitation(input.text, 'join');
      // a record still waiting for its removal is not a project held here: the engine finishes that forget before the join
      const prior = this.table.get(inv.projectId);
      const before = prior?.forgetting ? undefined : prior;
      if (before?.role === 'host' || this.view.projects.get(inv.projectId)?.role === 'host') throw new CollabRouteError('This PC is that project\'s host.', 'OWN_PROJECT', 409);
      if (before?.requestKey === input.requestKey && !before.intent) return { projectId: inv.projectId, localProjectId: before.localProjectId, state: this.view.projects.get(inv.projectId)?.state ?? 'connecting', stateLabel: stateLabel(this.view.projects.get(inv.projectId)?.state ?? 'connecting') };
      // a second attempt at a project joined before goes into the same local project
      const destination = before?.localProjectId ? null : this.checkDestination(input.destination);
      if (before?.localProjectId && !(input.destination.kind === 'attach' && input.destination.localProjectId === before.localProjectId)) {
        throw new CollabRouteError('This shared project is already attached to a local project here: join again into that one, or forget it first.', 'ALREADY_ATTACHED', 409);
      }
      await this.gate();
      this.table.assertWritable();
      const name = inv.projectLabel ?? (destination?.kind === 'new' ? destination.name : before?.name ?? null);
      // the intent first (item F): the engine may hold the project from the moment it is asked, so the side table knows of
      // it before then; completed below, removed if the engine refuses, settled from the engine's list at the next start
      const wroteIntent = !before;
      if (wroteIntent) this.table.put({ sharedProjectId: inv.projectId, localProjectId: null, role: 'replica', memberRole: inv.role, name, hostDeviceId: inv.host.peerId, requestKey: input.requestKey, othersJoined: true, intent: 'join' });
      this.intent += 1;
      let joined: Ok<'project.join'>;
      let recovered = false;
      const listedReplica = async () => {
        const listed = await this.supervisor.request('project.list', {}, this.deadline('project.list'));
        return listed.ok ? listed.projects.find((p) => p.projectId === inv.projectId && p.role === 'replica') ?? null : undefined;
      };
      const longText = await this.longText(input.text);
      try {
        await this.serial(() => this.configure());
        joined = await this.inDoubt('join', inv.projectId, () => this.ask('project.join', { text: longText, requestKey: input.requestKey }, { provide: true }), async () => {
          // the invitation names the project: listed by the engine, the join was made (and its local side is made now as it
          // would have been); not listed, it was not
          const found = await listedReplica();
          if (found === undefined) return 'unknown';
          if (!found) return 'not-made';
          recovered = true;
          return { made: { ok: true as const, projectId: found.projectId, state: found.ended?.state ?? found.state } };
        });
      } catch (error) {
        // the engine already holds it (a join whose local side never finished): its local side is finished now
        const found = error instanceof CollabRouteError && error.code === 'ALREADY_JOINED' && !before?.localProjectId ? await listedReplica().catch(() => undefined) : undefined;
        if (found) { joined = { ok: true, projectId: found.projectId, state: found.ended?.state ?? found.state }; recovered = true; }
        else {
          // refused, or not made: nothing is held, so the intent goes; could not tell: it stays for the next start to settle
          const unknown = error instanceof CollabRouteError && error.extra.inDoubt?.outcome === 'unknown';
          if (wroteIntent && !unknown) { try { this.table.remove(inv.projectId); } catch { /* settled at the next start */ } }
          throw error;
        }
      } finally {
        // the network need went down whatever happened: the configuration follows at once (the first review, item A)
        this.intent -= 1;
        await this.serial(() => this.configure()).catch((error) => this.noteError(error));
      }
      let localProjectId = before?.localProjectId ?? null, failure: unknown = null;
      if (destination) {
        try { localProjectId = await this.makeLocal(destination); } catch (error) { failure = error; }
      }
      this.table.put({ sharedProjectId: joined.projectId, localProjectId, role: 'replica', memberRole: inv.role, name, hostDeviceId: inv.host.peerId, requestKey: input.requestKey, othersJoined: true });
      void this.serial(async () => { await this.refreshList().catch(() => undefined); await this.configure().catch((error) => this.noteError(error)); });
      this.markDirty(joined.projectId);
      this.feed.change('projects');
      if (failure) throw new CollabRouteError(cut(`The join has started, but the local project could not be made${this.reasonOf(failure)}. Attach the shared project to a local project from its entry.`, 500), 'LOCAL_PROJECT_FAILED', 409);
      const out: CollabJoinAnswer = { projectId: joined.projectId, localProjectId, state: joined.state, stateLabel: stateLabel(joined.state) };
      // a re-join after access was removed keeps the person's never-accepted changes as drafts (the binding's third fix
      // pass): the page says how many
      if (joined.keptDrafts) out.keptDrafts = joined.keptDrafts;
      return recovered ? { ...out, recovered } : out;
    });
  }

  /** Why something failed, for a sentence: an operating-system error's message carries paths, so it is not repeated. */
  private reasonOf(error: unknown): string {
    if (isOsError(error)) return ' (a file or folder could not be written just now)';
    const message = (error as Error)?.message;
    return message ? `: ${cut(String(message), 300)}` : '';
  }

  /**
   * The local side of a shared project: an existing local project, checked again under its lock, or a new one in a folder
   * (made empty when it is not there yet) through createProject. One at a time per local project or folder (item F).
   */
  private makeLocal(destination: { kind: 'new'; name: string; folder: string; missing: boolean } | { kind: 'attach'; project: Project }): Promise<string> {
    const lock = destination.kind === 'attach' ? `local:${destination.project.id}` : `folder:${path.resolve(destination.folder).toLowerCase()}`;
    return this.withLocal(lock, async () => {
      if (destination.kind === 'attach') {
        if (this.table.byLocal(destination.project.id)) throw new CollabRouteError(`“${destination.project.name}” is already attached to a shared project.`, 'ALREADY_ATTACHED', 409);
        return destination.project.id;
      }
      if (destination.missing && !fs.existsSync(path.resolve(destination.folder))) fs.mkdirSync(path.resolve(destination.folder));
      return this.requirePorts().createProject({ name: destination.name, rootPath: destination.folder }).id;
    });
  }

  /**
   * POST /api/collab/projects/:id/attach: a shared project this PC holds that no local project carries (a join whose local
   * side failed, or one the start found in the engine's list) is attached to an existing local project, or a new one in a
   * folder. Refused through the remote door, as every change that is not taking access away.
   */
  async attachProject(projectId: string, destination: CollabJoinInput['destination']): Promise<CollabAttachAnswer> {
    const { entry, record } = this.known(projectId);
    if (record?.localProjectId) throw new CollabRouteError('This shared project is already attached to a local project here.', 'ALREADY_ATTACHED', 409);
    this.table.assertWritable();
    const checked = this.checkDestination(destination);
    const localProjectId = await this.makeLocal(checked);
    const role = record?.role ?? entry?.role ?? 'replica';
    this.table.put({
      sharedProjectId: projectId, localProjectId, role, memberRole: record?.memberRole ?? (role === 'host' ? 'owner' : null),
      name: record?.name ?? entry?.label ?? (checked.kind === 'new' ? checked.name : null),
      hostDeviceId: record?.hostDeviceId ?? (role === 'host' ? this.thisDevice() : null), requestKey: record?.requestKey ?? null,
    });
    this.feed.change('projects');
    this.feed.change('project', projectId);
    return { projectId, localProjectId, localName: this.localProjects().get(localProjectId)?.name ?? (checked.kind === 'new' ? checked.name : '') };
  }

  /**
   * At each engine start (item F): the side table is put right from the engine's list, which is the truth. A join intent
   * the engine holds is kept (not attached yet, when its local side never finished); one it does not hold goes. A project
   * the engine holds that the table lacks is adopted, not attached to a local project yet. Nothing is written when both
   * agree (an installation with nothing shared writes nothing).
   */
  private repair(listed: readonly { projectId: string; role: 'host' | 'replica'; label: string | null }[]): void {
    if (!this.table.writable()) return;
    const held = new Map(listed.map((p) => [p.projectId, p]));
    try {
      for (const rec of this.table.list()) {
        if (!rec.intent) continue;
        if (held.has(rec.sharedProjectId)) this.table.update(rec.sharedProjectId, (r) => { const { intent: _i, ...rest } = r; return { ...rest, ...(rest.localProjectId ? {} : { adopted: true }) }; });
        else this.table.remove(rec.sharedProjectId);
      }
      const known = new Set(this.table.list().map((r) => r.sharedProjectId));
      for (const p of listed) {
        if (known.has(p.projectId)) continue;
        this.table.put({ sharedProjectId: p.projectId, localProjectId: null, role: p.role, memberRole: p.role === 'host' ? 'owner' : null, name: p.label, hostDeviceId: p.role === 'host' ? this.thisDevice() : null, requestKey: null, adopted: true });
      }
    } catch (error) { this.noteError(error); }
  }

  private requirePorts(): CollabPorts {
    if (!this.ports) throw new CollabRouteError('Shared projects is not attached to the app yet.', 'ENGINE_NOT_RUNNING', 503);
    return this.ports;
  }

  /** After a leave, a forget or a close: the view and the configuration follow, and an engine with nothing open drops the key. */
  private async afterProjectChange(): Promise<void> {
    await this.serial(async () => {
      await this.refreshList().catch(() => undefined);
      await this.configure().catch((error) => this.noteError(error));
      if (![...this.view.projects.values()].some((p) => p.open) && this.engineState === 'ready') {
        await this.supervisor.request('identity.forget', { reason: 'No shared project is open.' }, this.deadline('identity.forget')).catch(() => undefined);
      }
    });
    this.feed.change('projects');
  }

  /** POST /api/collab/projects/:id/leave: stop syncing; membership and the local copy stay, and it is not reopened at start. */
  async leave(projectId: string): Promise<CollabLeaveAnswer> {
    this.known(projectId);
    const r = await this.ask('project.leave', { projectId });
    this.view.markClosed(projectId);
    await this.afterProjectChange();
    // a hosted project others hold through this PC still closes (the binding's third fix pass); the answer says how many
    // wait for it to be opened again here
    const otherMembers = r.otherMembers ?? 0;
    return { projectId, left: r.left, otherMembers, note: otherMembers ? othersWaitText(otherMembers) : null };
  }

  /** POST /api/collab/projects/:id/open: syncs a project again that was left. */
  async open(projectId: string): Promise<CollabOpenAnswer> {
    const { entry } = this.known(projectId);
    // an ended project (access removed, or a join that never completed) cannot be opened again: the engine refuses it
    // (second fix pass), so the route says where it stands, as a state with forgetting as the action, not as a failure
    if (entry?.ended) return this.endedAnswer(projectId, entry.ended);
    await this.gate();
    this.intent += 1;
    let r: Ok<'project.open'>;
    try {
      await this.serial(() => this.configure());
      r = await this.ask('project.open', { projectId }, { provide: true });
    } catch (error) {
      if (!(error instanceof CollabRouteError) || (error.code !== 'ACCESS_REMOVED' && error.code !== 'NOT_OPEN')) throw error;
      // the view had not heard it ended yet: read the list, which carries the end and its reason
      await this.serial(() => this.refreshList()).catch(() => undefined);
      const ended = this.view.projects.get(projectId)?.ended ?? (error.code === 'ACCESS_REMOVED' ? { state: 'access-removed', code: null, at: this.now() } : null);
      if (!ended) throw error;
      this.feed.change('project', projectId);
      return this.endedAnswer(projectId, ended);
    } finally {
      // the need went down whatever happened: the list first (an opened project counts as held from it), then the
      // configuration, awaited, so a refused or timed-out open never leaves the engine listening (the first review, item A)
      this.intent -= 1;
      await this.serial(async () => { await this.refreshList().catch(() => undefined); await this.configure(); }).catch((error) => this.noteError(error));
    }
    this.markDirty(projectId);
    return { projectId, state: r.state, stateLabel: stateLabel(r.state), opened: true, ended: null, endedReason: null, endedAction: null };
  }

  private endedAnswer(projectId: string, ended: { state: string; code: string | null; at: number }): CollabOpenAnswer {
    return { projectId, state: ended.state, stateLabel: stateLabel(ended.state), opened: false, ended: { ...ended }, endedReason: endedReason(ended), endedAction: 'forget' };
  }

  /** POST /api/collab/projects/:id/retry: a joined project tries its host again now. */
  async retry(projectId: string, addrs?: string[]): Promise<{ projectId: string; state: string; stateLabel: string }> {
    const { entry, record } = this.known(projectId);
    if ((entry?.role ?? record?.role) !== 'replica') throw new CollabRouteError('Only a project joined from another device tries its host again.', 'NOT_JOINED', 409);
    await this.gate();
    this.intent += 1;
    let r: Ok<'project.retry'>;
    try {
      await this.serial(() => this.configure());
      r = await this.ask('project.retry', { projectId, ...(addrs?.length ? { addrs: addrs.slice(0, 8) } : {}) }, { provide: true });
    } finally {
      // as for open: the configuration follows the lowered need on every way out (item A)
      this.intent -= 1;
      await this.serial(() => this.configure()).catch((error) => this.noteError(error));
    }
    this.markDirty(projectId);
    return { projectId, state: r.state, stateLabel: stateLabel(r.state) };
  }

  /**
   * POST /api/collab/projects/:id/forget: removes this PC's copy of the shared project (never a hosted one with other
   * members: the engine refuses it). The local project and its folder stay as they are.
   */
  async forget(projectId: string, confirm: string, strand?: readonly string[]): Promise<CollabForgetAnswer> {
    const { record } = this.known(projectId, { forgetting: true });
    if (confirm !== projectId) throw new CollabRouteError('Forgetting removes this PC\'s copy of the shared project: repeat its id to confirm.', 'CONFIRM_REQUIRED', 409);
    this.table.assertWritable();
    let forgotten = true;
    try {
      // `strand` only as the person sent it after the second confirm: the engine refuses DEVICES_STRANDED (with the
      // devices) until it names every one of this person's other devices that hold the project
      const r = await this.ask('project.forget', { projectId, confirm, ...(strand?.length ? { strand: [...strand] } : {}) });
      forgotten = r.forgotten;
    } catch (error) {
      // a record of a project the engine never held (a join that never started), or one whose removal the engine has
      // since finished, is simply let go
      if (!(error instanceof CollabRouteError && error.code === 'NOT_FOUND')) throw error;
    }
    // removal deferred (a file in use): the engine never reopens or lists it again, and finishes at its next start; the
    // record stays, marked, until the engine confirms (refresh, after that start), so nothing here forgets it early
    if (forgotten) this.table.remove(projectId);
    else if (record) this.table.update(projectId, (r) => ({ ...r, forgetting: true }));
    this.view.projects.delete(projectId);
    await this.afterProjectChange();
    return { projectId, forgotten, localProjectId: record?.localProjectId ?? null, deferred: !forgotten, note: forgotten ? null : FORGET_DEFERRED_TEXT };
  }

  /**
   * Forgets begun earlier whose folder the engine could not remove: asked again after the engine started (a repeated
   * forget of one being forgotten finishes it, and `not-found` means its start already did). The record goes only then.
   */
  private async finishForgets(): Promise<void> {
    for (const rec of this.table.list().filter((r) => r.forgetting)) {
      try {
        const r = await this.supervisor.request('project.forget', { projectId: rec.sharedProjectId, confirm: rec.sharedProjectId }, this.deadline('project.forget'));
        if ((r.ok && r.forgotten) || (!r.ok && r.code === 'not-found')) this.table.remove(rec.sharedProjectId);
      } catch { /* the engine went away: its next start asks again */ }
    }
  }

  /** POST /api/collab/connection: kept, and told to the engine only while a project needs the network. */
  async saveConnection(input: CollabConnectionInput): Promise<CollabConnectionView> {
    const settings = checkConnection(input, this.interfaces(), this.rendezvousRules());
    this.connection.save(settings);
    this.feed.change('connection');
    await this.serial(() => this.configure());
    if (this.view.network) void this.applyNearby(this.view.network.mode, this.view.network.reason);
    else this.nearbyStatus = { state: settings.nearby ? 'waiting' : 'off', note: settings.nearby ? NEARBY_WAITING_TEXT : null };
    return this.connectionView();
  }

  /** POST /api/collab/connection/grant: kept with SecretStore under its own file and entropy label; answered only as set or not set. */
  async setGrant(grant: string | null): Promise<{ grant: 'set' | 'not set' }> {
    this.connection.assertWritable();
    const store = this.grant();
    try {
      if (grant === null) store.clear();
      else {
        // the collab folder's marker before the first file in it, as every write here does
        if (ensureMarker(path.join(this.o.dataDir, 'collab')).state === 'newer') throw new CollabRouteError('Shared projects data on this PC was written by a newer version of Lattice Aspect, so this version changes none of it.', 'READ_ONLY', 403);
        await store.save(grant);
      }
    } catch (error) {
      // a file Windows holds: busy, with no path (item G)
      throw osRefusal(error);
    }
    this.feed.change('connection');
    await this.serial(() => this.configure()).catch((error) => this.noteError(error));
    return { grant: grant === null ? 'not set' : 'set' };
  }

  // ---------------------------------------------------------------- stop

  /**
   * The service stops (server/start.ts, before the process scope ends whatever is left): the engine is asked to close
   * every open project first (so members are told, within a few seconds in all), then it is stopped; the keys held in
   * memory go too.
   */
  stop(): Promise<void> {
    this.stopping ??= (async () => {
      try {
        if (this.engineState === 'ready') {
          const until = Date.now() + STOP_CLOSE_MS;
          const left = () => Math.max(1, until - Date.now());
          let open = [...this.view.projects.values()].filter((p) => p.open).map((p) => p.projectId);
          const listed = await this.supervisor.request('project.list', {}, Math.min(left(), 1500)).catch(() => null);
          if (listed?.ok) open = listed.projects.filter((p) => p.open).map((p) => p.projectId);
          for (const projectId of open) {
            if (Date.now() >= until) break;
            await this.supervisor.request('project.close', { projectId }, Math.min(left(), this.deadline('project.close') ?? 3000)).catch(() => undefined);
          }
        }
        await this.supervisor.stop('Lattice Aspect is closing.');
      } finally {
        for (const fn of this.stopHooks) { try { fn(); } catch { /* a part that stops with the module stops by itself */ } } // package 5B
        if (this.dirtyTimer) { clearTimeout(this.dirtyTimer); this.dirtyTimer = null; }
        if (this.reconcileTimer) { clearInterval(this.reconcileTimer); this.reconcileTimer = null; }
        this.feed.close();
        await this.identity.lock();
      }
    })();
    return this.stopping;
  }
}

export type { CollabChange } from './projects/view.js';
export type { CollabNotice } from './projects/notices.js';
