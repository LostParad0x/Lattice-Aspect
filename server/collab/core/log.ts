import { DEFAULT_POLICY } from '../../../shared/collab/access.js';
import { COLLAB_LIMITS } from '../../../shared/collab/limits.js';
import { PROJECT_SCOPE, agentKey, commandKey, targetKey, type DeviceId, type IncarnationId, type SharedProjectId } from '../../../shared/collab/ids.js';
import { delegationBodySchema, type Command, type CommandOutcome, type EventActor, type LogEvent, type RejectCode, type Refusal, type RefuseCode } from '../../../shared/collab/protocol.js';
import { PROJECT_STATE_VERSION, type ProjectState } from '../../../shared/collab/records.js';
import { accessFingerprint, activeMember, effectiveAccess, type AccessRequest } from './access.js';
import { canonicalBytes, sha256Hex } from './bytes.js';
import { coreRegistry, pruneClosed } from './commands.js';
import { refuse, verifyEnvelope, type SignedEnvelope } from './envelope.js';
import { openStatement } from './identity.js';
import { dict, hardenState, own } from './maps.js';
import type { AccessNeed, CommandRegistry } from './registry.js';
import type { CollabLogStore, StoredOutcome } from './store.js';

/**
 * The project log's state machine (docs/collab/ARCHITECTURE.md, decisions 2, 8 and 10; BRIEF.md 6.3). It runs on the
 * host: it checks a signed command (schema, actor, device, authority, deduplication horizon, payload, the command type's
 * own rules, the one effective-access function, then the target revision), appends the event with its sequence, causal
 * reference, content hash and resulting revision, and stores the outcome with it in one write. A retry of the same
 * command returns the stored outcome and appends nothing. Order is the sequence: no timestamp orders anything here.
 */

export interface ProjectLogOptions {
  /** This device. Commands are accepted only while it is the project's host. */
  localDeviceId: DeviceId;
  registry?: CommandRegistry;
  skewMs?: number;
  /** Save a snapshot every this many accepted events (default 256). */
  snapshotEvery?: number;
}

export type SubmitResult =
  | { kind: 'outcome'; outcome: CommandOutcome; duplicate: boolean; event: LogEvent | null }
  | { kind: 'refused'; refusal: Refusal };

/** SHA-256 over the canonical JSON of every field of the event except its hash. */
export function eventHash(event: Omit<LogEvent, 'hash'> & { hash?: string }): string {
  return sha256Hex(canonicalBytes({ ...event, hash: undefined }));
}

/** The state of a project before its first event: no members, its first host and lineage. */
export function emptyState(input: { projectId: SharedProjectId; incarnationId: IncarnationId; epoch: number; hostDeviceId: DeviceId }): ProjectState {
  return {
    version: PROJECT_STATE_VERSION, projectId: input.projectId, name: '', lifecycle: 'active',
    authority: { incarnationId: input.incarnationId, epoch: input.epoch, hostDeviceId: input.hostDeviceId, checkpoint: null },
    head: { seq: 0, hash: null }, revisions: dict(), recentCommands: dict(), resources: dict(), invitations: dict(), transfer: null, unknownTypes: [], ext: dict(),
    members: dict(), scopes: dict(), grants: dict(), agents: dict(), devices: dict(), revocations: dict(), policy: { ...DEFAULT_POLICY },
  };
}

const REPLAY_PAGE = 500;
/** How often (in events) entries past the replay horizon are dropped from `recentCommands`. */
const PRUNE_STEP = 1024;
/** The fixed answer to a fault while checking: the peer learns that it happened, never what it was. */
const HOST_ERROR_DETAIL = 'The host could not check this command; nothing was stored. Try again later.';

/** An event's command key (`<deviceId>/<commandId>#<commandHash>`), unique per event. */
export const eventCommandKey = (dedupKey: string, commandHash: string): string => `${dedupKey}#${commandHash}`;
/** The deduplication key (`<deviceId>/<commandId>`) inside an event's command key. */
export const dedupKeyOf = (eventKey: string): string => { const at = eventKey.indexOf('#'); return at < 0 ? eventKey : eventKey.slice(0, at); };
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * The state with the sending device's record as the command's own delegation shows it (already checked: valid, not
 * revoked, not older than the record). Used only to decide access; the record itself is updated from the event.
 */
function withPresentedDelegation(state: ProjectState, actor: EventActor): ProjectState {
  const rec = own(state.devices, actor.deviceId);
  if (rec && (rec.personId !== actor.personId || rec.delegationSeq > actor.delegationSeq)) return state;
  const devices = dict(state.devices);
  devices[actor.deviceId] = rec
    ? { ...rec, delegationSeq: actor.delegationSeq, notAfter: actor.delegationNotAfter }
    : { deviceId: actor.deviceId, personId: actor.personId, delegationSeq: actor.delegationSeq, notAfter: actor.delegationNotAfter, label: null, firstSeq: state.head.seq + 1, lastSeq: state.head.seq + 1 };
  return { ...state, devices };
}

/** What checking a command came to, before anything is written. */
type Checked =
  | { kind: 'answer'; result: SubmitResult }
  | { kind: 'store-rejection'; stored: StoredOutcome }
  | { kind: 'accept'; working: ProjectState; event: LogEvent; stored: StoredOutcome };

export class ProjectLog {
  private current: ProjectState | null = null;
  private readOnly: string | null = null;
  private floor = 0;
  private sinceSnapshot = 0;
  readonly registry: CommandRegistry;
  // explicit fields, not parameter properties: the engine runs from source with type stripping alone (package 2D)
  private readonly store: CollabLogStore;
  private readonly options: ProjectLogOptions;

  private constructor(store: CollabLogStore, options: ProjectLogOptions) {
    this.store = store;
    this.options = options;
    this.registry = options.registry ?? coreRegistry();
  }

  /** Opens a project's log: the newest snapshot of this state version, then every event after it, checked link by link. */
  static open(store: CollabLogStore, options: ProjectLogOptions): ProjectLog {
    const log = new ProjectLog(store, options);
    log.load();
    return log;
  }

  /** The project's state, or null before it exists. Read it; never change it. */
  get state(): Readonly<ProjectState> | null { return this.current; }
  /** Why the log takes no commands, when it takes none (an unknown event type, a broken chain). */
  get readOnlyReason(): string | null { return this.readOnly; }
  get dedupFloorSeq(): number { return this.floor; }

  private load(): void {
    const loaded = this.store.load();
    this.floor = loaded.dedupFloorSeq;
    // a snapshot that went through JSON or a clone has ordinary objects for maps again: harden them before any lookup
    let state = loaded.snapshot && loaded.snapshot.version === PROJECT_STATE_VERSION ? hardenState(loaded.snapshot) : null;
    for (;;) {
      const events = this.store.readEvents(state?.head.seq ?? 0, REPLAY_PAGE);
      for (const e of events) {
        if (!state) {
          if (e.seq !== 1 || e.type !== 'project.create') { this.readOnly = 'The log does not start with the creation of the project.'; break; }
          state = emptyState({ projectId: e.projectId, incarnationId: e.incarnationId, epoch: e.epoch, hostDeviceId: e.actor.deviceId });
        }
        if (e.seq !== state.head.seq + 1 || e.prevHash !== state.head.hash || eventHash(e) !== e.hash) {
          this.readOnly = `The log is broken at event ${e.seq}: it does not follow the event before it.`;
          break;
        }
        try {
          this.apply(state, e);
        } catch (error) {
          this.readOnly = `Replaying event ${e.seq} failed: ${messageOf(error)}`;
          break;
        }
      }
      if (this.readOnly || events.length < REPLAY_PAGE) break;
    }
    this.current = state;
    if (!this.readOnly && state?.unknownTypes.length) this.readOnly = `The log holds events of types this version does not know (${state.unknownTypes.join(', ')}); they are kept, and the project opens read-only until the app is updated.`;
  }

  /** Applies one event, live or on replay: the type's reduce, then what every event changes (revision, device, access, head). */
  private apply(state: ProjectState, event: LogEvent): void {
    const spec = this.registry.get(event.type);
    // the revision first, so a reduce that prunes its own target takes the revision with it and the map stays bounded
    state.revisions[targetKey(event.target)] = event.revision;
    if (event.grantId) {
      // a one-action grant is used up by the first accepted command under it, recorded with that command's event
      const g = own(state.grants, event.grantId);
      if (g && g.duration.kind === 'once' && !g.usedBy) Object.assign(g, { usedBy: event.commandKey, usedSeq: event.seq });
    }
    if (spec) spec.reduce(state, event);
    else if (!state.unknownTypes.includes(event.type)) state.unknownTypes.push(event.type);
    if (event.grantId) pruneClosed(state);
    const a = event.actor, rec = own(state.devices, a.deviceId);
    if (!rec) state.devices[a.deviceId] = { deviceId: a.deviceId, personId: a.personId, delegationSeq: a.delegationSeq, notAfter: a.delegationNotAfter, label: null, firstSeq: event.seq, lastSeq: event.seq };
    else if (rec.personId === a.personId) {
      // a device belongs to the first person it acted for; the host refuses anyone else's commands from it
      rec.lastSeq = event.seq;
      if (a.delegationSeq >= rec.delegationSeq) Object.assign(rec, { delegationSeq: a.delegationSeq, notAfter: a.delegationNotAfter });
    }
    if (event.commandKey && event.commandHash) {
      // remembered for the replay horizon by its deduplication key, whatever compaction drops. Entries are in sequence
      // order; the ones past the horizon are dropped every PRUNE_STEP events (looked up, they already count as absent),
      // so keeping the map costs nothing per event.
      state.recentCommands[dedupKeyOf(event.commandKey)] = { hash: event.commandHash, seq: event.seq };
      if (event.seq % PRUNE_STEP === 0) {
        for (const key of Object.keys(state.recentCommands)) {
          if (state.recentCommands[key]!.seq > event.seq - COLLAB_LIMITS.replayHorizonEvents) break;
          delete state.recentCommands[key];
        }
      }
    }
    if (spec?.affectsAccess) {
      for (const m of Object.values(state.members)) {
        const fp = accessFingerprint(state, m.personId);
        if (fp !== m.accessFingerprint) { m.accessRevision += 1; m.accessFingerprint = fp; }
      }
    }
    state.head = { seq: event.seq, hash: event.hash };
  }

  private refused(code: RefuseCode, detail: string, reconcile = false): Checked {
    return { kind: 'answer', result: { kind: 'refused', refusal: refuse(code, detail, reconcile) } };
  }

  /** Checks one signed command from an authenticated peer and, if it passes, appends its event. Never throws for a bad command. */
  submit(input: { envelope: SignedEnvelope; transportPeer: DeviceId; now: number }): SubmitResult {
    if (this.readOnly) return { kind: 'refused', refusal: refuse('read-only', this.readOnly) };
    let checked: Checked;
    try {
      checked = this.check(input);
    } catch {
      // a fault while checking (in a command type, or reading the store), whatever was thrown: nothing was written and
      // nothing changed, and the peer gets a fixed code and sentence, never the fault's own text
      return { kind: 'refused', refusal: refuse('host-error', HOST_ERROR_DETAIL) };
    }
    if (checked.kind === 'answer') return checked.result;
    // one write: if it fails nothing is stored and the state has not changed, so the command can simply be sent again
    if (checked.kind === 'store-rejection') {
      this.store.commit({ outcome: checked.stored, event: null });
      return { kind: 'outcome', outcome: checked.stored.outcome, duplicate: false, event: null };
    }
    const { working, event, stored } = checked;
    this.store.commit({ outcome: stored, event });
    try {
      this.apply(working, event);
    } catch (error) {
      // the event is stored but the state may be half changed: take no more commands; reopening replays from the store
      this.readOnly = `Applying event ${event.seq} failed: ${messageOf(error)}`;
      return { kind: 'outcome', outcome: stored.outcome, duplicate: false, event };
    }
    this.current = working;
    if (++this.sinceSnapshot >= (this.options.snapshotEvery ?? 256)) this.snapshot();
    return { kind: 'outcome', outcome: stored.outcome, duplicate: false, event };
  }

  private check(input: { envelope: SignedEnvelope; transportPeer: DeviceId; now: number }): Checked {
    const state = this.current;
    const verified = verifyEnvelope(input.envelope, {
      transportPeer: input.transportPeer, now: input.now, skewMs: this.options.skewMs,
      revocationOf: (p) => (state ? own(state.revocations, p) : undefined),
      agentOffered: (ref) => { const o = state ? own(state.agents, agentKey(ref)) : undefined; return !!o && !o.withdrawn && o.ref.personId === ref.personId; },
    });
    if (!verified.ok) {
      // a delegation below the floor this host knows for its person gets the floor, so the key holder can re-issue above it
      if (verified.refusal.code === 'device-revoked' && state) {
        const opened = openStatement(input.envelope.delegation, delegationBodySchema);
        const known = opened.ok ? own(state.revocations, opened.body.personId) : undefined;
        if (opened.ok && known && opened.body.seq < known.floorSeq) {
          return { kind: 'answer', result: { kind: 'refused', refusal: { ...refuse('floor-too-low', `This device's delegation is below the floor this project knows for its person (${known.floorSeq}); re-issue the floor and the delegation above it with the person key.`), floor: known.floorSeq } } };
        }
      }
      return { kind: 'answer', result: { kind: 'refused', refusal: verified.refusal } };
    }
    const { command, commandHash, actor } = verified;
    const key = commandKey(actor.deviceId, command.commandId);
    const eventKey = eventCommandKey(key, commandHash);

    // a retry: the stored outcome, whatever has changed since (a later epoch, a lost grant), and nothing appended
    const stored = this.store.readOutcome(key);
    if (stored) {
      if (stored.commandHash !== commandHash) return this.refused('command-id-reused', 'This device already sent a different command with this id.');
      return { kind: 'answer', result: { kind: 'outcome', outcome: stored.outcome, duplicate: true, event: null } };
    }
    // the outcome may be compacted away, but an accepted command's id and hash are kept for the replay horizon; an entry
    // older than the horizon still waiting to be dropped counts as absent, so the horizon is exact
    const recent = state ? own(state.recentCommands, key) : undefined;
    if (recent && state && recent.seq > state.head.seq - COLLAB_LIMITS.replayHorizonEvents) {
      if (recent.hash !== commandHash) return this.refused('command-id-reused', 'This device already sent a different command with this id.');
      const [e] = this.store.readEvents(recent.seq - 1, 1);
      if (!e || (e.commandKey !== eventKey && e.commandKey !== key)) return this.refused('too-old', 'This command was accepted before; reconcile from a snapshot.', true);
      return { kind: 'answer', result: { kind: 'outcome', outcome: { status: 'accepted', commandKey: key, seq: e.seq, eventHash: e.hash, target: { ...e.target }, revision: e.revision }, duplicate: true, event: null } };
    }

    let working: ProjectState;
    if (!state) {
      if (command.type !== 'project.create') return this.refused('unknown-project', 'This device does not host that project.');
      if (command.authorityEpoch !== 1 || command.basisSeq !== 0) return this.refused('malformed', 'A project starts at epoch 1 with nothing before it.');
      if (actor.deviceId !== this.options.localDeviceId) return this.refused('not-host', 'A project is created on the device that first hosts it.');
      working = emptyState({ projectId: command.projectId, incarnationId: command.incarnationId, epoch: 1, hostDeviceId: actor.deviceId });
    } else {
      // a device acts for one person for the life of the project, and its newest delegation the project saw counts
      const rec = own(state.devices, actor.deviceId);
      if (rec && rec.personId !== actor.personId) return this.refused('bad-delegation', 'This device acts for another person in this project.');
      if (rec && verified.delegation.seq < rec.delegationSeq) return this.refused('bad-delegation', 'A newer delegation for this device is known here; send that one.');
      if (command.projectId !== state.projectId) return this.refused('wrong-project', 'The command is for another project.');
      if (command.incarnationId !== state.authority.incarnationId) return this.refused('stale-incarnation', 'The project was recovered into a new lineage since this command was made.', true);
      if (command.authorityEpoch < state.authority.epoch) return this.refused('stale-epoch', 'Hosting moved since this command was made.', true);
      if (command.authorityEpoch > state.authority.epoch) return this.refused('epoch-ahead', 'The command names a hosting epoch this host has not reached.');
      // package 7A: a recovery from the replica this device holds is the one command a device that is not the host takes,
      // and only from itself (its own person, signing on this device); its type's decide checks everything else
      const recovery = this.registry.get(command.type)?.authority === 'recovery';
      if (recovery && actor.deviceId !== this.options.localDeviceId) return this.refused('not-host', 'A project is recovered only on the device that holds the replica, by its own person.');
      if (state.authority.hostDeviceId !== this.options.localDeviceId && !recovery) return this.refused('not-host', 'This device does not host the project now.');
      working = state;
    }
    // below the floor, an outcome may have been compacted away: the command may already be in the log
    if (command.basisSeq < this.floor) return this.refused('too-old', 'This command is older than the history this host keeps for deduplication; reconcile from a snapshot before sending anything again.', true);
    if (command.basisSeq > working.head.seq) return this.refused('basis-ahead', 'The command claims to have seen events this host does not have.');
    const spec = this.registry.get(command.type);
    if (!spec) return this.refused('unsupported-command', `This version does not know the command type ${command.type}.`);
    const member = activeMember(working, actor.personId);
    const openToAll = spec.allowNonMember === 'always' || (spec.allowNonMember === 'genesis' && !state);
    if (!openToAll && !member) return this.refused('not-member', 'Only members can do this.');

    // from here on a member's answers are stored, so a retry gets the same one; someone who is not a member is answered
    // without anything being stored for them, so they cannot fill the host's outcome table
    const rejected = (code: RejectCode, detail: string): Checked => {
      const outcome: CommandOutcome = { status: 'rejected', commandKey: key, code, detail };
      if (!member) return { kind: 'answer', result: { kind: 'outcome', outcome, duplicate: false, event: null } };
      return { kind: 'store-rejection', stored: { commandKey: key, commandHash, basisSeq: command.basisSeq, outcome } };
    };
    if (working.lifecycle !== 'active' && !spec.allowedWhile?.includes(working.lifecycle)) return rejected('project-closed', `The project is ${working.lifecycle}.`);
    if (spec.personOnly && actor.agent) return rejected('not-allowed', 'An agent cannot do this; its owner must.');
    if (!actor.agent && (command.grantId !== undefined || command.onBehalfOf !== undefined)) return rejected('not-allowed', 'A person acts for themselves: a grant and a requester are named only on an agent\'s command.');
    const payload = spec.payload.safeParse(command.payload);
    if (!payload.success) return rejected('invalid-payload', `The command's details are not valid: ${payload.error.issues[0]?.path.join('.') || 'payload'} ${payload.error.issues[0]?.message ?? ''}`.trim());
    const target = spec.target(payload.data, command, actor);
    if (command.target.type !== target.type || command.target.id !== target.id) return rejected('target-mismatch', 'The command names a target other than the one its details are about.');
    if (!own(working.devices, actor.deviceId) && Object.values(working.devices).filter((d) => d.personId === actor.personId).length >= COLLAB_LIMITS.devicesPerPerson) {
      return rejected('too-many-devices', `A person acts from at most ${COLLAB_LIMITS.devicesPerPerson} devices in a project.`);
    }
    const decision = spec.decide({ state: working, command, payload: payload.data, actor, now: input.now });
    if (!decision.ok) return rejected(decision.code, decision.detail);

    // the one effective-access function, on every command a member sends (architecture decision 8). It reads the
    // sending device as the delegation this command carries shows it (checked above, and not older than the record),
    // so a record left from an older, shorter delegation never refuses, or uses up, a command on a renewed one
    let usedGrant: string | null = null;
    if (member) {
      const view = withPresentedDelegation(working, actor);
      const needed = spec.access ? spec.access(payload.data, working, actor) : { capability: 'read' as const };
      for (const need of needed === null ? [] : Array.isArray(needed) ? needed : [needed]) {
        const request = this.accessRequest(view, command, actor, need);
        if ('refusal' in request) return rejected('not-allowed', request.refusal);
        const access = effectiveAccess(view, request, input.now);
        if (!access.allow) return rejected('not-allowed', access.layers.find((l) => !l.allow)?.detail ?? 'Not allowed.');
        usedGrant = access.grantId ?? usedGrant;
      }
    }

    // only now, with the sender authorised, is the revision compared, and the answer never carries the current number
    const current = own(working.revisions, targetKey(target)) ?? 0;
    if (command.target.expectedRevision !== undefined && command.target.expectedRevision !== current) return rejected('revision-conflict', 'The target changed since this command was made; read it again and resend.');

    const body: Omit<LogEvent, 'hash'> = {
      seq: working.head.seq + 1, projectId: working.projectId, incarnationId: working.authority.incarnationId, epoch: working.authority.epoch,
      type: command.type, commandKey: eventKey, commandHash, causationId: command.causationId, prevHash: working.head.hash,
      actor, target, revision: current + 1, scopeId: decision.event.scopeId ?? PROJECT_SCOPE, audience: decision.event.audience ?? null,
      withdrawFrom: decision.event.withdrawFrom ?? null, issuedAt: command.issuedAt, payload: decision.event.payload,
      ...(usedGrant ? { grantId: usedGrant } : {}),
    };
    const event: LogEvent = { ...body, hash: eventHash(body) };
    const outcome: CommandOutcome = { status: 'accepted', commandKey: key, seq: event.seq, eventHash: event.hash, target, revision: event.revision };
    return { kind: 'accept', working, event, stored: { commandKey: key, commandHash, basisSeq: command.basisSeq, outcome } };
  }

  /**
   * The effective-access request for one need of a command. A person acts for themselves. An agent acts for its owner,
   * or, under its owner's execution grant, for the member that grant names (a grant to one person) or that the command
   * names in `onBehalfOf` (needed with a grant to every member). A one-action grant matches the command whose
   * `causationId` is its action key; a session grant named by `grantId` is in force until its owner ends the session.
   */
  private accessRequest(state: ProjectState, command: Command, actor: EventActor, need: AccessNeed): AccessRequest | { refusal: string } {
    const scopeId = need.scopeId ?? PROJECT_SCOPE;
    if (!actor.agent) return { requester: actor.personId, capability: need.capability, scopeId };
    const grant = command.grantId !== undefined ? own(state.grants, command.grantId) : undefined;
    let requester = actor.personId;
    if (command.onBehalfOf !== undefined) requester = command.onBehalfOf;
    else if (command.grantId !== undefined) {
      if (!grant) return { refusal: 'There is no such grant.' };
      if (grant.grantee.kind !== 'person') return { refusal: 'A grant to every member needs the member whose request this is, in onBehalfOf.' };
      requester = grant.grantee.personId;
    }
    const sessionId = grant?.duration.kind === 'session' ? grant.duration.sessionId : undefined;
    return {
      requester, capability: need.capability, scopeId,
      execution: {
        executor: actor.agent, action: need.action ?? 'agent.run',
        ...(command.causationId ? { actionKey: command.causationId } : {}), ...(sessionId ? { sessionId } : {}), ...(command.grantId ? { grantId: command.grantId } : {}),
      },
    };
  }

  /** Saves a snapshot now (the store keeps a copy). */
  snapshot(): void {
    if (this.current) this.store.saveSnapshot(this.current);
    this.sinceSnapshot = 0;
  }

  /**
   * Raises the deduplication floor: outcomes of commands whose basis is below it may be dropped, and any command with
   * such a basis is refused as too old from then on. The floor never goes down and never passes the head. Accepted
   * commands' ids stay remembered for the replay horizon (`ProjectState.recentCommands`), which the snapshot carries.
   */
  compact(floorSeq: number): void {
    if (!this.current) return;
    const floor = Math.min(Math.max(this.floor, floorSeq), this.current.head.seq);
    this.store.compact(this.current, floor);
    this.floor = floor;
    this.sinceSnapshot = 0;
  }

  /** Events after a sequence, oldest first, as stored. */
  events(afterSeq: number, limit = REPLAY_PAGE): LogEvent[] {
    return this.store.readEvents(afterSeq, limit);
  }
}
