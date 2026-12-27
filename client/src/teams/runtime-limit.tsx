import type { Backend } from '@shared/unified';
import type { AccessMode } from '@shared/access';
import { ROLE_POLICY } from '@shared/access';
import { localRuntimeOfModel } from '@shared/local-runtimes';
import { externalAgents, EXTERNAL_AGENTS, teamRuntimeLimit } from '@shared/teams';
import { newDraft, type PermissionDraft } from './permissions';

/** A Local teammate's sub-runtime follows its model (Strata: Project Restricted, or Standard Local since 2026-11-11; Hermes:
 * Standard Local, network on), so
 * choosing a model of the other one resets its permissions to that sub-runtime's (shared/local-runtimes.ts). Shared by
 * the New team form, the add-teammate form and the shared conversation's form (2026-11-08). */
export function permForModel(provider: Backend, model: string, perm: PermissionDraft): PermissionDraft {
  if (provider !== 'local') return perm;
  const hermes = localRuntimeOfModel(model) === 'hermes';
  // a Strata draft in Standard Local (2026-11-11, its command tool) is still Strata's
  if (hermes === (perm.access === 'standard' && perm.localRuntime !== 'strata')) return perm;
  return newDraft('local', { policy: ROLE_POLICY[perm.role], ...(hermes ? { localRuntime: 'hermes' as const, network: 'on' as const } : {}) });
}

/** What this runtime cannot do inside a team, under its runtime choice (the team card says the same, teamRuntimeLimit):
 * a quiet line under the runtime, never a hidden option. access: the mode chosen (Gemini's line follows it). */
export function RuntimeLimit({ provider, model, access }: { provider: Backend; model: string; access?: AccessMode }) {
  const line = teamRuntimeLimit(provider, { ...(provider === 'local' && localRuntimeOfModel(model) === 'hermes' ? { localRuntime: 'hermes' as const } : {}), ...(access ? { access } : {}) });
  return line ? <p className="faint team-runtime-limit">{line}</p> : null;
}

/** Aura and Nova are never teammates (the owner, 2026-11-08): one line
 * under a teammate list saying where they come in. None on an install without the owner's remote agents. */
export function ExternalLeadNote() {
  const ids = externalAgents();
  if (!ids.length) return null;
  const names = ids.map(id => `${EXTERNAL_AGENTS[id].name} (${EXTERNAL_AGENTS[id].platform})`).join(' and ');
  return <p className="faint team-runtime-limit">{names} {ids.length > 1 ? 'are' : 'is'} not {ids.length > 1 ? 'teammates' : 'a teammate'}: {ids.length > 1 ? 'either' : 'it'} can lead a team as its Orchestrator, through the MCP gateway, from the team's Orchestrator card.</p>;
}
