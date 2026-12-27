import type { DeviceId, PersonId, ScopeId } from '../../../shared/collab/ids.js';
import type { Command, EventActor, RejectCode } from '../../../shared/collab/protocol.js';
import type { ProjectState } from '../../../shared/collab/records.js';
import {
  ARTIFACT_LIMITS, artifactAcceptPayload, artifactCommentPayload, artifactCreatePayload, artifactPathKey, artifactProposePayload, artifactReleasePayload,
  artifactReservePayload, type ArtifactKind,
} from '../../../shared/collab/artifacts.js';
import { TAKEN_DETAIL, holdsScope, isOwner, scopeCapabilities } from './access.js';
import { dict, own } from './maps.js';
import { defineCommand, type CommandSpec, type Decision, type DecidedEvent } from './registry.js';

/**
 * Shared projects package 3C: the artifact command types (docs/collab/progress/3C.md; shared/collab/artifacts.ts). An
 * artifact and each of its versions are known by the command that made them (`<deviceId>:<commandId>`, as the room's
 * records are), and every event is in the artifact's scope, so a member who does not hold it receives nothing of it.
 *
 * What the host keeps (`ext.artifacts`), bounded, is what it needs to check later commands and to serve the bytes: each
 * artifact's scope, path key, kind, head, versions (content hash and length, base, whether ever accepted, author) and
 * reservation. Names, notes and comments live only in the events.
 *
 * Reservations expire by the host's clock (`now` in `decide`); the time a reservation lapses is put in the event, so the
 * state stays a fold of the log. A lapsed reservation is simply none: whoever holds the artifact next may accept a
 * version, and a version the earlier holder sends later is kept as a proposal on its base, never discarded.
 */

export interface ArtifactVersionEntry { h: string; l: number; b: string | null; a: 0 | 1; p: PersonId }
export interface ArtifactEntry {
  scope: ScopeId;
  path: string;
  kind: ArtifactKind;
  head: string;
  versions: Record<string, ArtifactVersionEntry>;
  n: number;
  res: { p: PersonId; d: DeviceId; u: number } | null;
  s: number;
}
export interface ArtifactsExt { artifacts: Record<string, ArtifactEntry>; count: number; comments: number }

const EMPTY: ArtifactsExt = { artifacts: {}, count: 0, comments: 0 };

export function artifactsExt(state: Readonly<ProjectState>): Readonly<ArtifactsExt> {
  return (own(state.ext, 'artifacts') as ArtifactsExt | undefined) ?? EMPTY;
}

function mutable(state: ProjectState): ArtifactsExt {
  let ext = own(state.ext, 'artifacts') as ArtifactsExt | undefined;
  if (!ext) {
    ext = { artifacts: dict(), count: 0, comments: 0 };
    state.ext.artifacts = ext;
  } else if (Object.getPrototypeOf(ext.artifacts) !== null) {
    ext.artifacts = dict(ext.artifacts);
    for (const id of Object.keys(ext.artifacts)) ext.artifacts[id]!.versions = dict(ext.artifacts[id]!.versions);
  }
  return ext;
}

const accept = (payload: unknown, more: Omit<DecidedEvent, 'payload'> = {}): Decision => ({ ok: true, event: { payload, ...more } });
const reject = (code: RejectCode, detail: string): Decision => ({ ok: false, code, detail });
const madeId = (command: Command, actor: Pick<EventActor, 'deviceId'>): string => `${actor.deviceId}:${command.commandId}`;
const needsRevision = (command: Command): boolean => command.target.expectedRevision === undefined;

const NO_ARTIFACT = 'There is no such artifact you can see.';
const NO_VERSION = 'There is no such version of this artifact.';
const NEEDS_REVISION = 'This change names the revision of the artifact it was made against; read the artifact and send its revision with the change.';

/** An artifact the person may see now (one in a scope they do not hold looks exactly like one that does not exist). */
export function seenArtifact(state: Readonly<ProjectState>, personId: PersonId, id: string): ArtifactEntry | null {
  const a = own(artifactsExt(state).artifacts, id);
  return a && own(state.scopes, a.scope) && holdsScope(state, personId, a.scope) ? a : null;
}

/** A reservation that has not lapsed by the host's clock now. */
export const liveReservation = (a: Pick<ArtifactEntry, 'res'>, now: number) => (a.res && a.res.u > now ? a.res : null);

const mayEdit = (state: Readonly<ProjectState>, personId: PersonId, scope: ScopeId) => scopeCapabilities(state, personId, scope).has('edit');

/**
 * Whether a new path would share a file or folder with an artifact the sender can see: the same path in another letter
 * case or Unicode form, a file where the other has a folder, or one folder spelled two ways. Only visible artifacts are
 * compared, so the answer tells nothing about hidden ones; the install boundary checks the disk itself again.
 */
function pathCollision(state: Readonly<ProjectState>, personId: PersonId, path: string): boolean {
  const segs = path.split('/'), key = artifactPathKey(path);
  for (const id of Object.keys(artifactsExt(state).artifacts)) {
    const a = seenArtifact(state, personId, id);
    if (!a) continue;
    const other = a.path, okey = artifactPathKey(other);
    if (okey === key || key.startsWith(`${okey}/`) || okey.startsWith(`${key}/`)) return true;
    const osegs = other.split('/');
    for (let i = 0; i < Math.min(segs.length, osegs.length) - 1; i++) {
      if (artifactPathKey(segs[i]!) !== artifactPathKey(osegs[i]!)) break;
      if (segs[i] !== osegs[i]) return true;
    }
  }
  return false;
}

const accessIn = (capability: 'edit' | 'suggest' | 'discuss') => <P extends { artifactId: string }>(p: P, state: Readonly<ProjectState>, actor: EventActor) => {
  const a = seenArtifact(state, actor.personId, p.artifactId);
  return a ? { capability, scopeId: a.scope } : null;
};

const artifactCreate = defineCommand({
  type: 'artifact.create', payload: artifactCreatePayload,
  target: (_p, command, actor) => ({ type: 'artifact', id: madeId(command, actor) }),
  access: (p, state, actor) => (own(state.scopes, p.scopeId) && holdsScope(state, actor.personId, p.scopeId) ? { capability: 'edit', scopeId: p.scopeId } : null),
  decide({ state, payload, actor, command }) {
    if (!own(state.scopes, payload.scopeId) || !holdsScope(state, actor.personId, payload.scopeId)) return reject('unknown-scope', 'There is no such scope you hold.');
    const ext = artifactsExt(state);
    if (own(ext.artifacts, madeId(command, actor))) return reject('exists', TAKEN_DETAIL);
    if (ext.count >= ARTIFACT_LIMITS.artifacts) return reject('limit', `A project holds at most ${ARTIFACT_LIMITS.artifacts} artifacts.`);
    if (pathCollision(state, actor.personId, payload.path)) return reject('exists', 'Another artifact already uses that path, or the same folder spelled another way.');
    return accept(payload, { scopeId: payload.scopeId });
  },
  reduce(state, event) {
    const p = event.payload as { scopeId: ScopeId; path: string; kind: ArtifactKind; content: { hash: string; length: number } };
    const ext = mutable(state), id = event.target.id;
    ext.artifacts[id] = { scope: p.scopeId, path: p.path, kind: p.kind, head: id, versions: dict({ [id]: { h: p.content.hash, l: p.content.length, b: null, a: 1, p: event.actor.personId } }), n: 1, res: null, s: event.seq };
    ext.count += 1;
  },
});

/**
 * A new version on a base. It becomes the head at once only when asked, when its base is still the head, when its sender
 * may edit, and when nobody else holds a live reservation; otherwise it is kept as a sibling proposal. Two replacements
 * made on one head both survive: the first accepted becomes the head, the second stays a proposal on the same base.
 */
const artifactPropose = defineCommand({
  type: 'artifact.propose', payload: artifactProposePayload,
  target: (p) => ({ type: 'artifact', id: p.artifactId }),
  access: accessIn('suggest'),
  decide({ state, payload, actor, command, now }) {
    const a = seenArtifact(state, actor.personId, payload.artifactId);
    if (!a) return reject('unknown-resource', NO_ARTIFACT);
    const versionId = madeId(command, actor);
    if (own(a.versions, versionId)) return reject('exists', TAKEN_DETAIL);
    if (!own(a.versions, payload.base)) return reject('unknown-resource', NO_VERSION);
    if (a.n >= ARTIFACT_LIMITS.versionsPerArtifact) return reject('limit', `An artifact keeps at most ${ARTIFACT_LIMITS.versionsPerArtifact} versions.`);
    const res = liveReservation(a, now);
    let held: 'base-moved' | 'reserved' | 'not-allowed' | 'not-asked' | null = null;
    if (!payload.accept) held = 'not-asked';
    else if (payload.base !== a.head) held = 'base-moved';
    else if (res && res.p !== actor.personId) held = 'reserved';
    else if (!mayEdit(state, actor.personId, a.scope)) held = 'not-allowed';
    return accept({ ...payload, versionId, accepted: held === null, held }, { scopeId: a.scope });
  },
  reduce(state, event) {
    const p = event.payload as { artifactId: string; base: string; versionId: string; accepted: boolean; content: { hash: string; length: number } };
    const a = own(mutable(state).artifacts, p.artifactId);
    if (!a) return;
    a.versions[p.versionId] = { h: p.content.hash, l: p.content.length, b: p.base, a: p.accepted ? 1 : 0, p: event.actor.personId };
    a.n += 1;
    if (p.accepted) a.head = p.versionId;
  },
});

const artifactAccept = defineCommand({
  type: 'artifact.accept', payload: artifactAcceptPayload,
  target: (p) => ({ type: 'artifact', id: p.artifactId }),
  access: accessIn('edit'),
  decide({ state, payload, actor, command, now }) {
    const a = seenArtifact(state, actor.personId, payload.artifactId);
    if (!a) return reject('unknown-resource', NO_ARTIFACT);
    if (needsRevision(command)) return reject('invalid-payload', NEEDS_REVISION);
    if (!own(a.versions, payload.versionId)) return reject('unknown-resource', NO_VERSION);
    if (a.head === payload.versionId) return reject('no-change', 'That version is already the head.');
    const res = liveReservation(a, now);
    if (res && res.p !== actor.personId) return reject('not-allowed', 'Someone else holds this artifact\'s reservation; a version can be accepted once they release it or it lapses.');
    return accept({ ...payload, previous: a.head }, { scopeId: a.scope });
  },
  reduce(state, event) {
    const p = event.payload as { artifactId: string; versionId: string };
    const a = own(mutable(state).artifacts, p.artifactId);
    const v = a ? own(a.versions, p.versionId) : undefined;
    if (!a || !v) return;
    a.head = p.versionId;
    v.a = 1;
  },
});

const artifactReserve = defineCommand({
  type: 'artifact.reserve', payload: artifactReservePayload,
  target: (p) => ({ type: 'artifact', id: p.artifactId }),
  access: accessIn('edit'),
  decide({ state, payload, actor, command, now }) {
    const a = seenArtifact(state, actor.personId, payload.artifactId);
    if (!a) return reject('unknown-resource', NO_ARTIFACT);
    if (needsRevision(command)) return reject('invalid-payload', NEEDS_REVISION);
    const res = liveReservation(a, now);
    if (res && res.p !== actor.personId) return reject('not-allowed', 'Someone else holds this artifact\'s reservation until it lapses or they release it.');
    // the time it lapses is decided here, by the host's clock, and carried in the event: the state stays a fold of the log
    return accept({ artifactId: payload.artifactId, ttlMs: payload.ttlMs, until: now + payload.ttlMs }, { scopeId: a.scope });
  },
  reduce(state, event) {
    const p = event.payload as { artifactId: string; until: number };
    const a = own(mutable(state).artifacts, p.artifactId);
    if (a) a.res = { p: event.actor.personId, d: event.actor.deviceId, u: p.until };
  },
});

const artifactRelease = defineCommand({
  type: 'artifact.release', payload: artifactReleasePayload,
  target: (p) => ({ type: 'artifact', id: p.artifactId }),
  access: accessIn('edit'),
  decide({ state, payload, actor, now }) {
    const a = seenArtifact(state, actor.personId, payload.artifactId);
    if (!a) return reject('unknown-resource', NO_ARTIFACT);
    const res = liveReservation(a, now);
    if (!res) return reject('no-change', 'Nobody holds this artifact\'s reservation.');
    if (res.p !== actor.personId && !isOwner(state, actor.personId)) return reject('not-allowed', 'Only the person holding the reservation, or an owner, releases it.');
    return accept({ artifactId: payload.artifactId, holder: res.p }, { scopeId: a.scope });
  },
  reduce(state, event) {
    const a = own(mutable(state).artifacts, (event.payload as { artifactId: string }).artifactId);
    if (a) a.res = null;
  },
});

/** A comment has its own target, so commenting never makes an accept or a reservation against the artifact stale. */
const artifactComment = defineCommand({
  type: 'artifact.comment', payload: artifactCommentPayload,
  target: (_p, command, actor) => ({ type: 'artifact-comment', id: madeId(command, actor) }),
  access: accessIn('discuss'),
  decide({ state, payload, actor }) {
    const a = seenArtifact(state, actor.personId, payload.artifactId);
    if (!a) return reject('unknown-resource', NO_ARTIFACT);
    if (payload.versionId !== null && !own(a.versions, payload.versionId)) return reject('unknown-resource', NO_VERSION);
    if (artifactsExt(state).comments >= ARTIFACT_LIMITS.comments) return reject('limit', `A project holds at most ${ARTIFACT_LIMITS.comments} artifact comments.`);
    return accept(payload, { scopeId: a.scope });
  },
  reduce(state) { mutable(state).comments += 1; },
});

export const ARTIFACT_COMMANDS: readonly CommandSpec[] = [artifactCreate, artifactPropose, artifactAccept, artifactReserve, artifactRelease, artifactComment] as CommandSpec[];

/** A version the person may see, with its artifact's scope: for references from issues and evidence. */
export function seenVersion(state: Readonly<ProjectState>, personId: PersonId, artifactId: string, versionId: string | null): ScopeId | null {
  const a = seenArtifact(state, personId, artifactId);
  if (!a) return null;
  if (versionId !== null && !own(a.versions, versionId)) return null;
  return a.scope;
}
