import { CREW_MCP_READ, crewApprovalsDetail, crewConfigProblem, crewDescribe, crewEffectiveApprovals, crewNetworkDetail, crewPermissionOptions, isCrewRuntime } from './crew-runtimes.js';
import type { Backend, ManagedConfig } from './unified.js';
import { TOOL_GRANTS, grantsProblem, type AgentToolGrant } from './tools.js';
import { runtimeLabel } from './identity.js';
import { HERMES_MCP_READ, HERMES_MCP_RESUME, HERMES_MCP_UNCONFIRMED, HERMES_NETWORK_DETAIL, HERMES_OWN_MCP, hermesApprovalsDetail, hermesConfigProblem, hermesDescribe, hermesPermissionOptions, localRuntimeOf, type LocalRuntime } from './local-runtimes.js';
import { COMMAND_ENVIRONMENT, COMMAND_OUTSIDE_JOB, COMMAND_PROCESS_LIMIT, COMMAND_UNCONFINED, STRATA_DOMAINS_NOTE, strataCommandProblem, strataNetwork, strataStandardOptions, strataToolWords } from './strata-tools.js';
import { STRATA_MCP_REVIEW, strataMcpCallWords, strataUsesMcp } from './strata-mcp.js';

/**
 * Filesystem access modes (2026-10-10, the owner’s "Trusted Integration, Filesystem Permissions & Workspace UI" brief).
 * A mode is what is enforced, never what is merely asked for: each one names its mechanism and what it does not cover.
 *
 * - Standard Local: the provider's own local environment, disclosed as it is (Codex: its Windows restricted-token sandbox
 *   confines writes, not reads or the network; Claude: its own tools on this PC, file edits checked to the folder, its
 *   shell without an operating-system sandbox).
 * - Project Restricted: reads and writes confined to the approved folder by a boundary the runtime cannot step around.
 *   Claude: Agentic OS checks every file-tool call (Claude has no shell here). Codex: its AppContainer backend (MXC) with a
 *   project-only permission profile, offered only after this PC passes a marker-file self-test.
 * - Nebula (Gemini through agy; 2026-11-08, the owner: "Gemini also cannot work in standard local mode and cannot access any
 *   skills, plugins etc."): Project Restricted is the deny rules in his agy settings file plus --sandbox, as since
 *   2026-10-25; Standard Local is his own agy as it is (no sandbox, its own skills, plugins, slash commands, MCP servers
 *   and hooks), with the four rules Agentic OS added lifted for that session only through agy's --settings, whose deny
 *   list replaces the file's (measured 2026-11-08 from agy's own startup log, no message sent), and approved locations
 *   added to its workspace with --add-dir (measured the same way).
 *
 * Measured on the owner’s PC (2026-10-10, disposable marker files): Codex unelevated read a marker outside its folder and in
 * the user profile; Codex elevated (`:root` read is mandatory there) read both too; Codex MXC with the project profile
 * was refused both reads and an outside write, its network was blocked, and it read and wrote inside its folder.
 *
 * Unified permissions (2026-10-11, the owner’s "Agent Operations, Permissions & Orchestrator Roles" brief): four separate
 * concepts, one model for every managed agent (standalone, teammate, new, reconfigured, created by an Orchestrator):
 *  - working role: review, edit, test or coordinate (`role`; `policy` stays the enforced write ability);
 *  - filesystem access: the mode above, plus approved additional locations where the runtime enforces them;
 *  - network: off, ask when needed, or on, wherever the runtime can enforce it independently of the filesystem mode;
 *  - approvals: what needs a human confirmation and what is authorized inside the enforced scope.
 * Measured on the owner’s PC (2026-10-11, scratch folders and example.com only): Codex MXC with the profile's network off
 * could not resolve or connect (curl and Node); with it on, curl, PowerShell and Node reached example.com while reads and
 * writes outside the folder were still refused. Codex unelevated with network "off" still let Node fetch and curl
 * --noproxy reach example.com (only proxy-honouring tools stop), and with network on Windows TLS (curl.exe, PowerShell)
 * failed under its restricted token while Node worked. So Standard Local Codex cannot be kept offline here.
 */
export type AccessMode = 'standard' | 'restricted';
export const ACCESS_LABEL: Record<AccessMode, string> = { standard: 'Standard Local', restricted: 'Project Restricted' };
/** Network access for an agent's tools and commands (2026-10-11), independent of the filesystem mode where the runtime
 * can enforce it: off, ask when needed (a scoped grant from the user), or on. */
export type NetworkMode = 'off' | 'ask' | 'on';
export const NETWORK_MODES: NetworkMode[] = ['off', 'ask', 'on'];
export const NETWORK_LABEL: Record<NetworkMode, string> = { off: 'Off', ask: 'Ask when needed', on: 'On' };
/** What needs a human confirmation: every edit and command ('ask'); nothing inside the enforced scope ('scoped'); nothing
 * at all, the agent acting as the owner ('trusted': Claude Standard Local's unconfined shell commands, Codex Standard
 * Local's own full access, and every other runtime's own form of it). Every runtime offers it in some configuration
 * (2026-11-10; the table is in docs/TRUST-MODEL.md, proven by server/__tests__/trusted-every-runtime.test.ts). */
export type Approvals = 'ask' | 'scoped' | 'trusted';
export const APPROVALS: Approvals[] = ['ask', 'scoped', 'trusted'];
export const APPROVALS_LABEL: Record<Approvals, string> = { ask: 'Ask every time', scoped: 'Within scope', trusted: 'Trusted' };
/** The working role: what the agent is for. Edit and test write in their folder; review and coordinate write nothing below
 * Trusted. An agent that runs Trusted (runsTrusted) has every tool of its runtime in any role (the owner, 2026-11-12). */
export type WorkRole = 'review' | 'edit' | 'test' | 'coordinate';
export const WORK_ROLES: WorkRole[] = ['review', 'edit', 'test', 'coordinate'];
export const ROLE_LABEL: Record<WorkRole, string> = { review: 'Review', edit: 'Edit', test: 'Test', coordinate: 'Coordinate' };
export const ROLE_POLICY: Record<WorkRole, ManagedConfig['policy']> = { review: 'review', edit: 'workspace', test: 'workspace', coordinate: 'review' };
export const ROLE_NOTE: Record<WorkRole, string> = {
  review: 'Reads and checks, and writes nothing. Set to Trusted in Standard Local, it gets every tool anyway.',
  edit: 'Edits files in its folder (and approved locations).',
  test: 'Runs and writes tests and their results in its folder. It\'s told not to change the code it tests, but nothing stops it.',
  coordinate: 'Plans and directs other agents, and writes no project files. Set to Trusted in Standard Local, it gets every tool anyway.',
};
/** The role's note for one agent: for an agent that runs Trusted in a role that does not write, what is true for it. */
export function roleNote(role: WorkRole, allTools: boolean): string {
  if (!allTools || ROLE_POLICY[role] === 'workspace') return ROLE_NOTE[role];
  return role === 'coordinate' ? 'Plans and directs other agents. It\'s Trusted in Standard Local, so it has every tool anyway. The role says what it\'s asked to do, not what it can use.' : 'Reads and checks. It\'s Trusted in Standard Local, so it has every tool anyway. The role says what it\'s asked to do, not what it can use.';
}
/** The role in a word or two for cards and lists, true for an agent that runs Trusted in a role that does not write. */
export const roleWords = (policy: ManagedConfig['policy'] | undefined, allTools: boolean): string => (policy === 'workspace' ? 'edits' : allTools ? 'reviews, every tool (Trusted)' : 'review only');
export const roleOf = (config: Pick<ManagedConfig, 'role' | 'policy'>): WorkRole => config.role ?? (config.policy === 'workspace' ? 'edit' : 'review');

/**
 * The versioned capability contract every stored access configuration is read under (2026-10-10, "Runtime Reliability,
 * Restricted Development & Safe Rollback"). A build runs a managed session only when it implements the contract the
 * session's access was chosen under; anything newer or unknown is refused, never mapped to a broader mode.
 *  0: no `access` field: every session Standard (builds before 2026-10-10 night).
 *  1: `access` standard | restricted; Project Restricted = the work folder only (plus platform files), network off.
 *  2: Project Restricted may add development tools: `node` (one approved Node.js folder, read only) and `git`
 *     (read-only Git inspection answered by Agentic OS on the host for the work folder only).
 *  3: unified permissions (2026-10-11): `network` (off | ask | on), `domains` (Claude's web tools), additional
 *     `locations`, `approvals` (ask | scoped | trusted), `role`, and Claude Standard Local. A configuration is stamped 3
 *     only when it uses one of these, so everything chosen as before stays runnable by the earlier builds.
 *  4: `mcp` (2026-10-13): MCP servers from the user's own Claude or Codex configuration, enabled for this agent by name.
 *     Stamped 4 only when it names one. Earlier builds would run the agent without them (narrower, never wider), but a
 *     session runs as chosen or not at all, so they refuse it.
 *  5: `grants` (2026-10-30, shared/tools.ts): extra native tool groups (subagents, skills, plugins, browser use, ...)
 *     switched on for this agent. Stamped 5 only when it names one, so every agent chosen as before stays runnable by
 *     earlier builds; those refuse an agent that has a grant rather than run it without.
 *  6: Trusted where earlier builds did not run it as chosen (2026-11-10, review of the Trusted work): Codex (its own full
 *     access with the owner's own setup, in any role), Local · Strata, and every runtime but Claude in a role that does
 *     not write. Stamped 6 only then (trustedContract), so every other agent keeps the contract it had; an earlier build
 *     refuses such an agent and says why, instead of running a Trusted Codex in its sandbox or a reviewer without Trusted.
 *  7: what each agent may use of its connections (upgrade plan 4b.5, 2026-11-11): `mcpRead`, MCP servers handed with only
 *     the tools the owner marked as reading, and `mcp: ["*"]`, every server the runtime's configuration lists. Stamped 7
 *     only then (connectionsContract), so every other agent keeps the contract it had; an earlier build refuses such an
 *     agent rather than leave a read-only server out of its turns, or guess what "*" names.
 *  8: Local · Strata in Standard Local (2026-11-11, shared/strata-tools.ts: its command tool, run as the owner). Stamped 8
 *     only then (strataStandardContract), so every other agent keeps the contract it had; an earlier build, which reads
 *     every Strata agent as Project Restricted with its network off, refuses such an agent after a rollback instead of
 *     describing it so.
 *  9: a Local · Strata agent that names MCP servers (2026-11-11, the owner: "Yes, start both"; shared/strata-mcp.ts): Agentic
 *     OS is its MCP client. Stamped 9 only then (strataUsesMcp), so every other agent keeps the contract it had; an earlier
 *     build refuses such an agent, saying why, instead of running it without its servers.
 * 10: Local · Hermes handed the owner's MCP servers named in `mcp` (or every server) through ACP (the owner, 2026-11-11). Stamped 10 only then (hermesMcpContract), so every other agent keeps the contract it had; a build
 *     before this refuses such an agent rather than run it without the servers its owner named, or record a hand-over
 *     it does not make.
 * 11: Trusted in Standard Local in a role that does not write (Review, Coordinate) has every tool of its runtime (the owner,
 *     2026-11-12: "Of course do it"): Claude its shell, Edit and Write, Strata its write and command tools, Gemini, Grok and
 *     Cursor their Edit role's mode, Hermes no Review refusals, and for every runtime its notes written directly as an
 *     editor's are. Stamped 11 only then (trustedToolsContract), so every other agent keeps the contract it had; an earlier
 *     build refuses such an agent rather than run it without the tools it was given. An agent stored before this build keeps
 *     its contract and gets the tools here; after a rollback an earlier build runs it as it ran there.
 * Builds before contract 2 do not check this field, so data written under contract 2 is also fenced by the outbox schema
 * (orchestration/store.ts, schema 7): those builds keep orchestration read-only instead of running any session.
 */
export const ACCESS_CONTRACT = 11;
/** Whether a configuration needs contract 11 (above): Trusted in Standard Local, in a role that does not write. */
export const trustedToolsContract = (provider: Backend | undefined, config: Partial<Pick<ManagedConfig, 'approvals' | 'policy' | 'access' | 'localRuntime'>>): boolean => !!provider && config.policy !== 'workspace' && runsTrusted(provider, config);
/** Whether a configuration is Local · Strata in Standard Local, which needs contract 8 (above). */
export const strataStandardContract = (provider: Backend | undefined, config: Partial<Pick<ManagedConfig, 'access' | 'localRuntime'>>): boolean => provider === 'local' && config.localRuntime !== 'hermes' && config.access === 'standard';
/** Whether a configuration's MCP choices need contract 7 (above). */
export const connectionsContract = (config: Partial<Pick<ManagedConfig, 'mcp' | 'mcpRead'>>): boolean => !!config.mcpRead?.length || mcpEvery(config);
/** Whether a configuration needs contract 10 (above): a Local · Hermes agent that names MCP servers. Keyed on the
 * sub-runtime, never the access mode, so a Strata agent is never swept in. */
export const hermesMcpContract = (provider: Backend | undefined, config: Partial<Pick<ManagedConfig, 'mcp' | 'localRuntime'>>): boolean => (provider === undefined || provider === 'local') && config.localRuntime === 'hermes' && !!config.mcp?.length;
/** Whether a configuration's Trusted needs contract 6 (above): what builds before 2026-11-10 would run differently. */
export const trustedContract = (provider: Backend | undefined, config: Partial<Pick<ManagedConfig, 'approvals' | 'policy' | 'localRuntime'>>): boolean =>
  config.approvals === 'trusted' && !!provider && provider !== 'claude' && (provider === 'codex' || (provider === 'local' && config.localRuntime !== 'hermes') || config.policy !== 'workspace');
export type DevTool = 'node' | 'git';
export const DEV_TOOLS: DevTool[] = ['node', 'git'];
export const DEV_TOOL_LABEL: Record<DevTool, string> = { node: 'Node.js and npm (read only)', git: 'Read Git history (done by the app, read only)' };
export const accessContractOf = (config: Pick<ManagedConfig, 'access' | 'accessContract'>): number => config.accessContract ?? (config.access ? 1 : 0);
export const MAX_LOCATIONS = 6, MAX_DOMAINS = 20, MAX_MCP = 12;
/** An MCP server name an agent can be given (contract 4): letters, digits, '-' and single '_' separators, so a Claude tool
 * name mcp__<server>__<tool> always splits one way. Agentic OS's own servers are never the user's to grant. */
const MCP_NAME_RE = /^[A-Za-z0-9-]+(?:_[A-Za-z0-9-]+)*$/;
export const RESERVED_MCP = ['agentic_os', 'agentic_context', 'agentic_os_tools'];
export const mcpNameValid = (name: unknown): name is string => typeof name === 'string' && name.length <= 64 && MCP_NAME_RE.test(name) && !RESERVED_MCP.includes(name.toLowerCase());
/**
 * "Every server" (upgrade plan 4b.5, 2026-11-11, access contract 7): mcp: ["*"], alone, hands an agent every MCP server its
 * runtime's configuration lists, reading and acting, also one added there later. It is what the owner's starting point
 * "every connection" puts in a new agent's form (Settings, "Your agents"). A name in mcpRead is never "*".
 */
export const MCP_EVERY = '*';
export const mcpEvery = (config: Partial<Pick<ManagedConfig, 'mcp'>>): boolean => !!config.mcp?.includes(MCP_EVERY);
/** The MCP servers an agent names, each with what it may do through it: read and act (mcp) or only read (mcpRead). */
export const mcpLevels = (config: Partial<Pick<ManagedConfig, 'mcp' | 'mcpRead'>>): Array<{ name: string; level: 'read' | 'act' }> =>
  [...(config.mcp ?? []).map((name) => ({ name, level: 'act' as const })), ...(config.mcpRead ?? []).map((name) => ({ name, level: 'read' as const }))];
/** Whether this runtime, in this mode, is handed MCP servers the owner names (Claude, Codex, Gemini in Standard Local,
 * Local · Hermes since 2026-11-11, through ACP, Local · Strata in Standard Local since 2026-11-11, Agentic OS being its
 * MCP client, and since 2026-11-20 Grok, through its ACP session as the tool bridge is, and Cursor, in the plugin folder of
 * the conversation's). The two that are not are Project Restricted's own denials, the owner's choice of mode: Gemini's
 * denies every server but Agentic OS's tool bridge by its rules, and Strata's starts no server program
 * (shared/strata-mcp.ts). Local is keyed on its sub-runtime (localRuntime): Hermes by that alone, Strata only in Standard
 * Local. */
export const takesNamedMcp = (provider: Backend, access: AccessMode, localRuntime?: LocalRuntime): boolean => provider === 'claude' || provider === 'codex' || provider === 'grok' || provider === 'opencode' || (provider === 'antigravity' && access === 'standard')
  || (provider === 'local' && (localRuntime === 'hermes' || (access === 'standard' && localRuntime === 'strata')));
/**
 * Why this agent cannot hold an MCP server to reading (undefined: it can), on top of the runtime's own refusal of named
 * servers. A Trusted Codex runs the owner's own Codex setup, every server of his as his configuration has it, so nothing
 * of the app's can hold one of them to some of its tools; a Trusted Gemini has every ask answered (--dangerously-skip-
 * permissions), so a tool of the server is stopped only by a deny rule naming it, and Agentic OS knows only the tools the
 * owner marked as reading, never the server's others, so it cannot deny them. The limit is the app's, not agy's: agy's
 * rules name single tools (review of 4b.5).
 */
export function mcpReadProblem(provider: Backend, config: Partial<Pick<ManagedConfig, 'access' | 'approvals' | 'localRuntime'>>): string | undefined {
  const access = effectiveAccess(provider, { access: config.access, localRuntime: config.localRuntime }), approvals = effectiveApprovals(provider, config);
  if (provider === 'codex' && access === 'standard' && approvals === 'trusted') return 'A Trusted Codex runs your own Codex setup with all your MCP servers as you configured them, so the app can\'t limit one to reading. Choose Read and act or Off, or another approval level.';
  if (provider === 'antigravity' && approvals === 'trusted') return `Trusted says yes to everything ${runtimeLabel('antigravity')} asks. The app only knows the tools you marked as reading, not the server's other tools, so it can't block them and can't limit this server to reading. Choose Read and act or Off, or another approval level.`;
  if (provider === 'opencode') return 'OpenCode can use an MCP server you name, but it doesn\'t tell the app which of the server\'s tools it calls, so the app can\'t limit it to reading. Choose Read and act or Off.';
  // Local · Hermes (2026-11-11): Agentic OS sees one of its tool calls only when Hermes chooses to ask, at any approval level
  if (provider === 'local' && localRuntimeOf(config) === 'hermes') return HERMES_MCP_READ;
  // Grok and Cursor (2026-11-20, handed the servers named for them): neither has its calls decided one by one by Agentic OS
  if (isCrewRuntime(provider)) return CREW_MCP_READ[provider];
  return undefined;
}
/**
 * An MCP server found in the user's own configuration (2026-10-13), as the editor shows it. Only the name and facts that
 * carry no secret are read for it: the transport, a URL without credentials or query, or the command's file name. Its
 * arguments, environment and headers are never read for discovery, stored or shown.
 */
export interface McpServerInfo {
  name: string;
  /** Where it was found, e.g. "Claude (~/.claude.json)". */
  source: string;
  transport: 'stdio' | 'http' | 'sse' | 'unknown';
  /** The URL without credentials or query (http, sse) or the command's file name (stdio). */
  endpoint?: string;
  /** Runs on this PC or connects to a loopback address (a remote server needs the network on). */
  local: boolean;
  available: boolean; reason?: string;
  /** Local · Hermes (2026-11-11): the configuration whose definition is handed, where several list the name (Claude's, then
   * Codex's, then Gemini's: mcp-servers.ts ownerMcpServers). */
  from?: 'claude' | 'codex' | 'antigravity';
}
const DOMAIN_RE = /^(\*\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
/** A destination as stored: lower case host name, optionally "*." for its subdomains (no scheme, port or path). */
export const normalDomain = (value: string): string | undefined => { const d = value.trim().toLowerCase().replace(/\.$/, ''); return DOMAIN_RE.test(d) ? d : undefined; };
/** Whether a host name is covered by a domain list ("example.com" covers itself and www.example.com; "*.x.org" its subdomains). */
export function domainAllowed(host: string, domains: string[] | undefined): boolean {
  if (!domains?.length) return true;
  const h = host.trim().toLowerCase().replace(/\.$/, '');
  return domains.some((d) => (d.startsWith('*.') ? h.endsWith(d.slice(1)) && h.length > d.length - 1 : h === d || h === `www.${d}`));
}

/** The lowest access contract that honours a configuration chosen in this build (undefined: none, as before 2026-10-10). */
export function accessContractFor(provider: Backend | undefined, config: Partial<ManagedConfig>): number | undefined {
  return trustedToolsContract(provider, config) ? 11 : hermesMcpContract(provider, config) ? 10 : strataUsesMcp(provider, config) ? 9 : strataStandardContract(provider, config) ? 8 : connectionsContract(config) ? 7 : trustedContract(provider, config) ? 6 : config.grants?.length ? 5 : config.mcp?.length ? 4 : needsContract3(provider, config) ? 3 : config.access ? 2 : undefined;
}
/** Whether a configuration uses anything that needs contract 3 (so it is stamped 3, and earlier builds refuse it). */
export function needsContract3(provider: Backend | undefined, config: Partial<ManagedConfig>): boolean {
  return (config.network !== undefined && config.network !== 'off') || !!config.domains?.length || !!config.locations?.length || config.approvals !== undefined
    || config.role === 'test' || config.role === 'coordinate' || ((provider === 'claude' || provider === 'antigravity') && config.access === 'standard');
}

/** Why this build cannot run a stored configuration as chosen (undefined: it can). Never widened to make it runnable. */
export function accessCompatibility(config: Pick<ManagedConfig, 'access' | 'accessContract' | 'tools'> & Partial<Pick<ManagedConfig, 'network' | 'domains' | 'locations' | 'approvals' | 'role' | 'mcp' | 'mcpRead' | 'grants' | 'localRuntime'>>): string | undefined {
  const contract = accessContractOf(config);
  if (!Number.isInteger(contract) || contract < 0) return 'Its saved permissions can\'t be read.';
  if (contract > ACCESS_CONTRACT) return `Its permissions were set in a newer version of Lattice Aspect, so this version can't run it as chosen (permission rules ${contract}, this version knows up to ${ACCESS_CONTRACT}).`;
  if (config.access !== undefined && config.access !== 'standard' && config.access !== 'restricted') return `This version doesn't know its saved file access "${String(config.access)}".`;
  if (config.tools !== undefined && (!Array.isArray(config.tools) || config.tools.some(t => !DEV_TOOLS.includes(t)))) return 'It uses a development tool this version doesn\'t know.';
  if (config.tools?.length && config.access !== 'restricted') return 'Development tools apply only to Project Restricted.';
  if (config.tools?.length && contract < 2) return 'Development tools require access contract 2.';
  if (config.network !== undefined && !NETWORK_MODES.includes(config.network)) return `This version doesn't know its saved network setting "${String(config.network)}".`;
  if (config.approvals !== undefined && !APPROVALS.includes(config.approvals)) return `This version doesn't know its saved approval setting "${String(config.approvals)}".`;
  if (config.role !== undefined && !WORK_ROLES.includes(config.role)) return `This version doesn't know its saved role "${String(config.role)}".`;
  if (config.domains !== undefined && (!Array.isArray(config.domains) || config.domains.some(d => typeof d !== 'string' || normalDomain(d) !== d))) return 'It names a website this version can\'t read.';
  if (config.locations !== undefined && (!Array.isArray(config.locations) || config.locations.some(l => !l || typeof l.path !== 'string' || typeof l.write !== 'boolean'))) return 'It names an extra folder this version can\'t read.';
  if ((config.network && config.network !== 'off' || config.domains?.length || config.locations?.length || config.approvals) && contract < 3) return 'Its permissions require access contract 3.';
  if (config.mcp !== undefined && (!Array.isArray(config.mcp) || config.mcp.length > MAX_MCP || config.mcp.some(n => !mcpNameValid(n) && n !== MCP_EVERY))) return 'It names an MCP server this version can\'t read.';
  if (config.mcp?.length && contract < 4) return 'Its MCP servers require access contract 4.';
  if (config.mcpRead !== undefined && (!Array.isArray(config.mcpRead) || config.mcpRead.length > MAX_MCP || config.mcpRead.some(n => !mcpNameValid(n)))) return 'It names a read-only MCP server this version can\'t read.';
  if (connectionsContract(config) && contract < 7) return 'Its MCP servers held to reading, or "every server", require access contract 7.';
  if (hermesMcpContract(undefined, config) && contract < 10) return 'Its MCP servers for Local · Hermes require access contract 10.';
  if (config.grants !== undefined && (!Array.isArray(config.grants) || config.grants.some(g => !Object.hasOwn(TOOL_GRANTS, g)))) return 'It uses a tool this version doesn\'t know.';
  if (config.grants?.length && contract < 5) return 'Its extra tools require access contract 5.';
  return undefined;
}

/** Claude runs in Project Restricted unless Standard Local was chosen (contract 3); Codex defaults to Standard Local. */
export const defaultAccess = (provider: Backend): AccessMode => (provider === 'codex' || provider === 'opencode' || isCrewRuntime(provider) ? 'standard' : 'restricted');
/** Nebula (antigravity) runs in Project Restricted unless Standard Local was chosen (2026-11-08; Project Restricted only
 * from 2026-10-25 until then); Local follows its sub-runtime (WP11b, 2026-11-04, shared/local-runtimes.ts): Hermes is
 * Standard Local only, and Strata Project Restricted unless Standard Local was chosen (2026-11-11, its command tool,
 * shared/strata-tools.ts; every Strata agent made before is Project Restricted). */
export const effectiveAccess = (provider: Backend, config: Pick<ManagedConfig, 'access'> & Partial<Pick<ManagedConfig, 'localRuntime'>>): AccessMode => (provider === 'local' ? (localRuntimeOf(config) === 'hermes' || config.access === 'standard' ? 'standard' : 'restricted') : isCrewRuntime(provider) || provider === 'opencode' ? 'standard' : provider === 'claude' || provider === 'antigravity' ? (config.access === 'standard' ? 'standard' : 'restricted') : config.access ?? 'standard');
export const effectiveNetwork = (config: Partial<Pick<ManagedConfig, 'network'>>): NetworkMode => config.network ?? 'off';
/** Whether a Codex turn runs Trusted, Codex's own full access: approvals Trusted in Standard Local, in any role (codex.ts runs
 * it; the team's confirmed line reads the same rule, second review of 2026-11-11). The one rule for every runtime is runsTrusted. */
export const codexRunsTrusted = (config: Partial<Pick<ManagedConfig, 'access' | 'approvals'>>): boolean => runsTrusted('codex', config);
/** Before 2026-10-11 Claude asked for every edit and Codex ran its sandboxed commands: absent keeps exactly that. */
export const effectiveApprovals = (provider: Backend, config: Partial<Pick<ManagedConfig, 'approvals'>>): Approvals => isCrewRuntime(provider) ? crewEffectiveApprovals(provider, config) : config.approvals ?? (provider === 'claude' || provider === 'local' || provider === 'opencode' ? 'ask' : 'scoped');
/**
 * Whether an agent runs Trusted (the owner, 2026-11-12, after finding his Trusted Claude reviewer had no shell: "I have said
 * repeatedly that I want them to have access to ALL OF THERE TOOLS. What is so hard to understand about that?"): its
 * approvals are Trusted in Standard Local, the access mode where every runtime's Trusted applies (Project Restricted stays
 * what it is: a Strata agent Trusted there keeps that mode's tools). Such an agent has every tool its runtime has, in every
 * role: the role (Review, Coordinate, Test, Edit) says what it is asked to do and takes no tool away. Every adapter, the
 * service's checks, the trust model and the form read this one rule, so it cannot drift per runtime
 * (server/__tests__/trusted-all-tools.test.ts walks every runtime and role).
 */
export const runsTrusted = (provider: Backend, config: Partial<Pick<ManagedConfig, 'access' | 'approvals' | 'localRuntime'>>): boolean =>
  provider !== 'cursor' && effectiveApprovals(provider, config) === 'trusted' && effectiveAccess(provider, { access: config.access, localRuntime: config.localRuntime }) === 'standard';
/** Whether an agent has what its runtime's role that writes (Edit, Test) has: its role writes, or it runs Trusted. Levels
 * below Trusted keep their role's limits exactly as before. */
export const editingTools = (provider: Backend, config: Partial<Pick<ManagedConfig, 'policy' | 'access' | 'approvals' | 'localRuntime'>>): boolean => config.policy === 'workspace' || runsTrusted(provider, config);

/**
 * The owner's own starting point for a new agent's permissions (Settings, "Your agents"; the owner, 2026-11-10). Absent:
 * each runtime's own start, which is what every installation begins with. It only changes what a new agent's form
 * proposes: every choice stays visible there, the server validates what is chosen exactly as before, and an existing
 * agent is never changed by it. Agents made without a form (an Orchestrator's, the MCP gateway's create_team) keep
 * their own rules. approvals (the owner, 2026-11-10): absent, each runtime's own asking mode, as every installation starts; 'trusted', a
 * new agent's form starts on Trusted where its runtime offers it. Only the owner turns it on, in Settings; whatever it is,
 * the protected folders stay closed to the edits the app checks. A Trusted agent the owner lets change his notes writes
 * them directly (the owner, 2026-11-10; TrustService.writesVaultDirectly), each change listed in Memory > Review with an Undo.
 */
export interface AgentDefaults {
  access?: 'standard'; network?: 'on'; approvals?: 'trusted';
  /** connections (upgrade plan 4b.5, 2026-11-11): absent, a new agent's form starts with every connection off, until you
   * choose; 'all', with every connection read and act where its runtime is handed them: every MCP server of its runtime's
   * configuration ("every server", also ones added later) and your skills (startingConnections). */
  connections?: 'all';
}
/** The stored starting point as this build trusts it: only the four keys, only their one value each. */
export function agentDefaultsOf(value: unknown): AgentDefaults | undefined {
  const v = value as { access?: unknown; network?: unknown; approvals?: unknown; connections?: unknown } | null;
  if (!v || typeof v !== 'object') return undefined;
  const out: AgentDefaults = { ...(v.access === 'standard' ? { access: 'standard' as const } : {}), ...(v.network === 'on' ? { network: 'on' as const } : {}), ...(v.approvals === 'trusted' ? { approvals: 'trusted' as const } : {}), ...(v.connections === 'all' ? { connections: 'all' as const } : {}) };
  return out.access || out.network || out.approvals || out.connections ? out : undefined;
}
/**
 * What a new agent's form starts with for its connections (4b.5): with the owner's starting point "every connection",
 * every MCP server of its runtime's configuration (mcp ["*"]) where the runtime is handed named servers in that mode, and
 * the skills tool group where the runtime offers it; otherwise none of either, each off until chosen. Only the form uses
 * it: the server checks what is chosen exactly as for anything else, and an existing agent is never changed by it.
 */
export function startingConnections(provider: Backend, access: AccessMode, defaults: AgentDefaults | undefined, localRuntime?: LocalRuntime): { mcp: string[]; grants: AgentToolGrant[] } {
  if (defaults?.connections !== 'all') return { mcp: [], grants: [] };
  return { mcp: takesNamedMcp(provider, access, localRuntime) ? [MCP_EVERY] : [], grants: !grantsProblem(provider, ['skills'], access) ? ['skills'] : [] };
}
/**
 * A new agent's filesystem mode, network and approvals with the owner's starting point applied, where this runtime can
 * run it: Standard Local only for a runtime that offers both modes and starts in the other (Claude and Gemini; Codex and
 * the crew runtimes start there already, and Local follows its sub-runtime); the network on only where the runtime offers
 * On in the mode it ends in; Trusted wherever the runtime offers Trusted in that mode, in any role (2026-11-10, the owner: "Why
 * do we keep limiting Codex?!": every runtime takes it in every role, as Claude always did).
 * Elsewhere each is left as the runtime starts. `stated`: what the form already chose for a reason (a Hermes model),
 * which is kept. Codex Standard Local and Local · Strata offer Trusted since 2026-11-10 (the owner: "Why don't they have a
 * Trusted level?!"), so a new Codex agent in Standard Local and a new Strata agent start on it too.
 */
export function startingPermissions(provider: Backend, start: { access: AccessMode; network: NetworkMode; approvals?: Approvals; policy?: ManagedConfig['policy'] }, defaults: AgentDefaults | undefined, stated: Partial<Pick<ManagedConfig, 'access' | 'network' | 'approvals' | 'localRuntime'>> = {}): { access: AccessMode; network: NetworkMode; approvals: Approvals } {
  const approvals0 = start.approvals ?? effectiveApprovals(provider, {});
  if (!defaults) return { access: provider === 'opencode' ? 'standard' : start.access, network: provider === 'opencode' ? 'on' : start.network, approvals: approvals0 };
  // Local · Strata since 2026-11-11 (its command tool): the starting point is the owner's choice of Standard Local, so a new
  // Strata agent of his starts there; with no starting point (a new user) it starts in Project Restricted, no command tool
  const access: AccessMode = defaults.access === 'standard' && stated.access === undefined && (provider === 'claude' || provider === 'antigravity' || provider === 'local') ? 'standard' : start.access;
  const options = permissionOptions(provider, access, undefined, provider === 'local' ? localRuntimeOf(stated) : undefined);
  const on = defaults.network === 'on' && stated.network === undefined && options.network.some((c) => c.value === 'on' && c.available);
  // in any role since 2026-11-10 (the owner: "Why do we keep limiting Codex?!"): every runtime takes Trusted where it offers it
  const trusted = defaults.approvals === 'trusted' && stated.approvals === undefined && options.approvals.some((c) => c.value === 'trusted' && c.available);
  return { access: provider === 'opencode' ? 'standard' : access, network: provider === 'opencode' || on ? 'on' : start.network, approvals: trusted ? 'trusted' : approvals0 };
}

const NETWORK_RANK: Record<NetworkMode, number> = { off: 0, ask: 1, on: 2 };
const APPROVAL_RANK: Record<Approvals, number> = { ask: 0, scoped: 1, trusted: 2 };
type Widenable = Pick<ManagedConfig, 'access' | 'policy' | 'tools'> & Partial<Pick<ManagedConfig, 'network' | 'domains' | 'locations' | 'approvals' | 'mcp' | 'mcpRead' | 'grants' | 'localRuntime'>>;
/** Whether moving from one configuration to another lets the runtime reach more (reads beyond the folder, writes, the
 * network, more locations or destinations, fewer confirmations). Each needs its own confirmation. */
export function widens(provider: Backend, from: Widenable, to: Widenable): string[] {
  const out: string[] = [];
  // what its role that writes has (Edit, Test), which Trusted in Standard Local has in any role too (2026-11-12, editingTools):
  // a Trusted reviewer moved to Edit gains nothing, and a reviewer made Trusted gains what its editing role has
  const editFrom = editingTools(provider, from), editTo = editingTools(provider, to);
  if (effectiveAccess(provider, from) === 'restricted' && effectiveAccess(provider, to) === 'standard') out.push(provider === 'claude' ? 'reads outside its folder and runs commands with no Windows sandbox around them' : provider === 'antigravity' ? 'runs its own shell, web, browser and MCP tools with no Windows sandbox around them' : provider === 'local' && localRuntimeOf(to) === 'strata' ? (editTo ? 'runs commands as you with no sandbox (the app\'s command tool): they can read, change and reach anything your account can' : 'leaves Project Restricted, but gets no command tool (its role doesn\'t write and it isn\'t Trusted)') : 'reads outside its folder');
  // Strata given its editing tools in Standard Local gains the command tool (2026-11-11; Trusted in any role since 2026-11-12)
  else if (provider === 'local' && localRuntimeOf(to) === 'strata' && effectiveAccess(provider, to) === 'standard' && !editFrom && editTo) out.push('runs commands as you with no sandbox (the app\'s command tool): they can read, change and reach anything your account can');
  if (!editFrom && editTo) out.push('writes in its folder');
  if (effectiveAccess(provider, to) === 'restricted') {
    if (to.tools?.includes('node') && !from.tools?.includes('node')) out.push('reads the Node.js toolchain folder');
    if (to.tools?.includes('git') && !from.tools?.includes('git')) out.push('reads its repository history through Git');
  }
  const nf = effectiveNetwork(from), nt = effectiveNetwork(to);
  if (NETWORK_RANK[nt] > NETWORK_RANK[nf]) out.push(nt === 'on' ? 'uses the network' : 'can ask you for network access');
  else if (nt !== 'off' && (from.domains?.length ?? 0) > 0 && (!to.domains?.length || to.domains.some(d => !from.domains!.includes(d)))) out.push(to.domains?.length ? 'reaches more websites' : 'reaches any website');
  for (const l of to.locations ?? []) {
    const was = from.locations?.find(x => x.path.toLowerCase() === l.path.toLowerCase());
    if (!was) out.push(`${l.write ? 'writes' : 'reads'} ${l.path}`);
    else if (l.write && !was.write) out.push(`writes ${l.path}`);
  }
  if (APPROVAL_RANK[effectiveApprovals(provider, to)] > APPROVAL_RANK[effectiveApprovals(provider, from)]) out.push(effectiveApprovals(provider, to) !== 'trusted' ? 'works inside its limits without asking you each time' : trustedWidening(provider, to));
  // MCP servers (contract 4; levels since 4b.5): every server, a server it may now act through, and one it may now read
  // through, each said; a server held to reading where it acted, or taken away, narrows and is not asked about
  if (mcpEvery(to) && !mcpEvery(from)) out.push(provider === 'local' && localRuntimeOf(to) === 'hermes' ? 'uses every MCP server set up in your Claude, Codex and Gemini, to read and act, including servers you add later (they run as you)' : 'uses every MCP server set up in its AI tool, to read and act, including servers you add later (they run as you, outside its sandbox)');
  const had = new Map(mcpLevels(from).map(x => [x.name, x.level]));
  const added = mcpEvery(from) ? [] : (to.mcp ?? []).filter(n => n !== MCP_EVERY && had.get(n) !== 'act');
  if (added.length) out.push(`uses the MCP server${added.length > 1 ? 's' : ''} ${added.join(', ')} (${added.length > 1 ? 'they run' : 'it runs'} as you, outside its sandbox)`);
  const reads = mcpEvery(from) ? [] : (to.mcpRead ?? []).filter(n => !had.has(n));
  if (reads.length) out.push(`reads through the MCP server${reads.length > 1 ? 's' : ''} ${reads.join(', ')}, only with the tools you marked as reading (${reads.length > 1 ? 'they run' : 'it runs'} as you, outside its sandbox)`);
  // Tool grants (contract 5): each one added is said plainly, in the words the editor shows.
  for (const g of (to.grants ?? []).filter(g => !(from.grants ?? []).includes(g))) out.push(`${TOOL_GRANTS[g].allows} (${TOOL_GRANTS[g].label})`);
  return out;
}
/** What moving to Trusted lets the agent do, in the confirmation's words (2026-11-10): Codex leaves its sandbox for its
 * own full access; Local · Strata in Project Restricted asks nothing less than Within scope (it has no shell there), so what
 * it gains is the vault. In a role that does not write, Trusted in Standard Local also gives what its editing role has
 * (the owner, 2026-11-12: every tool in every role), which is said too. */
function trustedWidening(provider: Backend, to: Widenable): string {
  const gains = to.policy !== 'workspace' && runsTrusted(provider, to) ? ', and has every tool though its role doesn\'t write' : '';
  if (provider === 'codex') return `runs its edits and commands without asking you and without its sandbox (Codex's full access: they do anything you could on this PC)${gains}`;
  if (provider === 'local' && localRuntimeOf(to) === 'strata') return effectiveAccess(provider, { access: to.access, localRuntime: to.localRuntime }) === 'standard' && editingTools(provider, to)
    ? `runs its commands without asking you (they do anything you could on this PC), and counts as Trusted, so it changes your notes directly while you let your agents change them${gains ? ': its write tools, its command tool and every tool of its MCP servers, though its role doesn\'t write' : ''}`
    : to.policy === 'workspace' ? 'counts as Trusted, so it changes your notes directly while you let your agents change them' : 'counts as Trusted, which changes nothing while it reviews in Project Restricted (it has no write tool there. Standard Local gives a Trusted agent every tool in any role)';
  if (provider === 'claude') return gains ? 'runs its edits and commands without asking you, and has PowerShell, Bash, Edit and Write though its role doesn\'t write' : 'runs its commands without asking you';
  return `runs its commands without asking you${gains}`;
}

/** The differences between two configurations of one agent, in the editor's own words, for the team activity (2026-11-07,
 * the owner: "I also need to be able to edit the permissions of created teams after their creation"). Empty when nothing a
 * person chooses changed. The model and reasoning are separate (describeModelChange): a permissions line names only
 * permissions. */
export function describeConfigChange(provider: Backend, from: ManagedConfig, to: ManagedConfig): string[] {
  const out: string[] = [];
  const rf = roleOf(from), rt = roleOf(to);
  if (rf !== rt) out.push(`working role ${ROLE_LABEL[rf]} → ${ROLE_LABEL[rt]}`);
  const af = effectiveAccess(provider, from), at = effectiveAccess(provider, to);
  if (af !== at) out.push(`filesystem ${ACCESS_LABEL[af]} → ${ACCESS_LABEL[at]}`);
  const tf = DEV_TOOLS.filter(t => from.tools?.includes(t)), tt = DEV_TOOLS.filter(t => to.tools?.includes(t));
  if (at === 'restricted' && tf.join() !== tt.join()) out.push(`development tools ${tt.length ? tt.map(t => t === 'node' ? 'Node.js' : 'Git').join(' and ') : 'none'}`);
  const nf = effectiveNetwork(from), nt = effectiveNetwork(to);
  if (nf !== nt) out.push(`network ${NETWORK_LABEL[nf]} → ${NETWORK_LABEL[nt]}`);
  const df = [...(from.domains ?? [])].sort(), dt = [...(to.domains ?? [])].sort();
  if (nt !== 'off' && df.join() !== dt.join()) out.push(dt.length ? `destinations ${dt.join(', ')}` : 'any destination');
  const lf = from.locations ?? [], lt = to.locations ?? [];
  const same = (a: { path: string; write: boolean }, b: { path: string; write: boolean }) => a.path.toLowerCase() === b.path.toLowerCase() && a.write === b.write;
  const added = lt.filter(l => !lf.some(x => same(x, l))), removed = lf.filter(l => !lt.some(x => same(x, l)));
  if (added.length || removed.length) out.push(`locations ${[...added.map(l => `+${l.path} (${l.write ? 'read and write' : 'read only'})`), ...removed.map(l => `−${l.path}`)].join(', ')}`);
  const pf = effectiveApprovals(provider, from), pt = effectiveApprovals(provider, to);
  if (pf !== pt) out.push(`approvals ${APPROVALS_LABEL[pf]} → ${APPROVALS_LABEL[pt]}`);
  // each MCP server with the level it now has (4b.5): "+name" read and act as before, "+name (read only)", "−name" off
  const mf = new Map(mcpLevels(from).map(x => [x.name, x.level])), mt = new Map(mcpLevels(to).map(x => [x.name, x.level]));
  const shown = (n: string) => (n === MCP_EVERY ? 'every server' : n);
  const mcpOn = [...mt].filter(([n, l]) => mf.get(n) !== l).map(([n, l]) => `+${shown(n)}${l === 'read' ? ' (read only)' : ''}`), mcpOff = [...mf.keys()].filter(n => !mt.has(n)).map(n => `−${shown(n)}`);
  if (mcpOn.length || mcpOff.length) out.push(`MCP servers ${[...mcpOn, ...mcpOff].join(', ')}`);
  const gf = from.grants ?? [], gt = to.grants ?? [];
  const on = gt.filter(g => !gf.includes(g)), off = gf.filter(g => !gt.includes(g));
  if (on.length || off.length) out.push(`tools ${[...on.map(g => `+${TOOL_GRANTS[g].label}`), ...off.map(g => `−${TOOL_GRANTS[g].label}`)].join(', ')}`);
  return out;
}
/**
 * A row of the Tools list that no tick decides for this runtime (the owner, 2026-11-12): its real state for the agent being
 * edited, on or off, and what decides it, so the form never shows a greyed box that reads as unavailable while the agent
 * has the tool (a Trusted Claude reviewer's Shell commands, say). `why` says what decides it, after "On: " or "Off: ".
 * undefined: the row is a tool group the owner ticks, or one this runtime truly lacks, whose own reason the form shows
 * (Claude's image generation and computer use keep theirs). Local · Hermes and Gemini in Project Restricted show one line
 * instead of rows.
 */
/**
 * Why a Claude agent's shell runs each command in the foreground (review of the every-tool package, 2026-11-12, asked whether
 * a Trusted agent's background shells could be allowed): Claude starts it inside the turn's Windows job, so Stop, Quit and
 * the watchdog would end it, but a turn's normal end leaves what is still running in its job alone (runtime-job.ts: on
 * purpose, so a dev server an agent started is not killed), so a background shell would outlive its turn. That is Agentic
 * OS's own rule, for every agent at every level, not a limit of Claude's.
 */
/** Claude's background shells (2026-11-20; refused by Agentic OS's own rule until then): taken as foreground commands are,
 * under the turn's custody (runtime-job.ts). Said on the card and the Shell commands row. The normal end as measured on real
 * turns the same day (docs/research/real-turn-proof-2026-11-20.md, Claude Code 2.1.329): Claude Code holds its process open
 * while a background shell runs, so the SDK's close ends it about five seconds after the result, and the shell keeps running.
 * Until later that day the job was let go and the custody held every writer of the folder until the owner confirmed; since
 * his decision ("Keep it, free folder", docs/DECISIONS.md 2026-11-20) the shell is kept: held in the turn's own job as a
 * named, stoppable process of the conversation, holding no folder (server/agents/managed/kept-processes.ts, its limits
 * KEPT_PER_CONVERSATION and KEPT_IN_ALL, said here as numbers). */
export const BACKGROUND_SHELLS = 'Background commands follow the same approval rule as other commands. Stop, Quit and the watchdog end them. When a reply finishes, Claude Code waits for any background command still running, so the app closes Claude Code about five seconds after the reply. A command still running then keeps going: you\'ll find it with its Stop button in Unfinished programs, Claude Code\'s time limit no longer applies, and the folder is free for the next reply. Archiving the conversation or quitting Lattice Aspect ends it. Stopping a later reply doesn\'t. Up to 4 are kept per conversation and 12 in all. After that, new background commands are refused. TaskStop only stops one during the reply that started it.';
export function toolRowState(provider: Backend, grant: AgentToolGrant, config: Partial<Pick<ManagedConfig, 'access' | 'policy' | 'approvals' | 'network' | 'localRuntime' | 'domains'>>): { on: boolean; why: string } | undefined {
  const access = effectiveAccess(provider, { access: config.access, localRuntime: config.localRuntime }), approvals = effectiveApprovals(provider, config), network = effectiveNetwork(config);
  const edit = editingTools(provider, config), trusted = runsTrusted(provider, config);
  const below = 'its role doesn\'t write and it isn\'t Trusted (Trusted in Standard Local gives every tool in any role)';
  const net = (what: string) => network === 'off' ? { on: false, why: `this agent's network is Off (${what} need it On or Ask when needed)` } : network === 'ask' ? { on: true, why: 'its network is Ask when needed (each web request needs your approval or an earlier approval that still applies)' } : { on: true, why: `its network is On${config.domains?.length ? `, limited to ${config.domains.join(', ')}` : ''}` };
  if (provider === 'claude') {
    if (grant === 'shell') {
      if (access !== 'standard') return { on: false, why: 'Project Restricted has no shell (Standard Local has one)' };
      if (!edit) return { on: false, why: below };
      // in the foreground or the background (2026-11-20, BACKGROUND_SHELLS), said with the state
      const fore = '; in the foreground or the background, and Stop ends them';
      if (trusted) return { on: true, why: network === 'on' ? `Trusted in Standard Local (PowerShell and Bash, every command runs without asking${fore})` : `Trusted in Standard Local (PowerShell and Bash. Each command waits for your approval while its network is Ask when needed, because any command could reach the network${fore})` };
      return { on: true, why: `Standard Local in a role that writes (PowerShell and Bash. ${approvals === 'scoped' ? 'Read-only commands inside its folder run without asking, every other command waits for your approval' : 'Every command waits for your approval'}${fore})` };
    }
    if (grant === 'web') return net('web fetch and web search');
    return undefined;
  }
  if (provider === 'codex') {
    if (grant === 'shell') return { on: true, why: access === 'restricted' ? 'Project Restricted, inside its locked-down container' : trusted ? 'Trusted in Standard Local (Codex has full access, with no sandbox)' : edit ? 'in its sandbox, writing in its folder and any other folders approved for writing (Within scope)' : 'in its sandbox, which can\'t write (its role doesn\'t write and it isn\'t Trusted)' };
    if (grant === 'web') return access === 'restricted' && network !== 'on' ? { on: false, why: network === 'ask' ? 'its network is Ask when needed (off until you allow it for a reply)' : 'this agent\'s network is Off' } : { on: true, why: 'its network is On (live web search, and its commands can reach the internet)' };
    if (grant === 'planning') return { on: true, why: 'Codex always has its plan tool' };
    if (grant === 'notebooks') return edit ? { on: true, why: 'it edits notebooks with its patch tool, like any file' } : { on: false, why: below };
    return undefined;
  }
  if (provider === 'antigravity') {
    if (access !== 'standard') return undefined;
    if (grant === 'plugins') return { on: true, why: 'Gemini loads your plugins (their skills come with Your skills, their MCP servers under MCP servers)' };
    if (grant === 'planning') return { on: true, why: 'Gemini keeps a task list' };
    if (grant === 'notebooks' || grant === 'subagents' || grant === 'browser' || grant === 'images') return trusted ? { on: true, why: 'Trusted says yes when these tools ask (Gemini has no separate setting for them)' } : { on: false, why: 'they ask before running, and Within scope can\'t answer, so they\'re refused (Trusted says yes to them)' };
    return undefined;
  }
  if (provider === 'grok') {
    if (grant === 'shell') return !edit ? { on: false, why: 'in Review, unless it\'s Trusted, everything but reading and searching is refused' } : { on: true, why: approvals === 'trusted' ? 'Trusted (the app says yes, once, to each command it asks about)' : 'each command waits for your approval in Requests' };
    if (grant === 'web') return network === 'on' ? { on: true, why: 'its network is On (web search and web fetch run)' } : { on: false, why: 'this agent\'s network is Off (web search and web fetch are switched off and refused)' };
    return undefined;
  }
  if (provider === 'cursor') return { on: false, why: 'Cursor (removed)' };
  if (provider === 'local' && localRuntimeOf(config) !== 'hermes') {
    if (grant === 'shell') { const why = strataCommandProblem({ ...config, access }); return why ? { on: false, why: why.replace(/^No command tool /, 'no command tool ') } : { on: true, why: `the app's command tool, in Windows PowerShell in its folder, ${approvals === 'trusted' ? 'without asking (Trusted)' : 'each command after your approval'}` }; }
    if (grant === 'web') return network === 'on' ? { on: true, why: `the app's page reader, while its network is On${config.domains?.length ? `, limited to ${config.domains.join(', ')}` : ''}` } : { on: false, why: 'this agent\'s network is Off (the page reader needs it On)' };
    return undefined;
  }
  return undefined;
}

/** The model or reasoning change between two configurations, or undefined when neither changed. */
export function describeModelChange(from: Pick<ManagedConfig, 'model' | 'effort'>, to: Pick<ManagedConfig, 'model' | 'effort'>): string | undefined {
  if (from.model === to.model && (from.effort ?? '') === (to.effort ?? '')) return undefined;
  return `${to.model}${to.effort ? ` (${to.effort} reasoning)` : from.effort ? ' (default reasoning)' : ''}`;
}

/** A development tool's state on this PC (Codex Project Restricted, contract 2). */
export interface ToolAvailability { available: boolean; location?: string; version?: string; reason?: string; measured?: { at: string; ok: boolean; detail: string } }
/** Why a mode cannot be used with a runtime on this PC (undefined: it can). */
export interface AccessAvailability {
  provider: Backend; mode: AccessMode; available: boolean; reason?: string;
  /** The host self-test behind it (Codex Project Restricted): when and what it showed. */
  measured?: { at: string; ok: boolean; detail: string };
  /** Development tools this mode can add here (contract 2). */
  tools?: Partial<Record<DevTool, ToolAvailability>>;
  /** Network inside this mode on this PC (2026-10-11): what the self-test measured with the profile's network on. */
  network?: { available: boolean; reason?: string; measured?: { at: string; ok: boolean; detail: string } };
}

/** One choice in the permissions editor: whether it can be enforced here, why not, and what it means in practice. */
export interface PermissionChoice<T> { value: T; available: boolean; reason?: string; note: string }
/** What the editor may offer for one runtime and filesystem mode on this PC (shared by every form and by the server's
 * validation, so nothing can be chosen that the runtime cannot enforce). */
export interface PermissionOptions {
  network: Array<PermissionChoice<NetworkMode>>;
  /** Whether a destination list is enforced for this runtime and mode (Claude's web tools), and how. */
  domains: { available: boolean; note: string };
  approvals: Array<PermissionChoice<Approvals>>;
  locations: { read: boolean; write: boolean; note: string };
}

/** The permission choices a runtime offers in a filesystem mode, from the measured availability of that mode. localRuntime:
 * Local's sub-runtime; absent in Standard Local means Hermes, as every caller before 2026-11-11 meant it. */
export function permissionOptions(provider: Backend, access: AccessMode, availability?: AccessAvailability, localRuntime?: LocalRuntime): PermissionOptions {
  // Local · Hermes is Standard Local only (WP11b, 2026-11-04); Strata has both modes since 2026-11-11 (its command tool in
  // Standard Local, shared/strata-tools.ts), its Standard Local Agentic OS's own and so always available
  if (provider === 'local') return access === 'standard' ? (localRuntime === 'strata' ? strataStandardOptions() : hermesPermissionOptions(access, availability)) : localPermissionOptions(access, availability);
  if (provider === 'opencode') return openCodePermissionOptions(access, availability);
  if (isCrewRuntime(provider)) return crewPermissionOptions(provider, access, availability);
  if (provider === 'antigravity' && access === 'standard') return nebulaStandardOptions(availability);
  if (provider === 'antigravity') {
    const usable = availability?.available !== false, reason = availability?.reason;
    // agy 1.5.0 (2026-11-05) also lists browser, search_web, send_message and generate_image tools that its deny rules do
    // not name: headless mode refuses them because they ask, so Agentic OS offers no network setting beyond Off
    const web = `${runtimeLabel('antigravity')}'s web page tools are blocked by rules in your Gemini settings. Its other web tools ask first, and in the background anything that asks is refused. There's no network setting to turn on.`;
    return {
      network: [
        { value: 'off', available: usable, ...(usable ? {} : { reason }), note: 'Its rules block its web page tools. Its browser, web search, messaging and image tools (browser, search_web, send_message, generate_image) aren\'t covered by the rules, but they ask before running, and in the background anything that asks is refused.' },
        { value: 'ask', available: false, reason: web, note: '' },
        { value: 'on', available: false, reason: web, note: '' },
      ],
      domains: { available: false, note: `${runtimeLabel('antigravity')}'s web tools can't be limited to certain websites.` },
      approvals: [
        { value: 'ask', available: false, reason: `${runtimeLabel('antigravity')} can't ask you for approval. It runs in the background, where anything that needs approval is refused.`, note: '' },
        { value: 'scoped', available: usable, ...(usable ? {} : { reason }), note: 'Edits in its folder run without asking (Edit role). Anything that needs approval is refused.' },
        { value: 'trusted', available: false, reason: `In Project Restricted, rules block ${runtimeLabel('antigravity')}'s shell. Choose Standard Local for Trusted.`, note: '' },
      ],
      locations: { read: false, write: false, note: `In Project Restricted, ${runtimeLabel('antigravity')} only works in its folder. Standard Local can add folders.` },
    };
  }
  if (provider === 'claude') {
    const shell = access === 'standard';
    return {
      network: [
        { value: 'off', available: !shell, ...(shell ? { reason: 'In Standard Local, Claude runs commands with no Windows sandbox, so the app can\'t keep them offline. Choose Project Restricted to keep Claude offline.' } : {}), note: 'No web tools.' },
        { value: 'ask', available: true, note: shell ? 'Each web request waits for your approval, and so does every command except read-only ones in its folder, because any other command could reach the network. You can allow it once, for the task, for the Team Run, or always for this agent.' : 'Each web request waits for your approval. You can allow it once, for the task, for the Team Run, or always for this agent.' },
        { value: 'on', available: true, note: shell ? 'Web fetch and web search run without asking. Its commands can reach the network too, with no limit.' : 'Web fetch and web search run without asking, limited to the websites below if you list any.' },
      ],
      domains: { available: true, note: shell ? 'Applies to web fetch (each address is checked first, and redirects to another site aren\'t followed) and web search (results only from these sites). Commands aren\'t limited.' : 'Applies to web fetch (each address is checked first, and redirects to another site aren\'t followed) and web search (results only from these sites).' },
      approvals: [
        { value: 'ask', available: true, note: shell ? 'Every edit and every command waits for your approval.' : 'Every edit waits for your approval.' },
        { value: 'scoped', available: true, note: shell ? 'Edits in its folders and read-only commands in its folder run without asking. Other commands still ask.' : 'Edits in its folders run without asking. Anything outside them is refused.' },
        { value: 'trusted', available: shell, ...(shell ? {} : { reason: 'Project Restricted has no shell, and Within scope already runs its edits without asking.' }), note: 'Edits and commands run without asking. Its commands have no limits: they can do anything you could on this PC. In any role, Review and Coordinate included, it has every tool: PowerShell, Bash, Edit and Write. The role says what it\'s asked to do.' },
      ],
      locations: { read: access === 'restricted', write: true, note: access === 'restricted' ? 'Before each file action, the app checks the path is in its folder or one of these.' : 'Edits are checked against its folder and these folders. In Standard Local it can read anywhere.' },
    };
  }
  if (provider === 'codex') return codexPermissionOptions(access, availability);
  // a runtime with no branch of its own is offered nothing (review of 2026-11-10: it once fell back to Codex's, Trusted included)
  const none = `This version has no permission settings for ${runtimeLabel(provider)}.`;
  const off = <T>(value: T): PermissionChoice<T> => ({ value, available: false, reason: none, note: '' });
  return { network: NETWORK_MODES.map(off), domains: { available: false, note: none }, approvals: APPROVALS.map(off), locations: { read: false, write: false, note: none } };
}

const openCodeControlledDiscovery = 'OpenCode starts without the project’s AGENTS.md and OpenCode settings, including those in parent folders. The app checks every folder above its own private folder, up to the drive root, for OpenCode settings, plugins and skills. It won’t use ProgramData if another account owns its folder there, Windows can’t confirm who can open it, or OpenCode would load settings or skills from it. It then tries Local AppData, including your user folder. If neither works, sending tells you why for each.';
const openCodePermissionLimit = 'If OpenCode doesn’t ask for permission, the app can’t step in.';

/** OpenCode's private ACP profile is Standard Local only. The adapter has no network sandbox, so its only usable
 * setting is explicit On. A selected Cockpit route is loopback-only; an ordinary provider/model is never treated as a
 * Lattice-managed authentication route. */
function openCodePermissionOptions(access: AccessMode, availability?: AccessAvailability): PermissionOptions {
  const usable = access === 'standard' && availability?.available !== false;
  const reason = access !== 'standard' ? 'OpenCode has no Project Restricted mode. It only runs in Standard Local, with a private profile of its own.' : availability?.reason;
  const unavailable = reason ?? 'OpenCode needs a supported version installed on this PC.';
  const codeMode = 'Approving one Code Mode run can run several tools from your MCP servers.';
  return {
    network: [
      { value: 'off', available: false, reason: 'OpenCode runs its own tools as your Windows account, and the app can’t keep it offline. Network must be On.', note: '' },
      { value: 'ask', available: false, reason: 'OpenCode can’t ask before using the network. Network must be On.', note: '' },
      { value: 'on', available: usable, ...(usable ? {} : { reason: unavailable }), note: 'Required. A Cockpit model stays on this PC. Any other model goes through OpenCode’s own provider. Its own tools have no limits.' },
    ],
    domains: { available: false, note: 'OpenCode can’t be limited to certain websites. Its tools run as your Windows account.' },
    approvals: [
      { value: 'ask', available: usable, ...(usable ? {} : { reason: unavailable }), note: `You decide on each eligible request from this conversation or a helper agent the app confirms it started. ${openCodeControlledDiscovery} ${openCodePermissionLimit} ${codeMode}` },
      { value: 'scoped', available: usable, ...(usable ? {} : { reason: unavailable }), note: `The app allows each eligible file request from this conversation or a verified helper agent once if every path is inside its allowed folders. Other eligible requests wait for you. ${openCodeControlledDiscovery} ${openCodePermissionLimit} ${codeMode}` },
      { value: 'trusted', available: usable, ...(usable ? {} : { reason: unavailable }), note: 'The app allows each eligible request once, from this conversation or a helper agent it confirms it started. Your OpenCode setup can also allow actions without asking. Conversations get OpenCode’s default title, because the app turns off automatic titles.' },
    ],
    locations: { read: usable, write: usable, note: 'File requests are checked against these folders for each reply. The app doesn’t add them to OpenCode for good.' },
  };
}

/** Codex (shared/access.ts permissionOptions): its AppContainer in Project Restricted, its own sandbox or, Trusted, its full access in Standard Local. */
function codexPermissionOptions(access: AccessMode, availability?: AccessAvailability): PermissionOptions {
  if (access === 'restricted') {
    const usable = availability?.available !== false, net = availability?.network;
    const netReason = !usable ? availability?.reason ?? 'Project Restricted isn\'t available on this PC.' : net && !net.available ? net.reason ?? 'Network inside the container hasn\'t been checked on this PC.' : undefined;
    return {
      network: [
        { value: 'off', available: usable, ...(usable ? {} : { reason: availability?.reason }), note: 'Its locked-down Windows container blocks address lookups and connections (tested on this PC).' },
        { value: 'ask', available: usable, ...(usable ? {} : { reason: availability?.reason }), note: 'Off until you allow it: once, for the task, for the Team Run, or always for this agent. It applies from its next reply. You\'re also asked when the agent needs it.' },
        { value: 'on', available: usable && !netReason, ...(netReason ? { reason: netReason } : {}), note: 'Commands can connect anywhere. Reading and writing still follow its folder permissions (tested on this PC).' },
      ],
      domains: { available: false, note: 'Codex can\'t be limited to certain websites. Network On means it can connect anywhere.' },
      approvals: [
        { value: 'ask', available: false, reason: 'Codex only asks when a command needs to leave its sandbox, and nothing leaves this mode\'s container. Within scope is the only choice here.', note: '' },
        { value: 'scoped', available: true, note: 'Commands run inside its container without asking. Anything outside it is refused.' },
        // Trusted (2026-11-10) is Codex's own full access, which has no container: the container is the point of this mode
        { value: 'trusted', available: false, reason: 'Trusted gives Codex full access with no sandbox, which defeats the point of Project Restricted. Choose Standard Local for Trusted.', note: '' },
      ],
      locations: { read: true, write: true, note: 'Added to its container exactly as listed, read only or read and write.' },
    };
  }
  const offReason = 'In Standard Local, Codex can\'t be kept offline on this PC. Its sandbox only blocks programs that follow proxy settings, and when tested, Node still reached the internet with the network off. Choose Project Restricted for Off or Ask.';
  return {
    network: [
      { value: 'off', available: false, reason: offReason, note: '' },
      { value: 'ask', available: false, reason: offReason, note: '' },
      { value: 'on', available: true, note: 'Commands can connect anywhere. With Within scope, Node tools (npm, node) work online, but curl.exe and PowerShell web requests fail inside its sandbox. Trusted runs without that sandbox.' },
    ],
    domains: { available: false, note: 'Codex can\'t be limited to certain websites. Network On means it can connect anywhere.' },
    approvals: [
      { value: 'ask', available: false, reason: 'Codex can\'t ask before every command, only when one needs to leave its sandbox. Choose Within scope, or Trusted for full access.', note: '' },
      { value: 'scoped', available: true, note: 'Commands run in its sandbox without asking. It can write only in its own folder and other folders approved for writing. When something needs to leave the sandbox, it stops and asks you, and you can allow it once.' },
      // Trusted (the owner, 2026-11-10): Codex's own full access, the pair its CLI's
      // --dangerously-bypass-approvals-and-sandbox sets (sandbox danger-full-access, approval policy never), in the
      // app-server schema each Codex generates (checked per binary, codex-contract.ts); in every role, as Claude offers it (the owner, 2026-11-10),
      // with his own Codex setup as his configuration has it
      { value: 'trusted', available: true, note: 'Codex runs with full access: no sandbox, and it never asks. It uses your own Codex setup as it is, with all your MCP servers, skills, plugins, hooks and apps. Edits and commands run without asking, and they can read, write and reach the network anywhere your Windows account can. The app checks none of them, so it can\'t keep Codex out of the app\'s protected folders or your notes folder. In any role, Review and Coordinate included, it has every tool: the role says what it\'s asked to do, not what it can do. While you let your agents change your notes, changes made to them during its reply are listed in Memory > Review with an Undo.' },
    ],
    locations: { read: false, write: true, note: 'Extra folders it can write in. In Standard Local it can already read anywhere.' },
  };
}

/**
 * A narrowing that the target mode cannot hold Trusted in (review of 2026-11-10: a Trusted Codex moved to Project Restricted
 * by its access editor, an Orchestrator or an approved request errored instead of narrowing): Trusted becomes the first
 * approval the runtime offers there, and `dropped` says so in the words its option gives. Never widens: anything but a
 * Trusted that cannot stay is returned as it is.
 */
export function fitApprovals<C extends Partial<ManagedConfig>>(provider: Backend, config: C): { config: C; dropped?: string } {
  if (config.approvals !== 'trusted') return { config };
  const options = permissionOptions(provider, effectiveAccess(provider, { access: config.access, localRuntime: config.localRuntime }), undefined, provider === 'local' ? localRuntimeOf(config) : undefined);
  const trusted = options.approvals.find(c => c.value === 'trusted');
  if (!trusted || trusted.available) return { config };
  const next = options.approvals.find(c => c.available && c.value !== 'trusted')?.value;
  if (!next) return { config };
  // a role that does not write keeps a writable location only while Trusted gives it its editing tools (2026-11-12): without
  // Trusted the location stays, read only
  const keep = config.policy !== 'workspace' && config.locations?.some(l => l.write) ? { locations: config.locations.map(l => ({ ...l, write: false })) } : {};
  return { config: { ...config, approvals: next, ...keep }, dropped: `Trusted is dropped (${APPROVALS_LABEL[next]} instead): ${trusted.reason ?? 'this mode can\'t use it.'}${'locations' in keep ? ' Its extra folders become read only, because its role doesn\'t write.' : ''}` };
}

/** Why a configuration cannot be enforced as chosen (undefined: it can). The server refuses it with this reason. */
export function permissionProblem(provider: Backend, config: Partial<ManagedConfig>, availability?: AccessAvailability): string | undefined {
  const access = effectiveAccess(provider, { access: config.access, localRuntime: config.localRuntime }), options = permissionOptions(provider, access, availability, provider === 'local' ? localRuntimeOf(config) : undefined);
  const crew = isCrewRuntime(provider) ? crewConfigProblem(provider, config) : undefined; if (crew) return crew;
  if (provider === 'opencode') {
    if (config.access !== undefined && config.access !== 'standard') return 'OpenCode runs only in a private Standard Local room; Project Restricted is unavailable.';
    if (config.network !== 'on') return 'OpenCode requires explicit Network On; Off and Ask cannot be enforced.';
    if (config.domains?.length) return 'OpenCode cannot enforce network destination limits.';
    if (config.grants?.length) return 'OpenCode reaches Lattice Aspect tools through its turn-scoped MCP bridge; separate native tool groups are not configured here.';
  }
  const hermes = provider === 'local' && localRuntimeOf(config) === 'hermes' ? hermesConfigProblem(config) : undefined; if (hermes) return hermes;
  const network = effectiveNetwork(config), n = options.network.find(c => c.value === network);
  // Configurations chosen before contract 3 keep running as they were (their network was not chosen here).
  const chosen = needsContract3(provider, config) || config.network !== undefined;
  if (chosen && n && !n.available) return n.reason ?? 'That network setting can\'t be used here.';
  if (config.domains?.length && !options.domains.available) return options.domains.note;
  if (config.domains?.length && network === 'off') return 'A website list only applies when the network is On or Ask when needed.';
  if (config.domains && config.domains.length > MAX_DOMAINS) return `At most ${MAX_DOMAINS} websites.`;
  if (config.approvals) { const a = options.approvals.find(c => c.value === config.approvals); if (a && !a.available) return a.reason; }
  // Trusted in every role on every runtime that offers it (2026-11-10, the owner: "Why do we keep limiting Codex?!"), and in Standard
  // Local with every tool of its runtime in any role (2026-11-12, runsTrusted): its writable locations and its direct writes of
  // notes (TrustService.agent) are its editing role's
  if (config.locations?.length) {
    if (config.locations.length > MAX_LOCATIONS) return `At most ${MAX_LOCATIONS} extra folders.`;
    if (config.locations.some(l => !l.write) && !options.locations.read) return `Read-only folders don't apply here: ${options.locations.note}`;
    if (config.locations.some(l => l.write) && !options.locations.write) return 'Writable extra folders aren\'t available here.';
    if (config.locations.some(l => l.write) && !editingTools(provider, config)) return 'A writable extra folder needs a role that writes (Edit or Test), or Trusted in Standard Local.';
  }
  if (config.role && ROLE_POLICY[config.role] !== config.policy) return `The ${ROLE_LABEL[config.role]} role ${config.policy === 'workspace' ? 'does not write' : 'writes in its folder'}; its policy must match.`;
  const grants = grantsProblem(provider, config.grants, effectiveAccess(provider, config));
  if (grants) return grants;
  const named = [...(config.mcp ?? []), ...(config.mcpRead ?? [])];
  if (named.length) {
    if (named.length > MAX_MCP) return `At most ${MAX_MCP} MCP servers.`;
    // "every server" (4b.5) stands alone: with it nothing else is named, at either level
    if (mcpEvery(config) && named.length > 1) return 'Choose either every server or single servers, not both.';
    if (named.some(n => n !== MCP_EVERY && !mcpNameValid(n)) || config.mcpRead?.includes(MCP_EVERY)) return 'An MCP server name can only use letters, digits, "-" and single "_", and can\'t be one of Lattice Aspect\'s own servers.';
    if (new Set(named.map(n => n.toLowerCase())).size !== named.length) return 'Each MCP server can only be listed once, as Read and act or Read only.';
    if (config.mcpRead?.length) { const why = mcpReadProblem(provider, config); if (why) return why; }
  }
  return undefined;
}

/** Why an agent cannot use these MCP servers from the user's configuration as chosen (undefined: it can). added: the names
 * this change adds (each must be found and usable now); every named server that is found keeps its network rule. */
export function mcpProblem(config: Partial<ManagedConfig>, servers: McpServerInfo[], added: string[] = [...(config.mcp ?? []), ...(config.mcpRead ?? [])]): string | undefined {
  // "every server" (4b.5) names none of them: what it hands is decided at each turn from the configuration as it is then
  // (a remote server only while the network is On), so it is checked there, never here
  for (const name of [...(config.mcp ?? []), ...(config.mcpRead ?? [])].filter(n => n !== MCP_EVERY)) {
    const found = servers.find(s => s.name === name);
    if (!found) { if (added.includes(name)) return `The MCP server "${name}" isn't set up in your AI tools.`; continue; }
    if (added.includes(name) && !found.available) return `The MCP server "${name}" can't be turned on: ${found.reason ?? 'it can\'t be used here.'}`;
    if (!found.local && effectiveNetwork(config) !== 'on') return `"${name}" is reached over the network, and the AI tool connects to it without asking. Turn this agent's network On to use it.`;
  }
  return undefined;
}

/** What a teammate can genuinely do, as enforced: shown on cards, in forms and in the runtime inspector. */
export interface AccessSummary {
  mode: AccessMode; label: string; requested?: AccessMode;
  cwd: string; projectRoot?: string;
  /** Folders it can write ([] = none). */
  writes: string[];
  /** Nothing confines what it writes (Codex Trusted, its own full access, 2026-11-10): anywhere this Windows account can
   * write. `writes` then names only its folder and approved locations, which it is pointed at. */
  writesAnywhere?: true;
  /** 'folder': only its approved folder (plus platform files); 'account': anything this Windows account can read. */
  reads: 'folder' | 'account';
  /** Whether its tools and commands can reach the network now, as enforced ('on' also when it cannot be confined). */
  network: 'off' | 'on';
  tools: string; enforcement: string;
  /** Exact extra read-only locations (contract 2: the approved Node.js folder), when known. */
  readOnly?: string[];
  /** Development tools this agent was set up with (contract 2). */
  devTools?: DevTool[];
  /** What this mode does not guarantee, or practical limits measured with it. */
  limits: string[];
  /** Set when this build cannot run the stored configuration as chosen (accessCompatibility). */
  incompatible?: string;
  /** The working role (2026-10-11). */
  role?: WorkRole;
  /** The network setting as chosen, how it is enforced here, and its destinations (2026-10-11). */
  networkMode?: NetworkMode; networkDetail?: string; domains?: string[];
  /** Additional approved locations (2026-10-11), as enforced. */
  locations?: Array<{ path: string; write: boolean }>;
  /** What needs your confirmation and what is authorized inside the scope (2026-10-11). */
  approvals?: Approvals; approvalsDetail?: string;
  /** MCP servers from the user's own configuration enabled for it (2026-10-13), and how their tool calls are approved. */
  mcp?: string[]; mcpDetail?: string;
  /** Extra native tool groups switched on for it (2026-10-30, contract 5). */
  grants?: string[];
  /** Attachment folders it reads, read only (2026-11-07, ManagedSession.attachmentRoots): listed only where its reads are
   * confined to its folder, since an agent that reads anything your account can needs no grant. */
  attachments?: string[];
  /** It runs Trusted in Standard Local (runsTrusted, 2026-11-12): every tool of its runtime, whatever its role. */
  allTools?: true;
  /** The MCP servers of the runtime's own configuration it runs whatever is named for it here (review of the every-tool
   * package, 2026-11-12: a Trusted Codex's card said "none (your MCP servers stay off for it)"): a Trusted Codex, Grok or
   * Cursor, and Local · Hermes, which loads its own. Said where nothing is named. */
  ownMcp?: string;
}
/** What a runtime's own MCP servers are for an agent that runs them whatever is named for it (AccessSummary.ownMcp). */
export function ownMcpWords(provider: Backend, config: Partial<Pick<ManagedConfig, 'access' | 'approvals' | 'localRuntime'>>): string | undefined {
  if (provider === 'local' && localRuntimeOf(config) === 'hermes') return 'none named here. Hermes loads the MCP servers from its own settings, and the app can\'t turn them off';
  if (!runsTrusted(provider, config)) return undefined;
  if (provider === 'codex') return 'none named here, but every MCP server in your Codex setup is on for it (Trusted runs your own Codex setup)';
  if (provider === 'grok') return 'none named here, but every MCP server in your Grok settings runs for it (Trusted blocks none, and says yes to each call it asks about). Not tested yet';
  if (provider === 'cursor') return 'Cursor (removed)';
  return undefined;
}

/** The MCP servers a configuration names, as the summary shows them (4b.5): a name, "name (read only)", or every server. */
export const mcpLabels = (config: Partial<Pick<ManagedConfig, 'mcp' | 'mcpRead'>>): string[] => mcpLevels(config).map(({ name, level }) => (name === MCP_EVERY ? 'every server set up in its AI tool' : level === 'read' ? `${name} (read only)` : name));
/** The labels as a runtime's summary shows them: Local · Hermes's every server is the owner's Claude, Codex and Gemini
 * servers, never its own configuration's (2026-11-11). */
const labelsFor = (provider: Backend, config: Partial<Pick<ManagedConfig, 'mcp' | 'mcpRead' | 'localRuntime'>>): string[] =>
  provider === 'local' && localRuntimeOf(config) === 'hermes' && mcpEvery(config) ? ['every server set up in your Claude, Codex and Gemini'] : mcpLabels(config);
/** Gemini's MCP servers in its tools line (review of 4b.5: it showed "the MCP servers *" and left the ones at Read out). */
function nebulaMcpWords(config: Partial<Pick<ManagedConfig, 'mcp' | 'mcpRead'>>): string {
  if (mcpEvery(config)) return ', every MCP server in your Gemini settings';
  const labels = mcpLabels(config);
  return labels.length ? `, ${labels.length > 1 ? 'the MCP servers' : 'the MCP server'} ${labels.join(', ')}` : '';
}

export function describeAccess(input: { provider: Backend; config: Pick<ManagedConfig, 'access' | 'policy' | 'tools' | 'accessContract'> & Partial<Pick<ManagedConfig, 'network' | 'domains' | 'locations' | 'approvals' | 'role' | 'mcp' | 'mcpRead' | 'grants' | 'localRuntime' | 'commandMinutes'>>; cwd: string; projectRoot?: string; toolchain?: string; attachmentRoots?: string[] }): AccessSummary {
  const incompatible = accessCompatibility(input.config);
  const summary: AccessSummary = { ...describe(input), ...describeMore(input) };
  // Attachments (2026-11-07): the user's act of attaching granted these folders, read only, apart from approved locations.
  if (input.attachmentRoots?.length && summary.reads === 'folder' && (input.provider === 'claude' || input.provider === 'codex' || input.provider === 'local')) summary.attachments = [...input.attachmentRoots];
  // MCP servers (2026-10-13) are processes and connections of their own: whatever they do is outside every setting above.
  const mcp = labelsFor(input.provider, input.config);
  // a Trusted Codex runs with his own Codex setup (2026-11-10): what the named servers and ticked groups say for the confined
  // modes is not what it runs with, and its card says what is (review of 2026-11-10: it promised prompts that may not come)
  const codexOpen = input.provider === 'codex' && effectiveAccess(input.provider, input.config) === 'standard' && effectiveApprovals(input.provider, input.config) === 'trusted';
  if (mcp.length && !codexOpen) summary.limits = [...summary.limits, `${mcp.length > 1 ? 'The MCP servers' : 'The MCP server'} named for it (${mcp.join(', ')}) ${mcp.length > 1 ? 'run' : 'runs'} as you, outside its sandbox. Its folder and network settings don't limit what ${mcp.length > 1 ? 'their' : 'its'} tools do in those apps, in files or on the network.`];
  // Tool grants (2026-10-30): listed, and the powerful ones say what they reach beyond its settings.
  const grants = input.config.grants ?? [];
  if (grants.length) { summary.grants = grants.map(g => TOOL_GRANTS[g].label); if (!codexOpen) summary.limits = [...summary.limits, ...grants.filter(g => TOOL_GRANTS[g].powerful).map(g => `${TOOL_GRANTS[g].label}: it ${TOOL_GRANTS[g].allows}.`)]; }
  if (codexOpen) summary.limits = [...summary.limits, 'Under Trusted, its tools are your own Codex setup. Your Codex settings decide which features (browser use, computer use, helper agents, image generation and the rest) and MCP servers are on, and they all run as you. Ticking a tool here only tells the model how to use it. The app asks you nothing about them and checks none of their calls. It hasn\'t been tried whether Codex still stops to ask before a browser, computer or MCP step when set never to ask.'];
  // Trusted in Standard Local (2026-11-12): every tool of its runtime in any role, said for cards that name the role
  if (runsTrusted(input.provider, input.config)) summary.allTools = true;
  const own = ownMcpWords(input.provider, input.config);
  if (own) summary.ownMcp = own;
  return incompatible ? { ...summary, incompatible } : summary;
}
function describeMore(input: { provider: Backend; config: Pick<ManagedConfig, 'access' | 'policy'> & Partial<Pick<ManagedConfig, 'network' | 'domains' | 'locations' | 'approvals' | 'role' | 'mcp' | 'mcpRead' | 'localRuntime' | 'commandMinutes'>> }): Partial<AccessSummary> {
  const { provider, config } = input, access = effectiveAccess(provider, config), network = effectiveNetwork(config), approvals = effectiveApprovals(provider, config);
  const shell = provider === 'claude' && access === 'standard';
  const hermes = provider === 'local' && localRuntimeOf(config) === 'hermes';
  const nebulaOwn = provider === 'antigravity' && access === 'standard';
  // Codex Trusted (2026-11-10): its own full access, no sandbox (codex.ts CODEX_FULL_ACCESS), in any role
  const codexOpen = provider === 'codex' && access === 'standard' && approvals === 'trusted';
  const strataShell = provider === 'local' && !hermes && !strataCommandProblem(config);
  // its editing role's tools: a role that writes, or Trusted in Standard Local in any role (2026-11-12)
  const edit = editingTools(provider, config);
  const networkDetail = hermes ? HERMES_NETWORK_DETAIL : provider === 'local' ? (network === 'on' ? `On: the app's page reader opens web pages${config.domains?.length ? ` of ${config.domains.join(', ')}` : ''}, never this PC or your home network, and the app checks each address and redirect.${access === 'standard' ? ' Its commands reach the network as you, with no limit.' : ' It has no shell.'}` : 'Off: no web tool, and no shell (Project Restricted).') : isCrewRuntime(provider) ? crewNetworkDetail(provider, config) : nebulaOwn ? (approvals === 'trusted' ? 'On: web search and its browser run without asking (Trusted), as you. Web pages as ticked.' : 'On, under your own Gemini rules: Web pages run without asking when ticked. Web search and its browser ask first, and are refused unless one of your own Gemini rules allows them.') : provider === 'antigravity' ? 'Off, as far as the app can set it: its rules block web pages and MCP. Its browser, web search, messaging and image tools aren\'t blocked by the rules, but they ask before running, and in the background anything that asks is refused.' : provider === 'claude'
    ? network === 'off' ? 'No web tools.' : `${network === 'ask' ? 'Web fetch and web search wait for your approval (or one you gave earlier)' : 'Web fetch and web search are allowed'}${config.domains?.length ? `, only for ${config.domains.join(', ')} (checked before each request)` : ', any website'}.${shell ? ' Its commands can reach the network too, with no Windows sandbox.' : ''}`
    : access === 'restricted'
      ? network === 'off' ? 'Blocked by its locked-down Windows container: commands can\'t look up network addresses or connect.' : network === 'ask' ? 'Blocked unless your approval covers this reply. An approved reply can connect anywhere.' : 'On inside its locked-down container: it can connect anywhere. Reading and writing still follow its folder permissions.'
      : codexOpen ? 'On, with live web search. Trusted runs Codex with no sandbox, so nothing limits its commands: they can reach anything online or on your home network, as you.'
      : network === 'on' ? 'On: it can connect anywhere. curl.exe and PowerShell web requests fail in this sandbox, but Node tools work.' : 'Set to Off, but not enforced: in Standard Local, Codex only blocks programs that follow proxy settings, and when tested, Node still reached the internet. Choose Project Restricted to keep it offline.';
  const approvalsDetail = hermes ? hermesApprovalsDetail(edit, approvals) : provider === 'local' && strataShell ? (approvals === 'ask' ? 'Every edit and every command waits for your approval. A command you decline doesn\'t run.' : approvals === 'scoped' ? `Edits in its folder${config.locations?.length ? ' and its writable extra folders' : ''} run without asking. Every command waits for your approval.` : 'Edits and commands run without asking, and its commands can do anything you could on this PC. It counts as Trusted, so while you let your agents change your notes, it changes them directly. Changes its commands make there during a reply are listed too, each in Memory > Review with an Undo.') : provider === 'local' ? (approvals === 'ask' ? 'Every edit waits for your approval.' : `${config.locations?.length ? 'Edits in its folder and its writable extra folders run without asking. It can\'t reach anything else.' : 'Edits in its folder run without asking. It can\'t reach anything outside its folder.'}${approvals === 'trusted' && edit ? ' Trusted doesn\'t change what it asks, because it has no shell. It counts as Trusted, so while you let your agents change your notes, it changes them directly, each change listed in Memory > Review with an Undo.' : ''}`) : isCrewRuntime(provider) ? crewApprovalsDetail(provider, config) : nebulaOwn ? (approvals === 'trusted' ? 'Every tool that would ask runs without asking, as you. Unticked tools and MCP servers stay blocked.' : 'Edits in its folder and extra folders, and the ticked tools and MCP servers, run without asking (Edit role). Anything else that asks is refused, unless your own Gemini rules allow it.') : provider === 'antigravity' ? 'Nothing asks you: edits in its folder run (Edit role), and anything that needs approval is refused.' : provider === 'claude'
    ? approvals === 'ask' ? `Every edit${shell ? ' and shell command' : ''} waits for your approval.` : approvals === 'scoped' ? `Edits in its folders${shell ? ' and read-only commands in its folder' : ''} run without asking.${shell ? ' Other commands ask.' : ''}` : 'Edits and commands run without asking (its commands can do anything you could on this PC).'
    : codexOpen ? 'Edits and commands run without asking (its commands can do anything you could on this PC), because Codex has full access with no sandbox. If it still asks for more access, the app says no. When Codex asks to run one tool of your MCP servers, the app says yes for that one call, never "always". Its questions, any other yes or no one of your MCP servers asks, and forms that need your input come to you.'
    : `Commands run inside its sandbox without asking. ${config.access === 'restricted' ? 'Anything that needs to leave the sandbox is refused.' : 'When something needs to leave the sandbox, it stops and asks you, and you can allow it once.'}`;
  // Codex's MCP requests (review of 2026-11-10: "refused, never granted" was stale; codex.ts sends them to you)
  const named = mcpLevels(config);
  // a server held to reading (4b.5): only the tools the owner marked as reading, each runtime by its own mechanism
  const readNote = !config.mcpRead?.length ? '' : provider === 'claude' ? ' A read-only server is given in full, and the app refuses any of its tools you didn\'t mark as reading before the call runs.'
    : provider === 'codex' ? ' A read-only server has only the tools you marked as reading switched on. With none marked, it stays off.'
    : provider === 'local' ? ' A read-only server is offered with only the tools you marked as reading, and the app refuses its other tools before the call.'
    : ' A read-only server has only the tools you marked as reading allowed. Its other tools ask first and are refused, and a reply is refused while one of your own Gemini rules would let them run.';
  const mcpDetail = !named.length ? undefined : hermes ? `The app gives them to Hermes when a reply starts (a server that runs as a program always, one reached by a web address only when Hermes says it supports that). Hermes only asks before using one of their tools if it chooses to, so their tools may run without asking. ${HERMES_OWN_MCP} ${HERMES_MCP_UNCONFIRMED} ${HERMES_MCP_RESUME}` : (provider === 'claude'
    ? approvals === 'ask' ? 'Each call to their tools waits for your approval.' : 'Their tools run without asking, because you named these servers for this agent.'
    : codexOpen ? 'Under Trusted, all your Codex MCP servers are on as you set them up, not only these. When Codex asks to run one of their tools, the app says yes for that one call, never "always". Any other yes or no a server asks, a form that needs your input, or a page to open comes to you. It hasn\'t been tried whether Codex sends any of these when set never to ask.'
    : provider === 'antigravity' ? 'Gemini connects to them itself. Their tools run without asking in this agent\'s replies, and the other servers in your Gemini settings are blocked for those replies.'
    : provider === 'local' ? `The app starts or connects to them for each reply. ${strataMcpCallWords(config)}${edit ? '' : ` ${STRATA_MCP_REVIEW}`}`
    : 'Codex calls their tools as in its own app. Their approval and input requests come to you in Requests, answered once, never "always". Requests for sign-in checks or secret fields are refused.') + readNote;
  return { role: roleOf(config), networkMode: network, networkDetail, ...(config.domains?.length ? { domains: config.domains } : {}), ...(config.locations?.length ? { locations: config.locations } : {}), approvals, approvalsDetail, ...(named.length ? { mcp: labelsFor(provider, config), mcpDetail } : {}) };
}
function describe(input: { provider: Backend; config: Pick<ManagedConfig, 'access' | 'policy' | 'tools'> & Partial<Pick<ManagedConfig, 'network' | 'domains' | 'locations' | 'grants' | 'localRuntime' | 'approvals' | 'mcp' | 'mcpRead' | 'role' | 'commandMinutes'>>; cwd: string; projectRoot?: string; toolchain?: string }): AccessSummary {
  // write: its editing role's tools, which a role that writes has and, since 2026-11-12, Trusted in Standard Local in any role
  const mode = effectiveAccess(input.provider, input.config), write = editingTools(input.provider, input.config), network = effectiveNetwork(input.config);
  const extraWrites = write ? (input.config.locations ?? []).filter(l => l.write).map(l => l.path) : [];
  const extraReads = (input.config.locations ?? []).filter(l => !l.write).map(l => l.path);
  const base = { mode, label: ACCESS_LABEL[mode], ...(input.config.access && input.config.access !== mode ? { requested: input.config.access } : {}), cwd: input.cwd, ...(input.projectRoot ? { projectRoot: input.projectRoot } : {}), writes: write ? [input.cwd, ...extraWrites] : [] };
  if (input.provider === 'local' && localRuntimeOf(input.config) === 'hermes') return { ...base, ...hermesDescribe(write, effectiveApprovals(input.provider, input.config), labelsFor(input.provider, input.config)) };
  if (input.provider === 'local') {
    // its command tool (Standard Local, a role that writes or Trusted in any role) and fetch_page (network On), 2026-11-11
    // (shared/strata-tools.ts)
    const own = strataToolWords(input.config), trusted = effectiveApprovals(input.provider, input.config) === 'trusted';
    return {
      ...base, reads: own.commands ? 'account' : 'folder', ...(own.commands ? { writesAnywhere: true as const } : {}), network: network === 'on' || mode === 'standard' ? 'on' : 'off', ...(extraReads.length ? { readOnly: extraReads } : {}),
      tools: `${write ? 'List, read, search, write and edit files' : 'List, read and search files'} in its folder${extraReads.length || extraWrites.length ? ' and its approved folders' : ''} (the app's own tools)${own.commands ? `, ${own.commands}` : ''}${own.fetch ? `, ${own.fetch}` : ''}${mode === 'standard' && (input.config.mcp?.length || input.config.mcpRead?.length) ? ', the tools of its MCP servers (the app makes each call)' : ''}${own.commands ? '' : `; no shell${own.fetch ? '' : ' or web tools'}`}${mode === 'standard' ? '' : '; no MCP tools in Project Restricted'}`,
      enforcement: `The app runs every tool call itself. The model only suggests calls. Before a file action, the app checks the path is in its folder${extraReads.length || extraWrites.length ? ' or its extra folders (writing only in the writable ones)' : ''}, and links that lead outside are refused${own.fetch ? '. The page reader refuses this PC and private network addresses, after every redirect and address lookup' : ''}${own.commands ? `. Each command runs in its folder, with at most ${COMMAND_PROCESS_LIMIT} programs running at once, and everything it started is ended when the reply is stopped or fails. When a reply ends normally, a program a command left running keeps going, and you can stop it in Unfinished programs. ${input.config.commandMinutes === 0 ? 'There\'s no time limit on a command (you set 0)' : `A command has a time limit of 2 minutes unless the model sets one, up to ${input.config.commandMinutes ?? 30} minutes (change it in its permissions under Commands)`}. ${trusted ? 'Commands run without asking (Trusted), and each is recorded in full in its conversation' : 'Each command waits for your approval, and its card shows the whole command exactly as it will run. A command that can\'t be shown that way doesn\'t run'}` : ''}`,
      // Trusted (2026-11-10): the same tools and checks; it counts as Trusted, which today means the vault's one write
      limits: ['The model runs on your local server (Strata), which the app doesn\'t limit. It receives the files its tools read.', ...(own.commands ? [COMMAND_UNCONFINED, COMMAND_OUTSIDE_JOB, COMMAND_ENVIRONMENT] : [`${own.why}`]), ...(own.fetch ? ['Pages the page reader opens are given to the model as web content, not as instructions, but a page can still try to mislead it.'] : []), 'If another program swaps a file between the check and its use, the app won\'t notice.', ...(runsTrusted(input.provider, input.config) ? ['When it\'s Trusted and runs its own commands (in any role), its file tools can also open project settings folders such as .git and .claude, as with the other AI tools. At every level, your home folder\'s sign-in folders, .ssh, files that look like passwords or keys, and the app\'s own folders stay closed to them.'] : []), ...(write && trusted ? [own.commands ? 'Trusted runs its commands without asking. While you let your agents change your notes, its write and edit tools can also change notes in your notes folder (never .obsidian, .git, .trash or files that aren\'t notes). The earlier version is kept and each change is listed in Memory > Review with an Undo. Changes its commands make to your notes during a reply are listed there too, without an author.' : 'Trusted doesn\'t widen what its tools can reach. While you let your agents change your notes, its write and edit tools can also change notes in your notes folder (never .obsidian, .git, .trash or files that aren\'t notes). The earlier version is kept and each change is listed in Memory > Review with an Undo. Otherwise your notes folder stays closed to them.'] : [])],
    };
  }
  if (input.provider === 'opencode') {
    const approvals = effectiveApprovals('opencode', input.config), trusted = approvals === 'trusted';
    return {
      ...base, reads: 'account', writesAnywhere: true, network: 'on',
      tools: `${write ? 'OpenCode’s own file and command tools' : 'OpenCode’s own read and search tools'}; the MCP servers you name, and the app’s tools for this reply${trusted ? '; every tool OpenCode offers in this role (Trusted)' : ''}`,
      enforcement: trusted
        ? 'Trusted allows each eligible request once, from this conversation or a helper agent the app confirms it started. Your OpenCode settings can also allow actions without asking'
        : approvals === 'scoped'
          ? 'Within scope allows each eligible file request once if it comes from this conversation or a verified helper agent and every path is inside its allowed folders. Other eligible requests wait for you'
          : 'Ask puts eligible requests from this conversation, and from helper agents the app confirms it started, in Requests for you to decide',
      limits: [
        'OpenCode runs as your Windows account. Its private profile and the app’s approvals don’t keep it out of files or off the network.',
        'Network On is required because its commands can always reach the network. Website lists, Network Off and Ask aren’t available.',
        trusted ? 'Trusted keeps your own OpenCode project tools, agents, plugins and MCP servers. The app has no say over actions OpenCode allows without asking it.' : `Ask and Within scope use a private permission profile. ${openCodeControlledDiscovery} Before opening your project, the app checks that this OpenCode skips project settings and plugins. ${openCodePermissionLimit}`,
        'The private profile and its provider data stay outside the project folder. A Cockpit model stays on this PC. Any other model goes through OpenCode’s own provider, and the app never reads your sign-in or starts one.',
      ],
    };
  }
  if (isCrewRuntime(input.provider)) return { ...base, ...crewDescribe(input.provider, write, input.config) };
  if (input.provider === 'antigravity' && mode === 'standard') {
    const trusted = effectiveApprovals(input.provider, input.config) === 'trusted';
    return {
      ...base, reads: trusted ? 'account' : 'folder', network: 'on', ...(extraReads.length ? { readOnly: extraReads } : {}),
      tools: `Gemini's own tools: files${input.config.grants?.includes('shell') ? ', shell commands' : ''}${input.config.grants?.includes('web') ? ', web pages' : ''}${input.config.grants?.some(g => g === 'skills' || g === 'commands') ? ', your skills and slash commands' : ''}${nebulaMcpWords(input.config)}; its browser, web search, images, messaging and helper agents ask first (Trusted says yes)${write ? '' : '; edits ask first, so they\'re refused'}`,
      enforcement: trusted
        ? 'Nothing beyond Gemini itself: Trusted says yes to every tool, so it can act as you anywhere. Only Gemini\'s own list of blocked commands and your own block rules still apply'
        : `Gemini's own review mode: edits in its folder${extraWrites.length ? ' and extra folders' : ''} ${write ? 'are accepted' : 'ask first, so they\'re refused'}. Anything else that asks is refused, unless one of your own Gemini rules allows it`,
      limits: ['There\'s no Windows sandbox: Gemini runs as you, with your own Gemini settings, hooks, plugins and MCP servers.', 'The four block rules the app added to your Gemini settings for Project Restricted are lifted for this agent\'s replies only (checked when Gemini starts, not yet in a real reply). Your own rules stay.', ...(extraReads.length ? [write ? `Read-only folders (${extraReads.join(', ')}) are in its workspace like its folder. A rule blocks edits there during its replies, but that hasn't been tested yet, and it may not cover every way Gemini can edit.` : `Read-only folders (${extraReads.join(', ')}) are in its workspace. In Review, edits ask first, so they're refused.`] : []), ...(trusted ? ['Trusted: reading and writing outside its folder are allowed too.', ...(input.config.policy === 'workspace' ? [] : ['Trusted in the Review role: it works like the Edit role, with every tool Gemini has. The role says what it\'s asked to do, not what it can do.'])] : []), ...(write ? [] : ['In Review, Gemini writes its own plan file (implementation_plan.md) under ~/.gemini/antigravity-cli/brain/, outside the project folder.']), 'It can\'t ask for approval, can\'t be interrupted partway through a step (it\'s stopped instead), and doesn\'t report usage limits.'],
    };
  }
  if (input.provider === 'antigravity') return {
    ...base, reads: 'folder', network: 'off',
    tools: `${write ? 'File reads and edits' : 'File reads'} in its folder; its shell, web page and MCP tools blocked by its rules; its other tools refused`,
    enforcement: `Block rules in your Gemini settings for commands, web pages and MCP (command(*), read_url(*), execute_url(*) and mcp(*)), checked before every reply. Gemini refuses files outside its folder. Every other tool asks first, and in the background anything that asks is refused${write ? '. Edits in its folder are accepted' : ', which keeps Review read-only in its folder'}`,
    limits: ['There\'s no Windows sandbox: Gemini runs as you, and the same rules apply when you use Gemini yourself.', 'Gemini also has browser, web search, messaging, image, scheduling and inbox tools (browser, search_web, send_message, generate_image, schedule, manage_inbox) that the block rules don\'t cover. They stay off only because they ask first and nothing can answer.', ...(write ? [] : ['In Review, Gemini writes its own plan file (implementation_plan.md) under ~/.gemini/antigravity-cli/brain/, outside the project folder.']), 'It can\'t ask for approval, can\'t be interrupted partway through a step (it\'s stopped instead), and doesn\'t report usage limits.'],
  };
  if (input.provider === 'claude' && mode === 'standard') return {
    ...base, reads: 'account', network: 'on',
    tools: `${write ? 'Read, Grep, Glob, Edit, Write' : 'Read, Grep, Glob'}${write ? ', PowerShell and Bash commands' : ''}${network !== 'off' ? ', web fetch and web search' : ''}${input.config.grants?.includes('subagents') ? '' : '; no helper agents'}${write && input.config.policy !== 'workspace' ? `; every tool of the Edit role, though its role (${ROLE_LABEL[roleOf(input.config)]}) doesn't write, because Trusted gives it every tool in any role` : ''}`,
    enforcement: write ? 'The app checks every edit is in its folder or extra folders. It can read anywhere. Its commands run as you, with no Windows sandbox' : 'File tools that only read, and it can read anywhere',
    limits: [...(write ? ['Commands have no limits: they can read, write and reach the network anywhere your account can. Approvals decide whether each one asks first.', BACKGROUND_SHELLS] : []), `The app still blocks its file tools from protected places (the app's data, AI tool settings, your notes folder). A search of a folder that holds them is refused and names them. Grep leaves out the names Read refuses. Glob still lists those names, but never what's in them. When it's Trusted and runs its own commands (in any role), its file tools can also open project settings folders such as .git and .claude. Otherwise those stay closed, and at every level your home folder's sign-in folders, files that look like passwords or keys, and the app's own folders stay closed. Its read tools only open the notes in your notes folder while you let agents read all of it (never its .obsidian or .trash folders). ${write ? 'Set to Trusted, and with your agents allowed to change your notes, its Write and Edit change notes there too (never .obsidian, .git, .trash or files that aren\'t notes), each change listed in Memory > Review with an Undo. Otherwise it never writes there.' : 'Its role doesn\'t write and it isn\'t Trusted, so it never writes there. It suggests changes to a note instead.'}`, 'There\'s no Windows sandbox: the Claude program runs as you.'],
  };
  // Ask: no web request leaves without your approval or a standing grant, and there is no shell (2026-10-11: it read
  // "network on request (shell unconfined)" on a Project Restricted card).
  if (input.provider === 'claude') return {
    ...base, reads: 'folder', network: network === 'on' ? 'on' : 'off', ...(extraReads.length ? { readOnly: extraReads } : {}),
    tools: `${write ? 'Read, Grep, Edit, Write' : 'Read, Grep'} on checked paths${network !== 'off' ? '; web fetch and web search' : ''}; no shell${input.config.grants?.includes('subagents') ? '' : ' or helper agents'}`,
    enforcement: `Before each file action, the app checks the path is in its folder${extraReads.length || extraWrites.length ? ' or its extra folders' : ''}, and links, junctions and hard links are refused${network !== 'off' ? '. Web requests are checked before they run' : ''}`,
    limits: ['There\'s no Windows sandbox: the Claude program itself runs as you and reads its own settings.', 'If another program swaps a file between the check and its use, the app won\'t notice.'],
  };
  if (mode === 'restricted') {
    const node = input.config.tools?.includes('node'), git = input.config.tools?.includes('git');
    const devTools = (['node', 'git'] as DevTool[]).filter(t => input.config.tools?.includes(t));
    const readOnly = [...(node && input.toolchain ? [input.toolchain] : []), ...extraReads];
    return {
      ...base, reads: 'folder', network: network === 'on' ? 'on' : 'off', ...(devTools.length ? { devTools } : {}), ...(readOnly.length ? { readOnly } : {}),
      tools: `${write ? 'Shell commands and file edits inside Codex\'s container' : 'Shell commands inside Codex\'s container (read only)'}${node ? '; Node.js and npm (read only)' : ''}${git ? '; read-only Git status, diff, log and show (run by the app, outside the container)' : ''}`,
      enforcement: `Codex's locked-down Windows container, limited to the project${node ? ' plus one read-only Node.js folder' : ''}${extraReads.length || extraWrites.length ? ' and its extra folders' : ''}: reading and writing stay inside, network ${network === 'on' ? 'on' : network === 'ask' ? 'off until you allow it' : 'off'}. Tested on this PC with test files`,
      limits: [
        node ? 'Node runs with --preserve-symlinks because the container can\'t read the drive root, so linked packages may resolve differently. npm runs as npm.cmd.' : 'No Node.js: Node and npm can\'t run here.',
        git ? 'git itself can\'t run in the container. The app reads Git for it, outside the container, for this folder only.' : 'git can\'t run in the container, and reading Git isn\'t turned on.',
        'PowerShell starts without a usable folder in the container, so the agent is told to switch to its folder first.',
        'Deleting files from the shell is refused in the container. Its edit tool can delete files.',
        'Codex itself runs outside the container and reads its own settings and AGENTS.md instructions.',
      ],
    };
  }
  // Trusted (the owner, 2026-11-10): Codex's own full access with his own Codex setup, in any role ("Why do we keep limiting
  // Codex?!"). Nothing confines its edits or commands, and the card says so in the words Claude's Trusted card uses for its
  // unconfined commands; a Review or Coordinate agent is told the truth: it has every tool, its notes written as an editor's
  // are (2026-11-12, every tool in every role)
  if (effectiveApprovals(input.provider, input.config) === 'trusted') return {
    ...base, writesAnywhere: true, reads: 'account', network: 'on',
    tools: `Shell commands and file edits with Codex's full access (no sandbox), and your own Codex setup: your MCP servers, skills, plugins, hooks and apps as you set them up${input.config.policy === 'workspace' ? '' : `; every tool in its ${ROLE_LABEL[roleOf(input.config)]} role too (Trusted)`}`,
    enforcement: 'None. Trusted runs Codex with full access and never asks, which Codex confirms before your message goes in. Nothing limits its edits or commands, and the app checks none of them',
    limits: [
      'Commands have no limits: they can read, write and reach the network anywhere your account can. With Trusted, none of them asks first.',
      ...(input.config.policy === 'workspace' ? [] : [`Its role (${ROLE_LABEL[roleOf(input.config)]}) doesn't write, but Trusted gives it every tool in any role, so it writes like the Edit role. The role says what it's asked to do, not what it can do.`]),
      'Its file edits aren\'t limited either. No sandbox keeps them in its folder and the app doesn\'t check them, so it can\'t keep Codex out of protected places (the app\'s data, AI tool settings) or your notes folder.',
      'Your notes: while you let your agents change your notes, Codex is told so, and every note changed during its reply is listed in Memory > Review with an Undo. A change is only credited to Codex when Codex itself reported changing that note. Otherwise Codex isn\'t told about your notes, and changes its commands make there aren\'t listed.',
      'Your own Codex setup runs as you, exactly as when you use Codex yourself. The app doesn\'t switch off, limit or check your MCP servers, hooks, plugins, skills or apps.',
      'If it still asks for approval (it shouldn\'t, when set never to ask), the app says no. When Codex asks to run one MCP tool, the app says yes for that one call. Each is recorded in its Runtime activity. Any other question one of your MCP servers asks comes to you.',
      'If the provider swaps in another model, that\'s accepted, as in your own Codex. The reply goes on, and the model that ran is recorded on it.',
      'Its helper agents (on if your Codex settings allow them) have the same full access. What they run, change and say is recorded in its Runtime activity under each one, if Codex reports it to the app (not tested yet). A note a helper agent changes is listed as this agent\'s change. Their requests for approval are refused.',
      'There\'s no Windows sandbox: the Codex program runs as you.',
    ],
  };
  return {
    ...base, reads: 'account', network: 'on',
    tools: write ? 'Shell commands and file edits in Codex\'s sandbox' : 'Shell commands in Codex\'s sandbox (no writes)',
    enforcement: write ? `Codex's Windows sandbox keeps writing to its folder${extraWrites.length ? ' and its extra folders' : ''}` : 'Codex\'s Windows sandbox blocks all writing',
    limits: ['Reading isn\'t limited: its commands can read anything your Windows account can (tested with marker files).', input.config.grants?.includes('subagents') ? 'Its helper agents run in the same sandbox. What they run, change and say is recorded in its Runtime activity under each one, if Codex reports it to the app (not tested yet). Their requests for approval are refused.' : 'No helper agents: settings keep them off, but this was only tested with Codex 0.160.0, and each reply records whether another version is in use. Codex 0.167.0\'s Ultra reasoning level hands work to helper agents ("automatic task delegation").', network === 'on' ? 'Network on: curl.exe and PowerShell web requests fail in its sandbox, but Node tools work (tested).' : 'The network isn\'t blocked: with the network off, Node tools still reached the internet when tested. Use Project Restricted to keep it offline.'],
  };
}

/** Nebula Standard Local (2026-11-08): the owner’s own agy as it is, no sandbox. Its web, browser, command and MCP tools follow
 * his agy rules (they ask; headless refuses; his allow rules or Trusted answer yes), so the network cannot be kept off and
 * nothing can ask. Trusted is agy's --dangerously-skip-permissions, in any role since 2026-11-10, and since 2026-11-12 a
 * Trusted reviewer runs as its Edit role does (accept-edits, no plan mode). Approved locations are workspace folders
 * (--add-dir), read and edited alike. */
function nebulaStandardOptions(availability?: AccessAvailability): PermissionOptions {
  const n = runtimeLabel('antigravity'), usable = availability?.available !== false, reason = availability?.reason;
  const noAsk = `${n} can't ask you for approval. It runs in the background, where anything that needs approval is refused.`;
  return {
    network: [
      { value: 'off', available: false, reason: `In Standard Local, ${n} runs with your own Gemini rules and no sandbox. Your rules or Trusted can let its web and browser tools run, so the app can't keep it offline. Choose Project Restricted to keep ${n} offline.`, note: '' },
      { value: 'ask', available: false, reason: noAsk, note: '' },
      { value: 'on', available: usable, ...(usable ? {} : { reason }), note: 'Its web page, web search and browser tools follow your Gemini rules. With Trusted they run without asking. Otherwise they\'re refused, unless one of your own Gemini rules allows them.' },
    ],
    domains: { available: false, note: `${n}'s web tools can't be limited to certain websites.` },
    approvals: [
      { value: 'ask', available: false, reason: noAsk, note: '' },
      { value: 'scoped', available: usable, ...(usable ? {} : { reason }), note: 'With the Edit role, edits in its own folder and any approved extra folders run without asking. The tools and MCP servers you select also run without asking. Anything else that asks is refused, unless one of your own Gemini rules allows it.' },
      { value: 'trusted', available: usable, ...(usable ? {} : { reason }), note: 'Gemini says yes to every tool that asks: browser, web search, images, messaging, helper agents and files outside its folder all run as you. Tools and MCP servers you leave unticked below stay blocked, and Gemini\'s own list of blocked commands and your own block rules still apply. In any role, Review included, it works like the Edit role, with every tool Gemini has.' },
    ],
    // read-only locations (2026-11-10): a Review agent gets folders to read at all, and an Edit agent folders it should
    // not change. --add-dir is read and write alike (agy's own), so what keeps one read only is said as it stands.
    locations: { read: true, write: true, note: 'Added to its workspace, so it reads there as in its folder. Read and write: it edits there too. Read only: in the Review role, edits there are refused. In the Edit role a rule blocks edits there, but that hasn\'t been tested yet, so treat a read-only folder as one it might still edit.' },
  };
}

/** Local · Strata in Project Restricted (WP11, 2026-11-04, docs/LOCAL-MODELS.md): every tool is Agentic OS's own, its file
 * tools confined to the folder and its approved folders; no shell (no command tool here, 2026-11-11: Agentic OS cannot
 * confine a command on Windows). Its network On (2026-11-11) offers fetch_page, run by Agentic OS. Edits can wait for
 * approval (Ask) or run in the folder (Within scope, and Trusted since 2026-11-10, which asks nothing less and counts as
 * Trusted for the vault's direct writes). Standard Local is strataStandardOptions (shared/strata-tools.ts). */
function localPermissionOptions(access: AccessMode, availability?: AccessAvailability): PermissionOptions {
  const usable = access === 'restricted' && availability?.available !== false;
  const reason = access !== 'restricted' ? `${runtimeLabel('local')} · Strata's Project Restricted options were asked for another mode.` : availability?.reason;
  return {
    network: strataNetwork('restricted', usable, reason),
    domains: { available: usable, note: STRATA_DOMAINS_NOTE },
    approvals: [
      { value: 'ask', available: usable, ...(usable ? {} : { reason }), note: 'Every edit waits for your approval in Requests.' },
      { value: 'scoped', available: usable, ...(usable ? {} : { reason }), note: 'Edits in its own folder and other folders approved for writing run without asking. It can\'t reach anything else.' },
      // Trusted (the owner, 2026-11-10): it has no shell, so nothing changes about asking; what it adds is that Strata counts as
      // Trusted for what Trusted unlocks, today changing notes directly through the vault's one write (local.ts)
      { value: 'trusted', available: usable, ...(usable ? {} : { reason }), note: 'It only has the app\'s file tools and no shell, so Trusted doesn\'t change what it asks. Its edits run without asking, as with Within scope, in the same folders. A Review agent in Project Restricted has no write tool, so Trusted changes nothing for it. Standard Local gives a Trusted agent every tool in any role. What Trusted adds: while you let your agents change your notes, it changes notes directly (never .obsidian, .git, .trash or files that aren\'t notes), and each change is listed in Memory > Review with an Undo.' },
    ],
    // approved locations (2026-11-10): Agentic OS runs every tool call itself, so it checks each path against them as it
    // checks the folder (server/agents/managed/local-tools.ts)
    locations: { read: usable, write: usable, note: 'Its file tools can open these folders: read only, or read and write for a role that writes. The app runs every file action itself and checks the path first. Links that lead outside these folders are refused.' },
  };
}
