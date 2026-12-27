import type { ManagedConfig } from './unified.js';
import type { McpServerInfo } from './access.js';

/**
 * Local · Strata and the owner's MCP servers (the owner, 2026-11-11, this and the same for Local · Hermes;
 * docs/DECISIONS.md). Strata is Agentic OS's own loop against a local model server, so Agentic OS itself is the MCP client:
 * it starts or connects each server the agent's permissions name at the turn's start, offers their tools to the model as
 * mcp__<server>__<tool>, and makes every call itself, which is where each level is held.
 *
 *  - Where the servers come from: the ones Connections lists, read from the owner's Claude, Codex and Gemini (agy)
 *    configurations. A name found in more than one is the first one's, in that order (Claude, then Codex, then Gemini),
 *    and the permissions form says which. Its definition is read at each turn and never kept.
 *  - Levels, per agent, as for every runtime handed named servers: Off (not started), Read (only the tools the owner marked
 *    as reading for that server are offered; any other tool it names is refused before the call), Read and act (all its
 *    tools), and "every server". A Review agent is offered only the reading tools, whatever the level, below Trusted; a
 *    Trusted agent is offered what its Edit role is, in any role (the owner, 2026-11-12; local-mcp.ts reads editingTools).
 *  - Modes: Trusted runs every call without asking; Standard Local asks the owner before each call of a tool that acts
 *    (the card shows the server, the tool and the exact arguments) while reading tools run without asking; Project
 *    Restricted gets no MCP servers (STRATA_MCP_RESTRICTED says why).
 *  - Size (2026-11-12): servers whose definitions do not fit Agentic OS's budget for them are offered through its catalog
 *    of MCP tools instead of in full (STRATA_MCP_BUDGET_WORDS); a call through it is the same call, with the same rules.
 * Read by the server's checks, the turn and the permissions form alike, so what is offered is what runs.
 */

/** Why a Project Restricted Strata agent has no MCP servers. */
export const STRATA_MCP_RESTRICTED = 'No MCP servers in Project Restricted: a stdio MCP server is a program Lattice Aspect starts as you, and it cannot confine a program on Windows, so it starts none where the agent is meant to be held to its project. Standard Local offers them.';
/** What a Review agent gets of its servers. */
export const STRATA_MCP_REVIEW = 'In the Review role, below Trusted, only the tools you marked as reading are offered, at either level: a reviewer changes nothing. Trusted offers every tool in any role.';
/** What no setting here can hold, said wherever its servers are offered. */
export const STRATA_MCP_UNCONFINED = 'Its MCP servers run as you, outside any sandbox: a stdio server is a program on this PC that can read, change and reach whatever your account can; an http server is reached over the network. What their tools do in those programs, in files or on the network is not limited by its other settings.';
/** The order the configurations are read in: a name in more than one is the first one's. */
export const STRATA_MCP_SOURCES = ['claude', 'codex', 'antigravity'] as const;
export type StrataMcpSource = (typeof STRATA_MCP_SOURCES)[number];
export const STRATA_MCP_SOURCE_LABEL: Record<StrataMcpSource, string> = { claude: 'Claude', codex: 'Codex', antigravity: 'Gemini' };

/** A server as a Strata agent's form lists it: the facts every runtime's list carries, which configuration it is read from
 * (connection: that configuration's server in Connections, mcp:<runtime>:<name>, whose tools marked as reading it uses),
 * and the configurations that also name it and are not used. */
export interface StrataMcpServerInfo extends McpServerInfo { from: StrataMcpSource; connection: string; alsoIn?: StrataMcpSource[] }

type StrataConfig = Partial<Pick<ManagedConfig, 'access' | 'localRuntime' | 'mcp' | 'mcpRead' | 'policy' | 'approvals'>>;
const strata = (c: StrataConfig) => c.localRuntime !== 'hermes';

/** Whether this Strata configuration may name MCP servers: Standard Local only. undefined: it may. */
export function strataMcpProblem(config: StrataConfig): string | undefined {
  if (!strata(config)) return undefined;
  if (!config.mcp?.length && !config.mcpRead?.length) return undefined;
  return (config.access ?? 'restricted') === 'standard' ? undefined : STRATA_MCP_RESTRICTED;
}
/** Whether a Strata configuration names MCP servers (access contract 9). */
export const strataUsesMcp = (provider: string | undefined, config: StrataConfig): boolean => provider === 'local' && strata(config) && !!(config.mcp?.length || config.mcpRead?.length);

/** The name a server's tool is offered under. Server names never contain "__" (shared/access.ts mcpNameValid). */
export const strataMcpTool = (server: string, tool: string): string => `mcp__${server}__${tool}`;
/** A tool name as a server may name it and Agentic OS offers it: letters, digits and _ . - (never a pattern). */
export const STRATA_MCP_TOOL_RE = /^[A-Za-z0-9_.-]{1,128}$/;

/** Whether a call asks the owner first: an acting tool in Standard Local unless Trusted. Reading tools never ask. */
export const strataMcpAsks = (config: StrataConfig, acting: boolean): boolean => acting && config.approvals !== 'trusted';

/** What the permissions form and the card say about how its calls run, for its approvals. */
export function strataMcpCallWords(config: StrataConfig): string {
  return config.approvals === 'trusted'
    ? 'Lattice Aspect makes every call itself, without asking (Trusted).'
    : 'Lattice Aspect makes every call itself: a reading tool runs without asking; a tool that acts waits for your approval in Requests, which shows the server, the tool and the exact arguments it will send (a call whose arguments the card cannot show whole and unchanged is not made, and the model is told why).';
}

/** Agentic OS's own limits for the servers of one turn: how long each may take to start, and one call (0: none). */
export const STRATA_MCP_START_SECONDS = 30;
export const STRATA_MCP_CALL_SECONDS = 120;
/** At most this many servers a turn, "every server" included (the first by name), started at most STRATA_MCP_STARTS_AT_ONCE
 * at a time (review of 2026-11-11, M5): Agentic OS's own limits, the same 12 a permissions form can name. */
export const STRATA_MCP_MAX_SERVERS = 12;
export const STRATA_MCP_STARTS_AT_ONCE = 4;
/** Why a server past that limit was not started this turn, told to the model, the conversation and the hand-over record. */
export const STRATA_MCP_OVER_LIMIT = `Not started this turn: Lattice Aspect starts at most ${STRATA_MCP_MAX_SERVERS} MCP servers a turn (its own limit), the first by name.`;

/**
 * Agentic OS's own budget for the definitions of a Strata turn's MCP tools (2026-11-12, after the owner's first turn with
 * every server: seven servers' 621 definitions took more than the model's whole window). His agents have all of their
 * tools, so no server is left out for its size: servers are offered in full, smallest first, while their definitions
 * together fit this budget, and every other one is offered through the catalog (three small tools that list a server's
 * tools, give one tool's description and schema, and call it). The budget is a fifth of what the model's window leaves
 * after the reply's reserve, the instructions and Agentic OS's own tools, at least 2,048 tokens (never more than half of
 * what is left) and at most 32,768. MCP definitions never refuse a turn (local-mcp.ts planStrataMcp). When the model's window
 * is not known the budget is the ceiling (tools on demand, 2026-11-13; every server was offered in full before).
 */
export const STRATA_MCP_BUDGET_SHARE = 0.2;
export const STRATA_MCP_BUDGET_FLOOR = 2048;
export const STRATA_MCP_BUDGET_CEILING = 32_768;
export const STRATA_MCP_BUDGET_WORDS = 'Lattice Aspect\'s own default: a fifth of what the window leaves after its reserve for the reply, the instructions and its own tools, at least 2,048 tokens and at most 32,768';
/** The budget when the model's window is not known (tools on demand, 2026-11-13): the ceiling, where every server used to be
 * offered in full (local-mcp.ts planStrataMcp). */
export const STRATA_MCP_BUDGET_UNKNOWN_WORDS = 'Lattice Aspect\'s own ceiling for them, since the model\'s window is not known';
/** The budget in tokens, for what the window leaves (left, in tokens). */
export function strataMcpBudget(left: number): number {
  if (!(left > 0)) return 0;
  return Math.min(STRATA_MCP_BUDGET_CEILING, Math.max(Math.round(left * STRATA_MCP_BUDGET_SHARE), Math.min(STRATA_MCP_BUDGET_FLOOR, Math.floor(left / 2))));
}
/** The servers offered in full: smallest first, while their definitions together (tokens) fit the budget. */
export function strataMcpFull(sizes: ReadonlyArray<{ server: string; tokens: number }>, budget: number): string[] {
  const out: string[] = [];
  let used = 0;
  for (const s of [...sizes].sort((a, b) => a.tokens - b.tokens || a.server.localeCompare(b.server))) {
    if (used + s.tokens > budget) break;
    used += s.tokens; out.push(s.server);
  }
  return out;
}
/**
 * A server's own notes about its tools: the instructions an MCP server may return when it is initialized (Blender's says
 * its code-execution tool is a last resort). Claude Code puts each connected server's in the prompt; Agentic OS hands them
 * to a Strata model too (2026-11-13), framed as that server's text, never as the user's or Agentic OS's: a server offered
 * in full has them in the instructions, counted with its definitions against the budget above; one in the catalog has
 * them with the first mcp_list_tools answer for it in the conversation, not again. At most this many characters of one
 * server's notes, as Claude Code caps them; past it they are cut, with a mark saying so.
 */
export const STRATA_MCP_NOTES_MAX = 4096;
/** The catalog's three tools. Their names never start "mcp__", so they never read as a server's tool. */
export const STRATA_MCP_LIST = 'mcp_list_tools';
export const STRATA_MCP_DESCRIBE = 'mcp_describe_tool';
export const STRATA_MCP_CALL = 'mcp_call_tool';
export const STRATA_MCP_CATALOG_TOOLS: readonly string[] = [STRATA_MCP_LIST, STRATA_MCP_DESCRIBE, STRATA_MCP_CALL];
/** How many tools one answer of mcp_list_tools names at most (the rest by offset), so a 200-tool server never floods it. */
export const STRATA_MCP_LIST_PAGE = 30;
