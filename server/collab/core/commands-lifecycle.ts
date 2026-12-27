import { canonicalJson } from './bytes.js';
import {
  EMPTY_LIFECYCLE_EXT, hostingNoticePayload, projectArchivePayload, projectDeletePayload, projectRestorePayload, projectRetentionPayload,
  type LifecycleExt, type RetentionPolicy,
} from '../../../shared/collab/lifecycle.js';
import type { RejectCode } from '../../../shared/collab/protocol.js';
import type { ProjectState } from '../../../shared/collab/records.js';
import { memberCapabilities } from './access.js';
import { own } from './maps.js';
import { defineCommand, type CommandSpec, type Decision } from './registry.js';

/**
 * Shared projects package 7B: the command types that change what a project is, beside the core's (core/commands.ts),
 * registered after the room's by one line in `coreRegistry`.
 *
 * - `project.archive` (an owner): the project becomes read-only. The log takes nothing more but the few types below that
 *   say they are allowed while archived, so no message, task, document change, grant or run is accepted. History stays.
 * - `project.restore` (an owner, only while archived): back to active. The documented way back from an archive.
 * - `project.delete` (an owner, active or archived): the project ends for everyone. It names the project as it is called
 *   (a stale page cannot delete another), how long the host keeps the history before its copy may go, and whether an
 *   export was taken. Nothing is accepted afterwards. Copies already on members' devices stay there until each person
 *   removes their own: the command cannot reach a device that is not connected, and says so (the op's answer).
 * - `hosting.notice` (the hosting device's person, with `hosting.manage`): the host says in the log, before it goes, that
 *   it is making the project unavailable, so connected members are told rather than silently abandoned; and that it is
 *   back. Allowed while archived (an archived project may still be hosted read-only, or stop being).
 * - `project.retention.set` (an owner: the deletion policy is `ownership.manage`'s): what the project keeps and for how
 *   long. Allowed while archived.
 *
 * Ownership transfer is the core's (`ownership.offer`, `.accept`, `.cancel`): it changes roles only, never the host
 * authority or any device's execution grant. What the host keeps of these is `ext.lifecycle` (shared/collab/lifecycle.ts).
 */

const accept = (payload: unknown): Decision => ({ ok: true, event: { payload } });
const reject = (code: RejectCode, detail: string): Decision => ({ ok: false, code, detail });
const PROJECT = (projectId: string) => ({ type: 'project', id: projectId });

/** The lifecycle record of a state, to read. */
export function lifecycleExt(state: Readonly<ProjectState>): Readonly<LifecycleExt> {
  return (own(state.ext, 'lifecycle') as LifecycleExt | undefined) ?? EMPTY_LIFECYCLE_EXT;
}

/** The lifecycle record of a state, to change in `reduce` (made on first use). */
function mutable(state: ProjectState): LifecycleExt {
  let ext = own(state.ext, 'lifecycle') as LifecycleExt | undefined;
  if (!ext) {
    ext = { ...EMPTY_LIFECYCLE_EXT };
    state.ext.lifecycle = ext;
  }
  return ext;
}

const ownerOnly = (state: Readonly<ProjectState>, personId: string, what: string): Decision | null =>
  memberCapabilities(state, personId as never).has('ownership.manage') ? null : reject('not-allowed', `Only an owner can ${what}.`);

const projectArchive = defineCommand({
  type: 'project.archive', payload: projectArchivePayload, personOnly: true,
  target: (_p, command) => PROJECT(command.projectId),
  decide({ state, payload, actor }) {
    return ownerOnly(state, actor.personId, 'archive the project') ?? accept({ by: actor.personId, note: payload.note });
  },
  reduce(state, event) {
    const p = event.payload as { by: string; note: string };
    state.lifecycle = 'archived';
    mutable(state).archived = { by: p.by, seq: event.seq, note: p.note };
  },
});

const projectRestore = defineCommand({
  type: 'project.restore', payload: projectRestorePayload, personOnly: true, allowedWhile: ['archived'],
  target: (_p, command) => PROJECT(command.projectId),
  decide({ state, payload, actor }) {
    if (state.lifecycle !== 'archived') return reject('no-change', 'The project is not archived.');
    return ownerOnly(state, actor.personId, 'restore an archived project') ?? accept({ by: actor.personId, note: payload.note });
  },
  reduce(state, event) {
    state.lifecycle = 'active';
    const ext = mutable(state);
    ext.archived = null;
    ext.restoredSeq = event.seq;
  },
});

const projectDelete = defineCommand({
  type: 'project.delete', payload: projectDeletePayload, personOnly: true, allowedWhile: ['archived'],
  target: (_p, command) => PROJECT(command.projectId),
  decide({ state, payload, actor }) {
    const refused = ownerOnly(state, actor.personId, 'delete the project');
    if (refused) return refused;
    // named as it is called now: a page showing an old name, or another project, deletes nothing
    if (payload.confirmName !== state.name) return reject('invalid-payload', 'The name given does not match the project\'s name; nothing was deleted.');
    return accept({ by: actor.personId, retainDays: payload.retainDays, exportTaken: payload.exportTaken, note: payload.note });
  },
  reduce(state, event) {
    const p = event.payload as { by: string; retainDays: number; exportTaken: boolean; note: string };
    state.lifecycle = 'deleted';
    mutable(state).deleted = { by: p.by, seq: event.seq, retainDays: p.retainDays, exportTaken: p.exportTaken, note: p.note };
  },
});

const hostingNotice = defineCommand({
  type: 'hosting.notice', payload: hostingNoticePayload, personOnly: true, allowedWhile: ['archived'],
  target: () => ({ type: 'hosting', id: 'project' }),
  decide({ state, payload, actor }) {
    // only the device holding the authoritative log speaks for its own availability
    if (actor.deviceId !== state.authority.hostDeviceId) return reject('not-allowed', 'Only the device that hosts the project says whether it is available.');
    if (!memberCapabilities(state, actor.personId).has('hosting.manage')) return reject('not-allowed', 'Only someone who manages hosting can make the project unavailable.');
    const now = lifecycleExt(state).hosting?.state ?? 'available';
    if (now === payload.state) return reject('no-change', `The project is already ${payload.state}.`);
    return accept({ state: payload.state, note: payload.note });
  },
  reduce(state, event) {
    const p = event.payload as { state: 'available' | 'unavailable'; note: string };
    mutable(state).hosting = { state: p.state, seq: event.seq, note: p.note };
  },
});

const projectRetention = defineCommand({
  type: 'project.retention.set', payload: projectRetentionPayload, personOnly: true, allowedWhile: ['archived'],
  target: () => ({ type: 'retention', id: 'project' }),
  decide({ state, payload, actor }) {
    const refused = ownerOnly(state, actor.personId, 'set what the project keeps');
    if (refused) return refused;
    const current = lifecycleExt(state).retention;
    if (current && canonicalJson(current) === canonicalJson(payload.policy)) return reject('no-change', 'The retention policy is already set that way.');
    return accept({ policy: payload.policy });
  },
  reduce(state, event) {
    mutable(state).retention = { ...(event.payload as { policy: RetentionPolicy }).policy };
  },
});

/** In the order the registry takes them. */
export const LIFECYCLE_COMMANDS: readonly CommandSpec[] = [projectArchive, projectRestore, projectDelete, hostingNotice, projectRetention];
