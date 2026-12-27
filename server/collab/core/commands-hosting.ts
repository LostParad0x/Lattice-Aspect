import type { DeviceId, PersonId } from '../../../shared/collab/ids.js';
import type { RejectCode } from '../../../shared/collab/protocol.js';
import type { ProjectState } from '../../../shared/collab/records.js';
import {
  HOSTING_LIMITS, deviceReadyPayload, moveBeginPayload, moveCancelPayload, recoverPayload, standbySetPayload, transferPayload,
  type HostingExt, type MoveBeginPayload, type RecoverPayload, type TransferPayload,
} from '../../../shared/collab/hosting.js';
import { activeMember, memberCapabilities } from './access.js';
import { own } from './maps.js';
import { standbyEligibility } from './projection.js';
import { defineCommand, type CommandSpec, type Decision, type DecidedEvent } from './registry.js';

/**
 * Shared projects package 7A: hosting as commands in the project log (BRIEF.md 13.2 to 13.4; docs/collab/progress/7A.md).
 *
 * - `hosting.standby.set`: the owner (or a delegate with `hosting.manage`) picks the standby replica: a device of an
 *   active member who holds every scope and every audience capability (the core's `standbyEligibility`), so the copy it
 *   keeps is the whole log. Null clears it.
 * - `hosting.move.begin`: the owner authorises a move to a device that could be the standby, and names where peers will
 *   reach it. Accepted, it is the final-acceptance barrier: the host takes only hosting commands until the move ends.
 * - `hosting.move.cancel`: the owner, or the host itself (a failed preflight), ends a move before its fence.
 * - `hosting.transfer`: only the current host's own device, only for the move in progress, only with the checkpoint
 *   that is the log's head at that moment, the same lineage and the next epoch. Its reduce moves the authority to the
 *   destination: from that event on this log refuses every command on the old host (`not-host`), live and after any
 *   restart, because the authority is the log's own state. That is the relinquishment and the fence, written in the
 *   same transaction as its outcome.
 * - `hosting.recover`: on the device that holds a replica of the whole log, its person (with `hosting.manage` and every
 *   scope) starts a new incarnation of the lineage from the last event the replica holds. It is the one command the log
 *   takes on a device that is not the host (`CommandSpec.authority = 'recovery'`): the old host is lost, and whether it
 *   stopped cannot be known from here, so the new incarnation is said to be a recovered continuation, and commands of the
 *   old one are refused `stale-incarnation` from then on.
 *
 * Every hosting event is in the project scope: who hosts, where it moved and that it was recovered are shown to every
 * member, because every member's device must follow it.
 */

const EMPTY: HostingExt = { standby: null, move: null, retired: [], lineage: [] };

export function hostingExt(state: Readonly<ProjectState>): Readonly<HostingExt> {
  return (own(state.ext, 'hosting') as HostingExt | undefined) ?? EMPTY;
}

function mutable(state: ProjectState): HostingExt {
  let ext = own(state.ext, 'hosting') as HostingExt | undefined;
  if (!ext) {
    ext = { standby: null, move: null, retired: [], lineage: [] };
    state.ext.hosting = ext;
  }
  return ext;
}

const accept = (payload: unknown, more: Omit<DecidedEvent, 'payload'> = {}): Decision => ({ ok: true, event: { payload, ...more } });
const reject = (code: RejectCode, detail: string): Decision => ({ ok: false, code, detail });

/**
 * Why a device cannot hold the whole project, or null when it can: a device the project knows, of an active member who
 * may receive every event, not revoked by name. The page shows this sentence as the preflight's reason.
 */
export function holderProblem(state: Readonly<ProjectState>, deviceId: DeviceId): string | null {
  const rec = own(state.devices, deviceId);
  if (!rec) return 'That device has never acted in this project; it needs to join first.';
  if (!activeMember(state, rec.personId)) return 'That device belongs to someone who is no longer a member.';
  const named = own(own(state.revocations, rec.personId)?.devices ?? {}, deviceId);
  if (named !== undefined && rec.delegationSeq < named) return 'That device was revoked by its person.';
  const e = standbyEligibility(state, rec.personId);
  if (!e.eligible) {
    const parts = [e.missingScopes ? `${e.missingScopes} restricted ${e.missingScopes === 1 ? 'part' : 'parts'} of the project` : '', ...e.missingCapabilities.map((c) => `the ${c} permission`)].filter(Boolean);
    return `That device's person does not hold ${parts.join(' or ')}, so it cannot keep the whole project.`;
  }
  return null;
}

const mayManage = (state: Readonly<ProjectState>, personId: PersonId): boolean => memberCapabilities(state as ProjectState, personId).has('hosting.manage');

const standbySet = defineCommand({
  type: 'hosting.standby.set', payload: standbySetPayload, personOnly: true,
  target: () => ({ type: 'hosting', id: 'standby' }),
  access: () => ({ capability: 'hosting.manage' }),
  decide({ state, payload }) {
    const ext = hostingExt(state);
    if (payload.deviceId === null) return ext.standby ? accept({ deviceId: null, personId: null }) : reject('no-change', 'No standby is chosen.');
    if (payload.deviceId === state.authority.hostDeviceId) return reject('not-allowed', 'The host cannot be its own standby.');
    if (ext.standby?.deviceId === payload.deviceId) return reject('no-change', 'That device is already the standby.');
    const problem = holderProblem(state, payload.deviceId);
    if (problem) return reject('not-allowed', problem);
    return accept({ deviceId: payload.deviceId, personId: own(state.devices, payload.deviceId)!.personId });
  },
  reduce(state, event) {
    const p = event.payload as { deviceId: string | null; personId: string | null };
    mutable(state).standby = p.deviceId && p.personId ? { deviceId: p.deviceId, personId: p.personId, s: event.seq } : null;
  },
});

const moveBegin = defineCommand({
  type: 'hosting.move.begin', payload: moveBeginPayload, personOnly: true,
  target: () => ({ type: 'hosting', id: 'move' }),
  access: () => ({ capability: 'hosting.manage' }),
  decide({ state, payload }) {
    if (hostingExt(state).move) return reject('exists', 'A move is already in progress; finish or cancel it first.');
    if (payload.to === state.authority.hostDeviceId) return reject('no-change', 'That device already hosts the project.');
    const problem = holderProblem(state, payload.to);
    if (problem) return reject('not-allowed', problem);
    return accept({ ...payload, from: state.authority.hostDeviceId, epoch: state.authority.epoch });
  },
  reduce(state, event) {
    const p = event.payload as MoveBeginPayload & { from: string; epoch: number };
    mutable(state).move = { moveId: p.moveId, from: p.from, to: p.to, by: event.actor.personId, addrs: [...p.addrs], epoch: p.epoch, s: event.seq };
  },
});

const moveCancel = defineCommand({
  type: 'hosting.move.cancel', payload: moveCancelPayload, personOnly: true,
  target: () => ({ type: 'hosting', id: 'move' }),
  // the host's own device may cancel a move whose preflight failed; anyone else needs hosting.manage
  access: (_p, state, actor) => (actor.deviceId === state.authority.hostDeviceId ? null : { capability: 'hosting.manage' }),
  decide({ state, payload, actor }) {
    const move = hostingExt(state).move;
    if (!move || move.moveId !== payload.moveId) return reject('no-change', 'That move is not in progress.');
    if (actor.deviceId !== state.authority.hostDeviceId && !mayManage(state, actor.personId)) return reject('not-allowed', 'Only the owner or the host can cancel a move.');
    return accept(payload);
  },
  reduce(state) {
    mutable(state).move = null;
  },
});

const transfer = defineCommand({
  type: 'hosting.transfer', payload: transferPayload, personOnly: true,
  target: () => ({ type: 'hosting', id: 'authority' }),
  // the old host's own device decides this alone (below); the owner's authority is the move it names
  access: () => null,
  decide({ state, payload, actor }) {
    const a = state.authority, move = hostingExt(state).move;
    if (actor.deviceId !== a.hostDeviceId) return reject('not-allowed', 'Only the host itself gives up hosting.');
    if (!move || move.moveId !== payload.moveId) return reject('not-allowed', 'There is no such move in progress.');
    if (payload.from !== a.hostDeviceId || payload.to !== move.to) return reject('invalid-payload', 'The transfer names other devices than the move.');
    if (payload.incarnationId !== a.incarnationId || payload.nextEpoch !== a.epoch + 1) return reject('invalid-payload', 'The transfer must name this lineage and the next epoch.');
    if (payload.checkpoint.seq !== state.head.seq || payload.checkpoint.hash !== state.head.hash) return reject('revision-conflict', 'The final checkpoint must be the last event before the transfer.');
    const problem = holderProblem(state, payload.to);
    if (problem) return reject('not-allowed', problem);
    return accept(payload);
  },
  reduce(state, event) {
    const p = event.payload as TransferPayload;
    const ext = mutable(state);
    ext.retired = [...ext.retired, { deviceId: p.from, incarnationId: p.incarnationId, epoch: state.authority.epoch, s: event.seq }].slice(-HOSTING_LIMITS.retiredKept);
    ext.move = null;
    if (ext.standby?.deviceId === p.to) ext.standby = null;
    state.authority = { incarnationId: p.incarnationId, epoch: p.nextEpoch, hostDeviceId: p.to, checkpoint: { seq: p.checkpoint.seq, hash: p.checkpoint.hash } };
  },
});

const recover = defineCommand({
  type: 'hosting.recover', payload: recoverPayload, personOnly: true, authority: 'recovery',
  target: () => ({ type: 'hosting', id: 'authority' }),
  access: () => ({ capability: 'hosting.manage' }),
  decide({ state, payload, actor }) {
    const a = state.authority;
    if (actor.deviceId === a.hostDeviceId) return reject('not-allowed', 'The host does not recover its own project.');
    if (payload.from.incarnationId !== a.incarnationId || payload.from.epoch !== a.epoch || payload.from.hostDeviceId !== a.hostDeviceId) return reject('invalid-payload', 'The recovery must name the authority this copy holds.');
    if (payload.checkpoint.seq !== state.head.seq || payload.checkpoint.hash !== state.head.hash) return reject('revision-conflict', 'A recovery continues from the last event this copy holds.');
    if (payload.newIncarnationId === a.incarnationId || hostingExt(state).lineage.some((l) => l.incarnationId === payload.newIncarnationId)) return reject('invalid-payload', 'A recovery starts a new incarnation.');
    const problem = holderProblem(state, actor.deviceId);
    if (problem) return reject('not-allowed', problem);
    return accept(payload);
  },
  reduce(state, event) {
    const p = event.payload as RecoverPayload;
    const ext = mutable(state);
    ext.lineage = [...ext.lineage, {
      incarnationId: p.from.incarnationId, epoch: p.from.epoch, hostDeviceId: p.from.hostDeviceId, seq: p.checkpoint.seq, hash: p.checkpoint.hash,
      recoveredBy: event.actor.personId, recoveredOn: event.actor.deviceId, fenced: p.fenced, knownMissing: p.knownMissing, s: event.seq,
    }].slice(-HOSTING_LIMITS.lineageKept);
    ext.retired = [...ext.retired, { deviceId: p.from.hostDeviceId, incarnationId: p.from.incarnationId, epoch: p.from.epoch, s: event.seq }].slice(-HOSTING_LIMITS.retiredKept);
    ext.move = null;
    if (ext.standby?.deviceId === event.actor.deviceId) ext.standby = null;
    state.authority = { incarnationId: p.newIncarnationId, epoch: p.from.epoch + 1, hostDeviceId: event.actor.deviceId, checkpoint: { seq: p.checkpoint.seq, hash: p.checkpoint.hash } };
  },
});

/**
 * A member's device says it can keep the project (and where it is reached). It is what makes a device the log knows by
 * itself (every event records its device), so the owner can then pick it as the standby or move hosting to it.
 */
const deviceReady = defineCommand({
  type: 'hosting.device.ready', payload: deviceReadyPayload, personOnly: true,
  target: (_p, _c, actor) => ({ type: 'hosting-device', id: actor.deviceId }),
  decide({ payload }) { return accept(payload); },
  reduce() { /* the event records the device; nothing else is kept */ },
});

export const HOSTING_COMMANDS: CommandSpec[] = [standbySet, moveBegin, moveCancel, transfer, recover, deviceReady];
