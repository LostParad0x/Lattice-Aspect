import { ROLE_POLICY, effectiveAccess, effectiveApprovals, startingConnections, startingPermissions, type AgentDefaults } from './access.js';
import { STRATA_MODEL_PREFIX } from './local-runtimes.js';
import type { ManagedConfig } from './unified.js';

/**
 * A running local model joins the team in one press (2026-11-23; docs/LOCAL-MODELS.md §26). Once a model's server answers
 * (the one-press card, Find a model on Hugging Face's Download and set up, or a launch profile started on the Servers tab),
 * "Add it to my team" makes a managed Local · Strata agent bound to that endpoint and opens its conversation. Creating it
 * sends nothing: the owner's first message starts its first turn, as with any new agent.
 *
 * Its permissions are exactly what New agent proposes for a new Local · Strata agent: the runtime's own start (the Review
 * role, Project Restricted, the network off, every edit asked), then the owner's starting point from Settings, "Your agents"
 * (shared/access.ts startingPermissions and startingConnections), so an agent made here and one made in New agent with
 * nothing changed have the same configuration. client/src/teams/permissions.tsx newDraft and configFrom are New agent's
 * own; client/src/panels/__tests__/local-team.test.ts checks the two agree for every starting point. The window is the
 * endpoint's: a Local · Strata agent keeps no window of its own, and fits each turn to what its server serves.
 */

/** What the card, the Servers tab, the agents' tool and the voice say the button does, in the app's voice. */
export const ADD_TO_TEAM = 'Add it to my team';
export const ADD_TO_TEAM_NOTE = 'One click makes it an agent of yours and opens its conversation. Nothing is sent until you write the first message.';

/** The configuration New agent proposes for a new Local · Strata agent on this endpoint and model (the server's own id for
 * the model, without the "strata:" prefix), under the owner's starting point. */
export function localTeammateConfig(model: string, endpoint: string, defaults: AgentDefaults | undefined): ManagedConfig {
  const role = 'review' as const, policy = ROLE_POLICY[role];
  const access = effectiveAccess('local', {}), approvals = effectiveApprovals('local', {});
  const perms = startingPermissions('local', { access, network: 'off', approvals, policy }, defaults);
  const conn = startingConnections('local', perms.access, defaults, 'strata');
  return {
    model: `${STRATA_MODEL_PREFIX}${model}`, policy, trustRuntime: true, access: perms.access,
    ...(perms.network !== 'off' ? { network: perms.network } : {}),
    ...(perms.approvals !== approvals ? { approvals: perms.approvals } : {}),
    ...(conn.mcp.length ? { mcp: [...conn.mcp].sort() } : {}),
    ...(conn.grants.length ? { grants: [...conn.grants].sort() } : {}),
    localEndpoint: endpoint,
  };
}

/** A name no other agent has (2026-11-23, list 3 real use: two agents added on the same model were both "Qwen3.5-4B" in the
 * strip): the name as it is, else with the first free number after it ("Qwen3.5-4B 2"). Compared without case. */
export function distinctName(name: string, taken: readonly string[]): string {
  const used = new Set(taken.map((t) => t.trim().toLowerCase()));
  if (!used.has(name.trim().toLowerCase())) return name;
  for (let n = 2; n < 1000; n++) { const next = `${name} ${n}`; if (!used.has(next.toLowerCase())) return next; }
  return name;
}

/** A local agent already bound to an endpoint (the card offers to open it instead of making a second). */
export interface LocalTeammate { endpoint: string; id: string; key: string; title: string }
/** GET /api/local/team: every Local · Strata agent bound to an endpoint, newest first. */
export interface LocalTeamReport { teammates: LocalTeammate[] }
/** POST /api/local/team's answer: the agent made (or the one an exact retry made), its name and the window it gets. */
export interface LocalTeamAdded { teammate: LocalTeammate; model: string; window?: number; created: boolean }
