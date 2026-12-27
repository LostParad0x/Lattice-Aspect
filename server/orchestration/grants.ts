/**
 * The seam for a future standing policy that would let Agentic OS send bounded follow-ups or handoffs without a click
 * each time. It is OFF in this build and no configuration can turn it on: the repository's rule is one confirmation per
 * real-session action (AGENTS.md, rule 2), and the owner has not approved changing it. Turning it on is a code change made
 * only after he does. Until then every outbox entry needs its own confirmation.
 *
 * What a grant would have to say, and what the evaluation enforces even when the flag is on (tests run it that way):
 * exact project and session, allowed action kinds, an expiry, a cooldown, an attempt cap and a turn cap, revocation, and
 * terminal conditions (the target ended, replied, or errored). It never answers approvals, never bypasses permissions,
 * never revives finished work, and never chains "keep going" messages (each send counts against the caps).
 * Orgtree's automatic nudges (engine/backend/orgtree/supervisor.py, the working-status checkup and idle-docket reminder:
 * on by default, every 20 minutes, no count cap) are deliberately not adopted.
 */

export const UNATTENDED_POLICY_ENABLED = false as const;

export type GrantAction = 'follow-up' | 'handoff';
export type TerminalCondition = 'target-ended' | 'target-replied' | 'target-error';

export interface SupervisionGrant {
  id: string;
  projectId: string;
  sessionKey: string;
  actions: GrantAction[];
  createdAt: string;
  expiresAt: string;
  cooldownMs: number;
  maxAttempts: number;
  maxTurns: number;
  terminalWhen: TerminalCondition[];
  revokedAt?: string;
}

export interface GrantRequest {
  action: GrantAction;
  projectId: string;
  sessionKey: string;
  at: number;
  /** Sends this grant has already made, newest last. */
  history: Array<{ at: number; turns: number }>;
  /** Conditions observed on the target now. */
  observed: TerminalCondition[];
}

export type GrantDecision = { allowed: true } | { allowed: false; reason: string };

/** Whether a grant allows an unattended send. With the build flag off, never. */
export function evaluateGrant(grant: SupervisionGrant | undefined, req: GrantRequest, policyEnabled: boolean = UNATTENDED_POLICY_ENABLED): GrantDecision {
  if (!policyEnabled) return { allowed: false, reason: 'Unattended sends are turned off in this build; every send needs your confirmation.' };
  if (!grant) return { allowed: false, reason: 'No standing grant covers this session.' };
  if (grant.revokedAt && Date.parse(grant.revokedAt) <= req.at) return { allowed: false, reason: 'The grant was revoked.' };
  if (Date.parse(grant.expiresAt) <= req.at) return { allowed: false, reason: 'The grant expired.' };
  if (grant.projectId !== req.projectId || grant.sessionKey !== req.sessionKey) return { allowed: false, reason: 'The grant is for a different project or session.' };
  if (!grant.actions.includes(req.action)) return { allowed: false, reason: `The grant does not cover a ${req.action}.` };
  const ended = req.observed.find((c) => grant.terminalWhen.includes(c));
  if (ended) return { allowed: false, reason: `The grant ended: ${ended.replace('target-', 'the target ')}.` };
  if (req.history.length >= grant.maxAttempts) return { allowed: false, reason: `The grant's ${grant.maxAttempts} attempts are used up.` };
  if (req.history.reduce((n, h) => n + h.turns, 0) >= grant.maxTurns) return { allowed: false, reason: `The grant's ${grant.maxTurns} turns are used up.` };
  const last = req.history.at(-1);
  if (last && req.at - last.at < grant.cooldownMs) return { allowed: false, reason: 'The grant is cooling down after its last send.' };
  return { allowed: true };
}
