import type { DeviceId, PersonId } from '../../../shared/collab/ids.js';
import type { DocActor } from '../../../shared/collab/documents.js';
import type { ProjectState } from '../../../shared/collab/records.js';
import { effectiveAccess } from '../core/access.js';
import { isRevoked } from '../core/identity.js';
import { own } from '../core/maps.js';

/**
 * Who may read and edit a shared document, from the project's state through the core's one effective-access function
 * (ARCHITECTURE.md decision 8): reading needs `read` in the document's scope, editing `edit`, commenting `discuss`,
 * suggesting `suggest` (the brief's role table: owners, maintainers and contributors edit; reviewers comment and suggest;
 * viewers read). An agent edits only as far as its owner may, on its owner's device, under the owner's offer. A device
 * its person revoked reads and writes nothing. Used by the host on every update it accepts and every byte it sends.
 */

/** A device the project knows as revoked by its person (or as another person's), so nothing from or to it is honoured. */
export function deviceBarred(state: Readonly<ProjectState>, personId: PersonId, deviceId: DeviceId): boolean {
  const rec = own(state.devices, deviceId);
  if (!rec) return false;
  return rec.personId !== personId || isRevoked(own(state.revocations, personId), deviceId, rec.delegationSeq);
}

export function mayRead(state: Readonly<ProjectState>, personId: PersonId, deviceId: DeviceId, scopeId: string, now: number): boolean {
  if (deviceBarred(state, personId, deviceId)) return false;
  return effectiveAccess(state, { requester: personId, capability: 'read', scopeId }, now).allow;
}

export function mayDo(state: Readonly<ProjectState>, actor: DocActor, scopeId: string, capability: 'edit' | 'discuss' | 'suggest', now: number): boolean {
  if (deviceBarred(state, actor.personId, actor.deviceId)) return false;
  if (actor.agent) {
    // an agent acts only on its owner's device, as its owner's, within what its owner offered and may do
    if (actor.agent.personId !== actor.personId || actor.agent.deviceId !== actor.deviceId) return false;
    return effectiveAccess(state, { requester: actor.personId, capability, scopeId, execution: { executor: actor.agent, action: 'agent.run' } }, now).allow;
  }
  return effectiveAccess(state, { requester: actor.personId, capability, scopeId }, now).allow;
}

export const mayWrite = (state: Readonly<ProjectState>, actor: DocActor, scopeId: string, now: number): boolean => mayDo(state, actor, scopeId, 'edit', now);
