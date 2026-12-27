import nodePath from 'node:path';
import { coded } from '../lib/http.js';
import type { DurableWriter } from '../orchestration/store.js';
import type { ManagedSession } from '../../shared/unified.js';
import type { Project } from '../../shared/types.js';
import { MCP_EVERY, editingTools, effectiveAccess, effectiveApprovals, effectiveNetwork, mcpLevels, runsTrusted } from '../../shared/access.js';
import { classifyVaultPath, projectKeyOfNote, type VaultArea, type VaultLayout } from '../../shared/vault-areas.js';
import {
  DEFAULT_AGENT_SCOPE, TRUST_IDS, TRUST_SCHEMA_VERSION, assistantConnection, connectionLevel, decide, grantProblem, isOnline, isOwner, mcpConnectionId, mcpEveryConnection, normalSubject, refOf,
  type AccessApproval, type AccessRequest, type AgentPrincipal, type ConnectionAccessRecord, type ConnectionDecision, type ConnectionLevel, type ConnectionOf, type Decision, type ExternalPrincipal, type Grant, type GrantInput, type GrantNarrowing, type OwnerPrincipal, type Principal, type VaultAccessRecord, type VaultAction,
} from '../../shared/trust.js';
import { GrantStore, type GrantView } from './grants.js';
import { VaultAudit, type AccessEntry, type AuditLimits, type ConnectionEntry } from './audit.js';
import { WritebackSetting } from './writeback.js';
import { ConnectionChoices, type ConnectionChoicesStatus } from './connections.js';
import type { WritebackMode, WritebackStatus } from '../../shared/types.js';

/**
 * The trust model as the service holds it (upgrade plan 1.0, 2026-11-10; shared/trust.ts, docs/TRUST-MODEL.md): the
 * configured vault layout, the grants the owner gave, the record of vault reads and writes, and the one way a principal
 * is made. Everything that hands vault content to an agent goes through here:
 *
 *   const principal = trust.agent(session)                       // never from a request, a note or a model's words
 *   const { area, decision } = trust.vault({ principal, path, action, tool })   // path: as the file service resolved it
 *   if (!decision.allow) { trust.record({ ... decision }); refuse }
 *   read; trust.record({ ... decision, paths, version })         // throws when it cannot record: then hand nothing over
 *
 * It starts, sends and reads nothing by itself, and it never opens a note.
 */
/** A project key no note and no grant can carry: a note's key is one path segment (shared/vault-areas.ts vaultSegments),
 * and a grant's key refuses slashes (shared/trust.ts). readsWholeVault asks about it as "any project". */
export const UNNAMED_PROJECT = 'any/project';
/** How often the same refused call of one assistant is written to the record (4b.5); the ones between are counted. */
export const REFUSAL_EVERY_MS = 60_000;
/** The refusals' own record holds at most 2 closed files and the one being written (the vault's other limits). */
export const REFUSAL_LIMITS: Partial<AuditLimits> = { files: 2 };

export interface TrustDeps {
  dataDir: string;
  layout: VaultLayout;
  /** What was wrong with the configured layout, as said once at start. */
  layoutProblems?: string[];
  /** The project records, for a session's active project and its note. */
  projects: () => ReadonlyArray<Pick<Project, 'id' | 'vaultNotePath'>>;
  /** The Team Workspace a managed conversation is a member of now. Absent, or none returned: it is standalone. */
  teamOf?: (sessionId: string) => { id: string; role: 'teammate' | 'orchestrator' } | undefined;
  /** Whether what a grant names exists, so a mistyped id is refused. Absent: not checked (an external assistant's id never is: the gateway's registry is not the service's to read). */
  exists?: { agent(id: string): boolean; project(id: string): boolean; team(id: string): boolean };
  /** Told after a grant changed and was saved (the app's history). It can never affect the change. */
  onChange?: (change: { kind: 'given' | 'narrowed' | 'withdrawn'; grant: Grant; by: OwnerPrincipal }) => void;
  /** Told after the owner changed his standing choice for his agents' changes (the app's history). It can never affect the change. */
  onWriteback?: (change: { from: WritebackMode; to: WritebackMode; by: OwnerPrincipal }) => void;
  /**
   * Whether a skill is on for this agent (upgrade plan 4b.5): its permissions switch Your skills on and the Connections
   * registry has the skill on for it, its project or its team (a skill with no record there is on for everyone, as its tool
   * has it). Absent: no skill is on for any agent.
   */
  skillOn?: (session: Pick<ManagedSession, 'id' | 'provider' | 'projectId' | 'config'>, skillId: string, teamId?: string) => boolean;
  /** Told after the owner changed an assistant's level or the tools marked as reading for an MCP server (the app's
   * history). It can never affect the change. */
  onConnection?: (change: { kind: 'assistant'; id: string; from: ConnectionLevel; to: ConnectionLevel; by: OwnerPrincipal } | { kind: 'reads'; id: string; from: string[]; to: string[]; by: OwnerPrincipal }) => void;
  now?: () => number;
  auditLimits?: Partial<AuditLimits>;
  writer?: DurableWriter;
}

/**
 * Whether an agent's tools can reach the network in a turn, now or after asking. An agent whose files are not confined
 * to its folder (Standard Local, and the runtimes that have no other mode) cannot be kept offline on this PC
 * (shared/access.ts, permissionOptions), so it counts as on whatever its network setting says.
 */
export function networkCapable(provider: ManagedSession['provider'] | undefined, config: ManagedSession['config'] | undefined): boolean {
  if (provider === 'cursor') return false;
  if (!provider || !config) return true;
  return effectiveNetwork(config) !== 'off' || effectiveAccess(provider, config) === 'standard';
}

/**
 * The owner behind a request, from the listener it came in on and never from the request itself: the page on the local
 * listener, or the paired device through the remote door. A route calls this only after its own proof was checked (the
 * page key or the device's cookie, the app's origin, this start's approval token).
 */
export function ownerOf(listener: { door: boolean; device?: { id: string; name: string } } | undefined): OwnerPrincipal | undefined {
  if (!listener) return undefined;
  if (!listener.door) return { kind: 'user' };
  return listener.device ? { kind: 'device', id: listener.device.id, name: listener.device.name } : undefined;
}

/**
 * Where a file lies in the vault, as the vault-relative path the model decides, or undefined when it does not lie in the
 * vault. A file reached through a project's folder is a vault note all the same when that folder holds the vault or lies
 * in it, so whatever reads a file for an agent by another root asks this first and decides the note it names. Both are
 * real paths (links resolved), as the file service's are: FileService.resolve(...).abs and its vault root's path. The
 * vault's own folder answers '', which is no note.
 */
export function vaultPathOf(vaultRoot: string | undefined, abs: string): string | undefined {
  if (!vaultRoot || typeof abs !== 'string' || !abs) return undefined;
  const rel = nodePath.relative(vaultRoot, abs);
  if (nodePath.isAbsolute(rel)) return undefined; // another drive
  const segments = rel.split(nodePath.sep).filter(Boolean);
  return segments[0] === '..' ? undefined : segments.join('/');
}

export interface TrustStatus {
  schemaVersion: number;
  /** What an agent Agentic OS runs may do with no grant at all. */
  defaults: { actions: readonly string[]; areas: string };
  layout: VaultLayout;
  layoutProblems: string[];
  grants: GrantView[];
  unavailable?: string;
  recovery?: string;
  unsaved?: string;
  /** The owner's choices for what each agent and assistant may use (4b.5): each assistant's level, each MCP server's tools
   * marked as reading. */
  connections: ConnectionChoicesStatus;
}

export class TrustService {
  readonly grants: GrantStore;
  readonly audit: VaultAudit;
  /** The refused calls of external assistants (4b.5), in files of their own beside the vault's record with bounds of their
   * own (data/trust/audit/connection-refusals*.jsonl): an assistant that keeps calling while it is held to Off or Read
   * cannot push the vault's records, or the hand-overs written there, out of their window. */
  readonly refusalRecord: VaultAudit;
  /** The owner's standing choice for his agents' proposed changes: wait for his approval, or apply at once (2026-11-10). */
  readonly writeback: WritebackSetting;
  /** The owner's choices for what each agent and assistant may use of what is attached (4b.5). */
  readonly connections: ConnectionChoices;
  readonly layout: VaultLayout;
  private readonly now: () => number;

  constructor(private readonly deps: TrustDeps) {
    this.now = deps.now ?? Date.now;
    this.layout = deps.layout;
    this.grants = new GrantStore(deps.dataDir, this.now, deps.writer);
    this.audit = new VaultAudit(deps.dataDir, { now: this.now, ...(deps.auditLimits ? { limits: deps.auditLimits } : {}) });
    this.refusalRecord = new VaultAudit(deps.dataDir, { now: this.now, name: 'connection-refusals', limits: { ...REFUSAL_LIMITS, ...deps.auditLimits } });
    this.writeback = new WritebackSetting(deps.dataDir, this.now, deps.writer);
    this.connections = new ConnectionChoices(deps.dataDir, this.now, deps.writer);
  }

  // ---------------------------------------------------------------- principals, made here and nowhere else

  /** The principal for an agent Agentic OS runs, from its own record: its project, its team and its network. */
  agent(session: Pick<ManagedSession, 'id' | 'provider' | 'projectId' | 'config'>): AgentPrincipal {
    const project = session.projectId ? this.deps.projects().find((p) => p.id === session.projectId) : undefined;
    const key = project?.vaultNotePath ? projectKeyOfNote(project.vaultNotePath, this.layout) : undefined;
    const team = this.deps.teamOf?.(session.id);
    // Trusted approvals with its editing role's tools, read from its own record now: with a grant to propose, the one condition
    // to write notes itself. A role whose policy writes ('workspace': Edit or Test) has them, and since 2026-11-12 so does an
    // agent Trusted in Standard Local in any role (the owner: every tool in every role; shared/access.ts editingTools), so a
    // Trusted reviewer there changes notes as its Edit role would. Below that a Review or Coordinate agent has no file tool that
    // writes, so it proposes (review of 2026-11-10: a Review Claude set to Trusted was told it could change notes).
    const trusted = !!session.provider && !!session.config && editingTools(session.provider, session.config) && effectiveApprovals(session.provider, session.config) === 'trusted';
    // the MCP servers its permissions name (4b.5), each by its connection id with its level; "every server" as one entry
    const own: Record<string, 'read' | 'act'> = {};
    if (session.provider && session.config) for (const { name, level } of mcpLevels(session.config)) own[name === MCP_EVERY ? mcpEveryConnection(session.provider) : mcpConnectionId(session.provider, name)] = level;
    return { kind: 'agent', id: session.id, runtime: session.provider, ...(session.projectId ? { projectId: session.projectId } : {}), projectKeys: key ? [key] : [], ...(team ? { team: { id: team.id, role: team.role } } : {}), network: networkCapable(session.provider, session.config), ...(trusted ? { trusted: true } : {}), ...(session.provider && session.config && runsTrusted(session.provider, session.config) ? { open: true } : {}), ...(Object.keys(own).length ? { connections: own } : {}) };
  }

  /** The principal for an external assistant, by the client id the MCP gateway authenticated. */
  external(clientId: string): ExternalPrincipal {
    if (typeof clientId !== 'string' || !TRUST_IDS.external.test(clientId)) throw coded('Not an MCP gateway client id.', 'BAD_REQUEST');
    return { kind: 'external', id: clientId };
  }

  // ---------------------------------------------------------------- decisions

  /** The area a note is in. `path` is the vault-relative path as the file service resolved it. */
  area(path: unknown): VaultArea { return classifyVaultPath(path, this.layout); }

  /** The decision, with the grants and the owner's connection levels as they stand at this moment. */
  decide(request: AccessRequest): Decision { return decide(request, { grants: this.grants.all(), now: this.now(), connections: { assistants: this.connections.levels() } }); }

  // ---------------------------------------------------------------- what each agent may use (upgrade plan 4b.5)

  /** The principal for this agent with its own choice for one skill read in (the registry's, through deps.skillOn). teamId:
   * the team a turn works for, when it is not the team the agent is a member of (a turn's own scope). */
  private withSkill(session: Pick<ManagedSession, 'id' | 'provider' | 'projectId' | 'config'>, principal: AgentPrincipal, skillId: string, teamId: string | undefined): AgentPrincipal {
    const on = !!this.deps.skillOn?.(session, skillId, teamId);
    return on ? { ...principal, connections: { ...principal.connections, [skillId]: 'act' } } : principal;
  }

  /** What this agent may do through one connection now: its level and why (shared/trust.ts connectionLevel). opts.teamId:
   * for a skill, the team the turn works for, null for none (the registry's "on for a team", exactly as a turn's own scope
   * says it); left out, the team the agent is a member of. */
  connectionFor(session: Pick<ManagedSession, 'id' | 'provider' | 'projectId' | 'config'>, r: { id: string; of: ConnectionOf }, opts: { teamId?: string | null } = {}): ConnectionDecision {
    const base = this.agent(session), team = 'teamId' in opts ? opts.teamId ?? undefined : base.team?.id;
    const principal = r.of === 'skill' ? this.withSkill(session, base, r.id, team) : base;
    return connectionLevel(principal, r, { connections: { assistants: this.connections.levels() } });
  }

  /** What an external assistant may do through its own gateway key now: the owner's level, or as its key allows. */
  assistantLevel(clientId: string): ConnectionDecision {
    return connectionLevel(this.external(clientId), { id: assistantConnection(clientId), of: 'assistant' }, { connections: { assistants: this.connections.levels() } });
  }

  /**
   * One call by an external assistant through the gateway, decided now (4b.5): reading needs Read or more, acting needs
   * Read and act. A refusal is recorded (who, the tool, the level and why) before it is answered; a call allowed here goes
   * on to the route's own checks, the vault's grants and the key's scopes, which still decide what it gets.
   */
  gatewayCall(clientId: string, tool: string, action: 'read' | 'act', ref?: string): Decision {
    const principal = this.external(clientId), r = { id: assistantConnection(clientId), of: 'assistant' as const };
    const decision = this.decide({ principal, resource: { kind: 'connection', ...r }, action, tool });
    if (!decision.allow) {
      // written to the refusals' own record (refusalRecord), never the vault's; and the same refusal again within a minute is
      // counted, not written again, so even that record turns over slowly; the next one written says how many were not
      const level = this.assistantLevel(clientId), key = `${clientId}\0${tool}\0${action}\0${level.level}`, now = this.now(), last = this.refusals.get(key);
      if (last && now - last.at < REFUSAL_EVERY_MS) { last.more++; return decision; }
      this.refusalRecord.appendConnection({ for: refOf(principal), action, via: { kind: 'gateway', tool, ...(ref ? { ref } : {}) }, connections: [{ id: r.id, level: level.level, basis: level.basis }], outcome: 'denied', code: 'TURNED_OFF', reason: `${decision.reason}${last?.more ? ` (${last.more} more like it refused since the last one written)` : ''}` });
      this.refusals.set(key, { at: now, more: 0 });
      if (this.refusals.size > 500) this.refusals.delete(this.refusals.keys().next().value!);
    }
    return decision;
  }

  /**
   * A tool call of an agent's MCP server that its level, its role or the server's own tool switches refused before anything
   * was sent: Local · Strata's, where Agentic OS is the MCP client and makes every call (review of 2026-11-11). Written to
   * the refusals' own record as an assistant's refused call is (who, the server's connection at its level, the tool, why),
   * the same refusal at most once a minute, the next one saying how many were not. It holds no argument. Never throws: the
   * call stays refused whether or not its record could be written.
   */
  agentCallRefused(agent: { id: string; runtime: string }, actionId: string, connection: { id: string; level: ConnectionLevel }, tool: string, reason: string): void {
    const key = `agent\0${agent.id}\0${connection.id}\0${tool}`, now = this.now(), last = this.refusals.get(key);
    if (last && now - last.at < REFUSAL_EVERY_MS) { last.more++; return; }
    try {
      // the tool's own name is kept where it is one the record's tool field takes; it is always in the reason
      this.refusalRecord.appendConnection({ for: { kind: 'agent', id: agent.id, runtime: agent.runtime }, action: 'act', via: { kind: 'turn', ...(TRUST_IDS.tool.test(tool) ? { tool } : {}), ref: actionId }, connections: [{ id: connection.id, level: connection.level, basis: 'own-permissions' }], outcome: 'denied', code: 'HELD', reason: `${tool.slice(0, 128)}: ${reason}${last?.more ? ` (${last.more} more like it refused since the last one written)` : ''}` });
    } catch { return; }
    this.refusals.set(key, { at: now, more: 0 });
    if (this.refusals.size > 500) this.refusals.delete(this.refusals.keys().next().value!);
  }

  /** Writes one record of a connection decision. Throws when it cannot be written: the caller then hands nothing over. */
  recordConnection(entry: ConnectionEntry): ConnectionAccessRecord { return this.audit.appendConnection(entry); }

  /** The connection records, newest first, from both places they are written: the hand-overs in the vault's record and the
   * refused calls in their own (refusalRecord), merged by time under the same filter and limit. */
  connectionRecords(filter: { limit?: number; before?: string; for?: string } = {}): { records: ConnectionAccessRecord[]; more: boolean } {
    const limit = Math.max(1, Math.min(this.audit.limits.readLimit, Math.floor(filter.limit ?? 100) || 100));
    const a = this.audit.readConnections({ ...filter, limit }), b = this.refusalRecord.readConnections({ ...filter, limit });
    const merged = [...a.records, ...b.records].sort((x, y) => Date.parse(y.at) - Date.parse(x.at) || y.id.localeCompare(x.id));
    return { records: merged.slice(0, limit), more: a.more || b.more || merged.length > limit };
  }

  /**
   * What a turn is handed of one kind of connection (MCP servers, or skills), recorded before the turn starts (4b.5). Only a
   * hand-over that differs from the last one recorded for that agent and kind since this start is written: the record then
   * reads "from this turn on", and the turns after it that were handed the same add nothing to the bounded files the vault's
   * reads share. Throws when it cannot be written; the caller then starts nothing.
   */
  recordHandOver(agent: { id: string; runtime: string }, actionId: string, kind: 'mcp' | 'skill', connections: ConnectionEntry['connections'], reason?: string): ConnectionAccessRecord | undefined {
    const key = `${agent.id}\0${kind}`, signature = JSON.stringify([connections, reason ?? '']);
    if (this.handed.get(key) === signature) return undefined;
    // handed nothing: written only when it ends a hand-over recorded before, so an agent that never had any adds nothing
    if (!connections.length && !reason && !this.handed.has(key)) return undefined;
    const record = this.recordConnection({ for: { kind: 'agent', id: agent.id, runtime: agent.runtime }, action: 'hand', via: { kind: 'turn', ref: actionId }, connections, outcome: 'allowed', ...(reason ? { reason } : {}) });
    this.handed.set(key, signature);
    if (this.handed.size > 2000) this.handed.delete(this.handed.keys().next().value!);
    return record;
  }
  /** The last hand-over recorded per agent and kind, and the last refusal written per assistant and tool (memory only). */
  private readonly handed = new Map<string, string>();
  private readonly refusals = new Map<string, { at: number; more: number }>();

  /** The owner sets an assistant's level ('act': back to as its key allows). Only the owner; told to the app's history. */
  setAssistantLevel(by: Principal | undefined, clientId: string, level: ConnectionLevel): ConnectionChoicesStatus {
    const now = () => { const l = this.connections.levels(); return Object.hasOwn(l, clientId) ? l[clientId]! : 'act'; }, from = now();
    // told even when a lower level could not be saved: it is in force (ConnectionChoices.commit)
    try { this.connections.setAssistant(by, clientId, level); }
    finally { const to = now(); if (to !== from && isOwner(by)) try { this.deps.onConnection?.({ kind: 'assistant', id: clientId, from, to, by }); } catch { /* the history never undoes the change */ } }
    return this.connections.status();
  }

  /** The owner marks which tools of an MCP server only read. Only the owner; told to the app's history. */
  setMcpReads(by: Principal | undefined, connectionId: string, tools: unknown): ConnectionChoicesStatus {
    const from = this.connections.readTools(connectionId);
    try { this.connections.setReadTools(by, connectionId, tools); }
    finally { const to = this.connections.readTools(connectionId); if (to.join('\n') !== from.join('\n') && isOwner(by)) try { this.deps.onConnection?.({ kind: 'reads', id: connectionId, from, to, by }); } catch { /* the history never undoes the change */ } }
    return this.connections.status();
  }

  /**
   * Whether an agent may read every part of the vault now (owner, 2026-11-10: direct reading of the vault folder for an
   * agent he let read the whole vault): reading is allowed in the other area, both essentials and any project, as the
   * grants stand at this moment. It decides through decide(); it reads no grant's shape. "Any project" is asked as a
   * project no note and no grant can name (UNNAMED_PROJECT), so neither the agent's own project nor a grant naming one
   * project answers it: only a scope covering every project does.
   */
  readsWholeVault(session: Pick<ManagedSession, 'id' | 'provider' | 'projectId' | 'config'>): boolean {
    return this.wholeVault(this.agent(session), 'read');
  }

  /**
   * Whether an agent may change the notes of the whole vault directly, with its own tools, now (the owner, 2026-11-10): its approvals are Trusted and the grants let it read and
   * change every part of it (rule 7: a write is decided as "write", which a grant to propose covers for a Trusted agent),
   * as they stand at this moment. Decided through decide(), area by area as readsWholeVault is; it reads no grant's shape.
   * Asked again at each turn, so turning Trusted off or withdrawing the grant closes it from the next turn.
   */
  writesVaultDirectly(session: Pick<ManagedSession, 'id' | 'provider' | 'projectId' | 'config'>): boolean {
    const principal = this.agent(session);
    return this.wholeVault(principal, 'read') && this.wholeVault(principal, 'write');
  }

  /** The decision for every area of the vault (essentials, any project, other) for one action, as the grants stand now:
   * the first refusal, or the allowance for "other" (what the record of a whole-vault action names as its basis). */
  wholeVaultDecision(principal: AgentPrincipal, action: VaultAction): Decision {
    const areas: VaultArea[] = [{ kind: 'other' }, { kind: 'essentials', part: 'personal' }, { kind: 'essentials', part: 'shared' }, { kind: 'project', key: UNNAMED_PROJECT }];
    const decisions = areas.map((area) => this.decide({ principal, resource: { kind: 'vault', area }, action }));
    return decisions.find((d) => !d.allow) ?? decisions[0]!;
  }

  private wholeVault(principal: AgentPrincipal, action: VaultAction): boolean { return this.wholeVaultDecision(principal, action).allow; }

  /**
   * Whether an agent may do this to at least one part of the vault that can hold its notes, as the grants stand now
   * (lean deliveries, 2026-11-13: a vault tool is offered only to an agent that can use it). Decided through decide(),
   * area by area, the way a call through `tool` would be: the essentials the layout names, the agent's own project, every
   * project a grant names, any project, and the rest. It reads no grant's shape beyond the project keys it names. Cheap
   * and pure: no note is opened.
   */
  reachesVault(session: Pick<ManagedSession, 'id' | 'provider' | 'projectId' | 'config'>, action: VaultAction, tool?: string): boolean {
    const principal = this.agent(session);
    const areas: VaultArea[] = [{ kind: 'other' }, { kind: 'project', key: UNNAMED_PROJECT }, ...[...new Set(this.layout.essentials.map((e) => e.part))].map((part) => ({ kind: 'essentials' as const, part })), ...principal.projectKeys.map((key) => ({ kind: 'project' as const, key }))];
    for (const g of this.grants.all()) for (const s of g.scopes ?? []) if (s.area === 'project') areas.push({ kind: 'project', key: s.key });
    return areas.some((area) => this.decide({ principal, resource: { kind: 'vault', area }, action, ...(tool ? { tool } : {}) }).allow);
  }

  /** One request about one note: where the note is, and whether this principal may do this to it. */
  vault(input: { principal: Principal; path: unknown; action: VaultAction; tool?: string; selectedBy?: Principal }): { area: VaultArea; decision: Decision } {
    const area = this.area(input.path);
    return { area, decision: this.decide({ principal: input.principal, resource: { kind: 'vault', area, ...(typeof input.path === 'string' ? { path: input.path } : {}) }, action: input.action, ...(input.tool ? { tool: input.tool } : {}), ...(input.selectedBy ? { selectedBy: input.selectedBy } : {}) }) };
  }

  // ---------------------------------------------------------------- the record

  /**
   * Writes the record of one request from its decision. For an allowed read call it before the content leaves: it
   * throws when the record cannot be written, and then nothing is handed over. `error` marks a request that was allowed
   * but did not complete (the note was gone, or not text).
   */
  record(input: {
    asked: Principal; onBehalfOf?: Principal; for: Principal; action: VaultAction; via: AccessEntry['via'];
    area: VaultArea | 'mixed'; decision: Decision; paths: string[]; count?: number; version?: string; bytes?: number; truncated?: boolean; query?: string; excerpt?: string;
    error?: { code?: string; reason: string };
  }): VaultAccessRecord {
    const d = input.decision, area = input.area;
    const approval: AccessApproval = d.allow ? (d.basis === 'grant' ? 'grant' : d.basis === 'user-selection' ? 'user-selection' : 'not-needed') : d.grantable ? 'needed' : 'not-possible';
    return this.audit.append({
      asked: refOf(input.asked), ...(input.onBehalfOf ? { onBehalfOf: refOf(input.onBehalfOf) } : {}),
      for: { ...refOf(input.for), ...(input.for.kind === 'agent' || input.for.kind === 'observed' ? { runtime: input.for.runtime } : {}), ...(input.for.kind === 'agent' || input.for.kind === 'external' ? { network: isOnline(input.for) } : {}) },
      action: input.action, via: input.via,
      scope: d.allow ? { basis: d.basis, ...(d.grantId ? { grantId: d.grantId } : {}), ...(d.level ? { level: d.level } : {}) } : { basis: 'none' },
      matched: {
        area: area === 'mixed' ? 'mixed' : area.kind, ...(area !== 'mixed' && area.kind === 'essentials' ? { part: area.part } : {}), ...(area !== 'mixed' && area.kind === 'project' ? { project: area.key } : {}),
        paths: input.paths, ...(input.count !== undefined ? { count: input.count } : {}), ...(input.version ? { version: input.version } : {}), ...(input.bytes !== undefined ? { bytes: input.bytes } : {}), ...(input.truncated ? { truncated: true } : {}),
        ...(input.query ? { query: input.query } : {}), ...(input.excerpt ? { excerpt: input.excerpt } : {}),
      },
      approval,
      outcome: !d.allow ? 'denied' : input.error ? 'error' : 'allowed',
      ...(d.allow ? (input.error ? { ...(input.error.code ? { code: input.error.code } : {}), reason: input.error.reason } : { reason: d.reason }) : { code: d.code, reason: d.reason }),
    });
  }

  // ---------------------------------------------------------------- grants: only the owner's routes reach these

  private mayChange(by: Principal | undefined): OwnerPrincipal {
    if (!isOwner(by)) throw coded('Only the owner, at the PC or on a paired device, gives, narrows or withdraws a grant. Nothing was changed.', 'FORBIDDEN');
    return by;
  }

  private told(kind: 'given' | 'narrowed' | 'withdrawn', grant: Grant, by: OwnerPrincipal): Grant {
    try { this.deps.onChange?.({ kind, grant, by }); } catch { /* the history never undoes the change */ }
    return grant;
  }

  give(by: Principal | undefined, input: GrantInput): Grant {
    const owner = this.mayChange(by), problem = grantProblem(input, this.now());
    if (problem) throw coded(problem, 'BAD_REQUEST');
    const subject = normalSubject(input.subject)!, exists = this.deps.exists;
    if (exists) {
      if ((subject.level === 'agent' || subject.level === 'tool') && subject.holder.kind === 'agent' && !exists.agent(subject.holder.id)) throw coded('No agent Lattice Aspect runs has that id.', 'NOT_FOUND');
      if (subject.level === 'project' && !exists.project(subject.projectId)) throw coded('No project has that id.', 'NOT_FOUND');
      if (subject.level === 'workspace' && !exists.team(subject.teamId)) throw coded('No Team Workspace has that id.', 'NOT_FOUND');
    }
    const before = this.grants.all().length, grant = this.grants.give(owner, input);
    return this.grants.all().length > before ? this.told('given', grant, owner) : grant;
  }

  narrow(by: Principal | undefined, id: string, to: GrantNarrowing): Grant {
    const owner = this.mayChange(by), before = this.grants.get(id).revision, grant = this.grants.narrow(owner, id, to);
    return grant.revision !== before ? this.told('narrowed', grant, owner) : grant;
  }

  withdraw(by: Principal | undefined, id: string): Grant {
    const owner = this.mayChange(by), before = this.grants.get(id).revision, grant = this.grants.withdraw(owner, id);
    return grant.revision !== before ? this.told('withdrawn', grant, owner) : grant;
  }

  /**
   * The owner's standing choice for his agents' proposed changes to his notes: 'ask' (each waits for his approval) or
   * 'apply' (applied at once, keeping the version each replaces, with an undo). Only the owner sets it, as for a grant.
   */
  writebackStatus(): WritebackStatus { return this.writeback.status(); }

  setWriteback(by: Principal | undefined, mode: WritebackMode): WritebackStatus {
    const before = this.writeback.mode();
    const tell = () => {
      const to = this.writeback.mode();
      if (to !== before && isOwner(by)) try { this.deps.onWriteback?.({ from: before, to, by }); } catch { /* the history never undoes the change */ }
    };
    try { this.writeback.set(by, mode); } catch (error) { tell(); throw error; }
    tell();
    return this.writeback.status();
  }

  /** What is in force: the default scope, the layout the areas are read from, and every grant kept. */
  status(): TrustStatus {
    return {
      schemaVersion: TRUST_SCHEMA_VERSION, defaults: { actions: [...DEFAULT_AGENT_SCOPE.actions], areas: DEFAULT_AGENT_SCOPE.areas }, layout: this.layout, layoutProblems: [...(this.deps.layoutProblems ?? [])], grants: this.grants.list(),
      ...(this.grants.unavailable ? { unavailable: this.grants.unavailable } : {}), ...(this.grants.recovery ? { recovery: this.grants.recovery } : {}), ...(this.grants.unsaved ? { unsaved: this.grants.unsaved } : {}),
      connections: this.connections.status(),
    };
  }
}
