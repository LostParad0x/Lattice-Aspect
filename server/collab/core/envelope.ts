import { COLLAB_LIMITS } from '../../../shared/collab/limits.js';
import type { AgentRef, DeviceId, PersonId } from '../../../shared/collab/ids.js';
import {
  COLLAB_PROTOCOL, commandSchema, envelopeWireSchema,
  type Command, type DelegationBody, type EventActor, type Refusal, type RefuseCode, type SignedStatement,
} from '../../../shared/collab/protocol.js';
import type { RevocationState } from '../../../shared/collab/records.js';
import { buf, canonicalBytes, fromB64url, parseBoundedJson, sha256Hex, toB64url, utf8, type RandomSource } from './bytes.js';
import { SIGNING_DOMAINS, checkDelegation, publicKeyOfDevice, signBytes, verifyBytes, type DeviceKey } from './identity.js';

/**
 * The command envelope (docs/collab/ARCHITECTURE.md, decision 10; BRIEF.md 6.3). A command is encoded once, and the
 * device signs exactly those bytes; the receiver checks the signature over the bytes it received, never over something
 * it re-encoded. The claimed person and device must match the device's delegation and the peer the transport
 * authenticated, and a claimed agent must be that person's, on that device: changing an envelope field cannot make one
 * member act as another.
 */

export interface SignedEnvelope {
  command: Uint8Array;
  signature: Uint8Array;
  delegation: SignedStatement;
}

/** A command id: 128 random bits, so two devices never pick the same one by chance. */
export const newCommandId = (random: RandomSource): string => `c${buf(random(16)).toString('hex')}`;

/**
 * The id of a new resource, scope or grant: a prefix and 128 random bits in hex, the shape the host requires
 * (`opaqueIdSchema`), so creating one never collides with a hidden one by guessing.
 */
export const newOpaqueId = (random: RandomSource, prefix: string): string => `${prefix}_${buf(random(16)).toString('hex')}`;

/** Encodes a command once, as it will be signed and sent. Refuses a command outside the schema or the size bound. */
export function encodeCommand(command: Command): Uint8Array {
  const checked = commandSchema.parse(command);
  const bytes = canonicalBytes(checked);
  if (bytes.byteLength > COLLAB_LIMITS.commandBytes) throw new Error(`a command is at most ${COLLAB_LIMITS.commandBytes} bytes`);
  return bytes;
}

export function signCommand(command: Command, device: DeviceKey, delegation: SignedStatement): SignedEnvelope {
  if (command.actor.deviceId !== device.deviceId) throw new Error('a command is signed by the device it names');
  const bytes = encodeCommand(command);
  return { command: bytes, signature: signBytes(device.seed, SIGNING_DOMAINS.command, bytes), delegation };
}

/** The envelope as bytes on the wire. */
export function encodeEnvelope(envelope: SignedEnvelope): Uint8Array {
  return utf8(JSON.stringify({ v: 1, command: toB64url(envelope.command), signature: toB64url(envelope.signature), delegation: envelope.delegation }));
}

export function decodeEnvelope(bytes: Uint8Array): { ok: true; envelope: SignedEnvelope } | { ok: false; refusal: Refusal } {
  const parsed = parseBoundedJson(bytes, Math.ceil((COLLAB_LIMITS.commandBytes * 4) / 3) + 8 * 1024, 4);
  const wire = parsed.ok ? envelopeWireSchema.safeParse(parsed.value) : null;
  const command = wire?.success ? fromB64url(wire.data.command) : null, signature = wire?.success ? fromB64url(wire.data.signature) : null;
  if (!wire?.success || !command || !signature) return { ok: false, refusal: refuse('malformed', 'The envelope is not in the expected form.') };
  return { ok: true, envelope: { command, signature, delegation: wire.data.delegation } };
}

export interface VerifyContext {
  /** The peer the transport authenticated (Noise over libp2p): the only device this command can be from. */
  transportPeer: DeviceId;
  now: number;
  skewMs?: number;
  revocationOf?(personId: PersonId): RevocationState | undefined;
  /** Whether the project knows this agent as offered by that person on that device. */
  agentOffered?(ref: AgentRef): boolean;
}

export type VerifiedCommand =
  | { ok: true; command: Command; commandHash: string; actor: EventActor; delegation: DelegationBody }
  | { ok: false; refusal: Refusal };

export const refuse = (code: RefuseCode, detail: string, reconcile = false): Refusal => ({ status: 'refused', code, detail, reconcile });

const DELEGATION_REFUSALS: Record<string, RefuseCode> = {
  malformed: 'bad-delegation', 'bad-signature': 'bad-delegation', 'person-mismatch': 'bad-delegation', 'device-mismatch': 'bad-delegation',
  'not-yet-valid': 'delegation-not-yet-valid', expired: 'delegation-expired', revoked: 'device-revoked',
};

/** Checks a signed envelope: schema, transport peer, signature, delegation, then the agent. Each failure says which. */
export function verifyEnvelope(envelope: SignedEnvelope, ctx: VerifyContext): VerifiedCommand {
  const parsed = parseBoundedJson(envelope.command, COLLAB_LIMITS.commandBytes, COLLAB_LIMITS.depth + 4);
  if (!parsed.ok) return { ok: false, refusal: refuse('malformed', `The command is ${parsed.reason}.`) };
  const major = (parsed.value as { protocol?: { major?: unknown } } | null)?.protocol?.major;
  if (typeof major === 'number' && major !== COLLAB_PROTOCOL.major) return { ok: false, refusal: refuse('protocol-major', `The command speaks protocol ${major}; this app speaks ${COLLAB_PROTOCOL.major}. Update the older app.`) };
  const shaped = commandSchema.safeParse(parsed.value);
  if (!shaped.success) return { ok: false, refusal: refuse('malformed', 'The command does not have the expected fields.') };
  const command = shaped.data as Command, actor = command.actor;
  if (actor.deviceId !== ctx.transportPeer) return { ok: false, refusal: refuse('wrong-peer', 'The command names a device other than the one it came from.') };
  const deviceKey = publicKeyOfDevice(actor.deviceId);
  if (!deviceKey || !verifyBytes(deviceKey, SIGNING_DOMAINS.command, envelope.command, envelope.signature)) return { ok: false, refusal: refuse('bad-signature', 'The command was not signed by the device it names.') };
  const delegation = checkDelegation(envelope.delegation, { personId: actor.personId, deviceId: actor.deviceId, now: ctx.now, skewMs: ctx.skewMs, revocation: ctx.revocationOf?.(actor.personId) });
  if (!delegation.ok) return { ok: false, refusal: refuse(DELEGATION_REFUSALS[delegation.code] ?? 'bad-delegation', delegation.detail) };
  if (actor.agent) {
    if (actor.agent.personId !== actor.personId || actor.agent.deviceId !== actor.deviceId) return { ok: false, refusal: refuse('agent-mismatch', 'The agent named belongs to another person or device.') };
    if (ctx.agentOffered && !ctx.agentOffered(actor.agent)) return { ok: false, refusal: refuse('agent-not-offered', 'The agent named is not offered to this project from that device.') };
  }
  return {
    ok: true,
    command,
    commandHash: sha256Hex(envelope.command),
    actor: { personId: actor.personId, deviceId: actor.deviceId, ...(actor.agent ? { agent: actor.agent } : {}), delegationSeq: delegation.body.seq, delegationNotAfter: delegation.body.notAfter },
    delegation: delegation.body,
  };
}
