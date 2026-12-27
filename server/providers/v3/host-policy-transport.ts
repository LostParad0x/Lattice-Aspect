import crypto from 'node:crypto';
import { z } from 'zod';
import { AllowedBackendSchema, type AllowedBackend } from '../../../shared/runtime-contract-v2.js';
import {
  CONFINEMENT_MODES,
  SESSION_VISIBILITIES,
  isRetiredProvider,
  type ConfinementMode,
  type SessionVisibility,
} from './contract.js';

/**
 * Authenticated, secret-free policy transport envelope for `lattice-runtime-host` (Track A2 / C1).
 * Zero `electron` imports. Zero secrets or credential-bearing keys permitted anywhere in the payload.
 */

export const RUNTIME_HOST_POLICY_SCHEMA_VERSION = 1 as const;
export const RUNTIME_HOST_APPROVAL_MODES = ['ask', 'scoped', 'trusted'] as const;
export type RuntimeHostApprovalMode = (typeof RUNTIME_HOST_APPROVAL_MODES)[number];

const NonEmptyTrimmedString = z.string().trim().min(1);
const Sha256HexString = z.string().regex(/^[0-9a-f]{64}$/, 'envelopeDigest must be a 64-char lowercase hex SHA-256 digest');

export const FORBIDDEN_POLICY_SECRET_KEY_TOKENS = [
  'apikey',
  'accesstoken',
  'refreshtoken',
  'cookie',
  'pagekey',
  'authorization',
  'password',
  'secret',
  'token',
  'credential',
] as const;

export const RuntimeHostNetworkGrantSchema = z.discriminatedUnion('mode', [
  // Issued by the managed service for one operation. A saved grant is re-evaluated for every turn.
  z.object({
    mode: z.literal('managed-turn'),
    sessionId: NonEmptyTrimmedString,
    operationId: NonEmptyTrimmedString,
    grantId: z.string().regex(/^n[gr][a-f0-9]{10}$/),
  }).strict(),
  z.object({
    mode: z.literal('off'),
  }).strict(),
  z.object({
    mode: z.literal('allowlist'),
    destinations: z.array(NonEmptyTrimmedString).min(1),
  }).strict(),
]);
export type RuntimeHostNetworkGrant = z.infer<typeof RuntimeHostNetworkGrantSchema>;

/** A runtime opened with a turn grant must be replaced when the session, turn or approval changes. */
export function managedNetworkChanged(prior: RuntimeHostNetworkGrant | undefined, next: RuntimeHostNetworkGrant | undefined): boolean {
  if (prior?.mode !== 'managed-turn' && next?.mode !== 'managed-turn') return false;
  return prior?.mode !== 'managed-turn' || next?.mode !== 'managed-turn' || prior.sessionId !== next.sessionId
    || prior.operationId !== next.operationId || prior.grantId !== next.grantId;
}

export const RuntimeHostPerTurnPolicySchema = z.object({
  hasContextPack: z.boolean(),
  imageCount: z.number().int().min(0),
  defaultEffort: z.string().trim().min(1).max(64).optional(),
  stagedSkillNames: z.array(NonEmptyTrimmedString).optional(),
}).strict();
export type RuntimeHostPerTurnPolicy = z.infer<typeof RuntimeHostPerTurnPolicySchema>;

export const RuntimeHostPolicyEnvelopeBodySchema = z.object({
  schemaVersion: z.literal(RUNTIME_HOST_POLICY_SCHEMA_VERSION),
  provider: AllowedBackendSchema,
  confinement: z.enum(CONFINEMENT_MODES),
  cwd: NonEmptyTrimmedString,
  allowedRoots: z.array(NonEmptyTrimmedString),
  protectedRoots: z.array(NonEmptyTrimmedString),
  attachmentRoots: z.array(NonEmptyTrimmedString),
  hostTools: z.array(NonEmptyTrimmedString),
  vaultReadRoots: z.array(NonEmptyTrimmedString),
  vaultWriteRoots: z.array(NonEmptyTrimmedString),
  searchProtected: z.boolean(),
  visibility: z.enum(SESSION_VISIBILITIES),
  watcherOutsideSource: z.boolean(),
  accountIdentity: z.string().trim().min(1).max(256).optional(),
  title: z.string().max(240).optional(),
  approvalMode: z.enum(RUNTIME_HOST_APPROVAL_MODES).optional(),
  networkGrant: RuntimeHostNetworkGrantSchema,
  perTurn: RuntimeHostPerTurnPolicySchema.optional(),
}).strict();
export type RuntimeHostPolicyEnvelopeBody = z.infer<typeof RuntimeHostPolicyEnvelopeBodySchema>;

export const RuntimeHostPolicyEnvelopeSchema = RuntimeHostPolicyEnvelopeBodySchema.extend({
  envelopeDigest: Sha256HexString,
}).strict();
export type RuntimeHostPolicyEnvelope = z.infer<typeof RuntimeHostPolicyEnvelopeSchema>;

export interface RuntimeHostPolicyEnvelopeInput {
  readonly schemaVersion?: typeof RUNTIME_HOST_POLICY_SCHEMA_VERSION;
  readonly provider: AllowedBackend;
  readonly confinement: ConfinementMode;
  readonly cwd: string;
  readonly allowedRoots: readonly string[];
  readonly protectedRoots: readonly string[];
  readonly attachmentRoots: readonly string[];
  readonly hostTools: readonly string[];
  readonly vaultReadRoots: readonly string[];
  readonly vaultWriteRoots: readonly string[];
  readonly searchProtected: boolean;
  readonly visibility: SessionVisibility;
  readonly watcherOutsideSource: boolean;
  /** Plain opaque metadata/pool-key field ONLY (never credentials or account switching). */
  readonly accountIdentity?: string;
  readonly title?: string;
  readonly approvalMode?: RuntimeHostApprovalMode;
  readonly networkGrant: RuntimeHostNetworkGrant;
  readonly perTurn?: RuntimeHostPerTurnPolicy;
  /**
   * Deprecated legacy boolean flag: passing `networkGranted: true` without structured
   * `networkGrant: { mode: 'allowlist', destinations: [...] }` is refused fail-closed.
   */
  readonly networkGranted?: boolean;
}

export type PolicyEnvelopeVerificationResult =
  | { readonly ok: true; readonly envelope: RuntimeHostPolicyEnvelope }
  | {
      readonly ok: false;
      readonly code: 'RUNTIME_HOST_POLICY_INCOMPLETE';
      readonly reason: string;
      readonly noRuntimeEffects: true;
    };

function policyIncompleteError(message: string): Error & { code: 'RUNTIME_HOST_POLICY_INCOMPLETE'; noRuntimeEffects: true } {
  return Object.assign(new Error(message), {
    code: 'RUNTIME_HOST_POLICY_INCOMPLETE' as const,
    noRuntimeEffects: true as const,
  });
}

function isForbiddenSecretKeyName(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!normalized) return false;
  return FORBIDDEN_POLICY_SECRET_KEY_TOKENS.some((tok) => normalized === tok || normalized.includes(tok));
}

/**
 * A token count (estimatedTokens, inputTokens, …): a number under a key that names what it counts before "tokens".
 * A bare "tokens", or one whose stem is only separators, is not one (Nebula's review, 2026-12-10).
 */
function isTokenCount(key: string, value: unknown): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '');
  const stem = normalized.endsWith('tokens') ? normalized.slice(0, -'tokens'.length) : '';
  return typeof value === 'number' && Number.isFinite(value) && stem.length > 0 && !isForbiddenSecretKeyName(key.replace(/tokens$/i, ''));
}

/**
 * Recursively inspects every object key in `value` and returns the first secret-bearing key path,
 * refusing any credential/secret transport over `lattice-runtime-host` policy envelopes.
 */
export function findForbiddenSecretKeyPath(value: unknown, prefix = '', seen = new WeakSet<object>()): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  if (seen.has(value)) return undefined;
  seen.add(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const hit = findForbiddenSecretKeyPath(value[i], `${prefix}[${i}]`, seen);
      if (hit) return hit;
    }
    return undefined;
  }
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const keyPath = prefix ? `${prefix}.${key}` : key;
    // a token count (a context manifest's estimatedTokens, a turn's inputTokens) is a number and carries no secret
    // (the Swarm stand-in run, 2026-12-09: every Claude turn with attached context was refused on its manifest's count)
    if (isForbiddenSecretKeyName(key) && !isTokenCount(key, child)) {
      return keyPath;
    }
    const nested = findForbiddenSecretKeyPath(child, keyPath, seen);
    if (nested) return nested;
  }
  return undefined;
}

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeValue);
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const child = (value as Record<string, unknown>)[key];
      if (child !== undefined) {
        out[key] = canonicalizeValue(child);
      }
    }
    return out;
  }
  return value;
}

function hasValidAllowlistDestinations(networkGrant: unknown): boolean {
  if (!networkGrant || typeof networkGrant !== 'object' || Array.isArray(networkGrant)) return false;
  const ng = networkGrant as Record<string, unknown>;
  return (
    ng.mode === 'allowlist'
    && Array.isArray(ng.destinations)
    && ng.destinations.length > 0
    && ng.destinations.every((dest) => typeof dest === 'string' && dest.trim().length > 0)
  );
}

/**
 * Computes a deterministic 64-char lowercase hex SHA-256 digest over sorted-key canonical JSON
 * of the validated policy envelope body (strictly excluding `envelopeDigest`).
 */
export function digestPolicyEnvelope(body: RuntimeHostPolicyEnvelopeBody): string {
  const secretKey = findForbiddenSecretKeyPath(body);
  if (secretKey) {
    throw policyIncompleteError(`Refusing policy envelope body with forbidden secret-bearing key '${secretKey}'.`);
  }
  const parsed = RuntimeHostPolicyEnvelopeBodySchema.safeParse(body);
  if (!parsed.success) {
    throw policyIncompleteError(
      `Policy envelope body failed schema validation: ${parsed.error.issues[0]?.message ?? 'invalid policy body'}.`,
    );
  }
  const canonicalJson = JSON.stringify(canonicalizeValue(parsed.data));
  return crypto.createHash('sha256').update(canonicalJson, 'utf8').digest('hex');
}

/**
 * Validates and seals a `RuntimeHostPolicyEnvelope` with its canonical SHA-256 `envelopeDigest`.
 * Fails closed on retired providers (`cursor`), secret-bearing keys, bare legacy `networkGranted: true`
 * without structured allowlist destinations, or incomplete/invalid policy fields.
 */
export function buildPolicyEnvelope(input: RuntimeHostPolicyEnvelopeInput): RuntimeHostPolicyEnvelope {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw policyIncompleteError('Policy envelope input must be a non-null object.');
  }
  const secretKey = findForbiddenSecretKeyPath(input);
  if (secretKey) {
    throw policyIncompleteError(`Refusing policy envelope input containing forbidden secret-bearing key '${secretKey}'.`);
  }

  const raw = input as unknown as Record<string, unknown>;
  if (isRetiredProvider(raw.provider)) {
    throw Object.assign(
      new Error(`Provider '${String(raw.provider)}' has been permanently removed and is refused fail-closed in policy envelopes.`),
      { code: 'RETIRED_BACKEND' as const, noRuntimeEffects: true as const },
    );
  }

  if (raw.networkGranted === true && !hasValidAllowlistDestinations(raw.networkGrant)) {
    throw policyIncompleteError(
      'Refusing bare legacy networkGranted: true without structured networkGrant allowlist destinations.',
    );
  }

  const candidate: Record<string, unknown> = { ...raw };
  delete candidate.networkGranted;
  if (candidate.schemaVersion === undefined) {
    candidate.schemaVersion = RUNTIME_HOST_POLICY_SCHEMA_VERSION;
  }

  const parsed = RuntimeHostPolicyEnvelopeBodySchema.safeParse(candidate);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const pathLabel = issue && issue.path.length > 0 ? `${issue.path.join('.')}: ` : '';
    throw policyIncompleteError(`Policy envelope is incomplete or invalid (${pathLabel}${issue?.message ?? 'invalid'}).`);
  }

  const envelopeDigest = digestPolicyEnvelope(parsed.data);
  return {
    ...parsed.data,
    envelopeDigest,
  };
}

/** Alias exported for C1 facade-to-host policy envelope construction. */
export function buildRuntimeHostPolicyEnvelope(input: RuntimeHostPolicyEnvelopeInput): RuntimeHostPolicyEnvelope {
  return buildPolicyEnvelope(input);
}

function timingSafeHexEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Verifies a received `RuntimeHostPolicyEnvelope` end-to-end: rejects missing values, secret-bearing keys
 * anywhere in the object tree, retired providers, legacy bare `networkGranted`, strict Zod schema violations,
 * and tampered/mismatched `envelopeDigest`. Never throws; returns `{ ok: false, code: 'RUNTIME_HOST_POLICY_INCOMPLETE', noRuntimeEffects: true }`.
 */
export function verifyPolicyEnvelopeComplete(envelope: unknown): PolicyEnvelopeVerificationResult {
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
    return {
      ok: false,
      code: 'RUNTIME_HOST_POLICY_INCOMPLETE',
      reason: 'Missing or non-object policyEnvelope.',
      noRuntimeEffects: true,
    };
  }

  const secretKey = findForbiddenSecretKeyPath(envelope);
  if (secretKey) {
    return {
      ok: false,
      code: 'RUNTIME_HOST_POLICY_INCOMPLETE',
      reason: `Policy envelope contains forbidden secret-bearing key '${secretKey}'.`,
      noRuntimeEffects: true,
    };
  }

  const raw = envelope as Record<string, unknown>;
  if (isRetiredProvider(raw.provider)) {
    return {
      ok: false,
      code: 'RUNTIME_HOST_POLICY_INCOMPLETE',
      reason: `Policy envelope provider '${String(raw.provider)}' has been permanently removed and is refused fail-closed.`,
      noRuntimeEffects: true,
    };
  }

  if (raw.networkGranted === true) {
    return {
      ok: false,
      code: 'RUNTIME_HOST_POLICY_INCOMPLETE',
      reason: 'Policy envelope must not use legacy bare networkGranted: true; structured networkGrant is required.',
      noRuntimeEffects: true,
    };
  }

  const parsed = RuntimeHostPolicyEnvelopeSchema.safeParse(envelope);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const pathLabel = issue && issue.path.length > 0 ? `${issue.path.join('.')}: ` : '';
    return {
      ok: false,
      code: 'RUNTIME_HOST_POLICY_INCOMPLETE',
      reason: `Policy envelope failed schema verification (${pathLabel}${issue?.message ?? 'invalid'}).`,
      noRuntimeEffects: true,
    };
  }

  const { envelopeDigest, ...body } = parsed.data;
  const expectedDigest = digestPolicyEnvelope(body);
  if (!timingSafeHexEqual(expectedDigest, envelopeDigest)) {
    return {
      ok: false,
      code: 'RUNTIME_HOST_POLICY_INCOMPLETE',
      reason: 'Policy envelope digest mismatch; refusing tampered or stale envelope.',
      noRuntimeEffects: true,
    };
  }

  return { ok: true, envelope: parsed.data };
}
