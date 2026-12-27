import { templateFromWorkspace, WS_LIMITS, type JsonValue, type PanelContextMode, type UserTemplate, type WorkspaceRecord } from '@shared/workspaces';
import type { WorkspaceProposal } from '@shared/workspace-proposals';
import { useApp } from '../store';
import { request } from '../api';
import { useWorkspaces } from './store';
import { wsApi } from './api';
import { panelModuleOff } from '../panels/registry';

/**
 * Editable starting arrangements. A template holds panel types and where they sit: no session identities, no
 * approvals, no commands, no URLs to load and no provider actions. A Terminal from a template offers "New session";
 * nothing starts while the arrangement is laid out. Each one holds a few tools, never every tool.
 */
export interface TemplatePanel {
  key: string;
  type: string;
  params?: Record<string, JsonValue>;
  context?: PanelContextMode;
  /** Beside which earlier panel ('*': along the whole workspace's edge), and where. The first panel fills the workspace. */
  at?: { ref: string; direction: 'right' | 'left' | 'above' | 'below' | 'within' };
  /** A share of the space it splits from (0..1). */
  share?: number;
}

export interface WorkspaceTemplate {
  id: string;
  name: string;
  icon: string;
  description: string;
  panels: TemplatePanel[];
}

/**
 * The Build workspace (2026-10-11, the approved reference image docs/design/build-ide-reference-2026-10-11.webp): the
 * conversation at a readable width, a large editor with the terminal below it, and the review inspector at right. The
 * shares are the reference's own proportions of the docked area (conversation .23, editor .45, inspector .32; the
 * terminal about a quarter of the centre column's height). Editor tabs, the terminal and the inspector's tabs are
 * ordinary panels: move, hide, float or replace any of them.
 */
const BUILD_IDE: WorkspaceTemplate = {
  id: 'build-ide', name: 'Build', icon: 'code',
  description: 'An agent conversation beside a large editor, with a terminal below and the inspector on the right for changes, requests, the agent’s status and checklists.',
  panels: [
    { key: 'conversation', type: 'conversation' },
    { key: 'editor', type: 'editor', at: { ref: 'conversation', direction: 'right' }, share: 0.772 },
    { key: 'changes', type: 'managed-changes', context: 'follow', at: { ref: 'editor', direction: 'right' }, share: 0.318 },
    { key: 'requests', type: 'managed-requests', context: 'follow', at: { ref: 'changes', direction: 'within' } },
    { key: 'runtime', type: 'managed-activity', context: 'follow', at: { ref: 'changes', direction: 'within' } },
    { key: 'tasks', type: 'tasks', at: { ref: 'changes', direction: 'within' } },
    { key: 'terminal', type: 'terminal', at: { ref: 'editor', direction: 'below' }, share: 0.27 },
  ],
};

/** The Build workspace for a team: its shared conversation, and the inspector on the team's changes, tasks and tests. */
export const BUILD_IDE_TEAM: WorkspaceTemplate = {
  id: 'build-ide-team', name: 'Build', icon: 'code',
  description: 'Build for a team: the shared conversation, a large editor with a terminal below, and the inspector for changes, tasks, tests, requests and agent status.',
  panels: [
    { key: 'conversation', type: 'shared-conversation' },
    { key: 'editor', type: 'editor', at: { ref: 'conversation', direction: 'right' }, share: 0.772 },
    { key: 'changes', type: 'integration', context: 'follow', at: { ref: 'editor', direction: 'right' }, share: 0.318 },
    { key: 'tasks', type: 'team', at: { ref: 'changes', direction: 'within' } },
    { key: 'tests', type: 'tests', context: 'follow', at: { ref: 'changes', direction: 'within' } },
    { key: 'requests', type: 'managed-requests', context: 'follow', at: { ref: 'changes', direction: 'within' } },
    { key: 'runtime', type: 'managed-activity', context: 'follow', at: { ref: 'changes', direction: 'within' } },
    { key: 'terminal', type: 'terminal', at: { ref: 'editor', direction: 'below' }, share: 0.27 },
  ],
};

/** Build for a narrower window (2026-10-11): the inspector's tabs sit beside the conversation's, so the editor keeps
 * its width; the terminal stays below the editor. Not listed separately (the Build mode picks it by window width). */
export const BUILD_IDE_COMPACT: WorkspaceTemplate = {
  id: 'build-ide-compact', name: 'Build', icon: 'code', description: 'The Build workspace arranged for a narrower window.',
  panels: [
    { key: 'conversation', type: 'conversation' },
    { key: 'editor', type: 'editor', at: { ref: 'conversation', direction: 'right' }, share: 0.64 },
    { key: 'changes', type: 'managed-changes', context: 'follow', at: { ref: 'conversation', direction: 'within' } },
    { key: 'requests', type: 'managed-requests', context: 'follow', at: { ref: 'conversation', direction: 'within' } },
    { key: 'runtime', type: 'managed-activity', context: 'follow', at: { ref: 'conversation', direction: 'within' } },
    { key: 'tasks', type: 'tasks', at: { ref: 'conversation', direction: 'within' } },
    { key: 'terminal', type: 'terminal', at: { ref: 'editor', direction: 'below' }, share: 0.28 },
  ],
};
export const BUILD_IDE_TEAM_COMPACT: WorkspaceTemplate = {
  id: 'build-ide-team-compact', name: 'Build', icon: 'code', description: 'The Build workspace for a team, arranged for a narrower window.',
  panels: [
    { key: 'conversation', type: 'shared-conversation' },
    { key: 'editor', type: 'editor', at: { ref: 'conversation', direction: 'right' }, share: 0.64 },
    { key: 'changes', type: 'integration', context: 'follow', at: { ref: 'conversation', direction: 'within' } },
    { key: 'tasks', type: 'team', at: { ref: 'conversation', direction: 'within' } },
    { key: 'tests', type: 'tests', context: 'follow', at: { ref: 'conversation', direction: 'within' } },
    { key: 'requests', type: 'managed-requests', context: 'follow', at: { ref: 'conversation', direction: 'within' } },
    { key: 'runtime', type: 'managed-activity', context: 'follow', at: { ref: 'conversation', direction: 'within' } },
    { key: 'terminal', type: 'terminal', at: { ref: 'editor', direction: 'below' }, share: 0.28 },
  ],
};

/** The reference's arrangement (2026-10-30, the workspace frame, approved as recommended: "a template on the spatial
 * workspace"): a document, the Canvas and a terminal as tabs in the centre, the conversation on the right. The agent
 * cards above and the voice dock below belong to the frame, not to the layout; every panel still moves, tabs and closes. */
export const WORKSPACE_FRAME: WorkspaceTemplate = {
  id: 'workspace', name: 'Workspace', icon: 'layout', description: 'A document, the Canvas and a terminal in the centre, with the conversation on the right. The agents sit above them.',
  panels: [
    { key: 'editor', type: 'editor' },
    { key: 'canvas', type: 'canvas', at: { ref: 'editor', direction: 'within' } },
    { key: 'terminal', type: 'terminal', at: { ref: 'editor', direction: 'within' } },
    { key: 'conversation', type: 'conversation', at: { ref: 'editor', direction: 'right' }, share: 0.31 },
  ],
};

export const TEMPLATES: WorkspaceTemplate[] = [
  WORKSPACE_FRAME,
  BUILD_IDE,
  {
    id: 'research',
    name: 'Research',
    icon: 'telescope',
    description: 'Your notes folder and Memory, a separate browser, notes and your conversations. No editor needed.',
    panels: [
      { key: 'memory', type: 'memory' },
      { key: 'browser', type: 'browser', at: { ref: 'memory', direction: 'right' }, share: 0.64 },
      { key: 'notes', type: 'notes', at: { ref: 'browser', direction: 'right' }, share: 0.3 },
      { key: 'agents', type: 'agents', at: { ref: 'notes', direction: 'within' } },
    ],
  },
  {
    // Rebuilt 2026-11-03 from the arrangement the owner made by hand twice (the daily-use audit): the Canvas, the conversation
    // with its own tabs, and Live Activity, side by side. Was Agents, the Canvas and Live Activity.
    id: 'coordinate',
    name: 'Coordinate',
    icon: 'waypoints',
    description: 'The Canvas, a conversation and Live Activity, to see who is doing what and the handoffs between them. A team’s layout opens from its Team panel.',
    panels: [
      { key: 'canvas', type: 'canvas' },
      { key: 'conversation', type: 'conversation', at: { ref: 'canvas', direction: 'right' }, share: 0.6 },
      { key: 'activity', type: 'activity', at: { ref: 'conversation', direction: 'right' }, share: 0.28 },
    ],
  },
  {
    id: 'monitor',
    name: 'Monitor',
    icon: 'activity',
    description: 'What is running: Live Activity, the selected agent’s status and requests, and this PC’s health.',
    panels: [
      { key: 'agents', type: 'agents' },
      { key: 'activity', type: 'activity', at: { ref: 'agents', direction: 'right' }, share: 0.78 },
      { key: 'runtime', type: 'managed-activity', context: 'follow', at: { ref: 'activity', direction: 'right' }, share: 0.36 },
      { key: 'requests', type: 'managed-requests', context: 'follow', at: { ref: 'runtime', direction: 'within' } },
      { key: 'system', type: 'system', at: { ref: 'runtime', direction: 'below' }, share: 0.34 },
    ],
  },
  { id: 'agent-workbench', name: 'Agent Workbench', icon: 'bot', description: 'A conversation, waiting requests, the agent’s status and the context you chose. You pick each conversation yourself.', panels: [
    { key: 'conversation', type: 'conversation' },
    { key: 'requests', type: 'managed-requests', at: { ref: 'conversation', direction: 'right' }, share: 0.36 },
    { key: 'activity', type: 'managed-activity', at: { ref: 'requests', direction: 'below' }, share: 0.5 },
    { key: 'context', type: 'managed-context', at: { ref: 'activity', direction: 'within' } },
    { key: 'changes', type: 'managed-changes', at: { ref: 'activity', direction: 'within' } },
  ] },
  { id: 'empty', name: 'Empty', icon: 'square-dashed', description: 'Nothing open. Add only the tools you need from the library.', panels: [] },
  {
    id: 'team',
    name: 'Team',
    icon: 'users',
    // Three areas (2026-10-10): orchestration on the left, the conversation at a readable width in the middle, and
    // inspection on the right (the selected task's changes; below, the selected teammate's requests and records).
    description: 'A team in three areas: teammates, tasks and Team Run, then the shared conversation, then the selected task’s changes with its teammate’s requests and status, the team map and activity.',
    panels: [
      { key: 'team', type: 'team' },
      { key: 'conversation', type: 'shared-conversation', at: { ref: 'team', direction: 'right' }, share: 0.76 },
      { key: 'changes', type: 'integration', context: 'follow', at: { ref: 'conversation', direction: 'right' }, share: 0.43 },
      { key: 'requests', type: 'managed-requests', context: 'follow', at: { ref: 'changes', direction: 'below' }, share: 0.4 },
      { key: 'activity', type: 'managed-activity', context: 'follow', at: { ref: 'requests', direction: 'within' } },
      { key: 'timeline', type: 'team', at: { ref: 'requests', direction: 'within' } },
      { key: 'canvas', type: 'canvas', at: { ref: 'requests', direction: 'within' } },
    ],
  },
  {
    // The first Build arrangement (2026-10-08), kept for anyone who prefers the Explorer and the agents list docked.
    id: 'build',
    name: 'Build (classic)',
    icon: 'hammer',
    description: 'Files, an editor and an agent’s conversation, with a terminal you start yourself, your agents and a checklist below.',
    panels: [
      { key: 'explorer', type: 'explorer' },
      { key: 'editor', type: 'editor', at: { ref: 'explorer', direction: 'right' }, share: 0.8 },
      { key: 'conversation', type: 'conversation', at: { ref: 'editor', direction: 'right' }, share: 0.34 },
      { key: 'terminal', type: 'terminal', at: { ref: '*', direction: 'below' }, share: 0.3 },
      { key: 'agents', type: 'agents', at: { ref: 'terminal', direction: 'right' }, share: 0.66 },
      { key: 'tasks', type: 'tasks', at: { ref: 'agents', direction: 'right' }, share: 0.33 },
    ],
  },
  {
    id: 'design',
    name: 'Design',
    icon: 'palette',
    description: 'Media to compare assets, a browser for references, notes. No task queue.',
    panels: [
      { key: 'media', type: 'media' },
      { key: 'browser', type: 'browser', at: { ref: 'media', direction: 'right' }, share: 0.45 },
      { key: 'notes', type: 'notes', at: { ref: 'media', direction: 'below' }, share: 0.32 },
    ],
  },
  {
    id: 'personal',
    name: 'Personal',
    icon: 'user',
    description: 'Notes, checklists and your notes folder, for your own work.',
    panels: [
      { key: 'notes', type: 'notes' },
      { key: 'tasks', type: 'tasks', at: { ref: 'notes', direction: 'right' }, share: 0.42 },
      { key: 'memory', type: 'memory', at: { ref: 'tasks', direction: 'below' }, share: 0.5 },
    ],
  },
];

/** The team layout for a narrower window: the orchestration column stays; the conversation and the selected task's
 * changes share one tabbed area, with the teammate's requests and records below (2026-10-10). Not listed separately. */
export const TEAM_COMPACT: WorkspaceTemplate = {
  id: 'team-compact', name: 'Team', icon: 'users', description: 'A Team Workspace arranged for a narrower window.',
  panels: [
    { key: 'team', type: 'team' },
    { key: 'conversation', type: 'shared-conversation', at: { ref: 'team', direction: 'right' }, share: 0.64 },
    { key: 'changes', type: 'integration', context: 'follow', at: { ref: 'conversation', direction: 'within' } },
    { key: 'requests', type: 'managed-requests', context: 'follow', at: { ref: 'conversation', direction: 'below' }, share: 0.32 },
    { key: 'activity', type: 'managed-activity', context: 'follow', at: { ref: 'requests', direction: 'within' } },
    { key: 'timeline', type: 'team', at: { ref: 'requests', direction: 'within' } },
    { key: 'canvas', type: 'canvas', at: { ref: 'requests', direction: 'within' } },
  ],
};

export function template(id: string): WorkspaceTemplate | undefined {
  return TEMPLATES.find((t) => t.id === id) ?? [TEAM_COMPACT, BUILD_IDE_TEAM, BUILD_IDE_COMPACT, BUILD_IDE_TEAM_COMPACT].find((t) => t.id === id);
}

// ---------------------------------------------------------------- starting points (2026-11-03)

/** One entry of the first-run grid, the New workspace menu and the palette: a saved starting point or a template. */
export interface StartingPoint {
  id: string;
  name: string;
  icon: string;
  description: string;
  /** How many tools it opens. */
  count: number;
  /** Saved by the owner from an arrangement of his own. */
  user?: boolean;
}

/** The templates offered first, after the owner’s own: Coordinate, Build and Empty. The rest are under "More starting points". */
export const MAIN_STARTS = ['coordinate', 'build-ide', 'empty'];

/** The owner’s saved starting points first, then Coordinate, Build and Empty; the rest after. Team only when a team exists. */
export function startingPoints(user: UserTemplate[], hasTeam: boolean): { main: StartingPoint[]; more: StartingPoint[] } {
  // a built-in starting point leaves out a tool of a module that is off (dock.ts createFromTemplate), so its count does too (upgrade plan 5.2)
  const of = (t: WorkspaceTemplate): StartingPoint => ({ id: t.id, name: t.name, icon: t.icon, description: t.description, count: t.panels.filter((p) => !panelModuleOff(p.type, p.params ?? {})).length });
  const mine = user.map((t): StartingPoint => ({ id: t.id, name: t.name, icon: t.icon ?? 'layout', description: `Your arrangement: ${t.panels.length} tool${t.panels.length === 1 ? '' : 's'}, placed as you saved it.`, count: t.panels.length, user: true }));
  const main = MAIN_STARTS.map((id) => TEMPLATES.find((t) => t.id === id)!).map(of);
  const more = TEMPLATES.filter((t) => !MAIN_STARTS.includes(t.id) && (hasTeam || t.id !== 'team')).map(of);
  return { main: [...mine, ...main], more };
}

export function userTemplates(): UserTemplate[] {
  return useWorkspaces.getState().prefs.templates ?? [];
}
export function userTemplate(id: string): UserTemplate | undefined {
  return userTemplates().find((t) => t.id === id);
}

/** Saves the list (the service checks every template again and its answer is kept). */
async function persist(next: UserTemplate[]): Promise<boolean> {
  const before = userTemplates();
  useWorkspaces.getState().setPrefs({ templates: next });
  try {
    const saved = await wsApi.prefs({ templates: next });
    useWorkspaces.getState().setPrefs({ templates: saved.templates ?? [] });
    return true;
  } catch (err) {
    useWorkspaces.getState().setPrefs({ templates: before });
    useApp.getState().toast(`The templates could not be saved: ${(err as Error).message}`, 'danger');
    return false;
  }
}

const rand = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);

/**
 * "Save as template…" (2026-11-03): the arrangement as last saved, as a starting point named by the owner. Panel types, where
 * they sit (both window shapes, floating panels and panel windows) and how each follows a project; never a session, a
 * file, a terminal, a URL, a draft or an approval. It is listed first wherever a workspace is started.
 */
export async function saveAsTemplate(workspaceId: string, name: string): Promise<UserTemplate | undefined> {
  const ws = useWorkspaces.getState().workspaces.find((w) => w.id === workspaceId);
  const n = name.trim();
  if (!ws || !n) return undefined;
  if (!Object.keys(ws.panels).length) {
    useApp.getState().toast('This workspace has no tools yet, so there is nothing to save as a template.', 'warn');
    return undefined;
  }
  const list = userTemplates();
  if (list.length >= WS_LIMITS.templates) {
    useApp.getState().toast(`At most ${WS_LIMITS.templates} templates. Delete one in Settings › Workspaces first.`, 'warn');
    return undefined;
  }
  const now = new Date().toISOString();
  const view = (rec: { params: Record<string, JsonValue> }) => (typeof rec.params.view === 'string' ? rec.params.view : undefined);
  const t = templateFromWorkspace(ws, { id: `ut_${rand()}`, name: n, now }, view);
  if (!(await persist([t, ...list]))) return undefined;
  useApp.getState().toast(`Saved “${t.name}”. It is first in New workspace.`, 'ok');
  return userTemplate(t.id);
}

export async function renameTemplate(id: string, name: string): Promise<void> {
  const n = name.trim();
  if (!n) return;
  await persist(userTemplates().map((t) => (t.id === id ? { ...t, name: n, updatedAt: new Date().toISOString() } : t)));
}

/** Deletes the starting point only: workspaces made from it keep their arrangements. */
export async function deleteTemplate(id: string): Promise<void> {
  await persist(userTemplates().filter((t) => t.id !== id));
}

// ---------------------------------------------------------------- proposed starting points (Herdr H6, 2026-11-07)

/**
 * Starting points an agent proposed through the gateway's propose_workspace tool (shared/workspace-proposals.ts): each
 * names panel types and where they sit, never a session, file, terminal, URL, draft or approval. They are listed under
 * Proposed, apart from the owner’s own and the built-in ones, with who proposed each and why; nothing exists until the owner
 * creates one (commands.ts proposal.create), and the workspace it makes opens every tool empty and starts nothing.
 */
let proposalCache: WorkspaceProposal[] = [];

/** The proposals as last read (the palette and the New workspace menu read them again as they open). */
export function proposals(): WorkspaceProposal[] {
  return proposalCache;
}

/** Reads the proposals; on failure the last reading stays. */
export async function loadProposals(): Promise<WorkspaceProposal[]> {
  try {
    proposalCache = (await request<{ proposals: WorkspaceProposal[] }>('GET', '/api/workspace-proposals')).proposals ?? [];
  } catch {
    // the list stays as it was; a proposal is never acted on from a failed read
  }
  return proposalCache;
}

/** The proposer as the menus say it: "aura" becomes "Aura". */
export function proposerName(id: string): string {
  return id ? id[0]!.toUpperCase() + id.slice(1) : 'an agent';
}

/** The owner’s click: the service makes the workspace (fresh ids, empty tools) and removes the proposal. */
export async function instantiateProposal(id: string, revision: number, projectId: string | null): Promise<WorkspaceRecord> {
  const r = await request<{ workspace: WorkspaceRecord }>('POST', `/api/workspace-proposals/${encodeURIComponent(id)}/instantiate`, { revision, projectId });
  proposalCache = proposalCache.filter((p) => p.id !== id);
  return r.workspace;
}

/** Removes a proposal without making anything. */
export async function dismissProposal(id: string, revision: number): Promise<void> {
  await request<{ ok: true }>('POST', `/api/workspace-proposals/${encodeURIComponent(id)}/dismiss`, { revision });
  proposalCache = proposalCache.filter((p) => p.id !== id);
}
