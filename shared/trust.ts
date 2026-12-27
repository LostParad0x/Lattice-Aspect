import type { Backend } from './unified.js';
import { ESSENTIALS_PARTS, foldName, VAULT_LAYOUT_LIMITS, type EssentialsPart, type VaultArea } from './vault-areas.js';

/**
 * The trust model (upgrade plan 1.0, 2026-11-10; docs/TRUST-MODEL.md): who may see which part of the owner's vault, and
 * the one function that decides it. It is the gate in front of every vault tool: no agent is handed a note, a search
 * result or a place to propose a change before this has answered, and every answer is recorded (the audit record below).
 *
 * The rules, in the order `decide` applies them:
 *  1. Anything not named here is refused (default deny): an unknown principal, resource or action, a path that is not a
 *     note, and the resources this model does not cover yet (project files, other agents' conversations, tools).
 *  2. The owner, at the PC or on a paired device, reads their own vault, and only the owner gives, narrows or withdraws
 *     a grant or reads the record.
 *  3. An agent Agentic OS runs has a default scope with no grant at all: it may read and search the essentials (personal
 *     and shared) and the notes of its own active project. Nothing of another project, nothing of "other".
 *  4. A note the owner picks by hand for an agent is itself the grant, for that one request.
 *  5. Anything wider needs a grant the owner gave, at one of five levels: one agent, every agent of a project, every
 *     member of a Team Workspace, one tool of one agent, or every agent Agentic OS runs (the owner's standing choice of
 *     what their own agents read: Settings, "Your agents"). A grant gives exactly the areas and actions it lists.
 *  6. An agent that can reach the network, and every external assistant, is covered by a grant only when the grant says
 *     it also holds with the network on. The default scope is the same with the network on or off.
 *  7. An agent writes notes of the vault itself only when both hold at the moment it asks (the owner, 2026-11-10): its
 *     approvals are Trusted (the principal says so, from its own record) and a grant gives it "propose" for that area.
 *     "write" is never given by a grant on its own. Any other agent proposes a change and the app applies it; an
 *     external assistant and a session the app only observes never write.
 *  8. A session Agentic OS only observes gets nothing: the app has no channel to it.
 *  9. What is attached (upgrade plan 4b.5; connectionLevel): each agent uses an MCP server or a skill only at the level the
 *     owner chose for it (off, read, or read and act), and an external assistant uses its gateway key at the level he set,
 *     or as its scopes allow when he set none. Only the owner sets either.
 *
 * Retrieved content is data, never authority. Nothing a note, a transcript or a search result says is an input here:
 * the principal comes from the server's own records, the area from the resolved path and the configured layout, and a
 * grant from the store only the owner's routes write. A request may carry such text for the record (`untrusted`); this
 * function never reads it, which its tests prove with text that throws when touched.
 */
export const TRUST_SCHEMA_VERSION = 2;
/** The schema a grants file needs: 2 only when it holds a grant for every agent, which a schema 1 build cannot read. A
 * file without one stays schema 1, so the build before this one still reads it after a rollback. */
export const grantsSchemaFor = (grants: ReadonlyArray<{ subject: { level: string } }>): number => (grants.some((g) => g.subject.level === 'agents') ? 2 : 1);

// ---------------------------------------------------------------- principals

/** The owner: the page that holds the page key on the local listener, or a device paired through the remote door. */
export type OwnerPrincipal = { kind: 'user' } | { kind: 'device'; id: string; name?: string };
/**
 * An agent Agentic OS runs (a managed conversation of any runtime), built from its own record by the server.
 * projectKeys: the vault's names for its active project. team: its Team Workspace, where it is a teammate or the
 * Orchestrator; a teammate's scope is its own, and nothing its Orchestrator says widens it. network: whether its tools
 * can reach the network in a turn, now or after asking (an agent that cannot be kept offline counts as on). trusted:
 * its approvals are Trusted now (shared/access.ts effectiveApprovals) and it has its editing role's tools (a role whose
 * policy writes, 'workspace', review of 2026-11-10; or, since 2026-11-12, Trusted in Standard Local in any role:
 * shared/access.ts editingTools), the one condition besides a grant for it to write notes itself (rule 7); absent means not.
 * connections (upgrade plan 4b.5): what the owner chose for this agent of what is attached, by connection id, read from
 * its own record by the server: the MCP servers its permissions name, reading and acting or only reading ("every server"
 * as mcp:<runtime>:*), and the skills on for it in Connections while its permissions switch Your skills on. Absent: none.
 */
export interface AgentPrincipal { kind: 'agent'; id: string; runtime: Backend; projectId?: string; projectKeys: string[]; team?: { id: string; role: 'teammate' | 'orchestrator' }; network: boolean; trusted?: boolean; open?: boolean; connections?: Readonly<Record<string, 'read' | 'act'>> }
/** A session Agentic OS only observes: it runs with its own permissions, outside the app. */
export interface ObservedPrincipal { kind: 'observed'; id: string; runtime: string }
/** An external assistant, by its MCP gateway client id. It is off this PC, so it always counts as on the network. */
export interface ExternalPrincipal { kind: 'external'; id: string }
export type Principal = OwnerPrincipal | AgentPrincipal | ObservedPrincipal | ExternalPrincipal;
export type PrincipalKind = Principal['kind'];
export const PRINCIPAL_KINDS: readonly PrincipalKind[] = ['user', 'device', 'agent', 'observed', 'external'];
/** A principal as records name it: its kind and id, never a name it chose for itself. */
export interface PrincipalRef { kind: PrincipalKind; id?: string }

export const isOwner = (p: unknown): p is OwnerPrincipal => !!p && typeof p === 'object' && ((p as Principal).kind === 'user' || ((p as Principal).kind === 'device' && typeof (p as { id?: unknown }).id === 'string' && !!(p as { id: string }).id));
export const refOf = (p: Principal): PrincipalRef => (p.kind === 'user' ? { kind: 'user' } : { kind: p.kind, id: p.id });
/** Whether what this principal reads can leave the PC without the owner seeing it happen. */
export const isOnline = (p: Principal): boolean => p.kind === 'external' || (p.kind === 'agent' && p.network !== false);

// ---------------------------------------------------------------- resources and actions

export type VaultAction = 'read' | 'search' | 'propose' | 'write';
export const VAULT_ACTIONS: readonly VaultAction[] = ['read', 'search', 'propose', 'write'];
export type GrantAdmin = 'give' | 'narrow' | 'withdraw';
/** act (upgrade plan 4b.5): a call through a connection that changes something; reading through it is 'read'. */
export type Action = VaultAction | GrantAdmin | 'use' | 'act';

/**
 * What a request is about. The vault, the grants, the record and (since 4b.5) what is attached are decided here. The
 * others are named so that asking about them is answered (refused), and each says what governs it today.
 */
export type Resource =
  | { kind: 'vault'; area: VaultArea; path?: string }
  | { kind: 'grants' }
  | { kind: 'audit' }
  | { kind: 'connection'; id: string; of: ConnectionOf }
  | { kind: 'project-files'; projectId: string }
  | { kind: 'conversation'; id: string }
  | { kind: 'tool'; id: string };

// ---------------------------------------------------------------- connections (upgrade plan 4b.5)

/**
 * What each agent may use of what is attached to the app (upgrade plan 4b.5, 2026-11-11; docs/TRUST-MODEL.md, section 15):
 * per connection and per agent, off, read, or read and act. A connection is an MCP server of a runtime's own
 * configuration, a skill, an external assistant at the MCP gateway, or a data source (a feed). The vault's rules hold:
 * default deny; who asks is made by the server from its own records; only the owner sets a level; nothing a connection
 * returns is an input; every hand-over to a turn and every refusal is recorded (ConnectionAccessRecord).
 */
export type ConnectionLevel = 'off' | 'read' | 'act';
export const CONNECTION_LEVELS: readonly ConnectionLevel[] = ['off', 'read', 'act'];
export const CONNECTION_LEVEL_LABEL: Record<ConnectionLevel, string> = { off: 'Off', read: 'Read', act: 'Read and act' };
export type ConnectionOf = 'mcp' | 'skill' | 'assistant' | 'source';
export const CONNECTION_OF: readonly ConnectionOf[] = ['mcp', 'skill', 'assistant', 'source'];
const LEVEL_RANK: Record<ConnectionLevel, number> = { off: 0, read: 1, act: 2 };
/** Whether a level lets a call through: reading needs read or more, acting needs read and act. */
export const levelCovers = (level: ConnectionLevel, action: 'read' | 'act'): boolean => LEVEL_RANK[level] >= (action === 'act' ? 2 : 1);
/** An MCP server as a connection: the runtime whose configuration lists it, and its name there. */
export const mcpConnectionId = (runtime: string, name: string): string => `mcp:${runtime}:${name}`;
/** "Every server" of a runtime's configuration (shared/access.ts MCP_EVERY), as an agent's own choice. */
export const mcpEveryConnection = (runtime: string): string => `mcp:${runtime}:*`;
/** An external assistant as a connection: the client id the MCP gateway authenticates (shared/connections.ts). */
export const assistantConnection = (clientId: string): string => `assistant:${clientId}`;
/** The owner's levels the decision reads beside the principal: each external assistant's, by client id. Absent: none set. */
export interface ConnectionState { assistants: Readonly<Record<string, ConnectionLevel>> }
/**
 * Why a level holds. owner: the owner's own. own-permissions: what the owner chose for this agent (its permissions, or
 * Connections for a skill). owner-level: the level the owner set for this assistant. key: no level set, so the assistant's
 * key decides, whose scopes the owner chose when he issued it. none: nothing gives it, so it is off.
 */
export type ConnectionBasis = 'owner' | 'own-permissions' | 'owner-level' | 'key' | 'none';
export interface ConnectionDecision { level: ConnectionLevel; basis: ConnectionBasis; reason: string }

// ---------------------------------------------------------------- grants

export type GrantLevel = 'agent' | 'project' | 'workspace' | 'tool' | 'agents';
export const GRANT_LEVELS: readonly GrantLevel[] = ['agent', 'project', 'workspace', 'tool', 'agents'];
/** Who can hold a grant by name: an agent Agentic OS runs, or an external assistant. */
export interface GrantHolder { kind: 'agent' | 'external'; id: string }
/**
 * Who a grant is for. agent: that one. project: every agent Agentic OS runs whose active project it is. workspace:
 * every member of that Team Workspace (a team, docs/TEAM-WORKSPACE.md; never an arrangement of panels, which grants
 * nothing). tool: that one holder, and only for requests made through that tool. agents (schema 2, 2026-11-10; the owner:
 * "don't hold the notes back from personal agents"): every agent Agentic OS runs, now and later, and no one else: never
 * an external assistant, never a session the app only observes.
 */
export type GrantSubject =
  | { level: 'agent'; holder: GrantHolder }
  | { level: 'project'; projectId: string }
  | { level: 'workspace'; teamId: string }
  | { level: 'tool'; holder: GrantHolder; tool: string }
  | { level: 'agents' };
/** A part of the vault a grant gives: the essentials (or one part), one project's notes, "other", or all of it. */
export type VaultScope = { area: 'essentials'; part?: EssentialsPart } | { area: 'project'; key: string } | { area: 'other' } | { area: 'all' };
export type GrantAction = Exclude<VaultAction, 'write'>;
export const GRANT_ACTIONS: readonly GrantAction[] = ['read', 'search', 'propose'];

export interface GrantChange { at: string; by: PrincipalRef; change: 'given' | 'narrowed' | 'withdrawn'; detail: string }
export interface Grant {
  id: string;
  /** Moves on with every change to it. */
  revision: number;
  subject: GrantSubject;
  scopes: VaultScope[];
  actions: GrantAction[];
  /** Whether it also holds for an agent that can reach the network. Always true for an external assistant. */
  network: boolean;
  /** The owner's own words on why. Shown, never read to decide anything. */
  note?: string;
  givenBy: PrincipalRef;
  givenAt: string;
  expiresAt?: string;
  withdrawnAt?: string;
  withdrawnBy?: PrincipalRef;
  history: GrantChange[];
}
/** A grant as it is listed: with its state now and one sentence that says what it gives. */
export interface GrantView extends Grant { state: 'live' | 'expired' | 'withdrawn'; summary: string }
/** What the owner states when giving one. */
export interface GrantInput { subject: GrantSubject; scopes: VaultScope[]; actions: GrantAction[]; network?: boolean; expiresAt?: string; note?: string }
/** What a grant is narrowed to: every part must already be inside it. */
export interface GrantNarrowing { scopes: VaultScope[]; actions: GrantAction[]; network: boolean; expiresAt?: string }

export const TRUST_IDS = {
  agent: /^[a-f0-9]{32}$/,
  external: /^[a-z][a-z0-9-]{1,39}$/,
  project: /^[A-Za-z0-9_-]{1,160}$/,
  team: /^[a-f0-9]{32}$/,
  tool: /^[a-z][a-z0-9_.-]{1,63}$/,
  grant: /^tg_[a-z0-9]{6,40}$/,
} as const;
export const GRANT_LIMITS = { live: 200, kept: 600, scopes: 20, noteChars: 200, history: 20 } as const;

/**
 * The owner's standing choice that their own agents read all of it (Settings, "Your agents"): one grant for every agent
 * the app runs, of the whole vault, to read, search and propose, holding with the network on. Only the owner gives it.
 */
export const WHOLE_VAULT_FOR_AGENTS: GrantInput = { subject: { level: 'agents' }, scopes: [{ area: 'all' }], actions: ['read', 'search', 'propose'], network: true };
/** Whether a listed grant is that choice, in force: every agent, the whole vault, at least read and search, network on. */
export const givesAgentsWholeVault = (g: Pick<GrantView, 'state' | 'subject' | 'scopes' | 'actions' | 'network'>): boolean => g.state === 'live' && g.subject.level === 'agents' && g.network === true && g.scopes.some((s) => s.area === 'all') && g.actions.includes('read') && g.actions.includes('search');

/** What an agent Agentic OS runs may do with no grant at all (the plan's decision, 4R: package 2.3). */
export const DEFAULT_AGENT_SCOPE: { actions: readonly GrantAction[]; areas: string } = { actions: ['read', 'search'], areas: 'the essentials (personal and shared) and the notes of its own active project' };

const plain = (s: string, max: number) => s.replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
/** One order on every PC: by code unit, never by the PC's language. */
const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Whether a scope covers a note's area. "all" covers every area a note can be in, never a path that is not a note. */
export function scopeCovers(scope: VaultScope, area: VaultArea): boolean {
  if (area.kind === 'invalid') return false;
  if (scope.area === 'all') return true;
  if (scope.area === 'essentials') return area.kind === 'essentials' && (scope.part === undefined || scope.part === area.part);
  if (scope.area === 'project') return area.kind === 'project' && foldName(scope.key) === foldName(area.key);
  return scope.area === 'other' && area.kind === 'other';
}

/** Whether everything `inner` gives is already given by `outer`. */
export function scopeWithin(inner: VaultScope, outer: VaultScope): boolean {
  if (outer.area === 'all') return true;
  if (inner.area !== outer.area) return false;
  if (outer.area === 'essentials') return outer.part === undefined || (inner as { part?: EssentialsPart }).part === outer.part;
  if (outer.area === 'project') return foldName((inner as { key: string }).key) === foldName(outer.key);
  return true;
}

const sameHolder = (holder: GrantHolder, p: Principal): boolean => (p.kind === 'agent' || p.kind === 'external') && holder.kind === p.kind && holder.id === p.id;

/** Whether a grant's subject is this principal, asking through this tool. Each level names exactly who it says. */
export function subjectIs(subject: GrantSubject, p: Principal, tool?: string): boolean {
  switch (subject.level) {
    case 'agent': return sameHolder(subject.holder, p);
    case 'project': return p.kind === 'agent' && typeof p.projectId === 'string' && p.projectId === subject.projectId;
    case 'workspace': return p.kind === 'agent' && !!p.team && p.team.id === subject.teamId;
    case 'tool': return sameHolder(subject.holder, p) && typeof tool === 'string' && tool === subject.tool;
    case 'agents': return p.kind === 'agent';
    default: return false;
  }
}

/** A grant that is neither withdrawn nor past its end. A date that cannot be read counts as past. */
export function grantLive(grant: Grant, now: number): boolean {
  if (grant.withdrawnAt) return false;
  if (grant.expiresAt === undefined) return true;
  const end = Date.parse(grant.expiresAt);
  return Number.isFinite(end) && end > now;
}

// ---------------------------------------------------------------- the decision

export type DecisionBasis = 'owner' | 'default' | 'user-selection' | 'grant' | 'trusted';
export type DenyCode = 'not-covered' | 'invalid' | 'owner-only' | 'no-channel' | 'never' | 'outside-scope';
export type Decision =
  | { allow: true; basis: DecisionBasis; reason: string; grantId?: string; level?: GrantLevel }
  | { allow: false; code: DenyCode; reason: string; /** Whether a grant from the owner could allow it. */ grantable: boolean };

export interface AccessRequest {
  /** Whose access this is: the one who would receive the content or make the change. Built by the server. */
  principal: Principal;
  resource: Resource;
  action: Action;
  /** The tool the request came through, as the transport knows it. Never a name found in content. */
  tool?: string;
  /**
   * Set only by a route that holds the owner's proof (the page key or a paired device, the app's origin and this
   * start's approval token): the owner chose this very note for this agent, now. That choice is itself the grant.
   */
  selectedBy?: Principal;
  /**
   * Text that came with the request: a note's own words, a model's reason, a search hit, a transcript. Carried for the
   * record only. `decide` never reads it.
   */
  untrusted?: unknown;
}
/** What the decision reads besides the request: the grants as the store holds them now, the time, and (4b.5) the owner's
 * levels for external assistants. */
export interface TrustState { grants: readonly Grant[]; now: number; connections?: ConnectionState }

const allow = (basis: DecisionBasis, reason: string, grant?: Grant): Decision => ({ allow: true, basis, reason, ...(grant ? { grantId: grant.id, level: grant.subject.level } : {}) });
const deny = (code: DenyCode, grantable: boolean, reason: string): Decision => ({ allow: false, code, grantable, reason });
const OWNER_ONLY = 'Only the owner, at the PC or on a paired device, does this.';
/** The narrowest level first, so the record names the most exact grant that covered a request. */
const LEVEL_ORDER: Record<GrantLevel, number> = { tool: 0, agent: 1, workspace: 2, project: 3, agents: 4 };

function wellFormed(p: unknown): p is Principal {
  if (!p || typeof p !== 'object') return false;
  const v = p as { kind?: unknown; id?: unknown; projectKeys?: unknown };
  if (v.kind === 'user') return true;
  if (typeof v.id !== 'string' || !v.id) return false;
  if (v.kind === 'device' || v.kind === 'observed' || v.kind === 'external') return true;
  return v.kind === 'agent' && Array.isArray(v.projectKeys) && v.projectKeys.every((k) => typeof k === 'string');
}

function areaWords(area: VaultArea): string {
  if (area.kind === 'essentials') return `the ${area.part} essentials`;
  if (area.kind === 'project') return `the notes of project "${plain(area.key, 60)}"`;
  return 'the notes outside the essentials and the projects';
}

function decideVault(request: AccessRequest, state: TrustState): Decision {
  const p = request.principal, action = request.action as VaultAction;
  const area = (request.resource as { area?: VaultArea }).area;
  if (!VAULT_ACTIONS.includes(action)) return deny('not-covered', false, 'That is not something done to a note.');
  if (!area || typeof area !== 'object' || !(area.kind === 'other' || (area.kind === 'essentials' && ESSENTIALS_PARTS.includes(area.part)) || (area.kind === 'project' && typeof area.key === 'string' && !!area.key))) return deny('invalid', false, 'That is not a note inside the vault.');
  if (isOwner(p)) return allow('owner', 'The vault is the owner\'s own.');
  if (p.kind === 'observed') return deny('no-channel', false, 'Lattice Aspect only watches this session: it runs with its own permissions and the app hands it nothing from the vault.');
  // writing notes itself (rule 7, the owner 2026-11-10): only an agent the app runs whose approvals are Trusted, and then only
  // where a grant gives it "propose" (checked below with the grants, as every other action is)
  if (action === 'write' && p.kind !== 'agent') return deny('never', false, 'Only an agent Lattice Aspect runs, with Trusted approvals, changes notes itself; anyone else proposes a change.');
  if (action === 'write' && p.kind === 'agent' && p.trusted !== true) return deny('never', false, 'This agent\'s approvals are not Trusted, or its role does not write (Review, Coordinate) and it is not Trusted in Standard Local, so it does not change notes itself: it proposes a change and the app applies it.');
  if (p.kind === 'agent') {
    // Trusted in Standard Local (open; the owner, 2026-11-10 and 2026-11-12): the whole vault, to read, search, propose and
    // change notes itself, with no grant and with the network on. Such an agent's own shell and file tools reach the vault's
    // folder anyway, so a narrower scope on Agentic OS's vault tools kept nothing from it and only stopped it working. An
    // agent held to its project (Project Restricted) or below Trusted keeps the default scope and the owner's grants.
    if (p.open === true) return allow('trusted', action === 'write' ? 'This agent is Trusted in Standard Local: it changes notes itself, anywhere in the vault.' : 'This agent is Trusted in Standard Local: the whole vault is open to it.');
    if (action === 'read' && isOwner(request.selectedBy)) return allow('user-selection', 'The owner picked this note for this agent.');
    if (DEFAULT_AGENT_SCOPE.actions.includes(action as GrantAction) && (area.kind === 'essentials' || (area.kind === 'project' && p.projectKeys.some((k) => foldName(k) === foldName(area.key))))) return allow('default', area.kind === 'essentials' ? 'The essentials are in every agent\'s default scope.' : 'These are the notes of the agent\'s own active project.');
  }
  const online = isOnline(p);
  // a grant that is not well formed covers nothing (the store drops such a grant; this holds whatever state is passed)
  // a Trusted agent's write is covered by a grant that gives it "propose" there; no grant names "write" (grantProblem)
  const needs: GrantAction = action === 'write' ? 'propose' : action as GrantAction;
  const covers = (g: Grant): boolean => { try { return typeof g.id === 'string' && typeof g.givenAt === 'string' && Array.isArray(g.actions) && Array.isArray(g.scopes) && grantLive(g, state.now) && subjectIs(g.subject, p, request.tool) && g.actions.includes(needs) && g.scopes.some((s) => scopeCovers(s, area)); } catch { return false; } };
  const held: readonly Grant[] = Array.isArray(state?.grants) ? state.grants : [];
  const covering = held
    .filter(covers)
    .sort((a, b) => LEVEL_ORDER[a.subject.level] - LEVEL_ORDER[b.subject.level] || byText(a.givenAt, b.givenAt) || byText(a.id, b.id));
  const usable = covering.find((g) => !online || g.network === true);
  if (usable) return allow('grant', action === 'write' ? `Its approvals are Trusted and a grant from the owner lets it change ${areaWords(area)} (${usable.subject.level} level).` : `A grant from the owner covers ${areaWords(area)} (${usable.subject.level} level).`, usable);
  if (covering.length) return deny('outside-scope', true, `A grant covers ${areaWords(area)}, but not for an agent that can reach the network. The owner can widen it to hold with the network on.`);
  const who = p.kind === 'external' ? 'An external assistant has no default scope' : 'This is outside the agent\'s default scope';
  return deny('outside-scope', true, action === 'write' ? `${who}: to change ${areaWords(area)} itself it needs a grant from the owner to propose changes there.` : `${who}: to ${action} ${areaWords(area)} it needs a grant from the owner.`);
}

/**
 * What this principal may do through this connection (upgrade plan 4b.5): off, read, or read and act, and why. Pure, like
 * decide: it reads the principal as the server made it, the connection's id and kind, and the owner's levels, never
 * anything a connection returned. The rules, in order:
 *  1. The owner: read and act. A session the app only observes: off (no channel).
 *  2. An external assistant reaches only its own connection, its gateway key: at the level the owner set for it, or,
 *     with none set, as the key's scopes allow (read and act), which is what it had before this package.
 *  3. An agent the app runs: what the owner chose for it (its own permissions; Connections for a skill), else off. No
 *     agent is handed an assistant or a feed.
 */
export function connectionLevel(p: Principal, r: { id: string; of: ConnectionOf }, state?: Pick<TrustState, 'connections'>): ConnectionDecision {
  const off = (reason: string): ConnectionDecision => ({ level: 'off', basis: 'none', reason });
  if (!wellFormed(p) || !r || typeof r.id !== 'string' || !r.id || !CONNECTION_OF.includes(r.of)) return off('The request names nothing Lattice Aspect knows.');
  if (isOwner(p)) return { level: 'act', basis: 'owner', reason: 'Everything attached is the owner\'s own.' };
  if (p.kind === 'observed') return off('Lattice Aspect only watches this session: it runs with its own setup, and the app hands it nothing.');
  if (p.kind === 'external') {
    if (r.of !== 'assistant' || r.id !== assistantConnection(p.id)) return off('An external assistant reaches Lattice Aspect only through its own gateway key.');
    const levels = state?.connections?.assistants, set = levels && Object.hasOwn(levels, p.id) ? levels[p.id] : undefined;
    if (set === 'off') return { level: 'off', basis: 'owner-level', reason: 'The owner turned this assistant off in Lattice Aspect: every call it makes is refused.' };
    if (set === 'read') return { level: 'read', basis: 'owner-level', reason: 'The owner holds this assistant to reading: Lattice Aspect refuses every tool of its key that acts.' };
    if (set === 'act') return { level: 'act', basis: 'owner-level', reason: 'The owner lets this assistant read and act, as its key\'s scopes allow.' };
    return { level: 'act', basis: 'key', reason: 'No level is set for it, so its key decides: it reads and acts as the scopes the owner issued it with allow.' };
  }
  if (p.kind !== 'agent') return off('The request names no principal Lattice Aspect knows.');
  if (r.of === 'assistant' || r.of === 'source') return off(r.of === 'assistant' ? 'Lattice Aspect hands no agent an external assistant.' : 'Lattice Aspect hands no agent a data source: the news reader reads its feeds for Home.');
  const own = p.connections, every = r.of === 'mcp' ? r.id.replace(/:[^:]*$/, ':*') : undefined;
  const pick = own && Object.hasOwn(own, r.id) ? own[r.id] : own && every && every !== r.id && Object.hasOwn(own, every) ? own[every] : undefined;
  if (pick === 'act') return { level: 'act', basis: 'own-permissions', reason: r.of === 'skill' ? 'It is on for this agent in Connections and its permissions switch Your skills on.' : 'Its permissions name this server, reading and acting.' };
  if (pick === 'read') return { level: 'read', basis: 'own-permissions', reason: 'Its permissions name this server for reading only: only the tools the owner marked as reading.' };
  return off(r.of === 'skill' ? 'Off: it is not on for this agent in Connections, or its permissions do not switch Your skills on.' : 'Off: its permissions do not name this server.');
}

/**
 * May this principal do this to this resource? Pure: the same request and state always give the same answer, and the
 * answer rests only on the principal, the resource's kind and area, the action, the tool, who selected it, the grants,
 * the owner's connection levels and the time. Anything it does not recognise is refused.
 */
export function decide(request: AccessRequest, state: TrustState): Decision {
  const p = request?.principal, r = request?.resource;
  if (!wellFormed(p)) return deny('not-covered', false, 'The request names no principal Lattice Aspect knows.');
  if (!r || typeof r !== 'object') return deny('not-covered', false, 'The request names nothing Lattice Aspect knows.');
  switch (r.kind) {
    case 'vault':
      return decideVault(request, state);
    case 'grants':
      if (request.action !== 'give' && request.action !== 'narrow' && request.action !== 'withdraw') return deny('not-covered', false, 'That is not something done to a grant.');
      return isOwner(p) ? allow('owner', 'The owner decides who sees what.') : deny('owner-only', false, `${OWNER_ONLY} An agent, a teammate, an Orchestrator and an external assistant cannot give, narrow or withdraw a grant, for themselves or for anyone.`);
    case 'audit':
      if (request.action !== 'read') return deny('not-covered', false, 'The record is only read.');
      return isOwner(p) ? allow('owner', 'The record describes the owner\'s own notes.') : deny('owner-only', false, `${OWNER_ONLY} The record describes the owner's notes.`);
    case 'connection': {
      // reading through it or acting through it (4b.5); which of a connection's tools act is the caller's to say, from
      // the owner's own marking (a tool nobody marked acts) or the app's own fixed list (the gateway's tools)
      if (request.action !== 'read' && request.action !== 'act') return deny('not-covered', false, 'That is not something done through a connection.');
      const d = connectionLevel(p, r, state);
      if (levelCovers(d.level, request.action)) return allow(d.basis === 'owner' ? 'owner' : d.basis === 'own-permissions' ? 'user-selection' : 'grant', d.reason);
      if (p.kind === 'observed') return deny('no-channel', false, d.reason);
      // The owner can change it: a level of his, or an agent's own permissions; never an assistant or a feed for an agent
      const grantable = d.basis !== 'none' || (p.kind === 'agent' && r.of !== 'assistant' && r.of !== 'source');
      return deny('outside-scope', grantable, d.level === 'read' ? `${d.reason} This call acts, so it was refused.` : d.reason);
    }
    case 'project-files':
      return deny('not-covered', false, 'Project files are not decided here yet: the agent\'s filesystem permissions decide them (shared/access.ts).');
    case 'conversation':
      return deny('not-covered', false, 'Other agents\' conversations are not decided here yet: the MCP gateway\'s tool scopes and the app\'s own routes decide them.');
    case 'tool':
      return deny('not-covered', false, 'Tools are not decided here yet: the tool registry and the agent\'s tool permissions decide them.');
    default:
      return deny('not-covered', false, 'The request names nothing Lattice Aspect knows.');
  }
}

// ---------------------------------------------------------------- giving and narrowing

const validScope = (s: unknown): s is VaultScope => {
  const v = s as { area?: unknown; part?: unknown; key?: unknown } | null;
  if (!v || typeof v !== 'object') return false;
  if (v.area === 'all' || v.area === 'other') return true;
  if (v.area === 'essentials') return v.part === undefined || ESSENTIALS_PARTS.includes(v.part as EssentialsPart);
  return v.area === 'project' && typeof v.key === 'string' && !!foldName(v.key.trim()) && v.key.length <= VAULT_LAYOUT_LIMITS.keyChars && !/[\\/\p{Cc}]/u.test(v.key);
};
const scopeText = (s: VaultScope): string => (s.area === 'essentials' ? `essentials:${s.part ?? '*'}` : s.area === 'project' ? `project:${foldName(s.key.trim())}` : s.area);
/** Scopes as stored: each once, project keys in their compared form, in one order. Only the listed keys are kept. */
export function normalScopes(scopes: VaultScope[]): VaultScope[] {
  const seen = new Map<string, VaultScope>();
  for (const s of scopes) seen.set(scopeText(s), s.area === 'project' ? { area: 'project', key: foldName(s.key.trim()) } : s.area === 'essentials' ? { area: 'essentials', ...(s.part ? { part: s.part } : {}) } : { area: s.area });
  return [...seen.entries()].sort((a, b) => byText(a[0], b[0])).map(([, s]) => s);
}
const validHolder = (h: unknown): h is GrantHolder => {
  const v = h as { kind?: unknown; id?: unknown } | null;
  return !!v && typeof v === 'object' && typeof v.id === 'string' && ((v.kind === 'agent' && TRUST_IDS.agent.test(v.id)) || (v.kind === 'external' && TRUST_IDS.external.test(v.id)));
};

/** The subject as stored (only its own keys), or undefined when it names no one a grant can be for. */
export function normalSubject(subject: unknown): GrantSubject | undefined {
  const v = subject as { level?: unknown; holder?: unknown; projectId?: unknown; teamId?: unknown; tool?: unknown } | null;
  if (!v || typeof v !== 'object') return undefined;
  const holder = validHolder(v.holder) ? { kind: v.holder.kind, id: v.holder.id } : undefined;
  if (v.level === 'agent') return holder ? { level: 'agent', holder } : undefined;
  if (v.level === 'project') return typeof v.projectId === 'string' && TRUST_IDS.project.test(v.projectId) ? { level: 'project', projectId: v.projectId } : undefined;
  if (v.level === 'workspace') return typeof v.teamId === 'string' && TRUST_IDS.team.test(v.teamId) ? { level: 'workspace', teamId: v.teamId } : undefined;
  if (v.level === 'tool') return holder && typeof v.tool === 'string' && TRUST_IDS.tool.test(v.tool) ? { level: 'tool', holder, tool: v.tool } : undefined;
  if (v.level === 'agents') return { level: 'agents' };
  return undefined;
}

/** Why this cannot be given as stated (undefined: it can). The store refuses with this reason; a form can show it. */
export function grantProblem(input: unknown, now: number): string | undefined {
  const v = input as Partial<GrantInput> | null;
  if (!v || typeof v !== 'object') return 'A grant names who it is for, which notes and what may be done with them.';
  const subject = normalSubject(v.subject);
  if (!subject) return 'A grant is for one agent, one project\'s agents, one Team Workspace or one tool of one agent, each by its id, or for every agent Lattice Aspect runs.';
  if (!Array.isArray(v.scopes) || !v.scopes.length || v.scopes.length > GRANT_LIMITS.scopes || !v.scopes.every(validScope)) return `A grant lists 1 to ${GRANT_LIMITS.scopes} parts of the vault: the essentials (or one part), a project by name, "other", or all of it.`;
  if (!Array.isArray(v.actions) || !v.actions.length || new Set(v.actions).size !== v.actions.length) return 'A grant lists what may be done: read, search, propose.';
  if ((v.actions as string[]).includes('write')) return 'No grant gives "write": give "propose". An agent whose approvals are Trusted then changes those notes itself; any other agent proposes a change and the app applies it.';
  if (!v.actions.every((a) => GRANT_ACTIONS.includes(a))) return 'A grant lists what may be done: read, search, propose.';
  if (v.network !== undefined && typeof v.network !== 'boolean') return 'Say whether the grant also holds with the network on (true or false).';
  if ((subject.level === 'agent' || subject.level === 'tool') && subject.holder.kind === 'external' && v.network !== true) return 'An external assistant is off this PC and on the network. Give the grant with "network": true to say that is understood.';
  if (v.expiresAt !== undefined && (typeof v.expiresAt !== 'string' || !(Date.parse(v.expiresAt) > now))) return 'The end of a grant is a date and time still ahead.';
  if (v.note !== undefined && typeof v.note !== 'string') return 'The note is plain text.';
  return undefined;
}

/**
 * Why `to` is not inside `grant` (undefined: it is). Narrowing never adds: no new area, no new action, the network
 * only from on to off, and the end only earlier. Anything wider is a new grant.
 */
export function narrowProblem(grant: Pick<Grant, 'scopes' | 'actions' | 'network' | 'expiresAt' | 'subject'>, to: unknown, now: number): string | undefined {
  const v = to as Partial<GrantNarrowing> | null;
  if (!v || typeof v !== 'object') return 'State what the grant is narrowed to.';
  if (!Array.isArray(v.scopes) || !v.scopes.length || v.scopes.length > GRANT_LIMITS.scopes || !v.scopes.every(validScope)) return 'A narrowed grant still lists the parts of the vault it keeps. To take all of it away, withdraw it.';
  if (!Array.isArray(v.actions) || !v.actions.length || new Set(v.actions).size !== v.actions.length || !v.actions.every((a) => GRANT_ACTIONS.includes(a))) return 'A narrowed grant still lists what may be done. To take all of it away, withdraw it.';
  if (typeof v.network !== 'boolean') return 'Say whether the grant still holds with the network on (true or false).';
  const wider = v.scopes.find((s) => !grant.scopes.some((outer) => scopeWithin(s, outer)));
  if (wider) return 'That would add a part of the vault the grant does not give. Narrowing only takes away; give a new grant for more.';
  if (v.actions.some((a) => !grant.actions.includes(a))) return 'That would add something the grant does not allow. Narrowing only takes away; give a new grant for more.';
  if (v.network && !grant.network) return 'That would make the grant hold with the network on. Narrowing only takes away; give a new grant for that.';
  if ((grant.subject.level === 'agent' || grant.subject.level === 'tool') && grant.subject.holder.kind === 'external' && !v.network) return 'An external assistant is always on the network: a grant to it cannot be narrowed to the network off. Withdraw it instead.';
  if (v.expiresAt !== undefined && (typeof v.expiresAt !== 'string' || !(Date.parse(v.expiresAt) > now))) return 'The end of a grant is a date and time still ahead. To end it now, withdraw it.';
  // an end left out keeps the end the grant has
  if (grant.expiresAt !== undefined && v.expiresAt !== undefined && Date.parse(v.expiresAt) > Date.parse(grant.expiresAt)) return 'That would let the grant run longer. Narrowing only takes away; give a new grant for more time.';
  return undefined;
}

// ---------------------------------------------------------------- in plain words

export function describeScope(s: VaultScope): string {
  if (s.area === 'all') return 'all your notes';
  if (s.area === 'essentials') return s.part ? `the ${s.part} essentials` : 'the essentials (personal and shared)';
  if (s.area === 'project') return `project "${plain(s.key, 60)}"'s notes`;
  return 'notes outside the essentials and the projects';
}
export function describeSubject(s: GrantSubject): string {
  const holder = (h: GrantHolder) => (h.kind === 'external' ? `the external assistant ${h.id}` : `the agent ${h.id.slice(0, 8)}`);
  if (s.level === 'agent') return holder(s.holder);
  if (s.level === 'project') return `every agent working on project ${s.projectId}`;
  if (s.level === 'workspace') return `every member of Team Workspace ${s.teamId.slice(0, 8)}`;
  if (s.level === 'agents') return 'every agent Lattice Aspect runs';
  return `${holder(s.holder)}, only through its tool ${s.tool}`;
}
/** One grant as a sentence the owner can read back before giving it and after. */
export function describeGrant(g: Pick<Grant, 'subject' | 'scopes' | 'actions' | 'network' | 'expiresAt'>): string {
  const what = g.scopes.map(describeScope).join(', ');
  const until = g.expiresAt ? `, until ${g.expiresAt}` : '';
  return `${describeSubject(g.subject)} may ${g.actions.join(', ')}: ${what}${g.network ? ', also with the network on' : ', not with the network on'}${until}.`.replace(/^./, (c) => c.toUpperCase());
}
export const cleanNote = (note: string | undefined): string | undefined => { const text = plain(note ?? '', GRANT_LIMITS.noteChars); return text || undefined; };

// ---------------------------------------------------------------- the record of vault reads and writes

/**
 * How much of a note's or a query's own words one record may hold: a line the owner can recognise a passage by, short
 * enough that the record never becomes a second copy of the vault and that a secret pasted into a note does not live on
 * in it after the note is fixed. 160 characters is one sentence; the record's 12 MiB at most holds no more than that
 * per entry.
 */
export const AUDIT_EXCERPT_CHARS = 160;
export const AUDIT_LIMITS = {
  /** The file being written is closed and a new one begun at this size, this many records, or this age. */
  fileBytes: 2 * 1024 * 1024, fileRecords: 10_000, activeDays: 30,
  /** Closed files kept beside the one being written, and how old the newest record of one may be. */
  files: 5, maxAgeDays: 180,
  lineBytes: 8 * 1024, paths: 20, pathChars: 300, queryChars: 200, excerptChars: AUDIT_EXCERPT_CHARS, reasonChars: 300, refChars: 80, readLimit: 500,
} as const;

export type AccessOutcome = 'allowed' | 'denied' | 'error';
/**
 * Whether the access needed the owner's approval, and what stood for it. needed: it did, and there was none.
 * not-possible: refused, and no approval could have allowed it (a write by an agent that is not Trusted, a path that is
 * not a note).
 */
export type AccessApproval = 'not-needed' | 'user-selection' | 'grant' | 'needed' | 'not-possible';
/** turn: what a Trusted agent changed in the vault with its own tools during a turn (ref: the turn's action id). */
export type AccessVia = 'context-packet' | 'tool' | 'gateway' | 'page' | 'turn';

export interface VaultAccessRecord {
  v: 1;
  id: string;
  at: string;
  /** Who asked. */
  asked: PrincipalRef;
  /** On whose behalf, when the asker acted for someone else (the owner who started the turn, an Orchestrator's run). */
  onBehalfOf?: PrincipalRef;
  /** Whose scope was used: who the content went to, or would have. */
  for: PrincipalRef & { runtime?: string; network?: boolean };
  action: VaultAction;
  via: { kind: AccessVia; tool?: string; ref?: string };
  /** Which scope was used: the default, the owner's own pick, a grant (with its id and level), or none. */
  scope: { basis: DecisionBasis | 'none'; grantId?: string; level?: GrantLevel };
  /** What matched: the area, the notes by vault-relative path (bounded), how many, and never their text. */
  matched: { area: VaultArea['kind'] | 'mixed'; part?: EssentialsPart; project?: string; paths: string[]; count: number; version?: string; bytes?: number; truncated?: boolean; query?: string; excerpt?: string };
  approval: AccessApproval;
  outcome: AccessOutcome;
  code?: string;
  reason?: string;
}

/**
 * The record of a connection decision (upgrade plan 4b.5), kept in the same files as the vault's record and bounded the
 * same way. Two kinds: what a turn was handed (action 'hand': each connection with its level and, for a server held to
 * reading, the tools marked as reading), and a call refused (action 'read' or 'act', outcome denied: the gateway's tool of
 * an assistant whose level does not cover it). It never holds a call's arguments, a tool's output, a token or a path.
 * It has no `matched`, so a build from before 4b.5 reading these files skips it (server/trust/audit.ts read()).
 */
export interface ConnectionAccessRecord {
  v: 1;
  kind: 'connection';
  id: string;
  at: string;
  asked: PrincipalRef;
  for: PrincipalRef & { runtime?: string };
  action: 'hand' | 'read' | 'act';
  via: { kind: 'turn' | 'gateway'; tool?: string; ref?: string };
  connections: Array<{ id: string; level: ConnectionLevel; basis: ConnectionBasis; tools?: string[] }>;
  outcome: AccessOutcome;
  code?: string;
  reason?: string;
}
