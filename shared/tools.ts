import type { Backend } from './unified.js';
import { runtimeLabel } from './identity.js';
import { isCrewRuntime } from './crew-runtimes.js';

/**
 * Agent tool grants (2026-10-30, the owner: "I need to have access to all of the tools in Claude code and codex", default "Per
 * agent, off by default"). Extra native tool groups a managed agent may use, named per agent in its permissions beside its
 * MCP servers (access contract 5). Absent or empty: none, exactly as before. Each group is offered only where its runtime
 * implements it; docs/tools/PLAN.md has the inventory behind this list.
 *
 * A grant widens what the native runtime may do; it never relaxes the rules that are not about which tools exist: every
 * file path is still checked, shell commands still vetted, the network and its destinations, approvals, custody, one
 * writer per folder, pinned versions. A request from a running agent still comes to the user, bound to its exact id.
 */
export type AgentToolGrant = 'planning' | 'notebooks' | 'subagents' | 'skills' | 'commands' | 'plugins' | 'browser' | 'computer' | 'images' | 'shell' | 'web';
/** shell and web (2026-11-08) exist for Nebula Standard Local, where agy takes them as per-session permission rules. */
export const AGENT_TOOL_GRANTS: AgentToolGrant[] = ['planning', 'notebooks', 'subagents', 'skills', 'commands', 'plugins', 'browser', 'computer', 'images', 'shell', 'web'];
export const MAX_GRANTS = AGENT_TOOL_GRANTS.length;

export interface ToolGrantInfo {
  label: string;
  /** What switching it on lets the agent do, said plainly (the confirmation quotes it). */
  allows: string;
  /** Powerful: acts as you beyond the agent's folder, sandbox or account. Shown with a warning. */
  powerful: boolean;
  /** Per runtime: the native tools or features it turns on, or why that runtime cannot have it. */
  /** chrome: Claude Code's own browser route (`--chrome`, Claude in Chrome). */
  claude: { tools?: string[]; reason?: string; chrome?: boolean };
  /** backend: what actually provides the tool. A feature flag alone registers nothing (2026-10-30): browser and computer use
   * are plugins in Codex's openai-bundled marketplace, driven through the node_repl MCP server in the user's Codex config. */
  codex: { features?: string[]; reason?: string; always?: boolean; backend?: { plugins: string[]; requires: string; mcp: string[] } };
}

/** Project Restricted promises the container; these run outside it, as the user. */
export const OUTSIDE_THE_CONTAINER: AgentToolGrant[] = ['browser', 'computer'];
/** The MCP server that runs Codex's browser and computer use: full Node as the user, so every `js` call asks (codex.ts). */
export const CODEX_JS_SERVER = 'node_repl';
export const CODEX_JS_TOOLS = ['js', 'js_reset', 'turn_ended'];

export const TOOL_GRANTS: Record<AgentToolGrant, ToolGrantInfo> = {
  planning: { label: 'Plan and task list', allows: 'keeps its own plan and task list. Leaving plan mode asks you first', powerful: false,
    claude: { tools: ['TodoWrite', 'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet', 'EnterPlanMode', 'ExitPlanMode'] }, codex: { always: true, reason: 'Codex always has its plan tool (update_plan).' } },
  notebooks: { label: 'Notebook editing', allows: 'edits Jupyter notebook cells (paths checked like its other edits)', powerful: false,
    claude: { tools: ['NotebookEdit'] }, codex: { reason: 'Codex edits notebooks with its patch tool, like any file.' } },
  subagents: { label: 'Subagents', allows: 'starts helper agents that work with its permissions. Each of their tool calls is checked and approved the same way', powerful: false,
    claude: { tools: ['Agent', 'Task', 'TaskStop'] }, codex: { features: ['multi_agent'] } },
  skills: { label: 'Your skills', allows: 'reads, finds and follows your skills and the ones that come with the AI tool. Their instructions come along, but not their allowed-tools, hooks or inline shell. So any script they name runs only through tools it already has', powerful: false,
    claude: { tools: ['Skill'] }, codex: { features: ['skill_search'] } },
  commands: { label: 'Your slash commands', allows: 'runs your own slash commands, named /user-commands:<name>, when you type one or it picks one. Their instructions come along, but not their allowed-tools, hooks or inline shell', powerful: false,
    claude: { tools: ['Skill'] }, codex: { reason: 'Custom prompts only work in Codex in a terminal, not here.' } },
  plugins: { label: 'Your plugins', allows: 'loads your installed plugins. Their commands, agents, skills and hooks run as you, outside its sandbox. Their allowed-tools and inline shell don\'t apply, so their tool calls still ask as its approvals say', powerful: true,
    claude: { tools: ['Skill'] }, codex: { features: ['plugins'] } },
  browser: { label: 'Browser use', allows: 'drives a web browser outside its sandbox (Claude in Chrome, or Codex\'s JavaScript runtime). Every step asks you first and shows what it would run. A page it opens can act with your sign-ins', powerful: true,
    claude: { tools: [], chrome: true }, codex: { features: ['browser_use', 'plugins'], backend: { plugins: ['browser@openai-bundled', 'chrome@openai-bundled'], requires: 'browser@openai-bundled', mcp: [CODEX_JS_SERVER] } } },
  computer: { label: 'Computer use', allows: 'sees the screen and controls apps on this PC through Codex\'s JavaScript runtime, outside its sandbox. Every step asks you first and shows the code, which could do anything you can', powerful: true,
    claude: { reason: 'Computer use belongs to the Claude desktop app, not Claude Code. Name a computer-use MCP server of your own under MCP servers.' }, codex: { features: ['computer_use', 'plugins'], backend: { plugins: ['computer-use@openai-bundled'], requires: 'computer-use@openai-bundled', mcp: [CODEX_JS_SERVER] } } },
  images: { label: 'Image generation', allows: 'generates images with your plan', powerful: false,
    claude: { reason: 'Claude Code has no native image generation.' }, codex: { features: ['image_generation'] } },
  shell: { label: 'Shell commands', allows: 'runs shell commands as you without asking, under its own runtime\'s rules', powerful: true,
    claude: { reason: 'Claude\'s shell is its filesystem access and approvals (Standard Local, Trusted), not a tool group.' }, codex: { reason: 'Codex\'s shell is its sandbox, not a tool group.' } },
  web: { label: 'Web pages', allows: 'reads web pages and lets its browser open them, without asking', powerful: false,
    claude: { reason: 'Claude\'s web tools are its network setting.' }, codex: { reason: 'Codex has no URL tools of its own here; its network setting covers its commands.' } },
};

/** Nebula Standard Local (2026-11-08, the owner: "Nebula still has no tools… no check boxes in the team creation"): what each
 * group is on agy. A group with rules becomes per-session permission rules through --settings (allow when on, deny when
 * off; agy's Deny > Ask > Allow), so an unticked group stays denied even under Trusted. The slash flag keeps skill and
 * slash-command expansion on (off: --disable-slash-commands). agy's rule vocabulary (its permissions page and binary,
 * 2026-11-08): command, read_url, execute_url (the page a browser opens), mcp(server/tool), read_file, write_file; its
 * browser, web search, image, messaging and subagent tools have no rule: they ask, which headless refuses and Trusted
 * answers. */
export const NEBULA_GRANTS: Record<AgentToolGrant, { rules?: string[]; flag?: 'slash'; reason?: string }> = {
  shell: { rules: ['command(*)'] },
  web: { rules: ['read_url(*)', 'execute_url(*)'] },
  skills: { flag: 'slash' },
  commands: { flag: 'slash' },
  plugins: { reason: 'agy loads its plugins itself: their skills and commands come with Your skills, their MCP servers under MCP servers; nothing to switch here.' },
  planning: { reason: 'agy keeps its own task list; nothing to switch here.' },
  notebooks: { reason: 'agy\'s notebook tools have no permission rule: they ask, which Within scope refuses and Trusted answers.' },
  subagents: { reason: 'agy\'s subagent tools have no permission rule: they ask, which Within scope refuses and Trusted answers.' },
  browser: { reason: 'agy\'s browser tools have no permission rule of their own: they ask, which Within scope refuses and Trusted answers. Web pages covers the page a browser opens (execute_url).' },
  computer: { reason: 'agy has no computer-use tool.' },
  images: { reason: 'agy\'s image, messaging, scheduling and inbox tools have no permission rule: they ask, which Within scope refuses and Trusted answers.' },
};
/** The per-session rules a Nebula grant list means, and whether skills and slash commands expand. */
export function nebulaGrantRules(grants: AgentToolGrant[] | undefined): { allow: string[]; deny: string[]; slash: boolean } {
  const on = grants ?? [];
  const allow: string[] = [], deny: string[] = [];
  for (const g of AGENT_TOOL_GRANTS) { const rules = NEBULA_GRANTS[g].rules; if (rules) (on.includes(g) ? allow : deny).push(...rules); }
  return { allow, deny, slash: on.some(g => NEBULA_GRANTS[g].flag === 'slash') };
}

/** Whether a runtime can have a grant here (a grant it always has, like Codex planning, is not offered). */
export function grantAvailable(provider: Backend, grant: AgentToolGrant): { available: boolean; reason?: string } {
  if (provider === 'antigravity') { const n = NEBULA_GRANTS[grant]; return n.rules || n.flag ? { available: true } : { available: false, reason: n.reason }; }
  if (provider === 'local') return { available: false, reason: `${runtimeLabel('local')} has Lattice Aspect's own tools only; extra tools are not offered.` };
  if (isCrewRuntime(provider)) return { available: false, reason: `${runtimeLabel(provider)} has no extra tool groups in Lattice Aspect yet.` };
  const info = TOOL_GRANTS[grant], side = provider === 'claude' ? info.claude : info.codex;
  if ('always' in side && side.always) return { available: false, reason: side.reason };
  return side.reason && !('tools' in side && side.tools) && !('features' in side && side.features) ? { available: false, reason: side.reason } : { available: true };
}
export const grantValid = (value: unknown): value is AgentToolGrant => typeof value === 'string' && (AGENT_TOOL_GRANTS as string[]).includes(value);
/** Why a grant list cannot be stored for this runtime (undefined: it can). */
export function grantsProblem(provider: Backend, grants: unknown, access?: string): string | undefined {
  if (grants === undefined) return undefined;
  if (!Array.isArray(grants) || grants.length > MAX_GRANTS || grants.some(g => !grantValid(g))) return 'It uses a tool this version doesn\'t know.';
  if (new Set(grants).size !== grants.length) return 'Each tool group can be named once.';
  if (provider === 'antigravity' && access === 'restricted' && grants.length) return `Project Restricted denies ${runtimeLabel('antigravity')}'s shell, web and MCP tools and every other tool asks, which headless refuses; choose Standard Local to switch tools on.`;
  for (const g of grants as AgentToolGrant[]) { const a = grantAvailable(provider, g); if (!a.available) return `${TOOL_GRANTS[g].label}: ${a.reason}`; }
  if (access === 'restricted') { const out = (grants as AgentToolGrant[]).find(g => OUTSIDE_THE_CONTAINER.includes(g)); if (out) return `${TOOL_GRANTS[out].label} runs outside the container, so Project Restricted cannot have it. Choose Standard Local, or remove it.`; }
  return undefined;
}
/** The Claude tool names a grant list adds. */
export const claudeGrantTools = (grants: AgentToolGrant[] | undefined): string[] => (grants ?? []).flatMap(g => TOOL_GRANTS[g].claude.tools ?? []);
/**
 * Claude Code's task-list tools, which the planning grant asks for under every name a build may use (2026-12-01, second
 * real turn): TodoWrite, and the task tools TaskCreate, TaskUpdate, TaskList and TaskGet that take its place in newer builds
 * (the installed 2.1.332 offered neither TodoWrite nor them when asked for TodoWrite alone; the SDK's own tool schemas,
 * sdk-tools.d.ts, list both families). A build offers whichever it has; the app reads at the turn's start which it did.
 */
export const CLAUDE_TASK_LIST_TOOLS = ['TodoWrite', 'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet'];
/** Of those, the tools that write a list (TaskUpdate changes only a task TaskCreate made). */
const CLAUDE_LIST_WRITERS = ['TodoWrite', 'TaskCreate'];
/** Which of a grant list's Claude tools a session's runtime reported at its start, by grant (the grants with tools only). */
export function claudeGrantToolsOffered(grants: AgentToolGrant[] | undefined, reported: readonly string[]): Partial<Record<AgentToolGrant, { offered: string[]; notOffered: string[] }>> {
  const out: Partial<Record<AgentToolGrant, { offered: string[]; notOffered: string[] }>> = {};
  for (const g of grants ?? []) { const tools = TOOL_GRANTS[g]?.claude.tools ?? []; if (tools.length) out[g] = { offered: tools.filter(t => reported.includes(t)), notOffered: tools.filter(t => !reported.includes(t)) }; }
  return out;
}
/**
 * From a managed Claude session's effective policy (its runtime record, `grantTools`, written at a turn's start): true
 * when planning was granted and the Claude Code that turn ran on offered no tool that writes a task list. false when it
 * offered one, undefined when not recorded (a turn from before this was recorded, or no turn yet).
 */
export function claudeOffersNoTaskList(runtime: unknown): boolean | undefined {
  const planning = (runtime as { grantTools?: { planning?: { offered?: unknown } } } | undefined)?.grantTools?.planning;
  if (!planning || !Array.isArray(planning.offered)) return undefined;
  return !planning.offered.some(t => CLAUDE_LIST_WRITERS.includes(t as string));
}
/** The Codex features a grant list leaves on. */
export const codexGrantFeatures = (grants: AgentToolGrant[] | undefined): string[] => [...new Set((grants ?? []).flatMap(g => TOOL_GRANTS[g].codex.features ?? []))];
/** What a grant list connects in Codex: the plugins left on and the MCP servers they run through. */
export function codexGrantBackend(grants: AgentToolGrant[] | undefined): { plugins: string[]; mcp: string[]; requires: Array<{ grant: AgentToolGrant; plugin: string }> } {
  const on = (grants ?? []).filter(g => TOOL_GRANTS[g].codex.backend);
  return { plugins: [...new Set(on.flatMap(g => TOOL_GRANTS[g].codex.backend!.plugins))], mcp: [...new Set(on.flatMap(g => TOOL_GRANTS[g].codex.backend!.mcp))], requires: on.map(g => ({ grant: g, plugin: TOOL_GRANTS[g].codex.backend!.requires })) };
}
/** Claude Code's browser route, for an agent granted it. */
export const CLAUDE_CHROME_SERVER = 'claude-in-chrome';
export const claudeChrome = (grants: AgentToolGrant[] | undefined): boolean => !!grants?.some(g => TOOL_GRANTS[g].claude.chrome);
/** One grant's three separate facts, shown apart: the user's permission, whether the runtime can reach what provides it on
 * this PC, and whether a real turn has proven it (docs/tools/CAPABILITIES.md). */
export const CODEX_PROVEN_LIVE: AgentToolGrant[] = ['browser', 'computer', 'skills', 'subagents', 'plugins', 'images'];
export const CLAUDE_PROVEN_LIVE: AgentToolGrant[] = ['browser', 'subagents', 'skills', 'commands', 'plugins'];
export interface ToolBackendStatus { grant: AgentToolGrant; backend: 'found' | 'missing' | 'not-needed' | 'unknown'; detail: string; proven: boolean }
/** Claude customizations (skills, commands, plugins) come only with safe mode off for that turn. */
export const claudeCustomized = (grants: AgentToolGrant[] | undefined): boolean => !!grants?.some(g => g === 'skills' || g === 'commands' || g === 'plugins');
