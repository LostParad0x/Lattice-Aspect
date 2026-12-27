import type { AgentProvider, AgentSummary } from '@shared/types';
import { inProject } from '@shared/canvas';

/**
 * Which sessions the Agents panel lists and counts, as plain functions (upgrade plan 0.4b, 2026-11-10; they were inline in
 * AgentsPanel.tsx). Live shows no finished session, so the short agents list (shared/agents-list.ts) gives it every row
 * and count it has. All and By project list finished sessions of any age, so they ask for every session
 * (queries/shared.ts `useAgentsNeed`).
 */
export type AgentListView = 'live' | 'projects' | 'all';

export interface AgentRowsFilter {
  view: AgentListView;
  provider: 'all' | AgentProvider;
  q: string;
  /** The project the panel is narrowed to. */
  projectId?: string;
  /** Only the sessions in no project (`inNone` says which); the panel never sets it together with a project. */
  noProject?: boolean;
  inNone?: (a: AgentSummary) => boolean;
}

/** Whether a view lists finished sessions: it then needs every session, not the short list. */
export const listsFinished = (view: AgentListView): boolean => view !== 'live';

/** The rows under the panel's filters, in the list's order. */
export function agentRows(all: readonly AgentSummary[], f: AgentRowsFilter): AgentSummary[] {
  const needle = f.q.trim().toLowerCase();
  return all.filter((a) => {
    if (f.provider !== 'all' && a.provider !== f.provider) return false;
    if (f.projectId && !inProject(a, f.projectId)) return false;
    if (f.noProject && !f.inNone?.(a)) return false;
    if (f.view === 'live' && a.state === 'ended') return false;
    if (!needle) return true;
    return [a.title, a.cwd ?? '', a.preview?.text ?? '', a.sessionId].some((s) => s.toLowerCase().includes(needle));
  });
}

/** The header's idle count (the panel's project and provider), and how many are working in other projects. */
export function agentCounts(all: readonly AgentSummary[], f: Pick<AgentRowsFilter, 'provider' | 'projectId' | 'noProject' | 'inNone'>): { idle: number; elsewhere: number } {
  const shown = all.filter((a) => (f.provider === 'all' || a.provider === f.provider) && (!f.projectId || inProject(a, f.projectId)) && (!f.noProject || !!f.inNone?.(a)));
  return { idle: shown.filter((a) => a.state === 'idle').length, elsewhere: f.projectId ? all.filter((a) => a.state === 'working' && !inProject(a, f.projectId!)).length : 0 };
}
