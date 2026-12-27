import { createHash, timingSafeEqual } from 'node:crypto';
import type { DecisionCaller, HumanOwnerVerifier } from './decision-ledger.js';

export interface AppHumanOwnerVerifierOptions {
  /**
   * Returns the app's per-boot owner approval token (the same `x-agentic-os-approval` authority
   * used for owner-confirmed actions). Fails closed whenever undefined or empty.
   */
  readonly expectedApprovalToken: () => string | undefined;
  /**
   * Optional pinned owner actorId. When provided, `caller.actorId` must match exactly (after trimming).
   * If set to an empty or whitespace-only string, the verifier fails closed.
   */
  readonly expectedOwnerId?: string;
}

function sha256Digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

/**
 * Constant-time SHA-256 comparison of a provided owner approval token against the service's
 * per-boot `x-agentic-os-approval` authority. Fails closed whenever either value is missing or blank.
 */
export function verifySwarmApprovalToken(
  provided: string | undefined,
  expected: string | undefined,
): boolean {
  if (typeof provided !== 'string' || provided.trim().length === 0) return false;
  if (typeof expected !== 'string' || expected.trim().length === 0) return false;
  return timingSafeEqual(sha256Digest(provided), sha256Digest(expected));
}

/**
 * Opaque, single-use owner approval capability for exactly one confirmed operation.
 *
 * Security invariants:
 * - Holds the verified approval token strictly inside closure state (never enumerable or JSON-serializable).
 * - `consume()` returns the credential AT MOST ONCE and clears it immediately so approving one proposal
 *   never authorizes any subsequent operation or retry.
 * - `invalidate()` permanently revokes any unconsumed capability (invoked in `finally`).
 */
export interface SingleUseOwnerApproval {
  readonly available: boolean;
  consume(): string | undefined;
  invalidate(): void;
}

export function createSingleUseOwnerApproval(
  providedToken: string | undefined,
  expectedToken: () => string | undefined,
): SingleUseOwnerApproval {
  let token: string | undefined;
  let expected: string | undefined;
  try {
    expected = expectedToken();
  } catch {
    expected = undefined;
  }
  if (verifySwarmApprovalToken(providedToken, expected)) {
    token = providedToken;
  }
  let consumed = false;
  return {
    get available(): boolean {
      return !consumed && token !== undefined;
    },
    consume(): string | undefined {
      if (consumed || token === undefined) return undefined;
      consumed = true;
      const out = token;
      token = undefined;
      return out;
    },
    invalidate(): void {
      consumed = true;
      token = undefined;
    },
  };
}

/**
 * Creates a fail-closed, timing-safe `HumanOwnerVerifier` backed by the Lattice Aspect service's
 * per-boot owner approval token (`x-agentic-os-approval`).
 *
 * Security invariants:
 * - Compares SHA-256 digests with `crypto.timingSafeEqual` so neither token bytes nor token length leak.
 * - Fails closed when `expectedApprovalToken()` is undefined/empty, caller authority/kind is not
 *   `'human_owner'`, `actorId` starts with `'agent_'` (case-insensitive), `expectedOwnerId` disagrees,
 *   or `ownerCredential` is missing/mismatched.
 * - Never logs, throws, or exposes the expected approval token.
 */
export function createAppHumanOwnerVerifier(options: AppHumanOwnerVerifierOptions): HumanOwnerVerifier {
  const getExpectedToken = options?.expectedApprovalToken;
  const expectedOwnerId = options?.expectedOwnerId;

  return (caller: Extract<DecisionCaller, { readonly kind: 'human_owner' }>): boolean => {
    if (typeof getExpectedToken !== 'function') return false;
    if (!caller || typeof caller !== 'object' || caller.kind !== 'human_owner') return false;
    if ('authority' in caller) {
      const claimedAuthority = (caller as { readonly authority?: unknown }).authority;
      if (claimedAuthority !== undefined && claimedAuthority !== 'human_owner') return false;
    }

    const actorId = typeof caller.actorId === 'string' ? caller.actorId.trim() : '';
    if (!actorId) return false;
    if (actorId.toLowerCase().startsWith('agent_')) return false;

    if (expectedOwnerId !== undefined) {
      const normalizedOwner = typeof expectedOwnerId === 'string' ? expectedOwnerId.trim() : '';
      if (!normalizedOwner || actorId !== normalizedOwner) return false;
    }

    let expectedToken: string | undefined;
    try {
      expectedToken = getExpectedToken();
    } catch {
      return false;
    }

    return verifySwarmApprovalToken(caller.ownerCredential, expectedToken);
  };
}
