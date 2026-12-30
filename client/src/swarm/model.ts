import type { SwarmGrantInput, SwarmStateResponse } from '../api';
import type { NetworkRequest } from '@shared/network';
import type { Backend, ManagedAction, ManagedEvent, ManagedSnapshot, RuntimeSetupStep } from '@shared/unified';
import type { LocalRuntime } from '@shared/local-runtimes';
import { turnTokens } from '@shared/usage-tokens';
import type { AgentDefaults } from '@shared/access';
import {
  editRuleWordsFromPreview,
  resolveSwarmPermissionsPreview,
  rulesSummaryFromPreview,
  whereParticipantWorks,
  type SwarmExistingSessionLike,
  type SwarmParticipantPermissionPreview,
  type SwarmPermissionsPreview,
} from '@shared/swarm-permissions';
import {
  roleWork,
  SWARM_RECIPE_LIMITS,
  SWARM_RUNTIMES,
  type SwarmPreset,
  type SwarmRole,
  type SwarmRules,
  type SwarmRuntime,
  type SwarmTeammateSource,
  type SwarmTeammateSpec,
} from '@shared/swarm-recipes';

/**
 * The Swarm screens' plain logic (2026-12-09, the redesign the owner approved with "Start now"; reference
 * docs/design/swarm-redesign-2026-12-09/). Everything here is pure: it reads the engine's state and the person's draft
 * and says what to show or what the Start press will ask the engine for. Nothing here starts, sends, grants or
 * retargets anything; client/src/swarm/start.ts is the only place a draft becomes a run, and only on Start.
 */

export type SwarmState = SwarmStateResponse;
export type SwarmRunView = SwarmStateResponse['runs'][number];
export type SwarmTaskView = SwarmRunView['tasks'][number];
export type SwarmAgentView = SwarmStateResponse['agents'][number];
export type SwarmMailView = SwarmStateResponse['mailbox'][number];
export type SwarmReviewView = SwarmStateResponse['reviews'][number];
export type SwarmFindingView = SwarmReviewView['findings'][number];

export const OWNER_AGENT_ID = 'agent_owner';

export const RUNTIME_LABEL: Record<SwarmRuntime, string> = {
  claude: 'Claude', codex: 'Codex', antigravity: 'Gemini', grok: 'Grok', opencode: 'OpenCode', local: 'Local',
};

export const isSwarmRuntime = (p: string): p is SwarmRuntime => (SWARM_RUNTIMES as readonly string[]).includes(p);

export function runtimeLabel(p: string): string {
  const lower = p.toLowerCase();
  return isSwarmRuntime(lower) ? RUNTIME_LABEL[lower] : p;
}

/* ------------------------------------------------------------------ the team draft */

export interface DraftTeammate extends SwarmTeammateSpec {
  /** The draft's own key for this card (not an agent id). */
  readonly key: string;
}

export interface SwarmDraft {
  goal: string;
  name: string;
  projectId?: string;
  branch: string;
  recipeId: string;
  coordinator: DraftTeammate;
  teammates: DraftTeammate[];
  rules: SwarmRules;
  /** The plan as the person edited it on the team screen; without it the recipe's draft is used. */
  plan?: PlanStep[];
}

/** What is on this PC, read without a model turn: each runtime's availability (null: ready), the person's own agents. */
export interface SwarmAvailability {
  readonly setup?: Partial<Record<SwarmRuntime, RuntimeSetupStep>>;
  /** Kept available for an explicit choice, but never suggested ahead of a compatible runtime. */
  readonly accessWarning?: Partial<Record<SwarmRuntime, string>>;
  readonly runtimes: Partial<Record<SwarmRuntime, string | null>>;
  readonly agents: readonly SwarmAgentView[];
}

export const ROLE_WORDS: Record<SwarmRole, { readonly name: string; readonly duty: string }> = {
  coordinator: { name: 'Coordinator', duty: 'Splits the goal into tasks, hands them out, answers teammates and asks you when something is your call.' },
  builder: { name: 'Builder', duty: 'Changes code for the tasks it is given and runs the tests.' },
  reviewer: { name: 'Reviewer', duty: 'Checks each finished task against its “done when” list before it counts.' },
  researcher: { name: 'Researcher', duty: 'Reads the project and sources for its part of the question and reports what it found.' },
  writer: { name: 'Writer', duty: 'Puts the findings together into one clear report.' },
  artist: { name: 'Art director', duty: 'Makes pictures with Image and video and picks the ones that fit.' },
};

/** Where a teammate works, said the way the engine actually sets it up. */
export function whereItWorks(t: SwarmTeammateSpec, edit: boolean, resolvedOrAllTools: SwarmParticipantPermissionPreview | boolean = false): string {
  if (typeof resolvedOrAllTools === 'object' && resolvedOrAllTools !== null) {
    return whereParticipantWorks(resolvedOrAllTools);
  }
  const allTools = resolvedOrAllTools;
  if (t.source.kind === 'existing') return 'Keeps its own settings and works where it already works';
  if (t.role === 'coordinator') return 'Starts in its own copy of the project';
  if (roleWork(t.role) === 'review' || !edit) return allTools ? 'Reviews in its own copy, with every tool it has (Trusted)' : 'Reads only; can’t change code';
  return 'Starts in its own copy of the project';
}

/** Whether the swarm's new agents start Trusted in Standard Local: the person's starting point says so and the rules keep it. */
export const newAgentsAllTools = (rules: Pick<SwarmRules, 'newAgents'>, defaults: { readonly access?: 'standard'; readonly approvals?: 'trusted' } | undefined): boolean =>
  (rules.newAgents ?? 'mine') === 'mine' && defaults?.access === 'standard' && defaults.approvals === 'trusted';

/**
 * Synchronous client fallback using the exact same shared permission resolver as the server
 * (`shared/swarm-permissions.ts`). Used while the authoritative server preview loads or in pure unit tests.
 */
export function previewDraftPermissions(
  draft: Pick<SwarmDraft, 'coordinator' | 'teammates' | 'rules'>,
  opts: {
    readonly defaults?: AgentDefaults;
    readonly geminiStandard?: true;
    readonly existingSessions?: readonly SwarmExistingSessionLike[];
    readonly restrictedUnavailable?: Partial<Record<SwarmRuntime, string>>;
    readonly availableRuntimes?: readonly SwarmRuntime[];
  } = {},
): SwarmPermissionsPreview {
  const rules = fitRules(draft.rules, teamSize(draft.teammates));
  return resolveSwarmPermissionsPreview({
    coordinator: draft.coordinator,
    teammates: draft.teammates,
    rules,
    ...(opts.defaults ? { defaults: opts.defaults } : {}),
    ...(opts.geminiStandard ? { geminiStandard: true } : {}),
    ...(opts.existingSessions ? { existingSessions: opts.existingSessions } : {}),
    ...(opts.restrictedUnavailable ? { restrictedUnavailable: opts.restrictedUnavailable } : {}),
    ...(opts.availableRuntimes ? { availableRuntimes: opts.availableRuntimes } : {}),
  });
}

/**
 * Conservative summary tier derived from a resolved preview (never guessed from global defaults alone).
 */
export type NewAgentsPlace = 'fenced' | 'standard' | 'trusted';
export function newAgentsPlace(preview: SwarmPermissionsPreview): NewAgentsPlace {
  if (preview.aggregate.allNewConfined && !preview.aggregate.anyUnconfined) return 'fenced';
  return preview.aggregate.anyTrusted ? 'trusted' : 'standard';
}

/** The "Change code" rule's words, derived strictly from the resolved effective permissions preview. */
export function editRuleWords(preview: SwarmPermissionsPreview): string {
  return editRuleWordsFromPreview(preview);
}

/* ------------------------------------------------------------------ recipes */

export interface PlanStep {
  readonly title: string;
  /** The teammate's label, or "Coordinator". */
  readonly who: string;
  readonly when?: string;
}

export interface BuiltInRecipe {
  readonly id: string;
  readonly title: string;
  readonly blurb: string;
  readonly meta: string;
  readonly roles: readonly SwarmRole[];
  /** No teammate changes code (Review a branch, Research and report). */
  readonly readsOnly?: boolean;
  /** The optional module it relies on: offered with a plain note while that module is off. */
  readonly module?: 'local-media' | 'issues';
  readonly goalHint: string;
  readonly plan: (labels: { readonly coordinator: string; readonly teammates: readonly { readonly role: SwarmRole; readonly label: string }[] }) => PlanStep[];
}

const byRole = (team: readonly { role: SwarmRole; label: string }[], role: SwarmRole) => team.filter((t) => t.role === role).map((t) => t.label);

export const BUILT_IN_RECIPES: readonly BuiltInRecipe[] = [
  {
    id: 'feature', title: 'Build a feature', blurb: 'A coordinator, two builders and a reviewer.', meta: '4 agents', roles: ['builder', 'builder', 'reviewer'],
    goalHint: 'Describe the feature and what “done” looks like.',
    plan: ({ teammates }) => {
      const b = byRole(teammates, 'builder'), r = byRole(teammates, 'reviewer');
      return [
        { title: 'Split the goal into tasks with a “done when” list each', who: 'Coordinator', when: 'first' },
        ...b.map((who, i) => ({ title: i === 0 ? 'Build the first part' : i === 1 ? 'Build the second part' : `Build part ${i + 1}`, who })),
        ...(r.length ? [{ title: 'Check each task against its “done when” list', who: r.join(', '), when: 'each task as it finishes' }] : []),
        { title: 'Write up what changed', who: 'Coordinator', when: 'last' },
      ];
    },
  },
  {
    id: 'issues', title: 'Fix open issues', blurb: 'Pick issues from the board. Each gets its own fixer, and one agent checks the fixes.', meta: 'From Issues · up to 6 agents', roles: ['builder', 'builder', 'reviewer'], module: 'issues',
    goalHint: 'Pick the issues to fix below, or name them here.',
    plan: ({ teammates }) => {
      const b = byRole(teammates, 'builder'), r = byRole(teammates, 'reviewer');
      return [
        { title: 'Make one task per issue', who: 'Coordinator', when: 'first' },
        ...b.map((who, i) => ({ title: `Fix issue ${i + 1}`, who })),
        ...(r.length ? [{ title: 'Check each fix against its issue', who: r.join(', '), when: 'each fix as it finishes' }] : []),
        { title: 'Say which issues are fixed', who: 'Coordinator', when: 'last' },
      ];
    },
  },
  {
    id: 'review', title: 'Review a branch', blurb: 'Three reviewers on different models, one summary.', meta: 'Reads only · 4 agents', roles: ['reviewer', 'reviewer', 'reviewer'], readsOnly: true,
    goalHint: 'Name the branch and what the reviewers should look for.',
    plan: ({ teammates }) => [
      ...byRole(teammates, 'reviewer').map((who) => ({ title: 'Review the branch on its own', who })),
      { title: 'Put the reviews together into one summary', who: 'Coordinator', when: 'last' },
    ],
  },
  {
    id: 'research', title: 'Research and report', blurb: 'Researchers split the question, and one writes the report.', meta: 'Asks before using the web · 4 agents', roles: ['researcher', 'researcher', 'writer'],
    goalHint: 'Ask the question and say what the report should cover.',
    plan: ({ teammates }) => [
      { title: 'Split the question into parts', who: 'Coordinator', when: 'first' },
      ...byRole(teammates, 'researcher').map((who, i) => ({ title: `Research part ${i + 1}`, who })),
      ...byRole(teammates, 'writer').map((who) => ({ title: 'Write the report', who, when: 'after the research' })),
    ],
  },
  {
    id: 'art', title: 'Make game art', blurb: 'An art director works in Creative Studio, and a builder brings the results into the project.', meta: 'Uses Image and video · 3 agents', roles: ['artist', 'builder'], module: 'local-media',
    goalHint: 'Describe the art and where it goes in the project.',
    plan: ({ teammates }) => [
      ...byRole(teammates, 'artist').map((who) => ({ title: 'Make the pictures and pick the best', who })),
      ...byRole(teammates, 'builder').map((who) => ({ title: 'Bring the chosen pictures into the project', who, when: 'after the pictures' })),
      { title: 'Write up what was added', who: 'Coordinator', when: 'last' },
    ],
  },
];

export const recipeById = (id: string): BuiltInRecipe => BUILT_IN_RECIPES.find((r) => r.id === id) ?? BUILT_IN_RECIPES[0]!;

/** Which runtime each builder-like slot prefers, so a team mixes runtimes when it can. A local model takes part like any other. */
const WORKER_ORDER: readonly SwarmRuntime[] = ['codex', 'claude', 'local', 'antigravity', 'grok', 'opencode'];
const REVIEW_ORDER: readonly SwarmRuntime[] = ['antigravity', 'claude', 'codex', 'grok', 'opencode', 'local'];
const COORD_ORDER: readonly SwarmRuntime[] = ['claude', 'codex', 'antigravity', 'grok', 'opencode', 'local'];

export function readyRuntimes(av: SwarmAvailability): SwarmRuntime[] {
  return SWARM_RUNTIMES.filter((r) => av.runtimes[r] === null);
}

/** The person's own agents that may join (the owner's review row and a removed runtime never). */
export function ownAgents(av: SwarmAvailability): SwarmAgentView[] {
  return av.agents.filter((a) => a.agentId !== OWNER_AGENT_ID && isSwarmRuntime(a.provider.toLowerCase()));
}

let keySeq = 0;
export const draftKey = () => `t${++keySeq}_${Math.random().toString(36).slice(2, 7)}`;

function pick(order: readonly SwarmRuntime[], ready: readonly SwarmRuntime[], used: Map<SwarmRuntime, number>): SwarmRuntime | undefined {
  const avail = order.filter((r) => ready.includes(r));
  if (!avail.length) return undefined;
  // the least used ready runtime, in the order's preference
  return [...avail].sort((a, b) => (used.get(a) ?? 0) - (used.get(b) ?? 0) || avail.indexOf(a) - avail.indexOf(b))[0];
}

/**
 * The suggested team for a recipe, from what is on this PC and with no model turn: the person's own agent as
 * Coordinator when they have one, else a new one on the first ready runtime; teammates spread across the ready runtimes.
 * With no runtime ready at all it returns an empty team, and the screen says why.
 */
export function suggestTeam(recipeId: string, av: SwarmAvailability): { coordinator?: DraftTeammate; teammates: DraftTeammate[] } {
  const recipe = recipeById(recipeId);
  const available = readyRuntimes(av);
  const compatible = available.filter(rt => !av.accessWarning?.[rt]);
  const ready = compatible.length ? compatible : available;
  const mine = ownAgents(av).filter(a => av.setup?.[a.provider.toLowerCase() as SwarmRuntime] !== 'account-choice');
  const used = new Map<SwarmRuntime, number>();
  let coordinator: DraftTeammate | undefined;
  const own = mine.find((a) => a.provider.toLowerCase() === 'claude') ?? mine.find((a) => a.provider.toLowerCase() === 'codex') ?? mine[0];
  if (own) {
    const provider = own.provider.toLowerCase() as SwarmRuntime;
    coordinator = { key: draftKey(), role: 'coordinator', label: 'Coordinator', duty: ROLE_WORDS.coordinator.duty, source: { kind: 'existing', agentId: own.agentId, title: own.title.slice(0, 120), provider } };
  } else {
    const provider = pick(COORD_ORDER, ready, used);
    if (provider) coordinator = { key: draftKey(), role: 'coordinator', label: 'Coordinator', duty: ROLE_WORDS.coordinator.duty, source: { kind: 'new', provider } };
  }
  if (coordinator) used.set(coordinator.source.provider, 1);
  const counts = new Map<SwarmRole, number>();
  const totals = new Map<SwarmRole, number>();
  for (const r of recipe.roles) totals.set(r, (totals.get(r) ?? 0) + 1);
  const teammates: DraftTeammate[] = [];
  for (const role of recipe.roles) {
    const provider = pick(roleWork(role) === 'review' ? REVIEW_ORDER : WORKER_ORDER, ready, used);
    if (!provider) continue;
    used.set(provider, (used.get(provider) ?? 0) + 1);
    const n = (counts.get(role) ?? 0) + 1;
    counts.set(role, n);
    const base = ROLE_WORDS[role].name;
    teammates.push({ key: draftKey(), role, label: (totals.get(role) ?? 1) > 1 ? `${base} ${n}` : base, duty: ROLE_WORDS[role].duty, source: { kind: 'new', provider } });
  }
  return { ...(coordinator ? { coordinator } : {}), teammates };
}

export function draftPlan(recipeId: string, coordinator: DraftTeammate | undefined, teammates: readonly DraftTeammate[]): PlanStep[] {
  return recipeById(recipeId).plan({ coordinator: coordinator?.label ?? 'Coordinator', teammates: teammates.map((t) => ({ role: t.role, label: t.label })) });
}

export const PLAN_STEPS_MAX = 20;
export const PLAN_STEP_MAX = 160;

/** The plan the swarm starts with: the person's edited steps when there are any, otherwise the recipe's draft. */
export function planOf(draft: Pick<SwarmDraft, 'recipeId' | 'teammates' | 'plan'> & { readonly coordinator?: DraftTeammate | undefined }): PlanStep[] {
  const edited = (draft.plan ?? []).map((s) => ({ ...s, title: s.title.trim().slice(0, PLAN_STEP_MAX) })).filter((s) => s.title).slice(0, PLAN_STEPS_MAX);
  return draft.plan ? edited : draftPlan(draft.recipeId, draft.coordinator, draft.teammates);
}

/** The words a person typed, cut to a short name for the list. */
export function nameFromGoal(goal: string): string {
  const first = goal.trim().split(/[\n.!?]/)[0]?.trim() ?? '';
  if (!first) return 'New swarm';
  return first.length <= 48 ? first : `${first.slice(0, 47).trimEnd()}…`;
}

export const OBJECTIVE_MAX = 1000;
export const GOAL_MAX = 600;
export const TEAM_MARK = '\n\nTeam set up in Lattice Aspect:';

/**
 * What the Coordinator is told at kickoff (the run's objective, at most 1000 characters): the person's goal, then the
 * team with each one's role and where it works, then the draft plan marked as a draft. The goal always survives whole;
 * the plan is cut first.
 */
export function composeObjective(draft: Pick<SwarmDraft, 'goal' | 'recipeId' | 'coordinator' | 'teammates' | 'rules' | 'plan'>): string {
  const goal = draft.goal.trim().slice(0, GOAL_MAX);
  const team = draft.teammates.map((t) => `- ${t.label} (${RUNTIME_LABEL[t.source.provider]}${t.source.kind === 'existing' ? `, your agent ${t.source.title}` : ', new'}): ${roleWork(t.role) === 'review' || !draft.rules.edit ? 'reads only' : 'changes code in its own copy'}. ${t.duty}`);
  const plan = planOf(draft).map((s, i) => `${i + 1}. ${s.title} (${s.who}${s.when ? `, ${s.when}` : ''})`);
  let text = `${goal}${TEAM_MARK}\n- You are the Coordinator.\n${team.join('\n')}`;
  const withPlan = plan.length ? `${text}\n${draft.plan ? 'Plan the person wrote (a starting point; refine it and say what you changed)' : 'Draft plan (a starting point; refine it and say what you changed)'}:\n${plan.join('\n')}` : text;
  if (withPlan.length <= OBJECTIVE_MAX) return withPlan;
  if (text.length > OBJECTIVE_MAX) text = `${text.slice(0, OBJECTIVE_MAX - 1)}…`;
  return text;
}

/** The person's own goal from a run's objective (the part before the team the screen added). */
export function goalOf(objective: string | undefined): string {
  if (!objective) return '';
  const at = objective.indexOf(TEAM_MARK);
  return (at >= 0 ? objective.slice(0, at) : objective).trim();
}

/* ------------------------------------------------------------------ ground rules */

export interface PresetDef {
  readonly id: SwarmPreset;
  readonly name: string;
  readonly tag?: string;
  readonly desc: string;
  readonly helpers: boolean;
  readonly extraHelpers: number;
  readonly maxParallel: number;
  readonly hours: number;
  readonly checkInAfter: number;
}

export const PRESETS: readonly PresetDef[] = [
  { id: 'ask', name: 'Ask me often', desc: 'Hands out a few tasks, then waits for your OK to go on. No extra helpers. Good for a first run.', helpers: false, extraHelpers: 0, maxParallel: 2, hours: 1, checkInAfter: 3 },
  { id: 'balanced', name: 'Balanced', tag: 'Suggested', desc: 'Works through the plan by itself and comes back to you at its limits.', helpers: true, extraHelpers: 2, maxParallel: 3, hours: 2, checkInAfter: 20 },
  { id: 'hands', name: 'Hands-off', desc: 'Runs the whole plan, adds helpers as needed, reports when done. Main still waits for you.', helpers: true, extraHelpers: 6, maxParallel: 5, hours: 6, checkInAfter: 60 },
];

export const presetById = (id: SwarmPreset): PresetDef => PRESETS.find((p) => p.id === id) ?? PRESETS[1]!;

/** A team's size counts the Coordinator. */
export const teamSize = (teammates: readonly unknown[]) => teammates.length + 1;

export function rulesFromPreset(id: SwarmPreset, size: number, readsOnly = false): SwarmRules {
  const p = presetById(id);
  const maxAgents = Math.min(SWARM_RECIPE_LIMITS.agents, Math.max(size, size + (p.helpers ? p.extraHelpers : 0)));
  return { preset: id, edit: !readsOnly, helpers: p.helpers, maxAgents, maxParallel: Math.min(p.maxParallel, maxAgents), hours: p.hours, checkInAfter: p.checkInAfter };
}

/** Keeps the limits sane after the team changed size: never fewer agents than the team, never more at once than in total. */
export function fitRules(rules: SwarmRules, size: number): SwarmRules {
  const maxAgents = Math.min(SWARM_RECIPE_LIMITS.agents, rules.helpers ? Math.max(size, rules.maxAgents) : size);
  return { ...rules, maxAgents, maxParallel: Math.max(1, Math.min(rules.maxParallel, maxAgents, SWARM_RECIPE_LIMITS.parallel)) };
}

/**
 * The engine's own tool names a swarm's grant allows (server/orchestration/v2/lead-tools.ts SWARM_LEAD_TOOL_NAMES and
 * the names the dispatcher checks). Adding helpers adds provision_worker; everything else the Coordinator needs to plan
 * and hand out work. These are the exact names shown under Advanced.
 */
export const BASE_TOOLS: readonly string[] = [
  'swarm_run_status', 'swarm_create_task', 'swarm_dispatch_task', 'swarm_check_updates', 'swarm_ack_updates',
  'create_task', 'dispatch_task', 'check_updates', 'kickoff_lead', 'wake_coordinator', 'send_mailbox',
  // the agents' review reach (server/orchestration/v2/review-tools.ts): verdicts and findings, as the person has them
  'swarm_record_review', 'swarm_add_finding', 'swarm_route_finding', 'swarm_report_fix', 'swarm_resolve_finding',
];
export const SETUP_TOOLS: readonly string[] = ['assign_lead', 'provision_worker'];

export function grantTools(rules: Pick<SwarmRules, 'helpers'>): string[] {
  return [...BASE_TOOLS, ...(rules.helpers ? ['provision_worker'] : [])];
}

export interface StartGrants {
  /** The grant the run is created with: room to make the team the person chose (the Coordinator and the new teammates). */
  readonly setup: SwarmGrantInput;
  /** The grant it runs under. Equal to setup when helpers are on. */
  readonly final: SwarmGrantInput;
  readonly needsFinal: boolean;
}

/**
 * The ground rules as the engine's run grant (the owner’s ruling of 2026-12-08: always a finite expiry). Agents in total is
 * maxAgents, working at once maxParallel, pause after the expiry, checks in after maxDispatches; helpers off means no new
 * agent can be made once the chosen team is in place (allowScopedWorkers false, no provision_worker).
 */
export function buildGrants(draft: Pick<SwarmDraft, 'coordinator' | 'teammates' | 'rules'>, nowMs: number): StartGrants {
  const rules = fitRules(draft.rules, teamSize(draft.teammates));
  const attach = draft.teammates.flatMap((t) => (t.source.kind === 'existing' ? [t.source.agentId] : []));
  const expiresAt = new Date(nowMs + rules.hours * 3_600_000).toISOString();
  const common = {
    autoWakeCoordinator: true,
    maxParallel: rules.maxParallel,
    maxDispatches: rules.checkInAfter,
    expiresAt,
    ...(attach.length ? { attachAgentIds: attach } : {}),
  };
  const final: SwarmGrantInput = { ...common, allowScopedWorkers: rules.helpers, allowedTools: grantTools(rules), maxAgents: rules.maxAgents };
  const madeHere = draft.teammates.filter((t) => t.source.kind === 'new').length + (draft.coordinator.source.kind === 'new' ? 1 : 0);
  if (rules.helpers || madeHere === 0) return { setup: final, final, needsFinal: false };
  const setup: SwarmGrantInput = { ...common, allowScopedWorkers: true, allowedTools: [...BASE_TOOLS, ...SETUP_TOOLS], maxAgents: rules.maxAgents };
  return { setup, final, needsFinal: true };
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** The ground rules in a sentence or two, as the Rules screen and the Live screen say them. */
/**
 * Where the swarm's new agents work, in plain words (2026-12-09, phase 2). 'mine': as any new agent of the person's starts,
 * from Settings ("Your agents"): the owner's starting point when there is one, each runtime's own start otherwise.
 * 'copy': kept to their own copy of the project (Project Restricted), with the internet off.
 */
export interface NewAgentsWords {
  readonly mine: string;
  readonly copy: string;
  /** The internet line, only where one sentence is true for every new agent of this team; undefined: no line. */
  readonly internet?: { readonly on: boolean; readonly words: string };
}
export function newAgentsWords(
  rules: Pick<SwarmRules, 'newAgents'>,
  defaults: { readonly access?: 'standard'; readonly network?: 'on'; readonly approvals?: 'trusted' } | undefined,
  preview?: SwarmPermissionsPreview,
): NewAgentsWords {
  const mine = defaults?.access === 'standard'
    ? `Standard Local, as you set your agents up in Settings: each starts in its own copy of the project and works as you on this PC${defaults.approvals === 'trusted' ? ', with every tool it has (Trusted)' : ''}${defaults.network === 'on' ? ' and the internet on' : ''}.`
    : 'Each starts the way your new agents usually do. Claude, Gemini and Local (Strata) are kept to their own copy (Project Restricted). Codex, Grok and OpenCode start in their own copy but work as you on this PC (Standard Local), so they aren’t limited to it.';
  const copy = 'Each new agent reads and writes only its own copy of the project (Project Restricted), with the internet off. AI tools that can’t be kept to a copy on this PC can’t join as new agents.';
  let internet: { readonly on: boolean; readonly words: string } | undefined;
  if ((rules.newAgents ?? 'mine') === 'copy') {
    internet = { on: false, words: 'Off for new agents kept to their copy. When one asks, it comes to Needs you and you can allow it once.' };
  } else if (defaults?.access === 'standard' && defaults.network === 'on') {
    internet = { on: true, words: 'On, as for your other new agents (Settings, “Your agents”).' };
  } else if (preview) {
    const newParts = preview.participants.filter((p) => p.kind === 'new');
    if (newParts.length > 0 && newParts.every((p) => p.network === 'on') && (!preview.helpers.enabled || preview.helpers.anyNetworkOn)) {
      internet = { on: true, words: 'On for the chosen Standard Local runtimes on this PC.' };
    } else if (newParts.length > 0 && newParts.every((p) => p.network === 'off') && (!preview.helpers.enabled || !preview.helpers.anyNetworkOn)) {
      internet = { on: false, words: 'Off for every chosen new agent and helper.' };
    }
  }
  return { mine, copy, ...(internet ? { internet } : {}) };
}

/** The new teammates (the Coordinator included) on a runtime that can't be kept to its copy, when the rules say they must be. */
export function cannotKeepToCopy(draft: Pick<SwarmDraft, 'coordinator' | 'teammates' | 'rules'>, unconfined: Partial<Record<SwarmRuntime, string>>): DraftTeammate[] {
  if ((draft.rules.newAgents ?? 'mine') !== 'copy') return [];
  return [draft.coordinator, ...draft.teammates].filter((t) => t.source.kind === 'new' && unconfined[t.source.provider] !== undefined);
}

export function rulesSummary(
  draft: Pick<SwarmDraft, 'coordinator' | 'teammates' | 'rules'>,
  projectName: string | undefined,
  preview?: SwarmPermissionsPreview,
): string {
  const resolved = preview ?? previewDraftPermissions(draft);
  return rulesSummaryFromPreview(draft, projectName, resolved);
}

/* ------------------------------------------------------------------ a running swarm */

export type SwarmStatusKind = 'needs' | 'running' | 'paused' | 'review' | 'done' | 'stopped' | 'draft';

export interface SwarmStatus {
  readonly kind: SwarmStatusKind;
  readonly label: string;
  readonly detail: string;
  /** 0..1 when tasks exist. */
  readonly progress?: number;
}

const OPEN_TASK = new Set(['pending', 'ready', 'blocked', 'in_progress', 'in_review']);
export const isOpenTask = (t: SwarmTaskView) => OPEN_TASK.has(t.status);

export type TaskColumn = 'waiting' | 'working' | 'checking' | 'done';

export function taskColumn(status: string): TaskColumn {
  if (status === 'in_progress') return 'working';
  if (status === 'in_review') return 'checking';
  if (status === 'completed' || status === 'failed' || status === 'cancelled') return 'done';
  return 'waiting';
}

export const TASK_COLUMNS: readonly { readonly id: TaskColumn; readonly label: string }[] = [
  { id: 'waiting', label: 'Waiting' }, { id: 'working', label: 'Working' }, { id: 'checking', label: 'Being checked' }, { id: 'done', label: 'Done' },
];

export function projectName(state: SwarmState | undefined, contractOrId: string | undefined): string | undefined {
  if (!contractOrId) return undefined;
  return state?.projects.find((p) => p.contractId === contractOrId || p.id === contractOrId)?.name;
}

/** The newest review recorded for a task, if any. */
export function latestReview(state: Pick<SwarmState, 'reviews'> | undefined, taskId: string): SwarmReviewView | undefined {
  let best: SwarmReviewView | undefined;
  for (const r of state?.reviews ?? []) if (r.taskId === taskId && (!best || Date.parse(r.updatedAt) > Date.parse(best.updatedAt))) best = r;
  return best;
}

export function projectIdOf(state: SwarmState | undefined, contractOrId: string | undefined): string | undefined {
  if (!contractOrId) return undefined;
  return state?.projects.find((p) => p.contractId === contractOrId || p.id === contractOrId)?.id;
}

export interface TeamMember {
  readonly agentId: string;
  readonly sessionId?: string;
  readonly label: string;
  readonly provider: string;
  readonly isLead: boolean;
  readonly kind: 'new' | 'existing';
  readonly removed: boolean;
  readonly unconfirmed?: boolean;
  readonly currentPermissions?: string;
  readonly running: boolean;
  /** Its reply is paused on the person: an approval to give or a question to answer, on its own conversation. */
  readonly asking?: 'approval' | 'input';
  readonly slot: number;
  readonly worktreePath?: string;
  readonly branch?: string;
}

function cleanTitle(title: string): string {
  return title.replace(/^Swarm · /, '').trim() || title;
}

function agentFor(state: SwarmState | undefined, id: string | undefined): SwarmAgentView | undefined {
  if (!id) return undefined;
  return state?.agents.find((a) => a.agentId === id || a.managedSessionId === id || a.legacyAgentIds?.includes(id));
}

/** Everyone on a run: the Coordinator first, then each agent the run made or attached, in the order they joined. */
export function teamOf(run: SwarmRunView, state: SwarmState | undefined): TeamMember[] {
  const out: TeamMember[] = [];
  const lead = run.leadAgentId ?? run.coordinatorAgentId;
  const removed = new Set(run.removedAgentIds ?? []);
  const pending = new Set([
    ...(run.uncertainParticipants ?? []).flatMap(p => [p.agentId, p.managedSessionId]),
    ...(run.uncertainDispatches ?? []).filter(u => u.executionUncertain || u.resourceReleaseUnconfirmed).map(u => u.dispatch.agentId),
  ]);
  const running = new Set(run.runningAgentIds ?? []);
  const seen = new Set<string>();
  const add = (agentId: string, isLead: boolean) => {
    if (seen.has(agentId)) return;
    const binding = run.bindings?.find((b) => b.agentId === agentId || b.managedSessionId === agentId);
    // Removal retires the binding. Keep the durable agent/session pair together even if
    // the registry is temporarily unavailable, so one Stop still has one recovery card.
    const custody = run.uncertainParticipants?.find(p => p.agentId === agentId || p.managedSessionId === agentId);
    const agent = agentFor(state, agentId) ?? agentFor(state, binding?.managedSessionId ?? custody?.managedSessionId);
    const sessionId = binding?.managedSessionId ?? custody?.managedSessionId ?? agent?.managedSessionId;
    const ids = [agentId, binding?.agentId, sessionId, custody?.agentId, agent?.agentId, ...(agent?.legacyAgentIds ?? [])]
      .filter((x): x is string => Boolean(x));
    for (const id of ids) seen.add(id);
    const title = isLead && run.leadLabel ? run.leadLabel : agent?.title ?? binding?.preservedIdentity?.title ?? 'Agent';
    out.push({
      agentId: binding?.agentId ?? custody?.agentId ?? agent?.agentId ?? agentId,
      ...(sessionId ? { sessionId } : {}),
      label: isLead ? 'Coordinator' : cleanTitle(title),
      provider: !agent && !binding && custody && !(isLead && run.leadProvider) ? 'AI tool unknown'
        : runtimeLabel(agent?.provider ?? binding?.preservedIdentity?.provider ?? (isLead ? run.leadProvider ?? 'local' : 'local')),
      isLead,
      kind: binding ? (binding.kind === 'attached_existing' ? 'existing' : 'new') : isLead && run.leadMode === 'scoped' ? 'new' : 'existing',
      removed: ids.some((id) => removed.has(id)),
      ...(ids.some(id => pending.has(id)) ? { unconfirmed: true } : {}),
      ...(agent?.currentPermissions ? { currentPermissions: agent.currentPermissions }
        : state && !agent && binding ? { currentPermissions: 'Archived or unavailable' } : {}),
      running: ids.some((id) => running.has(id)) || agent?.execution === 'running',
      ...(agent?.execution === 'awaiting-approval' ? { asking: 'approval' as const } : agent?.execution === 'awaiting-input' ? { asking: 'input' as const } : {}),
      slot: out.length,
      ...(binding?.worktreePath ? { worktreePath: binding.worktreePath } : {}),
      ...(binding?.branch ? { branch: binding.branch } : {}),
    });
  };
  if (lead) add(lead, true);
  for (const b of run.bindings ?? []) add(b.agentId, false);
  for (const id of pending) if (id && !seen.has(id)) add(id, false);
  return out;
}

/** The agent that worked a task: its assignment, or the agent its latest dispatch went to (a dispatch does not assign). */
export function workerOf(task: Pick<SwarmTaskView, 'assignedAgentId' | 'workedByAgentId'>): string | undefined {
  return task.assignedAgentId ?? task.workedByAgentId;
}

export function memberOfTask(team: readonly TeamMember[], task: SwarmTaskView): TeamMember | undefined {
  const worker = workerOf(task);
  if (!worker) return undefined;
  return team.find((m) => m.agentId === worker || m.sessionId === worker);
}

/** What one agent is doing now, in words. */
export function memberState(m: TeamMember, run: SwarmRunView, waitingOn: ReadonlySet<string>, failedTurns?: ReadonlyMap<string, string>): { readonly words: string; readonly tone: 'busy' | 'waits' | 'idle' | 'off' | 'bad'; readonly why?: string } {
  if (m.unconfirmed) return { words: m.removed ? 'Removed · stop unconfirmed' : 'Stop unconfirmed', tone: 'waits' };
  if (m.removed) return { words: 'Removed', tone: 'off' };
  if ((m.sessionId && waitingOn.has(m.sessionId)) || waitingOn.has(m.agentId)) return { words: 'Needs you', tone: 'waits' };
  const tasks = run.tasks.filter((t) => { const w = workerOf(t); return w !== undefined && (w === m.agentId || w === m.sessionId); });
  const idx = (t: SwarmTaskView) => run.tasks.indexOf(t) + 1;
  const working = tasks.find((t) => t.status === 'in_progress');
  if (working) return { words: `Working on task ${idx(working)}`, tone: 'busy' };
  const checking = tasks.find((t) => t.status === 'in_review');
  if (checking && m.running) return { words: `Checking task ${idx(checking)}`, tone: 'busy' };
  if (m.running) return { words: m.isLead ? 'Planning' : 'Working', tone: 'busy' };
  // its last turn failed (a Coordinator whose kickoff was refused, a builder whose turn broke): said, never shown as Ready
  const failed = m.sessionId ? failedTurns?.get(m.sessionId) : undefined;
  if (failed !== undefined && run.status === 'running') return { words: 'Its last reply failed', tone: 'bad', ...(failed ? { why: failed } : {}) };
  if (run.status === 'paused') return { words: 'Paused', tone: 'off' };
  if (run.status !== 'running') return { words: 'Stopped', tone: 'off' };
  return { words: 'Ready', tone: 'idle' };
}

/* ------------------------------------------------------------------ Needs you */

export type NeedsItem =
  | { readonly kind: 'mail'; readonly id: string; readonly from: string; readonly senderId: string; readonly recipientId: string; readonly text: string; readonly taskId?: string; readonly ask: string; readonly toOwner: boolean }
  | { readonly kind: 'finding'; readonly id: string; readonly from: string; readonly text: string; readonly taskTitle: string; readonly taskId?: string; readonly fixer?: string; readonly fixerLabel?: string; readonly projectId: string; readonly revisionRef: string }
  | { readonly kind: 'network'; readonly id: string; readonly from: string; readonly text: string }
  | { readonly kind: 'request'; readonly id: string; readonly from: string; readonly sessionId: string; readonly agentId: string; readonly text: string }
  | { readonly kind: 'limit'; readonly id: string; readonly text: string; readonly reason: 'time' | 'tasks' }
  | { readonly kind: 'custody'; readonly id: string; readonly text: string; readonly agentId?: string };

function labelFor(team: readonly TeamMember[], id: string | undefined, fallback = 'An agent'): string {
  if (!id) return fallback;
  return team.find((m) => m.agentId === id || m.sessionId === id)?.label ?? fallback;
}

export function grantExpired(grant: SwarmRunView['grant'], nowMs: number): boolean {
  if (!grant || grant.state === 'revoked') return false;
  if (grant.state === 'expired') return true;
  const at = Date.parse(grant.expiresAt ?? '');
  return !Number.isFinite(at) || nowMs >= at;
}

export function dispatchCapReached(grant: SwarmRunView['grant']): boolean {
  return Boolean(grant && grant.maxDispatches !== undefined && grant.dispatchesUsed >= grant.maxDispatches);
}

export function hasUncertainCustody(run: SwarmRunView): boolean {
  return Boolean(run.uncertainParticipants?.length || run.hasUncertainCustody || run.uncertainDispatches?.some((u) => u.executionUncertain || u.resourceReleaseUnconfirmed) || run.activeDispatches?.some((d) => d.isUncertain));
}

// Reviewing a settled run starts no work. Reaching the last grant slot must not require the owner to
// grant more dispatches just to finish. A paused run still needs its separate resume transition.
function readyForReview(run: SwarmRunView, team: readonly TeamMember[]): boolean {
  return run.status === 'running' && run.tasks.length > 0 && !run.tasks.some(isOpenTask)
    && !run.activeDispatches?.length && !team.some(m => m.running && !m.removed) && !hasUncertainCustody(run);
}

/**
 * The run's Needs you queue, from the engine's own records: questions and approvals for the person, open blocking
 * findings on the run's tasks, network requests from its agents (the internet stays off until the person allows it),
 * the ground rules' limits once reached, and any stop Lattice Aspect could not confirm.
 */
export function needsYou(run: SwarmRunView, state: SwarmState | undefined, network: readonly NetworkRequest[], nowMs: number): NeedsItem[] {
  const team = teamOf(run, state);
  const items: NeedsItem[] = [];
  for (const m of state?.mailbox ?? []) {
    if (m.runId !== run.id || m.status !== 'pending') continue;
    const toOwner = m.recipientAgentId === OWNER_AGENT_ID;
    if (!toOwner && !['approval_needed', 'question', 'worker_failed'].includes(m.kind)) continue;
    // a question one agent asked another is the Coordinator's to answer; only those for the person, and failures, are shown
    if (!toOwner && m.kind === 'question') continue;
    items.push({
      kind: 'mail', id: m.id, from: labelFor(team, m.senderId), senderId: m.senderId, recipientId: m.recipientAgentId, text: m.summary, toOwner,
      ask: m.kind === 'approval_needed' ? 'asks for your OK' : m.kind === 'worker_failed' ? 'could not finish' : 'asks',
      ...(m.taskId ? { taskId: m.taskId } : {}),
    });
  }
  const taskIds = new Set(run.tasks.map((t) => t.id));
  for (const review of state?.reviews ?? []) {
    if (!review.taskId || !taskIds.has(review.taskId)) continue;
    const task = run.tasks.find((t) => t.id === review.taskId);
    for (const f of review.findings) {
      if (f.status !== 'open' || f.severity !== 'blocking_defect') continue;
      const fixer = task ? workerOf(task) : undefined;
      items.push({
        kind: 'finding', id: f.id, from: labelFor(team, review.reviewerAgentId, 'The reviewer'), text: f.summary, taskTitle: task?.title ?? 'a task',
        ...(review.taskId ? { taskId: review.taskId } : {}),
        ...(fixer ? { fixer, fixerLabel: labelFor(team, fixer) } : {}),
        projectId: review.projectId, revisionRef: review.targetRef,
      });
    }
  }
  const sessions = new Set(team.flatMap((m) => (m.sessionId ? [m.sessionId] : [])));
  for (const r of network) {
    if (r.state !== 'pending' || !sessions.has(r.sessionId)) continue;
    items.push({ kind: 'network', id: r.id, from: labelFor(team, r.sessionId), text: `${r.host ? `wants to reach ${r.host}` : 'wants to use the internet'}${r.reason ? `: ${r.reason}` : ''}. The internet is off for this swarm.` });
  }
  // an agent whose reply is paused on its own card (2026-12-30: a Coordinator waited on a command's approval while this
  // screen said nothing waits); an agent of the person's own shows only while this run has it working
  for (const m of team) {
    if (!m.asking || !m.sessionId || m.removed || (m.kind === 'existing' && !m.running)) continue;
    items.push({ kind: 'request', id: `request:${m.sessionId}`, from: m.label, sessionId: m.sessionId, agentId: m.agentId, text: m.asking === 'approval' ? 'is paused until you allow something or say no.' : 'is paused until you answer.' });
  }
  if ((run.status === 'running' || run.status === 'paused') && !readyForReview(run, team)) {
    if (run.grant && grantExpired(run.grant, nowMs)) items.push({ kind: 'limit', id: `limit-time:${run.id}`, reason: 'time', text: 'The swarm reached its time limit and is waiting. Give it more time to go on.' });
    else if (dispatchCapReached(run.grant)) items.push({ kind: 'limit', id: `limit-tasks:${run.id}`, reason: 'tasks', text: `The swarm has handed out ${plural(run.grant!.maxDispatches!, 'task')}, its limit before checking in. Let it hand out more to go on.` });
  }
  if (hasUncertainCustody(run)) {
    const uncertain = team.filter(m => m.unconfirmed);
    for (const m of uncertain) items.push({
      kind: 'custody', id: `custody:${run.id}:${m.agentId}`, agentId: m.agentId,
      text: `Lattice Aspect could not confirm that ${m.label} stopped. Retry stopping this agent.${m.sessionId ? ' Open its conversation to check the last reply.' : ''}`,
    });
    if (!uncertain.length) items.push({ kind: 'custody', id: `custody:${run.id}`, text: 'Lattice Aspect could not confirm that all work stopped. Retry stopping the whole swarm.' });
  }
  return items;
}

/** The sessions that wait on the person, for the agent strip. */
export function waitingSessions(items: readonly NeedsItem[], run: SwarmRunView, state: SwarmState | undefined): Set<string> {
  const team = teamOf(run, state);
  const out = new Set<string>();
  for (const i of items) {
    const label = i.kind === 'mail' || i.kind === 'network' ? i.from : undefined;
    const m = i.kind === 'custody' || i.kind === 'request' ? team.find(t => t.agentId === i.agentId) : label ? team.find((t) => t.label === label) : undefined;
    if (m?.sessionId) out.add(m.sessionId);
    if (m) out.add(m.agentId);
  }
  return out;
}

export function swarmStatus(run: SwarmRunView, state: SwarmState | undefined, network: readonly NetworkRequest[], nowMs: number): SwarmStatus {
  const tasks = run.tasks;
  const done = tasks.filter((t) => t.status === 'completed').length;
  const progress = tasks.length ? done / tasks.length : undefined;
  const team = teamOf(run, state);
  const working = team.filter((m) => m.running && !m.removed && !m.asking).length;
  const where = projectName(state, run.projectId);
  if (run.status === 'running' || run.status === 'paused') {
    const needs = needsYou(run, state, network, nowMs);
    if (needs.length) return { kind: 'needs', label: 'Needs you', detail: `${plural(needs.length, 'thing')} waiting${where ? ` · ${where}` : ''}`, ...(progress !== undefined ? { progress } : {}) };
    if (run.status === 'paused') return { kind: 'paused', label: 'Paused', detail: `${done} of ${tasks.length} tasks done${where ? ` · ${where}` : ''}`, ...(progress !== undefined ? { progress } : {}) };
    if (readyForReview(run, team)) return { kind: 'review', label: 'Ready to review', detail: `All ${plural(tasks.length, 'task')} finished${where ? ` · ${where}` : ''}`, progress: 1 };
    return { kind: 'running', label: 'Running', detail: tasks.length ? `${done} of ${tasks.length} tasks done · ${plural(working, 'agent')} working` : `Planning · ${plural(working, 'agent')} working`, ...(progress !== undefined ? { progress } : {}) };
  }
  if (run.status === 'pending') return { kind: 'draft', label: 'Not started', detail: where ?? 'Waiting for Start' };
  if (run.status === 'completed') return { kind: 'done', label: 'Done', detail: `Finished ${shortDate(run.updatedAt)}${custodyConfirmed(run, state).confirmed ? ' · all agents stopped' : ''}` };
  return { kind: 'stopped', label: run.status === 'failed' ? 'Stopped with a problem' : 'Stopped', detail: `${done} of ${tasks.length} tasks done · ${shortDate(run.updatedAt)}` };
}

export function shortDate(iso: string | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return '';
  return d.toLocaleDateString([], { day: 'numeric', month: 'short' });
}

/**
 * Whether every agent of a finished run has stopped, as the engine can confirm it: the run is over, nothing it owns runs,
 * no hand-off is still active or unconfirmed, and none of its agents' conversations is running. Anything less is said
 * plainly with the way to settle it; "Every agent has stopped" is never shown on a guess.
 */
export function custodyConfirmed(run: SwarmRunView, state: SwarmState | undefined): { readonly confirmed: boolean; readonly reason?: string } {
  if (run.status === 'running' || run.status === 'paused' || run.status === 'pending') return { confirmed: false, reason: 'The swarm has not finished. Stop it, or let it finish, before deciding.' };
  if (hasUncertainCustody(run)) return { confirmed: false, reason: 'Lattice Aspect could not confirm that every agent stopped. Click Stop everything again. If it stays, open the agent’s conversation to end what still runs.' };
  if ((run.runningAgentIds?.length ?? 0) > 0 || run.activeDispatches?.some((d) => d.isRunning)) return { confirmed: false, reason: 'An agent is still working. Click Stop everything to end it.' };
  const running = teamOf(run, state).filter((m) => m.running);
  if (running.length) return { confirmed: false, reason: `${running.map((m) => m.label).join(', ')} ${running.length === 1 ? 'is' : 'are'} still running. Click Stop everything, or open ${running.length === 1 ? 'its' : 'their'} conversation.` };
  return { confirmed: true };
}

/* ------------------------------------------------------------------ the activity list */

export interface ActivityLine { readonly at: string; readonly text: string }

const TASK_WORDS: Record<string, string> = {
  completed: 'finished', failed: 'could not finish', cancelled: 'was cancelled', in_review: 'is being checked', in_progress: 'started', blocked: 'is blocked', ready: 'is ready',
};

export function activityOf(run: SwarmRunView, state: SwarmState | undefined, limit = 12): ActivityLine[] {
  const team = teamOf(run, state);
  const lines: ActivityLine[] = [];
  lines.push({ at: run.createdAt, text: run.origin === 'agent' ? `${run.createdBy ?? 'An agent'} started the swarm.` : 'You started the swarm.' });
  for (const b of run.bindings ?? []) {
    lines.push({ at: b.attachedAt, text: `${labelFor(team, b.agentId)} joined${b.kind === 'attached_existing' ? '' : ' as a new agent'}.` });
  }
  for (const t of run.tasks) {
    const words = TASK_WORDS[t.status];
    if (!words) continue;
    const who = memberOfTask(team, t);
    lines.push({ at: t.updatedAt, text: `${who ? `${who.label}: ` : ''}“${t.title}” ${words}.` });
  }
  for (const m of state?.mailbox ?? []) {
    if (m.runId !== run.id) continue;
    const from = m.senderKind === 'owner' || m.senderId === OWNER_AGENT_ID ? 'You' : labelFor(team, m.senderId);
    const to = m.recipientAgentId === OWNER_AGENT_ID ? 'you' : labelFor(team, m.recipientAgentId, 'a teammate');
    const verb = m.kind === 'worker_done' ? 'reported back to' : m.kind === 'worker_failed' ? 'reported a problem to' : m.kind === 'question' ? 'asked' : m.kind === 'approval_needed' ? 'asked for an OK from' : 'wrote to';
    lines.push({ at: m.createdAt, text: `${from} ${verb} ${to}.` });
  }
  return lines.filter((l) => Number.isFinite(Date.parse(l.at))).sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, limit);
}

/* ------------------------------------------------------------------ time and counters */

export function timeUse(grant: SwarmRunView['grant'], nowMs: number): { readonly usedMin: number; readonly limitMin: number; readonly ratio: number } | undefined {
  if (!grant?.expiresAt) return undefined;
  const from = Date.parse(grant.authorizedAt), to = Date.parse(grant.expiresAt);
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) return undefined;
  const usedMin = Math.max(0, Math.min(to, nowMs) - from) / 60_000;
  const limitMin = (to - from) / 60_000;
  return { usedMin, limitMin, ratio: Math.min(1, usedMin / limitMin) };
}

export function minutesWords(min: number): string {
  // rounded once, before the split, so 119.99 reads "2 h", never "1 h 60 min"
  const total = Math.round(min);
  if (total < 60) return `${total} min`;
  const h = Math.floor(total / 60), m = total % 60;
  return m ? `${h} h ${m} min` : `${h} h`;
}

/** A grant that renews the run's own rules with more room: more time, or more tasks before it checks in. */
export function renewedGrant(grant: NonNullable<SwarmRunView['grant']>, nowMs: number, more: { hours?: number; tasks?: number }): SwarmGrantInput {
  const left = Math.max(0, Date.parse(grant.expiresAt ?? '') - nowMs);
  const baseMs = Number.isFinite(left) ? left : 0;
  return {
    allowScopedWorkers: grant.allowScopedWorkers,
    autoWakeCoordinator: grant.autoWakeCoordinator,
    ...(grant.allowedTools ? { allowedTools: [...grant.allowedTools] } : {}),
    ...(grant.allowedRepos ? { allowedRepos: [...grant.allowedRepos] } : {}),
    ...(grant.allowedAgentIds ? { allowedAgentIds: [...grant.allowedAgentIds] } : {}),
    ...(grant.maxAgents !== undefined ? { maxAgents: grant.maxAgents } : {}),
    ...(grant.maxParallel !== undefined ? { maxParallel: grant.maxParallel } : {}),
    ...(grant.maxDispatches !== undefined ? { maxDispatches: grant.maxDispatches + (more.tasks ?? 0) } : {}),
    expiresAt: new Date(nowMs + baseMs + (more.hours ?? 0) * 3_600_000).toISOString(),
  };
}

/* ------------------------------------------------------------------ plain words for the engine's refusals */

const JARGON: ReadonlyArray<[RegExp, string]> = [
  [/\bRunGrant\b|\brun grant\b|\bgrant\b/gi, 'ground rules'],
  [/\blead agent\b|\blead\b|\borchestrator\b/gi, 'Coordinator'],
  [/\bscoped worker\b/gi, 'new agent'],
  [/\bdispatch(es)?\b/gi, 'hand-off$1'],
  [/\brun\b/g, 'swarm'],
];

/**
 * The engine's guard messages in plain words. The guard still decides; this only says what it said so a beginner can act
 * on it. Unknown messages keep their meaning with the internal words swapped for the screen's.
 */
export function plainError(err: unknown): string {
  const e = err as { message?: string; code?: string } | undefined;
  const msg = (e?.message ?? String(err ?? '')).trim();
  const code = e?.code ?? '';
  if (code === 'SCOPE_BROADENED') return msg || 'Permissions were widened after you checked Ground rules. Check the updated permissions below before starting.';
  if (/paused/i.test(msg) && (code === 'PAUSED' || /PauseControl|pause everything|while paused/i.test(msg))) return 'Everything is paused in Lattice Aspect. Resume it to go on.';
  const limit = /distinct agent limit \((\d+)\)/.exec(msg);
  if (limit) return `The swarm has reached its limit of ${limit[1]} agents. Raise “Agents in total” to add more.`;
  if (/expired|renewal required|finite future expiresAt|expiresAt/i.test(msg)) return 'The swarm’s time limit has passed. Give it more time to go on.';
  if (/Dispatch cap|maxDispatches/i.test(msg)) return 'The swarm handed out as many tasks as its rules allow. Let it hand out more to go on.';
  if (/disables new scoped (worker|agent) provisioning/i.test(msg)) return 'Helpers are off for this swarm, so no new agent can be added. Turn on “Add helpers” to allow it.';
  if (/without an assigned Lead Agent|no assigned Lead Agent|Lead Needed/i.test(msg)) return 'The swarm needs a Coordinator before it can start.';
  if (/without an authorized RunGrant|Grant Pending|owner run-grant authorization/i.test(msg)) return 'The swarm needs its ground rules before it can start.';
  if (/revoked/i.test(msg)) return 'You took back this swarm’s permission. Start it again with new ground rules.';
  if (/stop_unconfirmed|uncertain custody|custody|Unfinished programs/i.test(msg)) return 'Lattice Aspect could not confirm that an agent stopped. Stop it again before going on.';
  const model = /No configured model is available for (.+?) on this PC(?: \((.+)\))?, so a new agent/i.exec(msg);
  if (model) return `${model[1]} could not provide a model. ${model[2] ?? 'Check the model in New agent.'} Choose a different AI tool, or check it and try again.`;
  if (/No configured model is available/i.test(msg)) return 'That AI tool has no model set up on this PC. Pick another one, or set it up in Agents first.';
  if (/Retired provider cursor/i.test(msg)) return 'Cursor is no longer supported. Pick another AI tool.';
  if (/is not registered in Lattice Aspect|no local repository root/i.test(msg)) return 'That project has no folder on this PC that agents can work in.';
  if (/unavailable or archived/i.test(msg)) return 'That agent is archived or not available. Pick another one.';
  if (/Orchestration is (disabled|not enabled)|orchestration.*unavailable/i.test(msg) || code === 'MODULE_OFF') return 'Swarms are turned off in this copy of Lattice Aspect.';
  if (/earlier start of Lattice Aspect|cannot run\b|hooks run commands/i.test(msg)) return msg;
  let out = msg || 'Something went wrong.';
  for (const [re, to] of JARGON) out = out.replace(re, to);
  out = out.replace(/\b(run|agent|task)_[a-z0-9_]{4,}\b/gi, '').replace(/\s{2,}/g, ' ').replace(/\s+([.,;:])/g, '$1').trim();
  return out;
}

/* ------------------------------------------------------------------ recipes to drafts and back */

export function runtimeFromLabel(label: string): SwarmRuntime | undefined {
  const lower = label.toLowerCase();
  if (isSwarmRuntime(lower)) return lower;
  return (Object.entries(RUNTIME_LABEL) as [SwarmRuntime, string][]).find(([, v]) => v === label)?.[0];
}

/** A teammate's role read back from its name, for a team saved from a finished swarm (the engine keeps no role). */
export function roleFromLabel(label: string): SwarmRole {
  if (/review|check/i.test(label)) return 'reviewer';
  if (/research/i.test(label)) return 'researcher';
  if (/writ/i.test(label)) return 'writer';
  if (/art/i.test(label)) return 'artist';
  return 'builder';
}

/** A saved recipe as a draft team: an agent of the person's that is gone is swapped for a new one on its runtime. */
export function teamFromRecipe(recipe: SwarmRecipeLike, av: SwarmAvailability): { coordinator: DraftTeammate; teammates: DraftTeammate[] } {
  const mine = new Set(ownAgents(av).map((a) => a.agentId));
  const keep = (t: SwarmTeammateSpec): DraftTeammate => ({
    key: draftKey(), role: t.role, label: t.label, duty: t.duty,
    source: t.source.kind === 'existing' && !mine.has(t.source.agentId) ? { kind: 'new', provider: t.source.provider } : t.source,
  });
  return { coordinator: keep(recipe.coordinator), teammates: recipe.teammates.map(keep) };
}

export interface SwarmRecipeLike {
  readonly name: string;
  readonly base: string;
  readonly coordinator: SwarmTeammateSpec;
  readonly teammates: readonly SwarmTeammateSpec[];
  readonly rules: SwarmRules;
}

const spec = (t: DraftTeammate): SwarmTeammateSpec => ({ role: t.role, label: t.label.trim() || ROLE_WORDS[t.role].name, duty: t.duty, source: t.source });

export function recipeFromDraft(draft: Pick<SwarmDraft, 'goal' | 'name' | 'recipeId' | 'coordinator' | 'teammates' | 'rules'>): SwarmRecipeLike {
  const base = recipeById(draft.recipeId);
  const name = `${base.title}: ${draft.name.trim() || nameFromGoal(draft.goal)}`.slice(0, SWARM_RECIPE_LIMITS.name);
  return { name, base: base.id, coordinator: spec(draft.coordinator), teammates: draft.teammates.map(spec), rules: fitRules(draft.rules, teamSize(draft.teammates)) };
}

/** The ground rules a run ran under, read back from its grant. */
export function rulesFromGrant(grant: SwarmRunView['grant'], size: number): SwarmRules {
  if (!grant) return rulesFromPreset('balanced', size);
  const hours = grant.expiresAt ? Math.round((Date.parse(grant.expiresAt) - Date.parse(grant.authorizedAt)) / 3_600_000) : 2;
  const helpers = grant.allowScopedWorkers;
  const rules: SwarmRules = {
    preset: helpers ? 'balanced' : 'ask',
    edit: true,
    helpers,
    maxAgents: Math.min(SWARM_RECIPE_LIMITS.agents, Math.max(size, grant.maxAgents ?? size)),
    maxParallel: Math.max(1, Math.min(SWARM_RECIPE_LIMITS.parallel, grant.maxParallel ?? 3)),
    hours: Math.max(1, Math.min(SWARM_RECIPE_LIMITS.hours, Number.isFinite(hours) ? hours : 2)),
    checkInAfter: Math.max(1, Math.min(SWARM_RECIPE_LIMITS.checkInAfter, grant.maxDispatches ?? 20)),
  };
  return fitRules(rules, size);
}

/**
 * The team of a finished swarm, for another round or a recipe. asExisting: each agent still on the person's list joins
 * again as itself (attached); otherwise each is saved as a new agent on its runtime, with its role read from its name.
 */
export function teamFromRun(run: SwarmRunView, state: SwarmState | undefined, asExisting: boolean): { coordinator?: DraftTeammate; teammates: DraftTeammate[] } {
  const team = teamOf(run, state).filter((m) => !m.removed);
  const known = new Map((state?.agents ?? []).map((a) => [a.agentId, a]));
  const toDraft = (m: TeamMember, role: SwarmRole): DraftTeammate | undefined => {
    const provider = runtimeFromLabel(m.provider);
    if (!provider) return undefined;
    const agent = known.get(m.agentId);
    const source: SwarmTeammateSource = asExisting && agent ? { kind: 'existing', agentId: agent.agentId, title: agent.title.slice(0, 120), provider } : { kind: 'new', provider };
    return { key: draftKey(), role, label: m.isLead ? 'Coordinator' : m.label.slice(0, SWARM_RECIPE_LIMITS.label), duty: ROLE_WORDS[role].duty, source };
  };
  const lead = team.find((m) => m.isLead);
  const coordinator = lead ? toDraft(lead, 'coordinator') : undefined;
  const teammates = team.filter((m) => !m.isLead).map((m) => toDraft(m, roleFromLabel(m.label))).filter((t): t is DraftTeammate => Boolean(t)).slice(0, SWARM_RECIPE_LIMITS.teammates);
  return { ...(coordinator ? { coordinator } : {}), teammates };
}


/**
 * Managed text events are fragments, including punctuation and whitespace. Keep the last Coordinator
 * turn intact across pages. Separate distinct messages and tool steps, never the pieces of a word.
 */
export async function readCoordinatorWriteUp(
  read: (cursor: number) => Promise<Pick<ManagedSnapshot, 'events' | 'cursor' | 'hasMore' | 'reset'>>,
  signal: AbortSignal,
): Promise<string> {
  let cursor = 0, action: string | undefined, item: string | undefined, afterStep = false;
  const parts: string[] = [];
  // Pages hold 500 events and the managed journal retains 3,000. Never offer a partial prefix as
  // the latest reply or as the pull request description if a cursor stalls.
  for (let page = 0; page < 8; page++) {
    signal.throwIfAborted();
    const snap = await read(cursor);
    signal.throwIfAborted();
    if (snap.reset) {
      parts.length = 0;
      action = item = undefined;
      afterStep = false;
    }
    for (const e of snap.events) {
      if (e.parentId) continue;
      if (e.kind !== 'text') {
        if (e.actionId === action && (e.kind === 'tool' || e.kind === 'change')) afterStep = true;
        continue;
      }
      if (!e.text) continue;
      if (e.actionId !== action) {
        parts.length = 0;
        action = e.actionId;
        item = undefined;
      }
      if (parts.length && (afterStep || (item && e.itemId && item !== e.itemId))) parts.push('\n\n');
      parts.push(e.text);
      item = e.itemId ?? (afterStep ? undefined : item);
      afterStep = false;
    }
    if (!snap.hasMore) {
      const text = parts.join('');
      return text.trim() ? text : '';
    }
    if (!snap.reset && snap.cursor <= cursor) break;
    cursor = snap.cursor;
  }
  throw new Error('The Coordinator’s conversation could not be read to the end.');
}

/* ------------------------------------------------------------------ usage this swarm */

/** One agent's conversation as the screen read it: its runtime, and the turns and events its journal still holds. */
export interface UsageSource {
  readonly provider: Backend;
  readonly localRuntime?: LocalRuntime;
  readonly actions: readonly Pick<ManagedAction, 'id' | 'kind' | 'createdAt'>[];
  readonly events: readonly Pick<ManagedEvent, 'kind' | 'actionId' | 'text' | 'detail'>[];
}

export interface SwarmUsage {
  /** Per runtime: tokens counted, the turns in the swarm's time and how many of them reported a figure. */
  readonly rows: ReadonlyArray<{ readonly runtime: string; readonly tokens: number; readonly turns: number; readonly counted: number }>;
  readonly tokens: number;
  readonly turns: number;
  readonly counted: number;
}

/**
 * This swarm's tokens per runtime (2026-12-09): each finished turn of its agents' conversations between the run's start
 * and its end, read from the usage events the managed journal records per turn (the same events and per-runtime reading
 * the Usage page's Activity counts from, shared/usage-tokens.ts turnTokens). A turn whose events carry no figure, or
 * whose events the journal no longer holds, counts as a turn without tokens, so the screen says how many were counted.
 */
export function swarmUsage(sources: readonly UsageSource[], fromIso: string, toIso?: string): SwarmUsage {
  const rows = new Map<string, { runtime: string; tokens: number; turns: number; counted: number }>();
  for (const src of sources) {
    const turns = src.actions.filter((a) => a.kind === 'send' && a.createdAt >= fromIso && (!toIso || a.createdAt <= toIso));
    const name = src.provider === 'local' && src.localRuntime ? `Local · ${src.localRuntime === 'hermes' ? 'Hermes' : 'Strata'}` : runtimeLabel(src.provider);
    const row = rows.get(name) ?? { runtime: name, tokens: 0, turns: 0, counted: 0 };
    for (const a of turns) {
      row.turns += 1;
      const events = src.events.filter((e) => e.kind === 'usage' && e.actionId === a.id).map((e) => ({ text: e.text, ...(e.detail ? { detail: e.detail } : {}) }));
      const t = turnTokens(src.provider, src.localRuntime, events)?.counts;
      if (!t) continue;
      const n = t.total ?? (t.input ?? 0) + (t.cacheRead ?? 0) + (t.cacheWrite ?? 0) + (t.output ?? 0);
      if (n > 0) { row.tokens += n; row.counted += 1; }
    }
    rows.set(name, row);
  }
  const list = [...rows.values()].filter((r) => r.turns > 0).sort((a, b) => b.tokens - a.tokens);
  return { rows: list, tokens: list.reduce((n, r) => n + r.tokens, 0), turns: list.reduce((n, r) => n + r.turns, 0), counted: list.reduce((n, r) => n + r.counted, 0) };
}

/**
 * When the usage tile reads again: the run, its status, its agents and each agent's turn state. A turn's report comes
 * with its end, and a swarm's turns are often shorter than the 30 s timer, so a turn starting or ending reads again.
 */
export function usageReadKey(run: Pick<SwarmRunView, 'id' | 'status'>, team: readonly Pick<TeamMember, 'sessionId'>[], sessions: readonly { readonly id: string; readonly execution?: string }[]): string {
  const ids = team.flatMap((m) => (m.sessionId ? [m.sessionId] : []));
  const turns = sessions.filter((s) => ids.includes(s.id)).map((s) => `${s.id}:${s.execution ?? ''}`).sort().join(',');
  return `${run.id}:${run.status}:${ids.join(',')}:${turns}`;
}

/** The usage tile's words: the figure, and what it covers. */
export function usageWords(u: SwarmUsage | undefined, tokenText: (n: number) => string): { readonly figure: string; readonly note: string } {
  if (!u) return { figure: 'Counting…', note: 'Reading each agent’s replies.' };
  if (!u.turns) return { figure: 'No turns yet', note: 'Tokens show here as the agents work.' };
  const by = u.rows.map((r) => `${r.runtime} ${tokenText(r.tokens)}`).join(' · ');
  const missing = u.turns - u.counted;
  return { figure: `${tokenText(u.tokens)} tokens`, note: `${by}${missing ? ` · ${plural(missing, 'turn')} of ${u.turns} reported no figure` : ''}` };
}
