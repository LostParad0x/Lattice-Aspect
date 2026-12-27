import { COLLAB_OP_DEADLINE_MS, type CollabBody, type CollabOp, type CollabResult } from '../../../shared/collab/ipc.js';
import type { IdentityConfirm, IdentityFloorConfirm, IdentityStatus } from '../../../shared/collab/identity-api.js';
import type { DeviceId } from '../../../shared/collab/ids.js';
import type { SignedStatement } from '../../../shared/collab/protocol.js';
import type { IdentityService } from '../identity/service.js';

/**
 * The service's side of the engine binding (Shared projects package 2D), for the package that puts the binding behind
 * routes: the steps that need the identity service, which only the service process holds. Nothing here runs in the
 * engine, and the engine never imports it.
 *
 * - `provideIdentity`: when an op answers `no-identity`, or the engine says `identity-needed`, the device key and
 *   delegation go to the engine over its IPC channel (identity.provide), and nowhere else.
 * - `floor-too-low`, in two steps (fix pass): `reportFloorTooLow` checks the person-signed floor the engine's event
 *   carries and says what a re-issue would do, changing nothing, for the page; the person then confirms through the
 *   identity route (`POST /api/collab/identity/raise-floor`), which runs `confirmFloorRaise`: the identity service
 *   re-issues above that verified floor and the engine gets the new delegation (identity.delegation).
 */

/** What these helpers need of the engine: `CollabEngineSupervisor.request`, or a test's client. */
export interface EngineRequester {
  request<O extends CollabOp>(op: O, body: CollabBody<O>, ms?: number): Promise<CollabResult<O>>;
}

/**
 * The person's label as members see it: the profile's display name, else a plain word. Cut between code points (identity
 * third fix pass) to the 120 UTF-16 units the IPC label takes, so an emoji is never split into half a surrogate pair.
 */
function labelOf(identity: IdentityService): string {
  const profile = identity.publicIdentity()?.profile as { displayName?: string | null } | undefined;
  let name = '';
  for (const ch of profile?.displayName?.trim() ?? '') { if (name.length + ch.length > 120) break; name += ch; }
  return name || 'Member';
}

/** Hands the engine this device's identity (the IPC channel is the only place the key goes). */
export async function provideIdentity(identity: IdentityService, engine: EngineRequester, sinceRevocation = 0): Promise<CollabResult<'identity.provide'>> {
  const id = await identity.engineIdentity(sinceRevocation);
  return engine.request('identity.provide', {
    personId: id.personId, deviceId: id.deviceId, deviceKey: id.deviceKey, delegation: id.delegation, label: labelOf(identity), revocations: id.revocations.slice(-64),
  }, COLLAB_OP_DEADLINE_MS['identity.provide']);
}

/** The floor values a notice was already raised for, per identity service (identity third fix pass), at most 64 kept. */
const noticed = new WeakMap<IdentityService, number[]>();

/**
 * For the page: what answering the engine's `floor-too-low` would do. Refused (and nothing changed) unless the floor is
 * the person's own signature. `notice` (identity third fix pass) says whether to raise a notice for it: only when
 * checkFloor says a raise is really needed (`satisfied` false), and at most once per floor value, so a host repeating a
 * `floor-too-low` the person has already seen, or one this device already meets, raises nothing.
 */
export async function reportFloorTooLow(identity: IdentityService, event: { projectId: string; statement: SignedStatement }): Promise<{ projectId: string; floor: number; devicesVoided: DeviceId[]; confirm: IdentityFloorConfirm | null; satisfied: boolean; notice: boolean }> {
  const checked = await identity.checkFloor(event.statement);
  const seen = noticed.get(identity) ?? [];
  const notice = !checked.satisfied && !seen.includes(checked.floor);
  if (notice) noticed.set(identity, [...seen, checked.floor].slice(-64));
  return { projectId: event.projectId, floor: checked.floor, devicesVoided: checked.devicesVoided, confirm: checked.confirm, satisfied: checked.satisfied, notice };
}

/**
 * The person confirmed: the identity service re-issues above the verified floor, then the engine gets the delegation and
 * the floor revocation. `engine` is null, or not running, when the engine is off: it then gets the delegation with its
 * next identity (`engine: 'later'`).
 */
export async function confirmFloorRaise(identity: IdentityService, engine: EngineRequester | null, input: { statement: SignedStatement; confirm: IdentityConfirm }): Promise<{ status: IdentityStatus; engine: 'updated' | 'later' }> {
  const status = await identity.raiseFloor(input);
  const delegation = identity.publicIdentity()?.delegation;
  const revocation = identity.revocationsSince(0).statements.at(-1)?.statement ?? null;
  if (!engine || !delegation) return { status, engine: 'later' };
  try {
    const r = await engine.request('identity.delegation', { delegation, revocation }, COLLAB_OP_DEADLINE_MS['identity.delegation']);
    return { status, engine: r.ok ? 'updated' : 'later' };
  } catch {
    return { status, engine: 'later' };
  }
}
