/**
 * Connections (upgrade plan 4b.1, 2026-11-10): the one place where something is attached to Agentic OS, shown with what
 * it may see and do, and switched off again. Three kinds: skills (packaged instructions and scripts an AI coding tool
 * loads), assistants (external assistants that reach the app through its MCP gateway with a scoped key) and data sources
 * (feeds first; mail and drive later through connectors the owner already runs, never through a login the app holds:
 * "link, never take"). They are one mechanism, not three features: a small manifest says what a connection is, where it
 * came from, what it needs and what it may read and do, and the registry says whether it is on and for whom.
 *
 * A declaration that is missing or not understood is read the most cautious way: it may read anything it can reach, run
 * scripts, use the network and send, write and start. Each such field is listed in the manifest's `assumed`, and the
 * page says it was assumed, never that it was declared.
 */
import type { ConnectionBasis, ConnectionLevel, ConnectionOf } from './trust.js';
import { HERMES_MCP_RESUME, HERMES_MCP_UNCONFIRMED, HERMES_OWN_MCP } from './local-runtimes.js';

export const CONNECTION_SCHEMA = 1;
export const CONNECTION_KINDS = ['skill', 'assistant', 'source'] as const;
export type ConnectionKind = (typeof CONNECTION_KINDS)[number];
export const CONNECTION_KIND_LABEL: Record<ConnectionKind, string> = { skill: 'Skills', assistant: 'Assistants', source: 'Data sources' };
/** What a kind with nothing in it yet says: no controls, only what will come. */
export const CONNECTION_KIND_COMING: Record<ConnectionKind, string> = {
  skill: 'No skills found in your AI tools.',
  assistant: 'No outside assistant is connected yet. An assistant reaches Lattice Aspect through its MCP server, with a key that only allows what you choose. Add one here.',
  source: 'No feeds yet. The AI news reader reads the feeds listed here. Mail and drive will come later through tools you already use, never through a sign-in Lattice Aspect keeps.',
};

export type ConnectionOrigin = { type: 'folder'; path: string } | { type: 'git'; url: string; ref?: string } | { type: 'built-in'; note?: string };
export interface ConnectionNeeds { runtimes: string[]; tools: string[]; connectors: string[] }
/** What it may read: nothing, the project it works in, named areas of the vault, or (the cautious reading) anything it can reach. */
export type ReadScope = 'nothing' | 'project' | 'vault' | 'anything';
export const ACTS = ['send', 'write', 'start'] as const;
export type Act = (typeof ACTS)[number];
export interface ConnectionPowers { reads: ReadScope; vaultAreas: string[]; scripts: boolean; network: boolean; acts: Act[] }
export type PowerField = 'reads' | 'scripts' | 'network' | 'acts';
export const POWER_FIELDS: readonly PowerField[] = ['reads', 'scripts', 'network', 'acts'];

export interface ConnectionManifest {
  schema: typeof CONNECTION_SCHEMA;
  id: string;
  kind: ConnectionKind;
  name: string;
  /** One line. */
  description: string;
  version: string;
  origin: ConnectionOrigin;
  needs: ConnectionNeeds;
  may: ConnectionPowers;
  /** The fields of `may` that were missing or not understood, and so were given their most cautious reading. */
  assumed: PowerField[];
}

/** The most cautious reading of every power. */
export const CAUTIOUS: ConnectionPowers = { reads: 'anything', vaultAreas: [], scripts: true, network: true, acts: [...ACTS] };

export const CONNECTION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9:._@-]{0,199}$/;
const str = (v: unknown, max: number): string | undefined => (typeof v === 'string' && v.trim() ? v.replace(/\s+/g, ' ').trim().slice(0, max) : undefined);
const strings = (v: unknown, max = 20): string[] => (Array.isArray(v) ? v.map((x) => str(x, 120)).filter((x): x is string => !!x).slice(0, max) : []);

function origin(raw: unknown): ConnectionOrigin | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const o = raw as Record<string, unknown>;
  if (o.type === 'folder') { const p = str(o.path, 1024); return p ? { type: 'folder', path: p } : undefined; }
  if (o.type === 'git') { const url = str(o.url, 1024), ref = str(o.ref, 200); return url ? { type: 'git', url, ...(ref ? { ref } : {}) } : undefined; }
  if (o.type === 'built-in') { const note = str(o.note, 200); return { type: 'built-in', ...(note ? { note } : {}) }; }
  return undefined;
}

/** `may` as declared, each field that is missing or not understood given its cautious reading and named in `assumed`. */
export function readPowers(raw: unknown): { may: ConnectionPowers; assumed: PowerField[] } {
  const o = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const may: ConnectionPowers = { ...CAUTIOUS, vaultAreas: [], acts: [...CAUTIOUS.acts] }, assumed: PowerField[] = [];
  const r = o.reads;
  if (r === 'nothing' || r === 'project' || r === 'anything') may.reads = r;
  else if (r && typeof r === 'object' && !Array.isArray(r) && strings((r as { vault?: unknown }).vault).length) { may.reads = 'vault'; may.vaultAreas = strings((r as { vault?: unknown }).vault); }
  else assumed.push('reads');
  if (typeof o.scripts === 'boolean') may.scripts = o.scripts; else assumed.push('scripts');
  if (typeof o.network === 'boolean') may.network = o.network; else assumed.push('network');
  if (Array.isArray(o.acts) && o.acts.every((a) => (ACTS as readonly unknown[]).includes(a))) may.acts = ACTS.filter((a) => (o.acts as unknown[]).includes(a));
  else assumed.push('acts');
  return { may, assumed };
}

/**
 * A manifest from anything that claims to be one. Refused (no manifest, with the reasons) without a schema this build
 * reads, an id, a known kind, a name or an origin. Powers are never refused: what is missing is assumed, cautiously.
 */
export function validateManifest(raw: unknown): { manifest?: ConnectionManifest; problems: string[] } {
  const problems: string[] = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { problems: ['A manifest must be a set of fields.'] };
  const o = raw as Record<string, unknown>;
  if (o.schema !== CONNECTION_SCHEMA) problems.push(typeof o.schema === 'number' && o.schema > CONNECTION_SCHEMA ? `It was made for a newer Lattice Aspect (schema ${o.schema}); this one reads schema ${CONNECTION_SCHEMA}.` : `"schema" must be ${CONNECTION_SCHEMA}.`);
  const id = typeof o.id === 'string' && CONNECTION_ID_RE.test(o.id) ? o.id : undefined;
  if (!id) problems.push('"id" must be letters, digits and : . _ @ -, up to 200 characters.');
  const kind = (CONNECTION_KINDS as readonly unknown[]).includes(o.kind) ? (o.kind as ConnectionKind) : undefined;
  if (!kind) problems.push(`"kind" must be one of ${CONNECTION_KINDS.join(', ')}.`);
  const name = str(o.name, 120);
  if (!name) problems.push('"name" is missing.');
  const from = origin(o.origin);
  if (!from) problems.push('"origin" must be a folder (path), a git address (url) or built-in.');
  if (problems.length || !id || !kind || !name || !from) return { problems };
  const needs = o.needs && typeof o.needs === 'object' ? (o.needs as Record<string, unknown>) : {};
  const { may, assumed } = readPowers(o.may);
  return {
    manifest: { schema: CONNECTION_SCHEMA, id, kind, name, description: str(o.description, 300) ?? '', version: str(o.version, 40) ?? 'unversioned', origin: from, needs: { runtimes: strings(needs.runtimes), tools: strings(needs.tools), connectors: strings(needs.connectors) }, may, assumed },
    problems,
  };
}

/** What a connection may see and do, in plain words, one line each; an assumed field says so. */
export function powerWords(m: Pick<ConnectionManifest, 'may' | 'assumed'>): string[] {
  const note = (f: PowerField, text: string) => (m.assumed.includes(f) ? `${text} (not declared, so assumed)` : text);
  const { may } = m;
  const reads = may.reads === 'nothing' ? 'Reads nothing of yours' : may.reads === 'project' ? 'Reads the project it works in' : may.reads === 'vault' ? `Reads these vault areas: ${may.vaultAreas.join(', ')}` : 'May read anything it can reach';
  const acts = may.acts.length ? `Can ${may.acts.join(', ')}` : 'Can\'t send, write or start anything';
  return [note('reads', reads), note('scripts', may.scripts ? 'Runs scripts' : 'Runs no scripts'), note('network', may.network ? 'Uses the network' : 'No network'), note('acts', acts)];
}

export const originWords = (o: ConnectionOrigin): string => (o.type === 'folder' ? `Folder ${o.path}` : o.type === 'git' ? `Git ${o.url}${o.ref ? ` (${o.ref})` : ''}` : `Built in${o.note ? `: ${o.note}` : ''}`);

/** Who a connection is on for. Everyone, or any agent, team or project named here. */
export interface ConnectionScope { everyone: boolean; agents: string[]; teams: string[]; projects: string[] }
export const EVERYONE: ConnectionScope = { everyone: true, agents: [], teams: [], projects: [] };
/** Who is asking: one agent, in a project, perhaps working for a team. */
export interface ConnectionWho { agentId?: string; teamId?: string; projectId?: string }

/** Where the app put a skill it installed (4b.2): what remove matches before it deletes anything. */
export interface InstallRecord {
  runtime: string;
  level: 'user' | 'project';
  projectId?: string;
  /** The skill's folder as installed. */
  folder: string;
  /** sha256 over its files' relative paths and bytes, as installed. */
  hash: string;
  at: string;
  by: string;
}

export interface ConnectionRecord {
  id: string;
  manifest: ConnectionManifest;
  on: boolean;
  scope: ConnectionScope;
  /** When and by whom it was last turned on. */
  onSince?: string;
  onBy?: string;
  updatedAt: string;
  installed?: InstallRecord;
}

export type ConnectionChangeKind = 'added' | 'on' | 'off' | 'scope' | 'installed' | 'removed' | 'issued' | 'rotated' | 'revoked' | 'changed';
export interface ConnectionChange { at: string; by: string; id: string; name: string; change: ConnectionChangeKind; summary: string }

/** Whether a connection applies to one agent, project and team: it is on, and on for everyone or for one of them. */
export function connectionApplies(r: Pick<ConnectionRecord, 'on' | 'scope'>, who: ConnectionWho): boolean {
  if (!r.on) return false;
  const s = r.scope;
  return s.everyone || (!!who.agentId && s.agents.includes(who.agentId)) || (!!who.teamId && s.teams.includes(who.teamId)) || (!!who.projectId && s.projects.includes(who.projectId));
}

export const SCOPE_MAX = 200;
/** A scope from a request: lists of ids, each kept short and the lists bounded. Undefined when it is not one. */
export function readScope(raw: unknown): ConnectionScope | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  if (typeof o.everyone !== 'boolean') return undefined;
  const ids = (v: unknown) => (Array.isArray(v) ? [...new Set(v.filter((x): x is string => typeof x === 'string' && /^[A-Za-z0-9_.:-]{1,160}$/.test(x)))].slice(0, SCOPE_MAX) : []);
  return { everyone: o.everyone, agents: ids(o.agents), teams: ids(o.teams), projects: ids(o.projects) };
}

/** Who it is on for, in words, with names where the page knows them. */
export function scopeWords(r: Pick<ConnectionRecord, 'on' | 'scope'>, names: (kind: 'agent' | 'team' | 'project', id: string) => string = (_k, id) => id): string {
  if (!r.on) return 'Off';
  const s = r.scope;
  if (s.everyone) return 'On for everyone';
  const parts = [...s.projects.map((id) => `project ${names('project', id)}`), ...s.teams.map((id) => `team ${names('team', id)}`), ...s.agents.map((id) => `agent ${names('agent', id)}`)];
  return parts.length ? `On for ${parts.join(', ')}` : 'On for no one yet';
}

/** A skill as the page shows it (4b.2): which tool loads it, from where, its files and what a plain scan of them found. */
export interface SkillFile { path: string; bytes: number; script: boolean }
export interface SkillScan {
  /** Files that are scripts or programs by their name or first line. */
  scripts: string[];
  /** Lines in its text that mention the network (fetch, curl, http and the like). */
  network: string[];
  /** Lines that mention running shell commands. */
  shell: string[];
}
export interface SkillFacts {
  runtime: string;
  level: 'user' | 'project' | 'built-in';
  projectId?: string;
  folder: string;
  files: SkillFile[];
  /** More files than were listed. */
  moreFiles: number;
  bytes: number;
  scan: SkillScan;
  /** The first lines of its instructions (SKILL.md), front matter left out. */
  firstLines: string[];
}
export const SCAN_NOTE = 'A plain scan of its files for scripts and for mentions of the network and shell commands. It is not a guarantee: a skill can do what its text does not say.';

/** Per runtime: whether Agentic OS can read and place its skills, where, and whether it can choose them per session. */
export interface SkillRuntimeSupport {
  runtime: string;
  label: string;
  supported: boolean;
  /** How the folder convention was confirmed, or why it is not supported yet. */
  how: string;
  userFolder?: string;
  projectFolder?: string;
  /** True where Agentic OS chooses which skills a session gets (its own managed agents); otherwise a skill is on for every session of that tool. */
  perSession: boolean;
  perSessionNote: string;
}

/**
 * Assistants (4b.3): what each gateway scope allows, in plain words, grouped. The names are the gateway's tool names
 * (server/mcp-gateway/contracts.ts; a test holds the two lists equal). `risky` ones start unticked in "add an assistant".
 */
export interface ScopeChoice { scope: string; group: string; allows: string; risky: boolean }
export const ASSISTANT_SCOPES: readonly ScopeChoice[] = [
  { scope: 'get_system_status', group: 'Read the state', allows: 'Whether Lattice Aspect is up, and its health list.', risky: false },
  { scope: 'list_agents', group: 'Read the state', allows: 'The list of Claude and Codex conversations and whether each is working.', risky: false },
  { scope: 'get_agent_status', group: 'Read the state', allows: 'One conversation\'s state, without its messages, prompts or commands.', risky: false },
  { scope: 'list_teams', group: 'Read the state', allows: 'The teams, with their task counts.', risky: false },
  { scope: 'list_active_tasks', group: 'Read the state', allows: 'One team\'s open tasks.', risky: false },
  { scope: 'get_task_status', group: 'Read the state', allows: 'One team task\'s state.', risky: false },
  { scope: 'get_usage_summary', group: 'Read the state', allows: 'The recorded Claude and Codex allowance readings and costs.', risky: false },
  { scope: 'get_recent_activity', group: 'Read the state', allows: 'Recent activity counts, without paths, commands or transcript text.', risky: false },
  { scope: 'list_conversations', group: 'Read conversations', allows: 'The list of team and shared conversations, with their titles.', risky: true },
  { scope: 'read_messages', group: 'Read conversations', allows: 'The full text of team and shared conversations.', risky: true },
  { scope: 'read_managed_messages', group: 'Read conversations', allows: 'The text of an agent\'s messages.', risky: true },
  // the vault tools (upgrade plan 2.3b): each note also needs your grant in the trust model, none by default
  { scope: 'vault_search', group: 'Read your notes', allows: 'Search your notes, only the ones you allow in Settings. None by default.', risky: true },
  { scope: 'vault_read', group: 'Read your notes', allows: 'Read a note, only one you allow. None by default.', risky: true },
  { scope: 'vault_list', group: 'Read your notes', allows: 'List the notes you allow. None by default.', risky: true },
  { scope: 'send_message', group: 'Send to team conversations', allows: 'Post into a team\'s conversation in its own name, which can wake that team\'s agents.', risky: true },
  { scope: 'send_managed_message', group: 'Send to one agent', allows: 'Message one agent, which can start it or pick it up again.', risky: true },
  { scope: 'orchestrate', group: 'Start or direct a team', allows: 'Lead a team as its Orchestrator once you make it one: create and start tasks within the limits you set.', risky: true },
  { scope: 'create_team', group: 'Start or direct a team', allows: 'Create a team of new agents (Project Restricted, network off); nothing is sent to them.', risky: true },
  { scope: 'add_team_members', group: 'Start or direct a team', allows: 'Add new agents to a team it created or leads.', risky: true },
  { scope: 'propose_workspace', group: 'Suggest workspaces', allows: 'Store a suggested workspace layout for you to open or ignore.', risky: true },
  { scope: 'voice_action', group: 'Voice actions', allows: 'Run Lattice Aspect actions for a request you made by voice; each change waits for your spoken yes.', risky: true },
  // Issues and Releases (package D, 2026-11-19): reading and changing are two scopes
  { scope: 'issues_read', group: 'Issues and releases', allows: 'Read your projects\' issues with their evidence excerpts, planned versions, builds, releases and what each instance runs.', risky: true },
  { scope: 'issues_write', group: 'Issues and releases', allows: 'File and update issues, link them to tasks or as blocking one another, and report fixes and checks in its own name; nothing is verified, built, installed or started by it.', risky: true },
];
export const ASSISTANT_SCOPE_GROUPS: readonly string[] = [...new Set(ASSISTANT_SCOPES.map((s) => s.group))];
/**
 * The gateway tools that act (upgrade plan 4b.5): what an assistant held to reading may not use. The gateway's own list of
 * tools that change something (server/mcp-gateway/contracts.ts WRITE_TOOL_NAMES; a test holds the two equal). Every
 * other tool of the gateway only reads.
 */
export const ASSISTANT_ACTING_SCOPES: readonly string[] = ['send_message', 'orchestrate', 'create_team', 'add_team_members', 'send_managed_message', 'voice_action', 'propose_workspace', 'issues_write'];
/** The longest a gateway key lasts (server/mcp-gateway/clients.ts). */
export const ASSISTANT_MAX_HOURS = 720;
/** A gateway client id: what the gateway's own issue function accepts. */
export const ASSISTANT_ID_RE = /^[a-z][a-z0-9-]{1,39}$/;
export const assistantConnectionId = (clientId: string): string => `assistant:${clientId}`;
/** A scope list in plain words, one line per group: "Read the state: …". An unknown name is shown as it is. */
export function scopeListWords(scopes: readonly string[]): string[] {
  const known = new Set(ASSISTANT_SCOPES.map((s) => s.scope));
  const groups = ASSISTANT_SCOPE_GROUPS.map((g) => ({ g, have: ASSISTANT_SCOPES.filter((s) => s.group === g && scopes.includes(s.scope)) })).filter((x) => x.have.length);
  const words = groups.map(({ g, have }) => `${g}: ${have.map((s) => s.allows.replace(/\.$/, '').replace(/^./, (c) => c.toLowerCase())).join('; ')}`);
  const unknown = scopes.filter((s) => !known.has(s));
  return unknown.length ? [...words, `Other: ${unknown.join(', ')}`] : words;
}

/** When a key lapses, in words, and how near that is: a warning inside a week, failing once lapsed (health/keys.ts). */
export function lapseWords(expiresAt: string, now: number): { text: string; state: 'ok' | 'warning' | 'failing' } {
  const t = Date.parse(expiresAt);
  if (!Number.isFinite(t)) return { text: 'Its expiry is not known.', state: 'warning' };
  const left = t - now, h = Math.abs(left) / 3_600_000, d = new Date(t), two = (n: number) => String(n).padStart(2, '0');
  const on = `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
  const span = h < 1 ? 'under an hour' : h < 48 ? `${Math.round(h)} hour${Math.round(h) === 1 ? '' : 's'}` : `${Math.round(h / 24)} days`;
  if (left <= 0) return { text: `Lapsed on ${on}, ${span} ago: the gateway refuses this key.`, state: 'failing' };
  return { text: `Lapses on ${on}, in ${span}.`, state: left <= 7 * 24 * 3_600_000 ? 'warning' : 'ok' };
}

/** An assistant as the page shows it (4b.3). Never a token, a hash or the registry's path. */
export interface AssistantFacts {
  clientId: string;
  /** Its scopes as the gateway published them, else as recorded when Agentic OS issued it; undefined when neither knows. */
  scopes?: string[];
  scopesFrom: 'gateway' | 'issued here' | 'unknown';
  /** From the gateway's published status only. */
  expiresAt?: string;
  /** In the gateway's last published list. */
  listed: boolean;
  /** Revoked from this page since the gateway last published its list. */
  revoked: boolean;
  /** What it may do through its key now (4b.5): the level the owner set, or read and act as its key allows (basis key). */
  level: ConnectionLevel;
  basis: ConnectionBasis;
}
export interface AssistantsGroup {
  /** The gateway's published status: fresh (written within twelve minutes), stale, or none at all. */
  status: 'fresh' | 'stale' | 'none';
  statusAt?: string;
  /** The gateway's private credentials folder exists, so a key can be issued. */
  canIssue: boolean;
  /** Where an assistant connects, and the header it sends (docs/MCP-GATEWAY.md). */
  address: string;
  header: string;
  maxHours: number;
}
/** What "add an assistant" and "rotate" answer, once. The token is in this answer and nowhere else. */
export interface AssistantKey {
  clientId: string;
  scopes: string[];
  expiresAt: string;
  token: string;
  address: string;
  /** The header to send, with the token in it. */
  header: string;
  /** A config entry to paste into an assistant that takes JSON. */
  config: string;
  /** Where the gateway's issue function wrote the token, and whether Agentic OS removed that file after reading it. */
  tokenFile: { path: string; removed: boolean };
  once: string;
}

/** A feed as the page shows it (4b.4): the news reader's own facts about it. */
export interface SourceFacts {
  url: string;
  feedKind: 'feed' | 'page';
  match?: string;
  /** When it last answered with items (the reader keeps this through a failure). */
  lastAnswered?: string;
  /** Why its last read failed. */
  failed?: string;
  count: number;
}
export interface SourcesGroup {
  /** The AI news module runs in this service. */
  module: boolean;
  /** "news": { "enabled": true } in data/config.json. */
  enabled: boolean;
  /** A change here reaches the running reader at once (otherwise it applies when the module next starts). */
  live: boolean;
  refreshMinutes: number;
  /** What to do when the module or the reader is off, in words. */
  turnOn?: string;
}
export const FEED_POWERS = { reads: 'nothing', scripts: false, network: true, acts: [] } as const;

/**
 * What an agent, or an assistant, can read and do through a connection at a level, in one or two sentences (upgrade plan
 * 4b.5: "shown in plain words before anything is attached"). reads: the tools the owner marked as reading, for an MCP
 * server held to reading. scopes: an assistant's key.
 */
export function connectionWords(of: ConnectionOf, level: ConnectionLevel, opts: { reads?: readonly string[]; scopes?: readonly string[] } = {}): string {
  if (of === 'source') return 'No agent is handed a feed: the news reader reads it for Home, titles, links and dates only.';
  if (of === 'skill') return level === 'off' ? 'Off: the agent is not given it.' : 'An agent it is on for is given its instructions and files. A skill has no tools of its own, so anything it tells the agent to run goes through the agent\'s own tools and permissions.';
  if (of === 'assistant') {
    if (level === 'off') return 'Off: Lattice Aspect refuses everything it asks through its key and stops telling it which conversations have new messages (it never gets their text), until you choose another level. What it follows is kept and picks up again when you do. Its key still works. Revoke the key to end it.';
    const acting = (opts.scopes ?? []).filter((s) => ASSISTANT_ACTING_SCOPES.includes(s));
    if (level === 'read') return `Read: it may use the tools of its key that only read; Lattice Aspect refuses those that act${acting.length ? ` (${acting.join(', ')})` : ''}.`;
    return 'Read and act: it may use every tool its key holds, as you chose them when you issued it.';
  }
  if (level === 'off') return 'Off: this agent is not handed it.';
  if (level === 'read') return `Read: this agent is handed it with only the tools you marked as reading (${opts.reads?.length ? opts.reads.join(', ') : 'none marked yet, so none of its tools runs'}); its other tools are refused. It runs as you, outside the agent's sandbox.`;
  return 'Read and act: this agent may call every tool it has. They run as you, outside the agent\'s sandbox: what they do is not limited by its filesystem or network settings.';
}
/** What each kind starts as, said where it is attached or an agent is made (4b.5). */
export const CONNECTION_DEFAULT_WORDS: Record<ConnectionOf, string> = {
  mcp: 'New agents start with it off. Turn it on in an agent\'s permissions, or give new agents every server in Settings › Your agents.',
  skill: 'It\'s on for every agent that has Your skills turned on in its permissions, until you choose who it\'s on for here.',
  assistant: 'It can do what its key allows until you set a level here. Only you can set it.',
  source: 'Only the news reader for Home reads it. No agent gets it.',
};

/** One of an MCP server's users (4b.5): an agent whose permissions name it, at its level. applies: false when the agent's
 * settings do not take it (its filesystem mode takes no named server, or a remote one while its network is not On), with
 * the reason in note. A Trusted Codex runs the owner's own Codex setup, so it is a user of every Codex server, read and act,
 * whatever it names, and its note says so (review of 4b.5). A Local · Hermes agent (2026-11-11) is a user of the row whose
 * definition it is handed (Claude's, then Codex's, then Gemini's, where several list the name), its note saying how. */
export interface McpServerUser { id: string; title: string; level: 'read' | 'act'; every: boolean; applies: boolean; note?: string }
/** An MCP server as Connections shows it (4b.5): which runtime's configuration lists it, its facts that carry no secret,
 * the tools the owner marked as reading, and the agents that use it. */
export interface McpServerRow {
  id: string;
  runtime: 'claude' | 'codex' | 'antigravity';
  runtimeLabel: string;
  name: string;
  source: string;
  transport: string;
  endpoint?: string;
  local: boolean;
  available: boolean;
  reason?: string;
  /** Tool names the owner marked as reading; every other tool of it acts. */
  reads: string[];
  readsSetAt?: string;
  users: McpServerUser[];
}
/** Per runtime, how it gets MCP servers, when the app hands it none or cannot hold it to a level (4b.5, said plainly). */
export interface McpRuntimeNote { runtime: string; label: string; note: string }
export interface McpGroup { servers: McpServerRow[]; runtimes: McpRuntimeNote[]; unavailable?: string }
/** How each runtime that is handed no named MCP server gets its servers, or cannot be held to a level: the same words in
 * Connections and in that agent's Permissions, in place of a control that would do nothing (4b.5). */
export const MCP_RUNTIME_NOTES: McpRuntimeNote[] = [
  { runtime: 'grok', label: 'Grok', note: 'Grok gets the servers listed here that its permissions name, to read and act, when a reply starts: a server that runs as a program always, one reached by a web address only when Grok says it supports that. The app can\'t limit it to reading, because it only sees a tool call when Grok asks. While a reply has the app\'s tools or a server named for it, the servers in Grok\'s own settings aren\'t blocked either. A Trusted Grok runs them all (see Grok, Trusted).' },
  // review of the every-tool package (2026-11-12): a Trusted agent has every tool its runtime has, its own MCP servers too
  { runtime: 'grok:trusted', label: 'Grok, Trusted', note: 'A Trusted Grok runs every MCP server in your Grok settings, as you set them up. The app blocks none of them, and says yes, once each, to the tool calls Grok asks about. It also gets the servers listed here that its permissions name. It can\'t be limited to reading. No real reply has confirmed yet that Grok starts them when the app runs it.' },
  { runtime: 'local:hermes', label: 'Local · Hermes', note: `Local · Hermes gets the servers listed here that its permissions name, to read and act, when a reply starts: a server that runs as a program always, one reached by a web address only when Hermes says it supports that. The app can't limit it to reading, because it only sees a tool call when Hermes asks. ${HERMES_OWN_MCP} ${HERMES_MCP_UNCONFIRMED} ${HERMES_MCP_RESUME}` },
  { runtime: 'local:strata', label: 'Local · Strata, Project Restricted', note: 'In Standard Local, the app starts or connects to the servers named for Local · Strata from your Claude, Codex and Gemini settings, at the level you set, and makes every call itself. In Project Restricted it has none, because the app can\'t keep a server program inside a folder on Windows.' },
  { runtime: 'codex:trusted', label: 'Codex, Trusted', note: 'A Trusted Codex runs your own Codex setup: every MCP server of yours as your Codex configuration has it, whatever is named for it here. Read cannot be held for it.' },
  { runtime: 'antigravity:trusted', label: 'Gemini, Trusted or Project Restricted', note: 'Project Restricted denies every MCP server by agy\'s rules. A Trusted Gemini has every ask answered, and Lattice Aspect knows only the tools you marked as reading, not a server\'s others, so it cannot deny them: a server can be off or read and act for it, never read only.' },
];
export const mcpRuntimeNote = (runtime: string): string => MCP_RUNTIME_NOTES.find((n) => n.runtime === runtime)?.note ?? '';

export interface ConnectionRow extends ConnectionRecord {
  /** False for a connection found on disk that has no record here yet: it is shown as the tool itself treats it. */
  recorded: boolean;
  skill?: SkillFacts;
  assistant?: AssistantFacts;
  source?: SourceFacts;
  /** A skill shared with the owner in a file (addition D): kept in the app's data folder, off, in no tool's skill folder; installing it for a tool starts from this folder. */
  shared?: { folder: string };
  /** What the page may offer for it. level (4b.5): an assistant's level, off, read or read and act. */
  can: { toggle: boolean; scope: boolean; remove: boolean; level?: boolean };
  /** Why something it cannot do is not offered, in words. */
  note?: string;
}
export interface ConnectionsReport {
  at: string;
  rows: ConnectionRow[];
  changes: ConnectionChange[];
  skills: SkillRuntimeSupport[];
  assistants?: AssistantsGroup;
  sources?: SourcesGroup;
  /** MCP servers of the runtimes' own configurations, and who uses each at which level (4b.5). */
  mcp?: McpGroup;
  /** Names for the scope editor. */
  choices: { projects: Array<{ id: string; name: string }>; teams: Array<{ id: string; name: string }>; agents: Array<{ id: string; name: string }> };
}

/** What a look before installing shows: nothing was installed or run to make it. */
export interface SkillLook {
  source: ConnectionOrigin;
  name: string;
  description: string;
  manifest: ConnectionManifest;
  facts: SkillFacts;
  /** How the look was made: for a git address, fetched into a temporary folder that was deleted afterwards. */
  how: string;
}
