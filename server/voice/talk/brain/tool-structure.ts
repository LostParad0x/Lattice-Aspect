import type { ActionEnv, ModulesOn } from '../../actions.js';
import type { BrainTool } from '../types.js';
import { voiceSwarmOrchestration } from '../../swarm-actions.js';

/**
 * How the talk path's tool list is handed to a brain (2026-11-23; docs/voice/TOOL-LIST-STRUCTURE.md). The owner chose B, his
 * words "B with core fix" (CORE_READS below), then the next attempt, "Yes go ahead and start": the groups the owner's words
 * name are loaded before the turn (ToolGroups.preload). With both, B scored 27 of 30 on Qwen3.5 9B and on gpt-oss 20B
 * (the whole list 28 and 27), so it is the default for a brain that can change its list; `all` selects the whole list.
 *
 * - `all`: every offered action on every turn, as before 2026-11-23 (the Codex and Claude Code brains always have it).
 * - `relevant` (candidate A): each turn, only the actions the app's state calls for (relevantTools: the module is on and
 *   something there is set up or asked about, the team in focus can have a Watcher, a shared project is in focus).
 * - `groups` (candidate B, the default): a short core plus load_actions, the groups the words name preloaded, which adds a named group for the rest of the call, and one rule
 *   in the instructions (brain/system.ts GROUPS_RULE). Measured without the rule first: models said they could not rather
 *   than load. A second fix, forcing a tool call on the request after a load (tool_choice "required"), was measured and
 *   dropped: on Qwen3.5 9B it hung three turns at the 90-second limit when no action of the loaded group fitted.
 *
 * The switch is read here only (toolStructure), from AGENTIC_OS_VOICE_TOOLS. It changes what the brain is shown, never what
 * it may do: every call still goes to the call's tool() with its checks, and a catalog action the brain calls by name while
 * it is not shown runs exactly as it would with the whole list (under `groups` its group is then loaded). Only a brain that
 * can change its list between requests (VoiceBrain.retool: the local brain) is given A or B; the Codex and Claude Code brains
 * keep the whole list (their lists are fixed when their session starts).
 */

export type ToolStructure = 'all' | 'relevant' | 'groups';
export const TOOL_STRUCTURE_ENV = 'AGENTIC_OS_VOICE_TOOLS';

/**
 * The one place the switch is read. Since 2026-11-23 the grouped list with the preload is the default (unset, empty or
 * anything else); `all` selects the whole list, `relevant` candidate A. A brain that cannot change its list (Codex, Claude
 * Code) keeps the whole list whatever this says (the planner).
 */
export function toolStructure(env: NodeJS.ProcessEnv = process.env): ToolStructure {
  const v = String(env[TOOL_STRUCTURE_ENV] ?? '').trim().toLowerCase();
  return v === 'all' || v === 'relevant' ? v : 'groups';
}

/** The tool that loads a group (candidate B). */
export const LOAD_TOOL = 'load_actions';

/** B's first list: talking, navigation, what needs the owner, and handing work to the team or agent in focus (the actions
 * the instructions name), with the confirmation controls. Under A these are offered on every turn. */
export const CORE_TOOLS: readonly string[] = [
  'get_overview', 'get_team', 'list_agents', 'get_agent', 'get_needs_you', 'get_recent_activity', 'get_call_usage',
  'open_panel', 'open_team', 'open_task', 'open_conversation', 'open_project',
  'create_task', 'start_task', 'message_team', 'message_agent', 'confirm_pending', 'cancel_pending',
];

/**
 * The owner’s "B with core fix" (2026-11-23): each module's one read action is in B's first list too, though it stays in its
 * group for A. Measured before the fix: asked what runs or who can wake agents, a model that would not load a group made
 * an answer up ("the codex model is the only local model running"); with the read in its first list it can find out.
 */
export const CORE_READS: readonly string[] = ['local_models_status', 'media_models', 'wake_rules'];

/** B's group for an action: none for the core and the core reads. */
const groupInB = (name: string): ToolGroupId | undefined => (CORE_READS.includes(name) ? undefined : groupOf(name));

export type ToolGroupId = 'tasks' | 'teams' | 'swarm' | 'watchers' | 'workspaces' | 'issues' | 'local models' | 'image and video' | 'shared projects';

/** Every other action belongs to exactly one group (a test keeps that true for each new action). `says` is the group's few
 * words in load_actions' description. */
export const TOOL_GROUPS: Readonly<Record<ToolGroupId, { says: string; actions: readonly string[] }>> = {
  tasks: { says: 'list, pause, cancel or assign tasks; conversations; stop an agent', actions: ['list_tasks', 'get_task', 'pause_task', 'resume_task', 'cancel_task', 'assign_task', 'list_conversations', 'stop_agent'] },
  teams: { says: 'start, pause or stop a team run; a new team', actions: ['pause_team_run', 'resume_team_run', 'stop_team_run', 'start_team_run', 'create_team'] },
  swarm: { says: 'Swarm runs, tasks, progress, decisions', actions: ['swarm_status', 'swarm_create_run', 'swarm_dispatch_task', 'swarm_decide'] },
  watchers: { says: 'a team\'s Watcher, its sources and teammate wakes', actions: ['get_watcher', 'add_watcher', 'pause_watcher', 'arm_watcher', 'change_watcher_sources', 'wake_watcher'] },
  workspaces: { says: 'switch or make a workspace', actions: ['switch_workspace', 'create_workspace'] },
  issues: { says: 'list, read or file issues', actions: ['list_issues', 'get_issue', 'file_issue'] },
  'local models': { says: 'find, set up, start or stop models on this PC', actions: ['local_models_status', 'local_models_search', 'local_models_open', 'local_models_compare', 'local_models_download', 'local_models_setup', 'local_models_progress', 'local_models_cancel', 'local_models_start', 'local_models_stop', 'local_models_add_to_team'] },
  'image and video': { says: 'make pictures and videos', actions: ['media_models', 'media_create', 'media_result', 'media_cancel', 'media_download'] },
  'shared projects': { says: 'pause wake-ups in a shared project', actions: ['wake_rules', 'pause_wake_ups'] },
};

const GROUP_OF: ReadonlyMap<string, ToolGroupId> = new Map(Object.entries(TOOL_GROUPS).flatMap(([g, v]) => v.actions.map((a) => [a, g as ToolGroupId] as const)));
export const groupOf = (name: string): ToolGroupId | undefined => GROUP_OF.get(name);

// ---------------------------------------------------------------- candidate A: by relevance

/** What candidate A reads of the app for one turn (readSituation), and the owner's words. */
export interface ToolSituation {
  /** A team is in focus (or the workspace's team). */
  teamInFocus: boolean;
  /** That team's run, when it has one that can be paused, resumed or stopped. */
  teamRun: 'none' | 'running' | 'paused';
  /** That team's Watcher. */
  watcher: 'none' | 'on' | 'paused';
  issues: boolean;
  /** Local models is on; `servers` counts the model servers set up (launch profiles and configured endpoints). */
  localModels: false | { servers: number };
  /** Image and video is on. */
  media: boolean;
  /** Shared projects is on and the project in focus is one of them. */
  sharedProjectInFocus: boolean;
  /** Native Swarm orchestration is active (optional for older fixtures). */
  swarm?: boolean;
  /** The owner's words this turn: a group a request names is offered ("asked about"). */
  request: string;
}

const ASKED = {
  teamNew: /\b(?:new|another|create|make|set up|start) (?:a |an |the )?(?:new )?(?:team|crew)\b/i,
  swarm: /\bswarm\b|\borchestration run\b|\bdecision request\b/i,
  workspace: /\b(?:workspace|layout)s?\b/i,
  issue: /\b(?:issues?|bugs?|tickets?)\b/i,
  model: /\b(?:models?|llms?|download|downloads|install|set ?up|setup|context window|gguf|server)\b/i,
} as const;

/** Whether one action is called for in this situation (candidate A). Core actions always are. */
function called(name: string, s: ToolSituation): boolean {
  if (CORE_TOOLS.includes(name)) return true;
  const asked = (k: keyof typeof ASKED) => ASKED[k].test(s.request);
  switch (groupOf(name)) {
    case 'tasks': return true;
    case 'teams':
      if (name === 'create_team') return asked('teamNew');
      if (!s.teamInFocus) return false;
      if (name === 'start_team_run') return s.teamRun === 'none';
      if (name === 'pause_team_run') return s.teamRun === 'running';
      if (name === 'resume_team_run') return s.teamRun === 'paused';
      return s.teamRun !== 'none';
    case 'swarm': return s.swarm !== false && asked('swarm');
    case 'watchers':
      if (!s.teamInFocus) return false;
      if (name === 'add_watcher') return s.watcher === 'none';
      if (name === 'pause_watcher') return s.watcher !== 'none';
      return true;
    case 'workspaces': return asked('workspace');
    case 'issues': return s.issues && asked('issue');
    case 'local models': {
      if (!s.localModels) return false;
      if (name === 'local_models_status') return true;
      const setUp = s.localModels.servers > 0;
      // what runs on a server that is set up; finding, downloading and setting one up when none is, or when asked
      if (['local_models_start', 'local_models_stop', 'local_models_add_to_team'].includes(name)) return setUp;
      return !setUp || asked('model');
    }
    case 'image and video': return s.media;
    case 'shared projects': return s.sharedProjectInFocus;
    default: return true;
  }
}

/** Candidate A: the offered list cut to what this turn's situation calls for, in the catalog's own order. */
export function relevantTools(all: readonly BrainTool[], s: ToolSituation): BrainTool[] {
  return all.filter((t) => t.name !== LOAD_TOOL && called(t.name, s));
}

/** What candidate A reads for one turn: cheap, synchronous readings of what the call's own actions read; never a tool call,
 * nothing recorded. Anything that cannot be read counts as not there (the action is then not shown, and still runs if called). */
export function readSituation(env: ActionEnv, request: string, on: ModulesOn): ToolSituation {
  const ctx = env.ctx, ui = env.ui;
  const teamId = ui.focusedTeamId ?? ui.workspace?.teamId;
  let team: { id: string; run?: string } | undefined, watcher: ToolSituation['watcher'] = 'none';
  try { team = teamId ? ctx.rooms.teams.list({}).find((t) => t.id === teamId && !t.archivedAt) : undefined; } catch { team = undefined; }
  if (team) try { const w = ctx.rooms.teams.watcherOf(team.id); if (w.me) watcher = w.watcher?.paused ? 'paused' : 'on'; } catch { /* none */ }
  let servers = 0;
  if (on('local-models')) try { servers = (ctx.localProfiles?.report().profiles.length ?? 0) + (ctx.voice?.localEndpoints().length ?? 0); } catch { servers = 0; }
  let shared = false;
  const projectId = ui.selectedProjectId ?? ui.workspace?.projectId;
  if (projectId && on('collaboration')) try { shared = !!ctx.collab?.projects().projects.some((p) => p.joined && !p.ended && p.localProjectId === projectId); } catch { shared = false; }
  return {
    teamInFocus: !!team, teamRun: team?.run === 'running' ? 'running' : team?.run === 'paused' ? 'paused' : 'none', watcher,
    issues: on('issues'), localModels: on('local-models') ? { servers } : false, media: on('local-media'), sharedProjectInFocus: shared,
    // Voice-to-Swarm's own switch and the engine both on (2026-12-10), as the swarm actions are offered
    swarm: Boolean(voiceSwarmOrchestration(ctx)), request,
  };
}

// ---------------------------------------------------------------- candidate B: a core and groups loaded on demand

/**
 * The words that plainly name a group, for the preload: A's patterns (ASKED) for issues, workspaces and a new team, plus a
 * watcher, a picture or a video, a team run and tasks. Local models is narrower than A's: a verb on a model (download,
 * install, set up, start, stop, add), a model server, GGUF or a context window, since "which local models are running" is
 * answered by local_models_status in the first list and preloading the group for it costs 4,882 bytes. Shared projects:
 * wake-ups by name (who can wake agents is wake_rules, in the first list).
 */
export const NAMED: Readonly<Record<ToolGroupId, RegExp>> = {
  tasks: /\b(?:tasks?|assign|conversations?)\b/i,
  teams: new RegExp(`${ASKED.teamNew.source}|\\b(?:start|pause|resume|stop|end)\\b[^.?!]{0,30}\\b(?:team|run)\\b|\\bteam run\\b`, 'i'),
  swarm: ASKED.swarm,
  watchers: /\bwatch(?:er|ers|dog)\b/i,
  workspaces: ASKED.workspace,
  issues: ASKED.issue,
  'local models': /\b(?:download|install|set ?up|setup|start|stop|load|add)\b[^.?!]{0,40}\b(?:models?|llms?)\b|\bmodel servers?\b|\bgguf\b|\bcontext window\b/i,
  'image and video': /\b(?:pictures?|images?|photos?|videos?|drawings?|draw|illustrations?|render)\b/i,
  'shared projects': /\bwake[- ]?ups?\b/i,
};

/** load_actions as a brain is given it, for the groups this call offers (a group whose actions are all off is left out). */
export function loadTool(groups: readonly ToolGroupId[]): BrainTool {
  return {
    name: LOAD_TOOL,
    description: `Adds a group of the app's actions to your tools for the rest of this call. Call it first when the owner asks for something your tools do not cover. Groups: ${groups.map((g) => `${g} (${TOOL_GROUPS[g].says})`).join('; ')}.`,
    parameters: { type: 'object', properties: { group: { type: 'string', enum: [...groups] } }, required: ['group'], additionalProperties: false },
  };
}

/** One call's groups (candidate B): which are offered, which are loaded, and the list a brain is shown now. */
export class ToolGroups {
  readonly loaded = new Set<ToolGroupId>();
  readonly offered: readonly ToolGroupId[];
  private readonly load_: BrainTool;

  /** `all` is the call's whole offered list (brainTools): a group none of whose actions is in it is not offered. */
  constructor(private readonly all: readonly BrainTool[]) {
    const names = new Set(all.map((t) => t.name));
    this.offered = (Object.keys(TOOL_GROUPS) as ToolGroupId[]).filter((g) => TOOL_GROUPS[g].actions.some((a) => names.has(a) && groupInB(a) === g));
    this.load_ = loadTool(this.offered);
  }

  /** The load tool itself (added to what the brain is started with, so its name is one of the brain's). */
  get tool(): BrainTool { return this.load_; }

  /** What the brain is shown now: the core and every loaded group, in the catalog's order, then load_actions. */
  list(): BrainTool[] {
    const shown = this.all.filter((t) => { const g = groupInB(t.name); return !g || this.loaded.has(g); });
    return this.offered.some((g) => !this.loaded.has(g)) ? [...shown, this.load_] : shown;
  }

  /** Answers a load_actions call: the result the brain is given, and whether the list changed. */
  load(args: unknown): { result: string; changed: boolean } {
    const g = String((args as { group?: unknown } | undefined)?.group ?? '').trim().toLowerCase() as ToolGroupId;
    if (!this.offered.includes(g)) return { result: JSON.stringify({ status: 'refused', say: `There is no group named ${JSON.stringify(g.slice(0, 40))}; nothing was loaded. The groups are: ${this.offered.join(', ')}.` }), changed: false };
    const names = this.all.filter((t) => groupInB(t.name) === g).map((t) => t.name);
    const was = this.loaded.has(g);
    this.loaded.add(g);
    return { result: JSON.stringify({ status: 'answer', say: `The ${g} actions are ${was ? 'already' : 'now'} among your tools: ${names.join(', ')}. Call the one the owner asked for now.` }), changed: !was };
  }

  /**
   * The preload (the owner, 2026-11-23): the groups the owner's words plainly name are loaded before
   * the model's turn, so its first request shows their actions and it can call one at once. Returns the groups it loaded
   * now (none already loaded, none whose module is off). load_actions stays for everything the words do not name.
   */
  preload(request: string): ToolGroupId[] {
    const now: ToolGroupId[] = [];
    for (const g of this.offered) if (!this.loaded.has(g) && NAMED[g].test(request)) { this.loaded.add(g); now.push(g); }
    return now;
  }

  /** A catalog action called by name while its group was not loaded (it runs as with the whole list): its group is loaded. */
  loadFor(name: string): boolean {
    const g = groupInB(name);
    if (!g || this.loaded.has(g) || !this.offered.includes(g)) return false;
    this.loaded.add(g);
    return true;
  }
}
