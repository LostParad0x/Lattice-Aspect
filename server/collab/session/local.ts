import type { PersonId, SharedProjectId } from '../../../shared/collab/ids.js';
import { COLLAB_PROTOCOL, type Command, type SignedStatement } from '../../../shared/collab/protocol.js';
import type { RandomSource } from '../core/bytes.js';
import { newCommandId } from '../core/envelope.js';
import type { DeviceKey } from '../core/identity.js';
import type { CommandRegistry } from '../core/registry.js';
import { takeActingAgent } from './acting.js';

/** The person and device a session acts as on this installation. The person key itself never reaches the session layer. */
export interface LocalIdentity {
  personId: PersonId;
  label: string;
  device: DeviceKey;
  /** The person's delegation for this device, attached to every command it signs. */
  delegation: SignedStatement;
}

/**
 * A command from this device, with the target its type names (so the host's target check passes) and the basis the
 * caller gives: a replica's latest `basis` from its host, never a log sequence it saw (docs/collab/progress/2C.md).
 */
export function buildCommand(registry: CommandRegistry, input: {
  local: LocalIdentity; projectId: SharedProjectId; authority: { incarnationId: string; epoch: number }; basisSeq: number;
  type: string; payload: unknown; now: number; random: RandomSource; expectedRevision?: number; causationId?: string | null;
}): Command {
  // package 5B: a shared run's project action names its agent (acting.ts); everything else is the person's own
  const as = takeActingAgent(input.type, input.local.personId, input.local.device.deviceId);
  const actor = { personId: input.local.personId, deviceId: input.local.device.deviceId, ...(as ? { agent: { ...as.agent } } : {}) };
  const command: Command = {
    protocol: { ...COLLAB_PROTOCOL }, projectId: input.projectId, incarnationId: input.authority.incarnationId, authorityEpoch: input.authority.epoch,
    commandId: newCommandId(input.random), causationId: input.causationId ?? null, basisSeq: input.basisSeq, issuedAt: input.now,
    actor, target: { type: 'none', id: 'none' }, type: input.type, payload: input.payload,
    ...(as?.grantId ? { grantId: as.grantId } : {}), ...(as?.onBehalfOf ? { onBehalfOf: as.onBehalfOf as PersonId } : {}),
  };
  const spec = registry.get(input.type);
  const parsed = spec?.payload.safeParse(input.payload);
  if (spec && parsed?.success) command.target = spec.target(parsed.data, command, { ...actor, delegationSeq: 0, delegationNotAfter: null });
  if (input.expectedRevision !== undefined) command.target = { ...command.target, expectedRevision: input.expectedRevision };
  return command;
}
