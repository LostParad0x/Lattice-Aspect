import type { AgentProvider, AgentSummary, Project } from '../../shared/types.js';
import { RUNTIME_NAME } from '../../shared/identity.js';
import type { AttentionItem, DispatchView } from '../../shared/orchestration.js';
import {
  agentNodeId,
  inProject,
  projectNodeId,
  resolveMemberships,
  SCOPE_RE,
  type CanvasAgent,
  type CanvasCandidate,
  type CanvasDispatch,
  type CanvasEdge,
  type CanvasExport,
  type CanvasProject,
  type CanvasView,
  type CollaborationLink,
  type ProjectAssociation,
  type ScopeLayout,
} from '../../shared/canvas.js';
import type { AppConfig } from '../config.js';
import type { Store } from '../store.js';
import type { AgentService } from '../agents/service.js';
import type { OrchestrationService } from '../orchestration/service.js';
import type { DurableWriter } from '../orchestration/store.js';
import type { ActivityService } from '../activity/service.js';
import { isOpen } from '../orchestration/attention.js';
import { SESSION_ID_RE } from '../agents/transcripts.js';
import { nowIso } from '../lib/ids.js';
import { CANVAS_SCHEMA, CanvasStore, type LayoutInput } from './store.js';
import { seedPositions } from './seed.js';

/**
 * The Canvas read model (docs/CANVAS.md): one request reads the truth once (the agents list the Agents view uses, the
 * outbox, attention, relationships) and returns cards, typed lines and the saved layout for one scope. Reading it
 * never starts, resumes, forks, messages or summarizes anything, and never moves a card that has a saved place.
 */

/** Relevant agent cards shown without being pinned (the rest are in Add agent). */
const ALL_LIMIT = 48;
const PROJECT_LIMIT = 60;
/** Saved cards outside the recent list looked up per request (each is a read of one transcript's metadata). */
const REFERENCE_CHECKS = 30;
const REFERENCE_TTL_MS = 60_000;
const DISPATCH_DAYS = 14;
const DAY = 24 * 60 * 60 * 1000;
const TERMINAL = new Set(['acknowledged', 'failed', 'cancelled']);

type Facts = Awaited<ReturnType<AgentService['attentionFacts']>>;

function fault(message: string, code: string, extra: Record<string, unknown> = {}): Error {
  return Object.assign(new Error(message), { code, ...extra });
}

const splitKey = (key: string): { provider: AgentProvider; sessionId: string } | undefined => {
  const [, provider, sessionId = ''] = /^(claude|codex):(.+)$/.exec(key) ?? [];
  return provider && SESSION_ID_RE.test(sessionId) ? { provider: provider as AgentProvider, sessionId: sessionId.toLowerCase() } : undefined;
};
const nodeOfKey = (key: string) => {
  const k = splitKey(key);
  return k ? agentNodeId(k.provider, k.sessionId) : undefined;
};

/** What a dispatch line shows when several handoffs share a pair: the one that most needs the owner, then the newest. */
const HEADLINE: Record<string, number> = { 'pending-approval': 0, held: 1, 'delivery-unknown': 2, dispatching: 3, approved: 4, acknowledged: 5, failed: 6 };
function headlineRank(d: DispatchView): number {
  if (d.state === 'acknowledged' && d.outcome === 'response-ready') return 4.5;
  if (d.resolution) return 9;
  return HEADLINE[d.state] ?? 8;
}

function slim(d: DispatchView): CanvasDispatch {
  return {
    id: d.id,
    sourceKey: d.source.key ?? '',
    targetKey: d.target.key,
    ...(d.projectId ? { projectId: d.projectId } : {}),
    route: d.route,
    state: d.state,
    ...(d.stateReason ? { stateReason: d.stateReason.slice(0, 400) } : {}),
    outcome: d.outcome,
    ...(d.objective ? { objective: d.objective.slice(0, 300) } : {}),
    work: d.work.state,
    ...(d.resolution ? { resolution: d.resolution.state } : {}),
    canCancel: d.canCancel,
    canApprove: d.canApprove,
    createdAt: d.createdAt,
    updatedAt: d.updatedAt,
  };
}

export class CanvasService {
  readonly store: CanvasStore;
  /** Saved cards outside the recent list: what a read-only lookup found, kept a minute so polls do not repeat it. */
  private readonly references = new Map<string, { at: number; agent?: AgentSummary }>();

  constructor(
    private readonly ctx: { config: AppConfig; store: Store; agents: AgentService; orchestration: OrchestrationService; activity?: ActivityService },
    opts: { writer?: DurableWriter } = {},
  ) {
    this.store = new CanvasStore(ctx.config.dataDir, opts.writer);
  }

  /** "all", or "project:<id>" of a project that exists. */
  private scope(scope: string): { projectId?: string; project?: Project } {
    if (!SCOPE_RE.test(scope)) throw fault('Not a canvas scope.', 'BAD_REQUEST');
    if (scope === 'all') return {};
    const projectId = scope.slice('project:'.length);
    const project = this.ctx.store.state.projects.find((p) => p.id === projectId);
    if (!project) throw fault('Project not found', 'NOT_FOUND');
    return { projectId, project };
  }

  // ------------------------------------------------------------------ the read model

  /** `fresh`: place every card as if none had a saved place (Arrange); nothing is saved by reading. */
  async view(scope: string, opts: { fresh?: boolean } = {}): Promise<CanvasView> {
    const { projectId } = this.scope(scope);
    const checkedAt = nowIso();
    const partial: string[] = [];
    const layout = this.store.get(scope);
    const placed = layout.nodes;
    const orch = this.ctx.orchestration;
    const facts: Facts = await this.ctx.agents.attentionFacts();
    if (!facts.claudeLive.ok) partial.push(`Which Claude sessions are live could not be read (${facts.claudeLive.error ?? 'no answer'}); their states come from transcript activity.`);
    let attention: AttentionItem[] = [];
    try {
      const report = await orch.attention(projectId, facts);
      attention = report.items.filter(isOpen);
      for (const u of report.unread) partial.push(`Needs attention: ${u}`);
    } catch (e) {
      partial.push(`What needs attention could not be worked out (${(e as Error).message}).`);
    }
    const rel = orch.relationships();
    const now = Date.now();
    // handoffs between sessions: every unfinished one, and finished ones from the last two weeks (cancelled ones draw no line)
    const dispatches = orch.list({}).filter((d) => d.kind === 'handoff' && d.source.kind === 'session' && !!d.source.key && d.state !== 'cancelled' && (!projectId || d.projectId === projectId) && (!TERMINAL.has(d.state) || now - Date.parse(d.updatedAt) < DISPATCH_DAYS * DAY));

    const listed = facts.agents.filter((a) => !a.sessionId.startsWith('turn_') && SESSION_ID_RE.test(a.sessionId));
    const byKey = new Map(listed.map((a) => [a.key, a]));
    const attentionCount = new Map<string, number>();
    for (const i of attention) if (i.agentKey) attentionCount.set(i.agentKey, (attentionCount.get(i.agentKey) ?? 0) + 1);
    const links = rel.links.filter((l) => !projectId || l.projectId === projectId);
    const manualHere = projectId ? rel.associations.filter((a) => a.projectId === projectId) : [];
    const linkKeys = new Set(links.flatMap((l) => [l.sourceKey, l.targetKey]));
    const dispatchKeys = new Set(dispatches.flatMap((d) => [d.source.key!, d.target.key]));
    const node = (a: { provider: AgentProvider; sessionId: string }) => agentNodeId(a.provider, a.sessionId);
    const hidden = (id: string) => !!placed[id]?.hidden;
    const pinned = (id: string) => !!placed[id]?.pinned;
    const live = (a: AgentSummary) => a.state === 'working' || a.state === 'idle' || a.turn?.state === 'running';
    const score = (a: AgentSummary) => (live(a) ? 0 : attentionCount.has(a.key) ? 1 : dispatchKeys.has(a.key) || linkKeys.has(a.key) ? 2 : a.state === 'active' ? 3 : 4);

    // which agents this scope shows: pinned, then the relevant ones up to a limit
    const candidates = listed.filter((a) => !hidden(node(a)));
    const relevant = candidates
      .filter((a) => !pinned(node(a)))
      .filter((a) => {
        const related = linkKeys.has(a.key) || dispatchKeys.has(a.key);
        if (!projectId) return live(a) || a.state === 'active' || attentionCount.has(a.key) || related;
        const member = inProject(a, projectId);
        const manual = a.memberships?.some((m) => m.projectId === projectId && m.associationId);
        const recent = !!a.lastActivityAt && now - Date.parse(a.lastActivityAt) < 7 * DAY;
        return related || (member && (live(a) || a.state === 'active' || !!manual || recent || attentionCount.has(a.key)));
      })
      .sort((x, y) => score(x) - score(y) || (y.lastActivityAt ?? '').localeCompare(x.lastActivityAt ?? '') || x.key.localeCompare(y.key));
    const limit = projectId ? PROJECT_LIMIT : ALL_LIMIT;
    const shown = new Map<string, AgentSummary>();
    for (const a of candidates) if (pinned(node(a))) shown.set(a.key, a);
    for (const a of relevant.slice(0, limit)) shown.set(a.key, a);
    const omitted = Math.max(0, relevant.length - limit);

    // saved cards whose session is not in the recent list: looked up read-only, or kept as unavailable references
    const wanted = new Set<string>();
    for (const [id, p] of Object.entries(placed)) if (id.startsWith('agent:') && p.pinned && !p.hidden) wanted.add(id.slice('agent:'.length));
    for (const k of linkKeys) wanted.add(k);
    for (const d of dispatches) {
      wanted.add(d.source.key!);
      wanted.add(d.target.key);
    }
    for (const a of manualHere) wanted.add(a.sessionKey);
    const references: CanvasAgent[] = [];
    let checks = 0;
    let unchecked = 0;
    for (const key of wanted) {
      const k = splitKey(key);
      if (!k || shown.has(key) || hidden(agentNodeId(k.provider, k.sessionId))) continue;
      const listedOne = byKey.get(key);
      if (listedOne) {
        shown.set(key, listedOne);
        continue;
      }
      let ref = this.references.get(key);
      if (!ref || now - ref.at > REFERENCE_TTL_MS) {
        if (checks >= REFERENCE_CHECKS) {
          unchecked++;
          references.push(this.unavailable(key, placed[agentNodeId(k.provider, k.sessionId)]?.label, rel.associations, 'Not checked this time: too many saved cards are outside the recent list.'));
          continue;
        }
        checks++;
        let agent: AgentSummary | undefined;
        try {
          agent = await this.ctx.agents.get(k.provider, k.sessionId);
        } catch {
          agent = undefined;
        }
        ref = { at: now, ...(agent ? { agent } : {}) };
        this.references.set(key, ref);
      }
      if (ref.agent) references.push({ ...this.card(ref.agent, attentionCount), aged: true });
      else references.push(this.unavailable(key, placed[agentNodeId(k.provider, k.sessionId)]?.label, rel.associations, 'Not found on this machine. It may have been deleted or moved; this card is a reference and was not replaced by another session.'));
    }
    if (unchecked) partial.push(`${unchecked} saved card${unchecked === 1 ? '' : 's'} outside the recent list were not checked this time.`);
    if (this.references.size > 500) this.references.clear();

    const agents: CanvasAgent[] = [...[...shown.values()].map((a) => this.card(a, attentionCount)), ...references];
    // Live Activity's newest observed operation per card (observation only; one pass for all cards)
    if (this.ctx.activity) {
      const acts = this.ctx.activity.cardActivities(agents.filter((a) => !a.unavailable).map((a) => a.key));
      for (const a of agents) {
        const act = acts.get(a.key);
        if (act) a.activity = act;
      }
    }
    const agentNodes = new Set(agents.map((a) => a.nodeId));

    // project cards
    const projects: CanvasProject[] = [];
    const projectIds = new Set<string>();
    if (projectId) projectIds.add(projectId);
    else {
      for (const a of agents) for (const m of a.memberships) projectIds.add(m.projectId);
      for (const l of links) projectIds.add(l.projectId);
      for (const [id, p] of Object.entries(placed)) if (id.startsWith('project:') && p.pinned) projectIds.add(id.slice('project:'.length));
    }
    for (const id of [...projectIds].sort()) {
      const p = this.ctx.store.state.projects.find((x) => x.id === id);
      if (!p || (!projectId && hidden(projectNodeId(id)))) continue;
      projects.push({ nodeId: projectNodeId(id), id, name: p.name, ...(p.rootPath ? { rootPath: p.rootPath } : {}), ...(p.vaultNotePath ? { vaultNotePath: p.vaultNotePath } : {}), roles: orch.roles(id) });
    }
    projects.sort((x, y) => x.name.localeCompare(y.name) || x.id.localeCompare(y.id));
    const projectNodes = new Set(projects.map((p) => p.nodeId));

    // lines
    const edges: CanvasEdge[] = [];
    for (const a of agents)
      for (const m of a.memberships) {
        const target = projectNodeId(m.projectId);
        if (!projectNodes.has(target)) continue;
        edges.push({ id: `m:${a.nodeId}>${target}`, type: 'membership', source: a.nodeId, target, basis: m.basis, ...(m.role ? { role: m.role } : {}), ...(m.associationId ? { associationId: m.associationId } : {}), projectId: m.projectId });
      }
    for (const l of links) {
      const source = nodeOfKey(l.sourceKey);
      const target = nodeOfKey(l.targetKey);
      if (!source || !target || !agentNodes.has(source) || !agentNodes.has(target)) continue;
      edges.push({ id: `l:${l.id}`, type: 'collaboration', source, target, linkId: l.id, kind: l.kind, projectId: l.projectId });
    }
    const pairs = new Map<string, DispatchView[]>();
    for (const d of dispatches) {
      const source = nodeOfKey(d.source.key!);
      const target = nodeOfKey(d.target.key);
      if (!source || !target || !agentNodes.has(source) || !agentNodes.has(target)) continue;
      const id = `d:${source}>${target}`;
      pairs.set(id, [...(pairs.get(id) ?? []), d]);
    }
    for (const [id, list] of pairs) {
      const sorted = [...list].sort((x, y) => headlineRank(x) - headlineRank(y) || y.createdAt.localeCompare(x.createdAt));
      const head = sorted[0]!;
      edges.push({ id, type: 'dispatch', source: nodeOfKey(head.source.key!)!, target: nodeOfKey(head.target.key)!, outcome: head.outcome, state: head.state, count: list.length, dispatchIds: sorted.slice(0, 20).map((d) => d.id), ...(head.projectId ? { projectId: head.projectId } : {}) });
    }
    const attentionByNode = new Map<string, string[]>();
    for (const i of attention) {
      const target = i.agentKey ? nodeOfKey(i.agentKey) : i.projectId ? projectNodeId(i.projectId) : undefined;
      if (!target || (!agentNodes.has(target) && !projectNodes.has(target))) continue;
      attentionByNode.set(target, [...(attentionByNode.get(target) ?? []), i.key]);
    }
    for (const [target, keys] of attentionByNode) edges.push({ id: `a:${target}`, type: 'attention', source: 'attention', target, attentionKeys: keys });

    // first places for cards without a saved one (saved by the page; existing places never move)
    const saved: Record<string, { x: number; y: number }> = {};
    if (!opts.fresh) for (const id of [...agentNodes, ...projectNodes, 'attention']) if (placed[id] && !placed[id]!.hidden) saved[id] = { x: placed[id]!.x, y: placed[id]!.y };
    const order = (list: CanvasAgent[]) => [...list].sort((x, y) => stateRank(x) - stateRank(y) || x.key.localeCompare(y.key)).map((a) => a.nodeId);
    const clusters: Array<{ project?: string; agents: string[] }> = [];
    if (projectId) {
      const members = agents.filter((a) => a.memberships.some((m) => m.projectId === projectId));
      const others = agents.filter((a) => !a.memberships.some((m) => m.projectId === projectId));
      clusters.push({ project: projectNodeId(projectId), agents: [...order(members), ...order(others)] });
    } else {
      const home = new Map<string, CanvasAgent[]>();
      const loose: CanvasAgent[] = [];
      for (const a of agents) {
        const m = a.memberships.find((x) => projectNodes.has(projectNodeId(x.projectId)));
        if (m) home.set(m.projectId, [...(home.get(m.projectId) ?? []), a]);
        else loose.push(a);
      }
      for (const p of projects) clusters.push({ project: p.nodeId, agents: order(home.get(p.id) ?? []) });
      if (loose.length) clusters.push({ agents: order(loose) });
    }
    const seeds = seedPositions({ clusters, attention: true, saved });

    return {
      scope,
      checkedAt,
      layout,
      seeds,
      projects,
      agents,
      edges,
      attention,
      dispatches: dispatches.filter((d) => edges.some((e) => e.dispatchIds?.includes(d.id))).map(slim),
      ...(omitted ? { omitted } : {}),
      partial,
      relationsRev: rel.relationsRev,
      orchestration: { enabled: orch.enabled, ...(orch.disabledReason ? { disabledReason: orch.disabledReason } : {}) },
      ...(this.store.readOnly ? { layoutReadOnly: this.store.readOnlyReason } : {}),
    };
  }

  private card(a: AgentSummary, attention: Map<string, number>): CanvasAgent {
    return {
      nodeId: agentNodeId(a.provider, a.sessionId),
      key: a.key,
      provider: a.provider,
      sessionId: a.sessionId,
      title: a.title,
      state: a.state,
      stateSource: a.stateSource,
      origin: a.origin,
      ...(a.model ? { model: a.model } : {}),
      ...(a.effort ? { effort: a.effort } : {}),
      ...(a.lastActivityAt ? { lastActivityAt: a.lastActivityAt } : {}),
      ...(a.projectId ? { primaryProjectId: a.projectId } : {}),
      memberships: a.memberships ?? resolveMemberships(a.projectId, []),
      ...(a.app ? { app: a.app } : {}),
      ...(a.turn?.state === 'running' ? { ownedTurnId: a.turn.id } : {}),
      attention: attention.get(a.key) ?? 0,
    };
  }

  private unavailable(key: string, label: string | undefined, associations: ProjectAssociation[], why: string): CanvasAgent {
    const k = splitKey(key)!;
    return {
      nodeId: agentNodeId(k.provider, k.sessionId),
      key,
      provider: k.provider,
      sessionId: k.sessionId,
      title: label || `${k.provider === 'claude' ? 'Claude Code' : RUNTIME_NAME[k.provider]} session ${k.sessionId.slice(0, 8)}`,
      state: 'ended',
      stateSource: 'file-activity',
      origin: 'unknown',
      memberships: resolveMemberships(undefined, associations.filter((a) => a.sessionKey === key)),
      attention: 0,
      unavailable: why,
    };
  }

  /** Every session Add agent can offer (the discovered list), filtered by a search. A full session id also finds older ones. */
  async candidates(q = ''): Promise<{ checkedAt: string; candidates: CanvasCandidate[] }> {
    const list = await this.ctx.agents.list();
    const needle = q.trim().toLowerCase().slice(0, 200);
    const projectName = (id?: string) => (id ? (this.ctx.store.state.projects.find((p) => p.id === id)?.name ?? '') : '');
    const matches = (a: AgentSummary) => !needle || [a.title, a.key, a.app?.title ?? '', projectName(a.projectId), ...(a.memberships ?? []).map((m) => projectName(m.projectId))].some((s) => s.toLowerCase().includes(needle));
    const rank: Record<string, number> = { working: 0, idle: 1, active: 2, ended: 3 };
    const out: CanvasCandidate[] = list.agents
      .filter((a) => !a.sessionId.startsWith('turn_') && SESSION_ID_RE.test(a.sessionId) && matches(a))
      .sort((x, y) => (rank[x.state] ?? 4) - (rank[y.state] ?? 4) || (y.lastActivityAt ?? '').localeCompare(x.lastActivityAt ?? ''))
      .slice(0, 150)
      .map((a) => this.candidate(a));
    if (needle && SESSION_ID_RE.test(needle) && needle.length >= 32 && !out.some((c) => c.key.endsWith(`:${needle}`))) {
      for (const provider of ['claude', 'codex'] as const) {
        try {
          out.unshift({ ...this.candidate(await this.ctx.agents.get(provider, needle)), aged: true });
          break;
        } catch {
          // not this provider's
        }
      }
    }
    return { checkedAt: list.checkedAt, candidates: out };
  }

  private candidate(a: AgentSummary): CanvasCandidate {
    return { key: a.key, nodeId: agentNodeId(a.provider, a.sessionId), provider: a.provider, title: a.title, state: a.state, ...(a.projectId ? { primaryProjectId: a.projectId } : {}), ...(a.lastActivityAt ? { lastActivityAt: a.lastActivityAt } : {}), ...(a.app ? { app: true } : {}) };
  }

  // ------------------------------------------------------------------ layout (presentation only)

  saveLayout(scope: string, baseRev: number, input: LayoutInput): ScopeLayout {
    this.scope(scope);
    return this.store.save(scope, baseRev, input);
  }

  resetLayout(scope: string, baseRev: number): ScopeLayout {
    this.scope(scope);
    return this.store.reset(scope, baseRev);
  }

  // ------------------------------------------------------------------ export and import (inert data)

  exportData(): CanvasExport {
    const rel = this.ctx.orchestration.relationships();
    return { kind: 'agentic-os-canvas', schemaVersion: CANVAS_SCHEMA, exportedAt: nowIso(), layouts: this.store.all(), relationships: { associations: rel.associations, links: rel.links } };
  }

  /**
   * Bring in an exported canvas as data: layouts replace this machine's for the same scopes, and relationships whose
   * project and sessions exist here are added through the same checks as by hand. Nothing is started, resumed, sent or
   * approved; both files are copied aside first. What could not be taken is listed.
   */
  async importData(file: { schemaVersion: number; layouts: Record<string, LayoutInput>; relationships: { associations: Array<Pick<ProjectAssociation, 'projectId' | 'sessionKey' | 'role'>>; links: Array<Pick<CollaborationLink, 'projectId' | 'sourceKey' | 'targetKey' | 'kind'>> } }): Promise<{ scopes: number; associations: number; links: number; skipped: string[]; backups: string[] }> {
    if (file.schemaVersion > CANVAS_SCHEMA) throw fault(`This canvas file was exported by a newer Lattice Aspect (schema ${file.schemaVersion}; this build reads ${CANVAS_SCHEMA}). Nothing was imported.`, 'BAD_REQUEST');
    const skipped: string[] = [];
    const tag = nowIso().replace(/[:.]/g, '-');
    const backups: string[] = [];
    const orchBackup = this.ctx.orchestration.store.backup(tag);
    if (orchBackup) backups.push(orchBackup);
    const layouts: Record<string, LayoutInput> = {};
    for (const [scope, layout] of Object.entries(file.layouts)) {
      if (scope !== 'all' && !this.ctx.store.state.projects.some((p) => `project:${p.id}` === scope)) {
        skipped.push(`layout for ${scope}: no such project here`);
        continue;
      }
      layouts[scope] = layout;
    }
    const imported = Object.keys(layouts).length ? this.store.importScopes(layouts, tag) : { count: 0 };
    const scopes = imported.count;
    if (imported.backup) backups.push(imported.backup);
    let associations = 0;
    let links = 0;
    for (const a of file.relationships.associations) {
      try {
        const r = await this.ctx.orchestration.associate({ projectId: a.projectId, sessionKey: a.sessionKey, ...(a.role ? { role: a.role } : {}), knownRev: this.ctx.orchestration.relationships().relationsRev });
        if (r.created) associations++;
      } catch (e) {
        skipped.push(`project link ${a.sessionKey.slice(0, 24)} → ${a.projectId}: ${(e as Error).message}`);
      }
    }
    for (const l of file.relationships.links) {
      try {
        const r = await this.ctx.orchestration.link({ projectId: l.projectId, sourceKey: l.sourceKey, targetKey: l.targetKey, kind: l.kind, knownRev: this.ctx.orchestration.relationships().relationsRev });
        if (r.created) links++;
      } catch (e) {
        skipped.push(`collaboration link ${l.sourceKey.slice(0, 20)} → ${l.targetKey.slice(0, 20)}: ${(e as Error).message}`);
      }
    }
    this.ctx.store.appendEvent({ type: 'canvas.imported', entityType: 'relationship', entityId: 'canvas', actor: { kind: 'import', name: 'canvas import' }, summary: `Canvas imported: ${scopes} layout${scopes === 1 ? '' : 's'}, ${associations} project link${associations === 1 ? '' : 's'}, ${links} collaboration link${links === 1 ? '' : 's'}${skipped.length ? `, ${skipped.length} skipped` : ''}. Nothing was started or sent.` });
    return { scopes, associations, links, skipped: skipped.slice(0, 100), backups };
  }
}

function stateRank(a: CanvasAgent): number {
  if (a.unavailable) return 5;
  return { working: 0, idle: 1, active: 2, ended: 3 }[a.state] ?? 4;
}
