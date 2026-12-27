import { targetKey, type DeviceId, type PersonId } from '../../../shared/collab/ids.js';
import type { LogEvent, RejectCode } from '../../../shared/collab/protocol.js';
import type { ProjectState } from '../../../shared/collab/records.js';
import {
  SHARE_LIMITS, computeGrantPayload, computeOfferPayload, computeStopPayload, previewGrantPayload, previewOfferPayload, previewStopPayload, terminalControlPayload, terminalGrantPayload, terminalOfferPayload,
  terminalReclaimPayload, terminalStopPayload,
  COMPUTE_JOBS, type ComputeJob, type ComputeShareView, type PreviewShareView, type ShareFacts, type ShareState, type TerminalShareView,
} from '../../../shared/collab/share.js';
import { TAKEN_DETAIL, activeMember, deviceAuthorised } from './access.js';
import { dict, own } from './maps.js';
import { defineCommand, type CommandSpec, type Decision, type DecidedEvent } from './registry.js';
import type { RecipientView } from './projection.js';

/**
 * Shared projects package 6B: offered terminals and previews as command types (docs/collab/progress/6B.md). A device's
 * owner offers one terminal session or one local service from that device; the offer's id is chosen by the device and
 * recorded with the device that sent it, so only that device runs it. Only the owner grants, reclaims and stops (from any
 * of their devices). A grantee with the input grant takes input control while nobody holds it, and gives it up; the
 * owner's reclaim takes it back. A grant is per share and per person: a project role never exposes a terminal or a preview,
 * and the core's execution grants (a device grant can last a whole membership) are not read for them.
 *
 * Every event goes to the share's audience only: its owner and the people granted it before or after the change (so a
 * person whose grant ends learns it ended). Everyone else receives nothing of it, its label included. A preview's port is
 * its owner's own detail: other recipients get the record without it.
 *
 * A compute share (2026-12-22) names the person and the jobs, and holds for that membership only: someone who left and came
 * back starts without it. Only a person gives one (`personOnly`), so an agent cannot.
 */

export interface TerminalRecord {
  owner: PersonId;
  deviceId: DeviceId;
  label: string;
  read: PersonId[];
  /** A subset of `read`: typing needs watching. */
  input: PersonId[];
  holder: PersonId | null;
  stopped: boolean;
  s: number;
}
export interface PreviewRecord {
  owner: PersonId;
  deviceId: DeviceId;
  label: string;
  port: number;
  interact: PersonId[];
  stopped: boolean;
  s: number;
}
/** `joined`: the membership the grant was given in (its joinedSeq). */
interface ComputeUse { personId: PersonId; jobs: ComputeJob[]; joined: number }
export interface ComputeRecord {
  owner: PersonId;
  deviceId: DeviceId;
  label: string;
  joined: number;
  use: ComputeUse[];
  stopped: boolean;
  s: number;
}
export interface ShareExt {
  terminals: Record<string, TerminalRecord>;
  previews: Record<string, PreviewRecord>;
  /** Absent in a project from before them. */
  computes?: Record<string, ComputeRecord>;
}

const EMPTY: ShareExt = { terminals: {}, previews: {} };

export function shareExt(state: Readonly<ProjectState>): Readonly<ShareExt> {
  return (own(state.ext, 'share') as ShareExt | undefined) ?? EMPTY;
}

function mutable(state: ProjectState): ShareExt {
  let ext = own(state.ext, 'share') as ShareExt | undefined;
  if (!ext) {
    ext = { terminals: dict(), previews: dict() };
    state.ext.share = ext;
  } else if (Object.getPrototypeOf(ext.terminals) !== null) {
    ext.terminals = dict(ext.terminals);
    ext.previews = dict(ext.previews);
  }
  return ext;
}

function computesOf(state: ProjectState): Record<string, ComputeRecord> {
  const ext = mutable(state);
  if (!ext.computes) ext.computes = dict();
  else if (Object.getPrototypeOf(ext.computes) !== null) ext.computes = dict(ext.computes);
  return ext.computes;
}

const accept = (payload: unknown, more: Omit<DecidedEvent, 'payload'> = {}): Decision => ({ ok: true, event: { payload, ...more } });
const reject = (code: RejectCode, detail: string): Decision => ({ ok: false, code, detail });

const NO_TERMINAL = 'There is no such offered terminal you can see.';
const NO_PREVIEW = 'There is no such offered preview you can see.';
const NO_COMPUTE = 'There is no such shared computer you can see.';
const OWNER_ONLY = 'Only the person who offered it does that.';

const uniq = (list: PersonId[]): PersonId[] => [...new Set(list)].sort();
const terminalAudience = (r: Pick<TerminalRecord, 'owner' | 'read'>): PersonId[] => uniq([r.owner, ...r.read]);
const previewAudience = (r: Pick<PreviewRecord, 'owner' | 'interact'>): PersonId[] => uniq([r.owner, ...r.interact]);

/** A terminal the person may know of: its owner's, or one granted to them. Others look the same as none. */
function seenTerminal(state: Readonly<ProjectState>, personId: PersonId, id: string): TerminalRecord | null {
  const r = own(shareExt(state).terminals, id);
  return r && (r.owner === personId || r.read.includes(personId)) ? r : null;
}
function seenPreview(state: Readonly<ProjectState>, personId: PersonId, id: string): PreviewRecord | null {
  const r = own(shareExt(state).previews, id);
  return r && (r.owner === personId || r.interact.includes(personId)) ? r : null;
}

/** The people a computer is shared with now: a grant ends with the membership it was given in. */
const computeUsers = (state: Readonly<ProjectState>, r: ComputeRecord): ComputeUse[] => r.use.filter((u) => activeMember(state, u.personId)?.joinedSeq === u.joined);
const computeAudience = (r: Pick<ComputeRecord, 'owner' | 'use'>): PersonId[] => uniq([r.owner, ...r.use.map((u) => u.personId)]);
function seenCompute(state: Readonly<ProjectState>, personId: PersonId, id: string): ComputeRecord | null {
  const all = shareExt(state).computes, r = all && own(all, id);
  return r && (r.owner === personId || computeUsers(state, r).some((u) => u.personId === personId)) ? r : null;
}

/** Keeps the newest stopped shares of one kind, deleting the rest with their revisions, the same on every replay. */
function pruneStopped<T extends { stopped: boolean; s: number }>(state: ProjectState, map: Record<string, T>, type: string): void {
  const done = Object.entries(map).filter(([, v]) => v.stopped).sort((a, b) => a[1].s - b[1].s || (a[0] < b[0] ? -1 : 1));
  for (const [key] of done.slice(0, Math.max(0, done.length - SHARE_LIMITS.stoppedKept))) {
    delete map[key];
    delete state.revisions[targetKey({ type, id: key })];
  }
}

/** Only the share's audience (named in the event) receives it; a preview's port only its owner. */
function projectShare(event: LogEvent, view: RecipientView): LogEvent | null {
  const p = event.payload as { audience?: PersonId[]; owner?: PersonId; port?: number };
  if (!p.audience?.includes(view.personId)) return null;
  if (p.port !== undefined && p.owner !== view.personId) {
    const { port: _hidden, ...rest } = p;
    return { ...event, payload: rest };
  }
  return event;
}

// ---------------------------------------------------------------- terminals

const terminalOffer = defineCommand({
  type: 'share.terminal.offer', payload: terminalOfferPayload, personOnly: true,
  target: (p) => ({ type: 'terminal', id: p.terminalId }),
  decide({ state, payload, actor }) {
    const ext = shareExt(state);
    // the id is opaque and random (its schema says so), so a taken one was never a guess
    if (own(ext.terminals, payload.terminalId)) return reject('exists', TAKEN_DETAIL);
    if (Object.values(ext.terminals).filter((t) => !t.stopped).length >= SHARE_LIMITS.terminalsPerProject) return reject('limit', `A project has at most ${SHARE_LIMITS.terminalsPerProject} offered terminals at once.`);
    return accept({ ...payload, owner: actor.personId, deviceId: actor.deviceId, audience: [actor.personId] });
  },
  reduce(state, event) {
    const p = event.payload as { terminalId: string; label: string; owner: PersonId; deviceId: DeviceId };
    mutable(state).terminals[p.terminalId] = { owner: p.owner, deviceId: p.deviceId, label: p.label, read: [], input: [], holder: null, stopped: false, s: event.seq };
  },
  project: projectShare,
});

const terminalGrant = defineCommand({
  type: 'share.terminal.grant', payload: terminalGrantPayload, personOnly: true,
  target: (p) => ({ type: 'terminal', id: p.terminalId }),
  access: () => null,
  decide({ state, payload, actor }) {
    const r = seenTerminal(state, actor.personId, payload.terminalId);
    if (!r) return reject('unknown-resource', NO_TERMINAL);
    if (r.owner !== actor.personId) return reject('not-allowed', OWNER_ONLY);
    if (r.stopped) return reject('not-allowed', 'That terminal is no longer offered.');
    if (payload.personId === r.owner) return reject('not-allowed', 'The owner always has their own terminal.');
    if (!activeMember(state, payload.personId)) return reject('unknown-member', 'That person is not a member of this project.');
    const now = r.input.includes(payload.personId) ? 'input' : r.read.includes(payload.personId) ? 'read' : 'none';
    if (now === payload.access) return reject('no-change', 'That person already has that access.');
    if (payload.access !== 'none' && now === 'none' && r.read.length >= SHARE_LIMITS.grantees) return reject('limit', `A terminal is offered to at most ${SHARE_LIMITS.grantees} people.`);
    const after = { owner: r.owner, read: payload.access === 'none' ? r.read.filter((x) => x !== payload.personId) : uniq([...r.read, payload.personId]) };
    return accept({ ...payload, owner: r.owner, audience: uniq([...terminalAudience(r), ...terminalAudience(after)]) });
  },
  reduce(state, event) {
    const p = event.payload as { terminalId: string; personId: PersonId; access: 'none' | 'read' | 'input' };
    const r = own(mutable(state).terminals, p.terminalId);
    if (!r) return;
    r.read = r.read.filter((x) => x !== p.personId);
    r.input = r.input.filter((x) => x !== p.personId);
    if (p.access !== 'none') r.read = uniq([...r.read, p.personId]);
    if (p.access === 'input') r.input = uniq([...r.input, p.personId]);
    // input control goes with the input grant
    if (p.access !== 'input' && r.holder === p.personId) r.holder = null;
  },
  project: projectShare,
});

const terminalControl = defineCommand({
  type: 'share.terminal.control', payload: terminalControlPayload, personOnly: true,
  target: (p) => ({ type: 'terminal', id: p.terminalId }),
  access: () => null,
  decide({ state, payload, actor }) {
    const r = seenTerminal(state, actor.personId, payload.terminalId);
    if (!r) return reject('unknown-resource', NO_TERMINAL);
    if (r.stopped) return reject('not-allowed', 'That terminal is no longer offered.');
    if (payload.take) {
      if (r.holder === actor.personId || (actor.personId === r.owner && r.holder === null)) return reject('no-change', 'You already hold input control.');
      if (actor.personId !== r.owner && !r.input.includes(actor.personId)) return reject('not-allowed', 'Typing into this terminal needs its owner\'s input grant.');
      if (r.holder !== null && actor.personId !== r.owner) return reject('not-allowed', 'Someone else holds input control; they give it up, or the owner takes it back.');
    } else if (r.holder !== actor.personId) return reject('no-change', 'You do not hold input control.');
    return accept({ ...payload, owner: r.owner, audience: terminalAudience(r) });
  },
  reduce(state, event) {
    const p = event.payload as { terminalId: string; take: boolean; owner: PersonId };
    const r = own(mutable(state).terminals, p.terminalId);
    if (!r) return;
    // The owner taking it holds nothing remote: their own Terminal panel always types
    r.holder = p.take && event.actor.personId !== r.owner ? event.actor.personId : null;
  },
  project: projectShare,
});

const terminalReclaim = defineCommand({
  type: 'share.terminal.reclaim', payload: terminalReclaimPayload, personOnly: true,
  target: (p) => ({ type: 'terminal', id: p.terminalId }),
  access: () => null,
  decide({ state, payload, actor }) {
    const r = seenTerminal(state, actor.personId, payload.terminalId);
    if (!r) return reject('unknown-resource', NO_TERMINAL);
    if (r.owner !== actor.personId) return reject('not-allowed', OWNER_ONLY);
    if (r.holder === null) return reject('no-change', 'Nobody else holds input control.');
    return accept({ ...payload, owner: r.owner, from: r.holder, audience: terminalAudience(r) });
  },
  reduce(state, event) {
    const r = own(mutable(state).terminals, (event.payload as { terminalId: string }).terminalId);
    if (r) r.holder = null;
  },
  project: projectShare,
});

const terminalStop = defineCommand({
  type: 'share.terminal.stop', payload: terminalStopPayload, personOnly: true,
  target: (p) => ({ type: 'terminal', id: p.terminalId }),
  access: () => null,
  decide({ state, payload, actor }) {
    const r = seenTerminal(state, actor.personId, payload.terminalId);
    if (!r) return reject('unknown-resource', NO_TERMINAL);
    if (r.owner !== actor.personId) return reject('not-allowed', OWNER_ONLY);
    if (r.stopped) return reject('no-change', 'That terminal is already not offered.');
    return accept({ ...payload, owner: r.owner, audience: terminalAudience(r) });
  },
  reduce(state, event) {
    const ext = mutable(state);
    const r = own(ext.terminals, (event.payload as { terminalId: string }).terminalId);
    if (!r) return;
    Object.assign(r, { stopped: true, holder: null, read: [], input: [] });
    pruneStopped(state, ext.terminals, 'terminal');
  },
  project: projectShare,
});

// ---------------------------------------------------------------- previews

const previewOffer = defineCommand({
  type: 'share.preview.offer', payload: previewOfferPayload, personOnly: true,
  target: (p) => ({ type: 'preview', id: p.previewId }),
  decide({ state, payload, actor }) {
    const ext = shareExt(state);
    if (own(ext.previews, payload.previewId)) return reject('exists', TAKEN_DETAIL);
    if (Object.values(ext.previews).filter((v) => !v.stopped).length >= SHARE_LIMITS.previewsPerProject) return reject('limit', `A project has at most ${SHARE_LIMITS.previewsPerProject} offered previews at once.`);
    return accept({ ...payload, owner: actor.personId, deviceId: actor.deviceId, audience: [actor.personId] });
  },
  reduce(state, event) {
    const p = event.payload as { previewId: string; label: string; port: number; owner: PersonId; deviceId: DeviceId };
    mutable(state).previews[p.previewId] = { owner: p.owner, deviceId: p.deviceId, label: p.label, port: p.port, interact: [], stopped: false, s: event.seq };
  },
  project: projectShare,
});

const previewGrant = defineCommand({
  type: 'share.preview.grant', payload: previewGrantPayload, personOnly: true,
  target: (p) => ({ type: 'preview', id: p.previewId }),
  access: () => null,
  decide({ state, payload, actor }) {
    const r = seenPreview(state, actor.personId, payload.previewId);
    if (!r) return reject('unknown-resource', NO_PREVIEW);
    if (r.owner !== actor.personId) return reject('not-allowed', OWNER_ONLY);
    if (r.stopped) return reject('not-allowed', 'That preview is no longer offered.');
    if (payload.personId === r.owner) return reject('not-allowed', 'The owner always has their own preview.');
    if (!activeMember(state, payload.personId)) return reject('unknown-member', 'That person is not a member of this project.');
    if (r.interact.includes(payload.personId) === payload.interact) return reject('no-change', 'That person already has that access.');
    if (payload.interact && r.interact.length >= SHARE_LIMITS.grantees) return reject('limit', `A preview is offered to at most ${SHARE_LIMITS.grantees} people.`);
    return accept({ ...payload, owner: r.owner, audience: uniq([...previewAudience(r), payload.personId]) });
  },
  reduce(state, event) {
    const p = event.payload as { previewId: string; personId: PersonId; interact: boolean };
    const r = own(mutable(state).previews, p.previewId);
    if (!r) return;
    r.interact = r.interact.filter((x) => x !== p.personId);
    if (p.interact) r.interact = uniq([...r.interact, p.personId]);
  },
  project: projectShare,
});

const previewStop = defineCommand({
  type: 'share.preview.stop', payload: previewStopPayload, personOnly: true,
  target: (p) => ({ type: 'preview', id: p.previewId }),
  access: () => null,
  decide({ state, payload, actor }) {
    const r = seenPreview(state, actor.personId, payload.previewId);
    if (!r) return reject('unknown-resource', NO_PREVIEW);
    if (r.owner !== actor.personId) return reject('not-allowed', OWNER_ONLY);
    if (r.stopped) return reject('no-change', 'That preview is already not offered.');
    return accept({ ...payload, owner: r.owner, audience: previewAudience(r) });
  },
  reduce(state, event) {
    const ext = mutable(state);
    const r = own(ext.previews, (event.payload as { previewId: string }).previewId);
    if (!r) return;
    Object.assign(r, { stopped: true, interact: [] });
    pruneStopped(state, ext.previews, 'preview');
  },
  project: projectShare,
});

// ---------------------------------------------------------------- shared computers

const computeOffer = defineCommand({
  type: 'share.compute.offer', payload: computeOfferPayload, personOnly: true,
  target: (p) => ({ type: 'compute', id: p.computeId }),
  decide({ state, payload, actor }) {
    const all = shareExt(state).computes ?? {};
    if (own(all, payload.computeId)) return reject('exists', TAKEN_DETAIL);
    if (Object.values(all).filter((v) => !v.stopped).length >= SHARE_LIMITS.computesPerProject) return reject('limit', `A project has at most ${SHARE_LIMITS.computesPerProject} shared computers at once.`);
    return accept({ ...payload, owner: actor.personId, deviceId: actor.deviceId, joined: activeMember(state, actor.personId)?.joinedSeq ?? 0, audience: [actor.personId] });
  },
  reduce(state, event) {
    const p = event.payload as { computeId: string; label: string; owner: PersonId; deviceId: DeviceId; joined: number };
    computesOf(state)[p.computeId] = { owner: p.owner, deviceId: p.deviceId, label: p.label, joined: p.joined, use: [], stopped: false, s: event.seq };
  },
  project: projectShare,
});

const computeGrant = defineCommand({
  type: 'share.compute.grant', payload: computeGrantPayload, personOnly: true,
  target: (p) => ({ type: 'compute', id: p.computeId }),
  access: () => null,
  decide({ state, payload, actor }) {
    const r = seenCompute(state, actor.personId, payload.computeId);
    if (!r) return reject('unknown-resource', NO_COMPUTE);
    if (r.owner !== actor.personId) return reject('not-allowed', OWNER_ONLY);
    if (r.stopped) return reject('not-allowed', 'That computer is no longer shared.');
    if (payload.personId === r.owner) return reject('not-allowed', 'The owner always has their own computer.');
    const member = activeMember(state, payload.personId);
    if (!member) return reject('unknown-member', 'That person is not a member of this project.');
    const jobs = COMPUTE_JOBS.filter((j) => payload.jobs.includes(j)), users = computeUsers(state, r), had = users.find((u) => u.personId === payload.personId);
    if ((had?.jobs ?? []).join() === jobs.join()) return reject('no-change', 'That person already has that access.');
    if (!had && users.length >= SHARE_LIMITS.grantees) return reject('limit', `A computer is shared with at most ${SHARE_LIMITS.grantees} people.`);
    return accept({ ...payload, jobs, joined: member.joinedSeq, owner: r.owner, audience: uniq([r.owner, payload.personId]) });
  },
  reduce(state, event) {
    const p = event.payload as { computeId: string; personId: PersonId; jobs: ComputeJob[]; joined: number };
    const r = own(computesOf(state), p.computeId);
    if (!r) return;
    r.use = computeUsers(state, r).filter((u) => u.personId !== p.personId);
    if (p.jobs.length) r.use = [...r.use, { personId: p.personId, jobs: p.jobs, joined: p.joined }].sort((a, b) => (a.personId < b.personId ? -1 : 1));
  },
  project: projectShare,
});

const computeStop = defineCommand({
  type: 'share.compute.stop', payload: computeStopPayload, personOnly: true,
  target: (p) => ({ type: 'compute', id: p.computeId }),
  access: () => null,
  decide({ state, payload, actor }) {
    const r = seenCompute(state, actor.personId, payload.computeId);
    if (!r) return reject('unknown-resource', NO_COMPUTE);
    if (r.owner !== actor.personId) return reject('not-allowed', OWNER_ONLY);
    if (r.stopped) return reject('no-change', 'That computer is already not shared.');
    return accept({ ...payload, owner: r.owner, audience: computeAudience(r) });
  },
  reduce(state, event) {
    const all = computesOf(state), r = own(all, (event.payload as { computeId: string }).computeId);
    if (!r) return;
    Object.assign(r, { stopped: true, use: [] });
    pruneStopped(state, all, 'compute');
  },
  project: projectShare,
});

export const SHARE_COMMANDS: readonly CommandSpec[] = [
  terminalOffer, terminalGrant, terminalControl, terminalReclaim, terminalStop, previewOffer, previewGrant, previewStop,
  computeOffer, computeGrant, computeStop,
] as CommandSpec[];

// ---------------------------------------------------------------- reading the state (host side)

/** A terminal's facts from the host's state, for `shareAllows`; grantees who are no longer active members drop out. */
export function terminalFacts(state: Readonly<ProjectState>, id: string, now: number): ShareFacts | null {
  const r = own(shareExt(state).terminals, id);
  if (!r) return null;
  const grants = new Map<PersonId, 'read' | 'input'>();
  for (const p of r.read) if (activeMember(state, p)) grants.set(p, r.input.includes(p) ? 'input' : 'read');
  return { owner: r.owner, deviceId: r.deviceId, stopped: r.stopped, ownerActive: !!activeMember(state, r.owner), deviceOk: deviceAuthorised(state, r.owner, r.deviceId, now), holder: r.holder && grants.get(r.holder) === 'input' ? r.holder : null, grants };
}

export function previewFacts(state: Readonly<ProjectState>, id: string, now: number): ShareFacts | null {
  const r = own(shareExt(state).previews, id);
  if (!r) return null;
  const grants = new Map<PersonId, 'interact'>();
  for (const p of r.interact) if (activeMember(state, p)) grants.set(p, 'interact');
  return { owner: r.owner, deviceId: r.deviceId, stopped: r.stopped, ownerActive: !!activeMember(state, r.owner), deviceOk: deviceAuthorised(state, r.owner, r.deviceId, now), holder: null, grants };
}

/** A shared computer's facts, with the jobs each person may send. Its owner's own membership must be the one it was shared in. */
export function computeFacts(state: Readonly<ProjectState>, id: string, now: number): (ShareFacts & { jobs: ReadonlyMap<PersonId, readonly ComputeJob[]> }) | null {
  const all = shareExt(state).computes, r = all && own(all, id);
  if (!r) return null;
  const users = computeUsers(state, r);
  return {
    owner: r.owner, deviceId: r.deviceId, stopped: r.stopped, ownerActive: activeMember(state, r.owner)?.joinedSeq === r.joined, deviceOk: deviceAuthorised(state, r.owner, r.deviceId, now), holder: null,
    grants: new Map(users.map((u) => [u.personId, 'use' as const])), jobs: new Map(users.map((u) => [u.personId, u.jobs])),
  };
}

/** The person a device belongs to, as the project knows it, while that device is still authorised. */
export function personOfDevice(state: Readonly<ProjectState>, deviceId: DeviceId, now: number): PersonId | null {
  const rec = own(state.devices, deviceId);
  if (!rec || !activeMember(state, rec.personId) || !deviceAuthorised(state, rec.personId, deviceId, now)) return null;
  return rec.personId;
}

/**
 * What one person may see of the shares, from the host's state: their own shares with every grant, and the shares granted
 * to them now without anyone else's grant. Shares neither theirs nor granted to them are not listed at all.
 */
export function shareStateFor(state: Readonly<ProjectState>, personId: PersonId, now: number): ShareState {
  const ext = shareExt(state);
  const terminals: TerminalShareView[] = [];
  for (const [id, r] of Object.entries(ext.terminals)) {
    const f = terminalFacts(state, id, now)!;
    const owner = r.owner === personId;
    const mine = owner ? 'owner' : (f.grants.get(personId) as 'read' | 'input' | undefined);
    if (!mine) continue;
    terminals.push({
      terminalId: id, owner: r.owner, deviceId: r.deviceId, label: r.label, holder: f.holder, mine,
      grants: owner ? [...f.grants].map(([p, access]) => ({ personId: p, access: access as 'read' | 'input' })) : [],
      stopped: r.stopped, ownerActive: f.ownerActive, deviceOk: f.deviceOk, revision: state.revisions[targetKey({ type: 'terminal', id })] ?? 0,
    });
  }
  const previews: PreviewShareView[] = [];
  for (const [id, r] of Object.entries(ext.previews)) {
    const f = previewFacts(state, id, now)!;
    const owner = r.owner === personId;
    if (!owner && !f.grants.has(personId)) continue;
    previews.push({
      previewId: id, owner: r.owner, deviceId: r.deviceId, label: r.label, port: owner ? r.port : null, mine: owner ? 'owner' : 'interact',
      grants: owner ? [...f.grants.keys()].map((p) => ({ personId: p })) : [],
      stopped: r.stopped, ownerActive: f.ownerActive, deviceOk: f.deviceOk, revision: state.revisions[targetKey({ type: 'preview', id })] ?? 0,
    });
  }
  const computes: ComputeShareView[] = [];
  for (const [id, r] of Object.entries(ext.computes ?? {})) {
    const f = computeFacts(state, id, now)!;
    const owner = r.owner === personId;
    if (!owner && !f.grants.has(personId)) continue;
    computes.push({
      computeId: id, owner: r.owner, deviceId: r.deviceId, label: r.label, mine: owner ? 'owner' : 'use', jobs: [...(owner ? COMPUTE_JOBS : f.jobs.get(personId)!)],
      grants: owner ? [...f.jobs].map(([p, jobs]) => ({ personId: p, jobs: [...jobs] })) : [],
      stopped: r.stopped, ownerActive: f.ownerActive, deviceOk: f.deviceOk, revision: state.revisions[targetKey({ type: 'compute', id })] ?? 0,
    });
  }
  return { terminals, previews, ...(computes.length ? { computes } : {}) };
}
