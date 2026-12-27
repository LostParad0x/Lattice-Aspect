import { z } from 'zod/v3';

/**
 * Swarm recipes (2026-12-09, the Swarm redesign the owner approved with "Start now"): a team, its roles and its ground rules,
 * saved so the next swarm starts from them. A recipe is data only. Saving or loading one starts, sends, grants or
 * retargets nothing: only the Swarm screen's Start press does, and it builds the run grant from the rules each time.
 *
 * Shared by the page (client/src/swarm/) and the service's store (server/swarm/recipes.ts), which checks every recipe
 * against this schema before it is kept. An existing agent named here is only a choice the page offers again; the
 * service checks it again when a swarm starts.
 */

export const SWARM_RUNTIMES = ['claude', 'codex', 'antigravity', 'grok', 'opencode', 'local'] as const;
export type SwarmRuntime = (typeof SWARM_RUNTIMES)[number];

/** What a teammate does, in the words the screen uses. The work role the engine enforces follows from it (roleWork). */
export const SWARM_ROLES = ['coordinator', 'builder', 'reviewer', 'researcher', 'writer', 'artist'] as const;
export type SwarmRole = (typeof SWARM_ROLES)[number];

export const SWARM_PRESETS = ['ask', 'balanced', 'hands'] as const;
export type SwarmPreset = (typeof SWARM_PRESETS)[number];

/**
 * agents, teammates and parallel are the engine's own cap (Nebula's review, 2026-12-10; the owner’s standing rule: no
 * app-imposed limit on his agents): a run grant names at most 200 agents (server/orchestration/v2/routes.ts
 * runGrantBodySchema allowedAgentIds and attachAgentIds), and its parallel cap (256) is higher, so 200 holds for both.
 * teammates is that less the Coordinator. They were 12, 11 and 8.
 */
export const SWARM_ENGINE_AGENT_CAP = 200;
export const SWARM_RECIPE_LIMITS = {
  recipes: 50, name: 80, description: 240, label: 60, duty: 200,
  teammates: SWARM_ENGINE_AGENT_CAP - 1, agents: SWARM_ENGINE_AGENT_CAP, parallel: SWARM_ENGINE_AGENT_CAP, hours: 12, checkInAfter: 200,
} as const;

/** The engine's own work role for a teammate: a reviewer or researcher reads only; everyone else changes code in its own copy. */
export function roleWork(role: SwarmRole): 'review' | 'edit' | 'coordinate' {
  if (role === 'coordinator') return 'coordinate';
  return role === 'reviewer' || role === 'researcher' ? 'review' : 'edit';
}

const label = z.string().trim().min(1).max(SWARM_RECIPE_LIMITS.label);
const duty = z.string().trim().max(SWARM_RECIPE_LIMITS.duty);

export const swarmModelSchema = z.string().trim().min(1).max(200).regex(/^[^\p{Cc}]+$/u);
export const swarmTeammateSourceSchema = z.union([
  z.object({ kind: z.literal('new'), provider: z.enum(SWARM_RUNTIMES), model: swarmModelSchema.optional() }).strict(),
  z.object({ kind: z.literal('existing'), agentId: z.string().trim().min(1).max(160), title: z.string().trim().min(1).max(120), provider: z.enum(SWARM_RUNTIMES) }).strict(),
]);
export type SwarmTeammateSource = z.infer<typeof swarmTeammateSourceSchema>;

export const swarmTeammateSchema = z.object({ role: z.enum(SWARM_ROLES), label, duty, source: swarmTeammateSourceSchema }).strict();
export type SwarmTeammateSpec = z.infer<typeof swarmTeammateSchema>;

export const swarmRulesSchema = z.object({
  preset: z.enum(SWARM_PRESETS),
  edit: z.boolean(),
  helpers: z.boolean(),
  maxAgents: z.number().int().min(1).max(SWARM_RECIPE_LIMITS.agents),
  maxParallel: z.number().int().min(1).max(SWARM_RECIPE_LIMITS.parallel),
  hours: z.number().int().min(1).max(SWARM_RECIPE_LIMITS.hours),
  checkInAfter: z.number().int().min(1).max(SWARM_RECIPE_LIMITS.checkInAfter),
  /** Where the swarm's new agents work: 'mine', as any new agent of the person's starts (Settings, "Your agents"); 'copy',
   * kept to their own copy of the project (Project Restricted). Absent reads as 'mine' (2026-12-09, phase 2). */
  newAgents: z.enum(['mine', 'copy']).optional(),
}).strict();
export type SwarmRules = z.infer<typeof swarmRulesSchema>;

export const swarmRecipeInputSchema = z.object({
  name: z.string().trim().min(1).max(SWARM_RECIPE_LIMITS.name),
  description: z.string().trim().max(SWARM_RECIPE_LIMITS.description).optional(),
  /** The built-in recipe it was made from, for its draft plan (BUILT_IN_RECIPES in client/src/swarm/model.ts). */
  base: z.string().trim().min(1).max(40),
  coordinator: swarmTeammateSchema.refine((t) => t.role === 'coordinator', 'The coordinator must have the coordinator role.'),
  teammates: z.array(swarmTeammateSchema.refine((t) => t.role !== 'coordinator', 'Only one coordinator.')).max(SWARM_RECIPE_LIMITS.teammates),
  rules: swarmRulesSchema,
}).strict();
export type SwarmRecipeInput = z.infer<typeof swarmRecipeInputSchema>;

export interface SwarmRecipe extends SwarmRecipeInput {
  readonly id: string;
  readonly createdAt: string;
}

export const SWARM_RECIPE_ID_RE = /^rcp_[a-z0-9]{6,40}$/;
