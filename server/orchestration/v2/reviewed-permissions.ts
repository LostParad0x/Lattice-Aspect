import { createHash } from 'node:crypto';
import { ROLE_POLICY, effectiveAccess, effectiveApprovals, effectiveNetwork, runsTrusted, widens, type WorkRole } from '../../../shared/access.js';
import { localRuntimeOfModel } from '../../../shared/local-runtimes.js';
import { SWARM_RUNTIMES, type SwarmRuntime } from '../../../shared/swarm-recipes.js';
import {
  attachedScope, describeExistingParticipantScope, participantNetwork, resolveSwarmAgentConfig, type SwarmExistingSessionLike, type SwarmPermissionsPreview,
  type SwarmPermissionsPreviewInput,
} from '../../../shared/swarm-permissions.js';
import type { ManagedConfig, ManagedSession, SwarmPermissionScope } from '../../../shared/unified.js';
import { coded } from '../../lib/http.js';

// Kept with the run, including across a restart. No paths, session content or account settings.
export interface ReviewedMember {
  readonly provider: SwarmRuntime;
  /** The selection at creation. Later settings changes still use the participant approval path. */
  readonly model?: string;
  readonly config: SwarmPermissionScope;
  readonly sessionId?: string;
}

export interface ReviewedPermissions {
  readonly roster: readonly ReviewedMember[];
  readonly helpers: readonly ReviewedMember[];
  readonly maxExtra: number;
}

/** Durable receipts use SHA-256. The display fingerprint never authorizes a live dispatch. */
function privateScope(config: Partial<SwarmPermissionScope>): SwarmPermissionScope {
  const { access, network, approvals, role } = config;
  return { access, network, approvals, role, ...attachedScope(config, value => createHash('sha256').update(value).digest('hex')) };
}

export function reviewedReplacement(session: SwarmExistingSessionLike): { member: ReviewedMember; scope: string } {
  const provider = SWARM_RUNTIMES.find(p => p === session.provider);
  const cfg = session.config;
  if (!provider || !cfg) throw coded('Coordinator settings are unavailable.', 'CONFLICT');
  const access = effectiveAccess(provider, cfg), network = participantNetwork(provider, cfg), approvals = effectiveApprovals(provider, cfg);
  const role = cfg.role ?? (cfg.policy === 'workspace' ? 'edit' : 'review');
  return {
    member: { sessionId: session.id, provider, config: { ...privateScope(cfg), role, access, network, approvals } },
    scope: describeExistingParticipantScope(role, access, network, approvals, runsTrusted(provider, cfg), cfg),
  };
}

export function reviewedPermissions(
  preview: SwarmPermissionsPreview,
  input: SwarmPermissionsPreviewInput,
  existing: ReadonlyMap<string, SwarmExistingSessionLike>,
): ReviewedPermissions {
  const copy = preview.newAgentsChoice === 'copy';
  const roster = preview.participants.map((p): ReviewedMember => {
    const session = p.agentId ? existing.get(p.agentId) : undefined;
    if (p.confinementProblem || (p.kind === 'existing' && (!session?.config || session.provider !== p.provider))) {
      throw coded(p.confinementProblem ?? 'An attached agent changed. Review Ground rules again.', 'CONFLICT');
    }
    return {
      provider: p.provider,
      ...(p.kind === 'new' && p.model ? { model: p.model } : {}),
      ...(session ? { sessionId: session.id } : {}),
      config: {
        ...(session?.config ? privateScope(session.config) : { policy: ROLE_POLICY[p.role] }),
        ...(p.provider === 'local' && p.model && localRuntimeOfModel(p.model) === 'hermes' ? { localRuntime: 'hermes' as const } : {}),
        role: p.role, access: p.access, network: p.network, approvals: p.approvals,
      },
    };
  });
  const helpers: ReviewedMember[] = [];
  if (preview.helpers.maxExtra) {
    const providers = input.availableRuntimes?.length ? input.availableRuntimes : SWARM_RUNTIMES;
    const roles: WorkRole[] = input.rules.edit ? ['review', 'edit', 'test'] : ['review'];
    for (const provider of providers) {
      for (const role of roles) {
        const result = resolveSwarmAgentConfig(provider, '', role, copy ? { access: 'restricted' } : {}, preview.defaultsSummary, { restrictedUnavailableReason: input.restrictedUnavailable?.[provider] });
        if (!result.ok) continue;
        const { access, network, approvals, policy } = result.config;
        helpers.push({ provider, config: { role: result.config.role, access, network, approvals, policy } });
      }
    }
  }
  return { roster, helpers, maxExtra: preview.helpers.maxExtra };
}

/** An attached writer can become a read-only reviewer. Other role changes require the owner configuration path. */
export function withinReviewedPermissions(member: ReviewedMember, session: SwarmExistingSessionLike): boolean {
  const { provider, config: allowed } = member, live = session.config;
  if (!live || session.provider !== provider || (member.sessionId && member.sessionId !== session.id)) return false;
  const role = live.role ?? (live.policy === 'workspace' ? 'edit' : 'review');
  const nowReadOnly = member.sessionId && role === 'review' && live.policy === 'review' && (allowed.role === 'edit' || allowed.role === 'test');
  if (role !== allowed.role && !nowReadOnly) return false;
  if (live.policy === 'workspace' && allowed.policy !== 'workspace') return false;
  if (provider === 'local' && (live.localRuntime ?? 'strata') !== (allowed.localRuntime ?? 'strata')) return false;
  if (effectiveAccess(provider, allowed) === 'restricted' && effectiveAccess(provider, live) !== 'restricted') return false;
  if (widens(provider, allowed, privateScope(live)).length) return false;
  const network = { off: 0, ask: 1, on: 2 }, approvals = { ask: 0, scoped: 1, trusted: 2 };
  return network[effectiveNetwork(live)] <= network[effectiveNetwork(allowed)]
    && approvals[effectiveApprovals(provider, live)] <= approvals[effectiveApprovals(provider, allowed)]
    && (!runsTrusted(provider, live) || runsTrusted(provider, allowed));
}

type Participant = SwarmExistingSessionLike & Pick<Partial<ManagedSession>, 'configVersion' | 'swarmApproval'>;

export function approvedParticipant(runId: string, initial: ReviewedMember, session: Participant): ReviewedMember | undefined {
  const receipt = session.swarmApproval;
  if (!receipt?.runIds.includes(runId)) return initial;
  if (receipt.sessionId !== session.id || (initial.sessionId && initial.sessionId !== session.id)) return undefined;
  const approved = { ...initial, sessionId: session.id, config: receipt.scope };
  if (receipt.revision === session.configVersion) return approved;
  // A Teams edit increments the revision without issuing a Swarm approval. A stale
  // expansion grants nothing, and a later owner restriction must still bind.
  if (!Number.isSafeInteger(session.configVersion) || !Number.isSafeInteger(receipt.revision)
    || receipt.revision < 1 || receipt.revision >= session.configVersion!) return undefined;
  const original = { ...initial, sessionId: session.id };
  return withinReviewedPermissions(original, session) && withinReviewedPermissions(approved, session)
    ? original : undefined;
}

/** Invoked only by the page-authorized configuration save after validation. An unrelated edit must never
 * turn pre-existing drift into a grant. Restore the reviewed limit first if the live scope is already wider. */
export function participantApproval(session: ManagedSession, next: ManagedConfig, participants: ReadonlyMap<string, ReviewedMember>): ManagedSession['swarmApproval'] {
  if (!participants.size) return undefined;
  for (const [runId, initial] of participants) {
    const current = approvedParticipant(runId, initial, session);
    if (current && withinReviewedPermissions(current, session)) continue;
    // A save made while configuration is outside its scope can only restore a
    // valid scope. Use the same receipt checks as admission on the proposed
    // settings, including later restrictions, before issuing a new revision.
    const candidate = { ...session, config: next };
    const restored = approvedParticipant(runId, initial, candidate);
    if (!restored || !withinReviewedPermissions(restored, candidate)) {
      throw coded('This participant has changes outside its approved Swarm settings. Restore the reviewed permissions before granting new access.', 'CONFLICT');
    }
  }
  const scope = privateScope(next);
  scope.role ??= scope.policy === 'workspace' ? 'edit' : 'review';
  return { sessionId: session.id, revision: session.configVersion + 1, runIds: [...participants.keys()], scope };
}
