import type { AgentProvider, AgentState } from '@shared/types';
import { SESSION_STATE } from '../agents/states';
import { cliName } from '../agents/capability';
import type { CanvasAgent, CanvasDispatch, CanvasEdge, CanvasProject, CanvasView } from '@shared/canvas';

/**
 * The Canvas's plain-language model: what each card state and line means, which connections are allowed, and which
 * cards are neighbours. Pure functions, so the view and the list alternative say the same thing.
 */

export const STATE_LABEL: Record<AgentState, string> = SESSION_STATE;

export const DISPATCH_STATE: Record<CanvasDispatch['state'], string> = {
  'pending-approval': 'waiting for your confirmation',
  approved: 'confirmed, queued',
  dispatching: 'being sent',
  acknowledged: 'delivered',
  failed: 'not delivered',
  'delivery-unknown': 'delivery unknown',
  held: 'on hold',
  cancelled: 'cancelled',
};

/** The words on a dispatch line: its state first, then what the receiving side has visibly done. */
export function dispatchChip(e: Pick<CanvasEdge, 'state' | 'outcome'>): { text: string; tone: 'warn' | 'danger' | 'accent' | 'ok' | 'muted' } {
  if (e.outcome === 'resolved') return { text: 'resolved', tone: 'muted' };
  if (e.outcome === 'blocked') return { text: 'blocked', tone: 'danger' };
  switch (e.state) {
    case 'pending-approval':
      return { text: 'waiting for you', tone: 'warn' };
    case 'held':
      return { text: 'on hold', tone: 'warn' };
    case 'approved':
    case 'dispatching':
      return { text: 'queued', tone: 'accent' };
    case 'delivery-unknown':
      return { text: 'delivery unknown', tone: 'danger' };
    case 'failed':
      return { text: 'not delivered', tone: 'danger' };
    case 'acknowledged':
      return e.outcome === 'response-ready' ? { text: 'response ready', tone: 'ok' } : { text: 'awaiting response', tone: 'accent' };
    default:
      return { text: e.state ?? 'handoff', tone: 'muted' };
  }
}

export const LINK_LABEL = { review: 'reviews with', collaborate: 'collaborates with' } as const;

export function providerName(p: AgentProvider): string {
  return cliName(p);
}

/** Short model and effort, as a card shows them: "opus-5-5 · high". */
export function tuningShort(a: Pick<CanvasAgent, 'model' | 'effort'>): string {
  const model = a.model ? a.model.replace(/^claude-/, '').replace(/-\d{8}$/, '') : '';
  return [model, a.effort].filter(Boolean).join(' · ');
}

export type NodeKind = 'agent' | 'project' | 'attention' | 'ghost';

export function kindOf(id: string): NodeKind {
  if (id === 'attention') return 'attention';
  if (id.startsWith('project:')) return 'project';
  if (id.startsWith('ghost:')) return 'ghost';
  return 'agent';
}

/**
 * Whether a line may be drawn from one card to another, and why not. Lines go from an agent to a project (shown as
 * taking part) or to another agent (review with / collaborate with). Nothing else draws lines by hand.
 */
export function connectionProblem(view: CanvasView | undefined, source: string | null | undefined, target: string | null | undefined): string | undefined {
  if (!source || !target) return 'Drop the line on a project or on another agent.';
  if (source === target) return 'An agent can\'t be linked to itself.';
  const from = kindOf(source);
  const to = kindOf(target);
  if (from === 'ghost' || to === 'ghost') return 'That agent is still starting. Connect it once its conversation appears.';
  if (from === 'attention' || to === 'attention') return 'The needs-attention card shows what needs you; it takes no lines.';
  if (from === 'project' && to === 'project') return 'Projects are not linked to each other here.';
  const agentOf = (id: string) => view?.agents.find((a) => a.nodeId === id);
  for (const id of [source, target]) {
    const a = kindOf(id) === 'agent' ? agentOf(id) : undefined;
    if (a?.unavailable) return `${a.title} can't be found on this PC, so it can't be connected.`;
  }
  return undefined;
}

/** A connection, normalised: the agent first, then the project or the other agent. */
export function orient(source: string, target: string): { agent: string; other: string } {
  return kindOf(source) === 'project' ? { agent: target, other: source } : { agent: source, other: target };
}

/** Cards joined to `id` by any line, and the lines themselves. */
export function neighbours(edges: CanvasEdge[], id: string): { nodes: Set<string>; edges: Set<string> } {
  const nodes = new Set<string>([id]);
  const ids = new Set<string>();
  for (const e of edges)
    if (e.source === id || e.target === id) {
      nodes.add(e.source);
      nodes.add(e.target);
      ids.add(e.id);
    }
  return { nodes, edges: ids };
}

export function projectName(view: CanvasView | undefined, projectId: string | undefined, fallback: Array<{ id: string; name: string }> = []): string {
  if (!projectId) return 'no project';
  return view?.projects.find((p) => p.id === projectId)?.name ?? fallback.find((p) => p.id === projectId)?.name ?? projectId;
}

export function titleOf(view: CanvasView | undefined, id: string): string {
  if (id === 'attention') return 'Needs attention';
  if (id.startsWith('project:')) return view?.projects.find((p) => p.nodeId === id)?.name ?? id.slice('project:'.length);
  return view?.agents.find((a) => a.nodeId === id)?.title ?? id;
}

/** One line in plain words: what kind, which way, where, from what, in what state. Used by popovers and the list. */
export function explainEdge(view: CanvasView, e: CanvasEdge, projects: Array<{ id: string; name: string }> = []): { kind: string; direction: string; scope: string; source: string; status: string; meaning: string } {
  const from = titleOf(view, e.source);
  const to = titleOf(view, e.target);
  const scope = e.projectId ? projectName(view, e.projectId, projects) : view.scope === 'all' ? 'All projects' : projectName(view, view.scope.slice('project:'.length), projects);
  switch (e.type) {
    case 'membership':
      return e.basis === 'observed'
        ? { kind: 'Project membership (observed)', direction: `${from} → ${to}`, scope, source: 'Worked out from the conversation: its folder, or the files it touched.', status: e.role ? `Role: ${e.role} (a suggestion only)` : 'Observed', meaning: 'It works in this project. You didn\'t set this, so it can\'t be unlinked here.' }
        : { kind: 'Project association (yours)', direction: `${from} → ${to}`, scope, source: 'Saved by you on the Canvas.', status: e.role ? `Role: ${e.role} (a suggestion only)` : 'No role', meaning: 'Shown as taking part in this project. It changes nothing about the conversation: not its folder, working copy, access or instructions, and a handoff to it still belongs to its own project.' };
    case 'collaboration':
      return { kind: e.kind === 'review' ? 'Review link (yours)' : 'Collaboration link (yours)', direction: `${from} ${e.kind ? LINK_LABEL[e.kind] : '→'} ${to}`, scope, source: 'Saved by you on the Canvas.', status: 'Saved; nothing sent', meaning: 'A saved relationship. It sends nothing and grants nothing. "Request a review" and "Hand off" ask you to confirm before anything is sent.' };
    case 'dispatch': {
      const chip = dispatchChip(e);
      return { kind: `${(e.count ?? 1) > 1 ? `Reviews and handoffs (${e.count})` : 'Review request or handoff'} through the outbox`, direction: `${from} → ${to}`, scope, source: 'Derived from the outbox records.', status: chip.text, meaning: 'Real review requests and handoffs. "Delivered" means the AI tool received it. A reply is what the receiving agent says, not proof the work is done.' };
    }
    case 'attention':
      return { kind: 'Needs attention', direction: `→ ${to}`, scope, source: 'Worked out from the AI tools’ records, replies started here and the outbox.', status: `${e.attentionKeys?.length ?? 0} item${(e.attentionKeys?.length ?? 0) === 1 ? '' : 's'}`, meaning: 'Something on this card needs you. The line only points to the card. It doesn\'t mean the agent has access.' };
  }
}

/** Projects a link between two agents could belong to: shared ones first, then either agent's, then the scope's. */
export function linkProjects(view: CanvasView | undefined, a: CanvasAgent | undefined, b: CanvasAgent | undefined, all: Array<{ id: string; name: string }>): Array<{ id: string; name: string; shared: boolean }> {
  const mine = new Set(a?.memberships.map((m) => m.projectId) ?? []);
  const theirs = new Set(b?.memberships.map((m) => m.projectId) ?? []);
  const scopeProject = view?.scope.startsWith('project:') ? view.scope.slice('project:'.length) : undefined;
  const rank = (id: string) => (mine.has(id) && theirs.has(id) ? 0 : id === scopeProject ? 1 : mine.has(id) || theirs.has(id) ? 2 : 3);
  return all
    .map((p) => ({ ...p, shared: mine.has(p.id) && theirs.has(p.id) }))
    .sort((x, y) => rank(x.id) - rank(y.id) || x.name.localeCompare(y.name));
}

export function projectsById(view: CanvasView | undefined): Map<string, CanvasProject> {
  return new Map((view?.projects ?? []).map((p) => [p.id, p]));
}
