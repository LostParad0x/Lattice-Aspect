import { createHash } from 'node:crypto';
import { PersistentAgentIdSchema } from '../../shared/runtime-contract-v2.js';

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export type AgentIdScheme =
  | 'canonical_session'
  | 'legacy_live_bridge'
  | 'legacy_team_participant'
  | 'legacy_participant';

export type AgentIdResolutionScheme = AgentIdScheme | 'direct' | 'wake_metadata';

export interface LegacyAgentIdCandidate {
  readonly id: string;
  readonly scheme: AgentIdScheme;
}

export interface AgentIdResolutionCandidate {
  /** Resolved target / managed session identifier. */
  readonly id: string;
  /** Canonical persistent agent identifier (`agent_<16hex>`). */
  readonly canonicalAgentId: string;
  /** Scheme that matched this candidate. */
  readonly scheme: AgentIdResolutionScheme;
}

export interface AgentIdResolvableTarget {
  readonly id: string;
  readonly teamId?: string;
  readonly participantId?: string;
  readonly aliases?: readonly string[];
}

export type AgentIdResolutionTarget = AgentIdResolvableTarget;
export type AgentIdResolutionResult =
  | {
      readonly ok: true;
      readonly id: string;
      readonly canonicalAgentId: string;
      readonly scheme: AgentIdResolutionScheme;
    }
  | {
      readonly ok: false;
      readonly reason: 'not_found';
    }
  | {
      readonly ok: false;
      readonly reason: 'ambiguous';
      readonly candidates: readonly AgentIdResolutionCandidate[];
    };

export interface ResolveAgentIdOptions {
  /** Optional explicit target ID resolved from WakeNegotiator capability metadata. */
  readonly wakeMetadataTargetId?: string;
  /** Optional per-target team/participant hints for legacy schemes 1 and 2. */
  readonly hintsByTargetId?: ReadonlyMap<string, { readonly teamId?: string; readonly participantId?: string }>;
}

export type ResolveAgentIdTargetOptions = ResolveAgentIdOptions;

/**
 * Computes a deterministic Lattice v2 prefixed identifier (`<prefix>_<sha256(prefix:seed)[0..16]>`).
 * Shared across `shadow-import`, `rooms-sqlite`, and `live-bridges` so every writer produces
 * byte-identical IDs for the same entity.
 */
export function deterministicEntityId(prefix: string, seed: string): string {
  return `${prefix}_${sha256Hex(`${prefix}:${seed}`).slice(0, 16)}`;
}

/**
 * Single canonical persistent agent ID for a managed session:
 * `agent_<sha256('agent:session:' + sessionId)[0..16]>`.
 *
 * Depends strictly on `sessionId` (never on team or participant hints), so changing a session's
 * team membership updates the same `agents` row without creating orphans and never auto-merges
 * distinct managed sessions.
 */
export function canonicalManagedAgentId(sessionId: string): string {
  return deterministicEntityId('agent', `session:${sessionId}`);
}

/**
 * Old ID scheme 1 (pre-unification `shadow-import.ts` and `rooms-sqlite.ts`):
 * `agent_<sha256('agent:team:' + teamId + ':participant:' + participantId)[0..16]>`.
 * Read-only derivation for orphan detection and historical lookup; never used to write new rows.
 */
export function legacyTeamParticipantAgentId(teamId: string, participantId: string): string {
  return deterministicEntityId('agent', `team:${teamId}:participant:${participantId}`);
}

/**
 * Old ID scheme 2 (`rooms-sqlite.ts` participant-only fallback):
 * `agent_<sha256('agent:participant:' + participantId)[0..16]>`.
 * Read-only derivation for orphan detection and historical lookup; never used to write new rows.
 */
export function legacyParticipantAgentId(participantId: string): string {
  return deterministicEntityId('agent', `participant:${participantId}`);
}

/**
 * Old ID scheme 3 (pre-unification `orchestration/v2/live-bridges.ts` `toPersistentAgentId`):
 * cleaned `agent_<sanitized>` or fallback `agent_<sha256(raw)[0..24]>`.
 * Read-only derivation for resolving historical orchestration rows; never used to write new rows.
 */
export function legacyLiveBridgeAgentId(rawSessionId: string): string {
  const trimmed = rawSessionId.trim();
  if (PersistentAgentIdSchema.safeParse(trimmed).success) {
    return trimmed;
  }
  const cleaned = trimmed
    .replace(/^agent_/i, '')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[^A-Za-z0-9]+/, '')
    .slice(0, 128);
  const candidate = `agent_${cleaned}`;
  if (PersistentAgentIdSchema.safeParse(candidate).success) {
    return candidate;
  }
  return `agent_${sha256Hex(rawSessionId).slice(0, 24)}`;
}

/**
 * Returns the ordered, deduplicated list of canonical + legacy agent IDs that historical builds
 * may have produced for `sessionId` (read-only; never auto-merges distinct sessions).
 */
export function allCandidateAgentIdsForSession(
  sessionId: string,
  hint?: { readonly teamId?: string; readonly participantId?: string },
): readonly LegacyAgentIdCandidate[] {
  const out: LegacyAgentIdCandidate[] = [];
  const seen = new Set<string>();
  const push = (id: string, scheme: AgentIdScheme) => {
    if (!id || seen.has(id)) return;
    seen.add(id);
    out.push({ id, scheme });
  };
  push(canonicalManagedAgentId(sessionId), 'canonical_session');
  push(legacyLiveBridgeAgentId(sessionId), 'legacy_live_bridge');
  if (hint?.teamId && hint?.participantId) {
    push(legacyTeamParticipantAgentId(hint.teamId, hint.participantId), 'legacy_team_participant');
  }
  if (hint?.participantId) {
    push(legacyParticipantAgentId(hint.participantId), 'legacy_participant');
  }
  return out;
}

/**
 * Returns true when `candidateAgentId` refers to `sessionId` directly, via its canonical
 * `agent_<16hex>` ID, or via any of the three legacy ID schemes (read-only; never mutates).
 */
export function matchesAgentIdForSession(
  sessionId: string,
  candidateAgentId: string,
  hint?: { readonly teamId?: string; readonly participantId?: string },
): boolean {
  const candidate = candidateAgentId.trim();
  if (!candidate) return false;
  if (sessionId === candidate) return true;
  return allCandidateAgentIdsForSession(sessionId, hint).some((entry) => entry.id === candidate);
}

/**
 * Shared Stage 3 + Stage 7 strict persistent-agent ID resolver:
 * - Unique match -> `{ ok: true, id, canonicalAgentId, scheme }`
 * - Absent -> `{ ok: false, reason: 'not_found' }`
 * - Multiple distinct targets -> `{ ok: false, reason: 'ambiguous', candidates }` (NEVER silently picks the first match)
 *
 * Checks WakeNegotiator metadata (when supplied), then direct/canonical IDs, then all three legacy ID schemes
 * (`legacy_live_bridge`, `legacy_team_participant`, `legacy_participant`) and explicit target aliases.
 * Deduplicates identical `target.id` entries and sorts ambiguous candidates in deterministic codepoint order.
 */
export function resolveAgentIdTarget(
  rawAgentId: string,
  targets: readonly AgentIdResolvableTarget[],
  options: ResolveAgentIdOptions = {},
): AgentIdResolutionResult {
  const trimmed = rawAgentId.trim();
  if (!trimmed) {
    return { ok: false, reason: 'not_found' };
  }

  // Deduplicate distinct targets by `id`, merging optional hints/aliases for the same target.
  const deduped = new Map<string, {
    readonly id: string;
    readonly canonicalAgentId: string;
    readonly hints: Array<{ readonly teamId?: string; readonly participantId?: string }>;
    readonly aliases: Set<string>;
  }>();

  for (const target of targets) {
    const targetId = target.id.trim();
    if (!targetId) continue;
    let entry = deduped.get(targetId);
    if (!entry) {
      entry = {
        id: targetId,
        canonicalAgentId: canonicalManagedAgentId(targetId),
        hints: [],
        aliases: new Set<string>(),
      };
      deduped.set(targetId, entry);
      const mapHint = options.hintsByTargetId?.get(targetId);
      if (mapHint && (mapHint.teamId || mapHint.participantId)) {
        entry.hints.push({
          ...(mapHint.teamId ? { teamId: mapHint.teamId } : {}),
          ...(mapHint.participantId ? { participantId: mapHint.participantId } : {}),
        });
      }
    }
    if (target.teamId || target.participantId) {
      entry.hints.push({
        ...(target.teamId ? { teamId: target.teamId } : {}),
        ...(target.participantId ? { participantId: target.participantId } : {}),
      });
    }
    if (target.aliases) {
      for (const alias of target.aliases) {
        const cleanAlias = alias.trim();
        if (cleanAlias) entry.aliases.add(cleanAlias);
      }
    }
  }

  const metaTargetId = options.wakeMetadataTargetId?.trim();
  if (metaTargetId) {
    const byMeta = deduped.get(metaTargetId);
    if (byMeta) {
      return {
        ok: true,
        id: byMeta.id,
        canonicalAgentId: byMeta.canonicalAgentId,
        scheme: 'wake_metadata',
      };
    }
  }

  // Tier 1: Direct session/target ID or canonical `agent_<16hex>` match.
  const tier1: AgentIdResolutionCandidate[] = [];
  for (const entry of deduped.values()) {
    if (entry.id === trimmed) {
      tier1.push({ id: entry.id, canonicalAgentId: entry.canonicalAgentId, scheme: 'direct' });
    } else if (entry.canonicalAgentId === trimmed) {
      tier1.push({ id: entry.id, canonicalAgentId: entry.canonicalAgentId, scheme: 'canonical_session' });
    }
  }
  if (tier1.length === 1) {
    const sole = tier1[0]!;
    return { ok: true, id: sole.id, canonicalAgentId: sole.canonicalAgentId, scheme: sole.scheme };
  }
  if (tier1.length > 1) {
    tier1.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return { ok: false, reason: 'ambiguous', candidates: tier1 };
  }

  // Tier 2: Read-only legacy schemes (live-bridge, team+participant, participant) and explicit aliases.
  const tier2: AgentIdResolutionCandidate[] = [];
  for (const entry of deduped.values()) {
    let matchedScheme: AgentIdResolutionScheme | undefined;
    const hintList = entry.hints.length > 0 ? entry.hints : [undefined];
    for (const hint of hintList) {
      for (const candidate of allCandidateAgentIdsForSession(entry.id, hint)) {
        if (candidate.scheme === 'canonical_session') continue;
        if (candidate.id === trimmed) {
          matchedScheme = candidate.scheme;
          break;
        }
      }
      if (matchedScheme) break;
    }
    if (!matchedScheme && entry.aliases.has(trimmed)) {
      matchedScheme = 'legacy_live_bridge';
    }
    if (matchedScheme) {
      tier2.push({ id: entry.id, canonicalAgentId: entry.canonicalAgentId, scheme: matchedScheme });
    }
  }
  if (tier2.length === 1) {
    const sole = tier2[0]!;
    return { ok: true, id: sole.id, canonicalAgentId: sole.canonicalAgentId, scheme: sole.scheme };
  }
  if (tier2.length > 1) {
    tier2.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return { ok: false, reason: 'ambiguous', candidates: tier2 };
  }

  return { ok: false, reason: 'not_found' };
}

/**
 * Formats a clear, diagnostic error message naming all colliding candidates when an agent identifier
 * resolves ambiguously to multiple distinct agents (callers fail closed rather than guessing).
 */
export function formatAmbiguousAgentIdError(
  rawAgentId: string,
  candidates: readonly AgentIdResolutionCandidate[],
): string {
  const listed = candidates.map((c) => `${c.id} (${c.canonicalAgentId}, ${c.scheme})`).join(', ');
  return `Ambiguous agent identifier "${rawAgentId.trim()}": matched ${candidates.length} distinct agents [${listed}]. Refusing to guess; use the canonical agent ID.`;
}
