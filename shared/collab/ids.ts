import { z } from 'zod/v3';
import { COLLAB_LIMITS } from './limits.js';

/**
 * Shared projects: the ids every record uses (docs/collab/ARCHITECTURE.md, decision 7). Nothing in shared/collab imports
 * a Node module, because the page imports these too; the functions that make ids from keys and check signatures live in
 * server/collab/core/.
 *
 * Authorisation always uses these ids, never a name: names and avatars are labels a person can change.
 */

/** A person: `pid1_` and their Ed25519 public key in base64url, so the id itself checks what the person signs. */
export type PersonId = string;
/**
 * A device: its libp2p peer id (base58btc of an Ed25519 key), so the peer the transport authenticated is the device id
 * itself and the id carries the key that checks the device's signatures.
 */
export type DeviceId = string;
/** A shared project: `sp_` and 128 random bits in hex. It never changes, whoever hosts or owns the project. */
export type SharedProjectId = string;
/** One lineage of a project's authoritative log: a recovery from a replica starts a new one (brief 13.4). */
export type IncarnationId = string;
/** An agent's id on its own device, as that device's app knows it. */
export type LocalAgentId = string;
export type ScopeId = string;
export type ResourceId = string;
export type GrantId = string;
export type InvitationId = string;
export type CommandId = string;

export const PERSON_ID_RE = /^pid1_[A-Za-z0-9_-]{43}$/;
/** Every Ed25519 peer id in base58btc is 52 characters and starts with 12D3KooW (an identity multihash of the key). */
export const DEVICE_ID_RE = /^12D3KooW[1-9A-HJ-NP-Za-km-z]{44}$/;
export const SHARED_PROJECT_ID_RE = /^sp_[0-9a-f]{32}$/;
export const INCARNATION_ID_RE = /^inc_[0-9a-f]{32}$/;
/** A plain token: no slash, no space, so it is safe as a key, in a target and in a file name. */
export const TOKEN_RE = /^[A-Za-z0-9_.:-]{1,160}$/;
export const LOCAL_AGENT_ID_RE = /^[A-Za-z0-9_.:-]{1,100}$/;
/** A command id the sending device makes up: long enough to be unique by chance, short enough to key on. */
export const COMMAND_ID_RE = /^[A-Za-z0-9_-]{8,80}$/;
export const HASH_RE = /^[0-9a-f]{64}$/;
export const B64URL_RE = /^[A-Za-z0-9_-]*$/;
/** 32 bytes in base64url without padding: an invitation secret, a key seed. */
export const B64URL_32_RE = /^[A-Za-z0-9_-]{43}$/;
/** An Ed25519 signature (64 bytes) in base64url without padding. */
export const SIGNATURE_RE = /^[A-Za-z0-9_-]{86}$/;

/**
 * Names every plain object inherits (`__proto__`, `constructor`, `toString` and the rest). An id that is one of these
 * would find a built-in instead of nothing when it is looked up in a plain object, so no token may be one (fix pass,
 * 2026-11-22: such an id made the host throw, and `__proto__` replaced a map's prototype). The core's maps also have no
 * prototype and are read through own-property lookups; this is the first of those three guards.
 */
export const RESERVED_NAMES: ReadonlySet<string> = new Set(Object.getOwnPropertyNames(Object.prototype));
export const isReservedName = (id: string): boolean => RESERVED_NAMES.has(id);
const notReserved = (s: string) => !RESERVED_NAMES.has(s);
const RESERVED_MESSAGE = 'a built-in object property name cannot be an id';

/**
 * An id nobody can guess: anything ending in 32 lowercase hex characters (128 bits). Restricted scopes, and resources
 * declared straight into one, need such ids, so a member cannot learn that a hidden one exists by trying names.
 */
export const OPAQUE_ID_RE = /^[A-Za-z0-9_.:-]{0,128}[0-9a-f]{32}$/;
export const isOpaqueId = (id: string): boolean => OPAQUE_ID_RE.test(id) && id.length <= 160;

export const personIdSchema = z.string().regex(PERSON_ID_RE, 'not a person id');
export const deviceIdSchema = z.string().regex(DEVICE_ID_RE, 'not a device id');
export const sharedProjectIdSchema = z.string().regex(SHARED_PROJECT_ID_RE, 'not a shared project id');
export const incarnationIdSchema = z.string().regex(INCARNATION_ID_RE, 'not an incarnation id');
export const tokenSchema = z.string().regex(TOKEN_RE, 'not a plain token of at most 160 characters').refine(notReserved, RESERVED_MESSAGE);
export const localAgentIdSchema = z.string().regex(LOCAL_AGENT_ID_RE, 'not a local agent id of at most 100 characters').refine(notReserved, RESERVED_MESSAGE);
export const commandIdSchema = z.string().regex(COMMAND_ID_RE, 'not a command id').refine(notReserved, RESERVED_MESSAGE);
/**
 * The id of a new resource, scope or grant (second fix pass, 2026-11-22): always opaque, generated at random by the
 * client, so creating one can never collide with a hidden one by guessing, and an "already in use" reply tells nothing.
 */
export const opaqueIdSchema = tokenSchema.refine(isOpaqueId, 'a new resource, scope or grant needs an opaque id: a prefix and 32 random lowercase hex characters');
export const hashSchema = z.string().regex(HASH_RE, 'not a SHA-256 hash in hex');
export const signatureSchema = z.string().regex(SIGNATURE_RE, 'not a signature');
export const secretSchema = z.string().regex(B64URL_32_RE, 'not a 32-byte secret');
export const labelSchema = z.string().min(1).max(COLLAB_LIMITS.label);
export const detailSchema = z.string().max(COLLAB_LIMITS.detail);
/** A time in milliseconds since the epoch, read from an injected clock. Used for expiry and display, never for order. */
export const msSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
/** A log sequence number or a revision: the only order the system trusts. */
export const seqSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

/** An agent: its owner, the device it runs on and its id there. Two owners' agents with one name stay two agents. */
export interface AgentRef {
  personId: PersonId;
  deviceId: DeviceId;
  localAgentId: LocalAgentId;
}
export const agentRefSchema = z.object({ personId: personIdSchema, deviceId: deviceIdSchema, localAgentId: localAgentIdSchema }).strict();

/** An agent's key in the project's directory and its target id: the device id has a fixed length, so this is unambiguous. */
export const agentKey = (ref: Pick<AgentRef, 'deviceId' | 'localAgentId'>): string => `${ref.deviceId}:${ref.localAgentId}`;
/** A command's deduplication key: a command id is unique per sending device, and the device is authenticated. */
export const commandKey = (deviceId: DeviceId, commandId: CommandId): string => `${deviceId}/${commandId}`;
/** A target's key in the project's revision map. */
export const targetKey = (target: { type: string; id: string }): string => `${target.type}:${target.id}`;

/** The scope every project has: the whole project, held by every active member. It can never be restricted. */
export const PROJECT_SCOPE: ScopeId = 'project';

/**
 * Whether a decoded JSON value stays inside the bounds (nesting, items per array or object, characters per string).
 * Iterative, so a hostile value cannot exhaust the stack while it is being checked.
 */
export function jsonWithin(value: unknown, bounds: { depth?: number; items?: number; chars?: number } = {}): boolean {
  const maxDepth = bounds.depth ?? COLLAB_LIMITS.depth, maxItems = bounds.items ?? COLLAB_LIMITS.arrayItems, maxChars = bounds.chars ?? COLLAB_LIMITS.stringChars;
  const stack: Array<[unknown, number]> = [[value, 0]];
  while (stack.length) {
    const [v, depth] = stack.pop()!;
    if (v === null || typeof v === 'boolean') continue;
    if (typeof v === 'number') { if (!Number.isFinite(v)) return false; continue; }
    if (typeof v === 'string') { if (v.length > maxChars) return false; continue; }
    if (depth >= maxDepth) return false;
    if (Array.isArray(v)) {
      if (v.length > maxItems) return false;
      for (const item of v) stack.push([item, depth + 1]);
      continue;
    }
    if (typeof v !== 'object' || (Object.getPrototypeOf(v) !== Object.prototype && Object.getPrototypeOf(v) !== null)) return false;
    const keys = Object.keys(v as object);
    if (keys.length > maxItems) return false;
    for (const key of keys) {
      if (key.length > maxChars) return false;
      stack.push([(v as Record<string, unknown>)[key], depth + 1]);
    }
  }
  return true;
}

/** A payload: any JSON value inside the bounds. The command type's own schema checks its shape. */
export const jsonValueSchema = z.unknown().refine((v) => v !== undefined && jsonWithin(v), 'not a JSON value inside the bounds');
