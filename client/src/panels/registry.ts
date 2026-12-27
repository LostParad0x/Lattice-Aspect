import { lazy } from 'react';
import { Activity, AppWindow, BookOpen, Bot, Bug, Cable, ChartNoAxesColumn, CheckSquare, Clapperboard, Cpu, Diff, FileDiff, FileText, FlaskConical, FolderKanban, FolderTree, Gauge, GitCommitHorizontal, GitCompareArrows, Globe, Image, MessagesSquare, Mic, Network, Paintbrush, Phone, Plug, Rocket, Share2, SquareTerminal, StickyNote, TriangleAlert, Users, Waypoints, Workflow } from 'lucide-react';
import { PANEL_TYPE_RE, type PanelContextMode } from '@shared/workspaces';
import type { ModuleId } from '@shared/modules';
import { MANAGED_RUNTIMES } from '@shared/crew-runtimes';
import { LOCAL_RUNTIMES, LOCAL_ENDPOINT_ID } from '@shared/local-runtimes';
import { SHARED_PROJECT_ID_RE } from '@shared/collab/ids';
import { moduleOn, whereModuleOn } from '../modules';
import { clean, p, type PanelCategory, type PanelParams, type PanelTypeDef } from './types';

/**
 * The Panel Library: every tool a workspace can hold. None is mandatory and none opens by itself. Two panels are as
 * valid a workspace as twelve. Each renderer loads the first time its panel is shown.
 */

const SESSION_KEY_RE = /^(claude|codex|antigravity|grok|cursor|opencode|local):[A-Za-z0-9_.:-]{1,200}$/i;
const ROOT_RE = /^(vault|project:[A-Za-z0-9_-]{1,160})$/;
const REL_MAX = 1024;
/** An issue's project, issue or team id in a panel's parameters (shared/issues.ts safeId). */
const ISSUE_REF_RE = /^[A-Za-z0-9_.:-]{1,160}$/;
const both: PanelContextMode[] = ['follow', 'pinned'];
const withLinked: PanelContextMode[] = ['follow', 'pinned', 'linked'];

/** New agent's preselected Local server (cockpit plan C7, Set up a local model): an endpoint id by the endpoints' own rule. */
const localEndpointParam = (v: unknown) => { const e = p.str(v, 40); return e && LOCAL_ENDPOINT_ID.test(e) ? e : undefined; };
/** A shared conversation panel's side panel choice per room (ConversationTabs, slice 3), and its work view choice per room
 * (`works`, slice 4): room ids to 'open' or 'closed', at most 50 rooms; anything else is dropped. Undefined when none is left. */
const sidesOf = (v: unknown) => {
  const out: Record<string, 'open' | 'closed'> = {};
  for (const [k, s] of Object.entries(p.obj(v)).slice(0, 50)) { const side = p.oneOf(s, ['open', 'closed'] as const); if (side && /^[a-f0-9]{32}$/.test(k)) out[k] = side; }
  return Object.keys(out).length ? out : undefined;
};
const fileRef = (o: Record<string, unknown>) => ({ root: typeof o.root === 'string' && ROOT_RE.test(o.root) ? o.root : undefined, path: p.str(o.path, REL_MAX) });

export const PANEL_TYPES: PanelTypeDef<any>[] = [
  { type: 'new-managed', title: 'New agent', description: 'Start a Claude, Codex, Gemini, Grok or OpenCode agent in a project or in its own empty folder.', icon: Bot, category: 'Agents', multiplicity: 'directory', contexts: both, defaultContext: 'follow', minSize: { width: 340, height: 300 }, defaultSize: { width: 450 }, parse: raw => { const o = p.obj(raw); return clean({ provider: p.oneOf(o.provider, ['cursor', ...MANAGED_RUNTIMES]) ?? (o.provider !== undefined || o.brief ? 'codex' : undefined), localRuntime: p.oneOf(o.localRuntime, LOCAL_RUNTIMES), projectId: p.str(o.projectId, 160), brief: p.str(o.brief, 20000), createKey: p.str(o.createKey, 64), createIntent: p.str(o.createIntent, 24000), createdSessionId: p.str(o.createdSessionId, 64), localEndpoint: localEndpointParam(o.localEndpoint), localModel: p.str(o.localModel, 200) }); }, component: lazy(() => import('./ManagedPanels').then((m) => ({ default: m.NewManagedPanel }))) },
  {
    type: 'team', title: 'Team', description: 'Run a team of agents on one goal, with its members, task board and results.',
    icon: Users, category: 'Agents', multiplicity: 'resource', contexts: ['pinned'], defaultContext: 'pinned', minSize: { width: 360, height: 300 }, defaultSize: { width: 560 }, renderer: 'always',
    resourceKey: (pp) => (typeof pp.teamId === 'string' ? `team:${pp.teamId}:${pp.view === 'activity' || pp.view === 'tasks' ? pp.view : 'overview'}` : undefined),
    parse: (raw) => { const o = p.obj(raw), id = p.str(o.teamId, 32); return clean({ teamId: id && /^[a-f0-9]{32}$/.test(id) ? id : undefined, view: p.oneOf(o.view, ['overview', 'activity', 'tasks'] as const) }); },
    titleFor: (pp) => (pp.view === 'activity' ? 'Team activity' : pp.view === 'tasks' ? 'Tasks' : undefined),
    component: lazy(() => import('./TeamPanel')),
  },
  {
    type: 'tests', title: 'Tests', description: 'See which tests passed or failed for each task, and who ran them.',
    icon: FlaskConical, category: 'Agents', multiplicity: 'directory', contexts: ['follow', 'pinned'], defaultContext: 'follow', minSize: { width: 300, height: 220 }, defaultSize: { width: 460 },
    parse: (raw) => { const o = p.obj(raw), team = p.str(o.teamId, 32), task = p.str(o.taskId, 9); return clean({ teamId: team && /^[a-f0-9]{32}$/.test(team) ? team : undefined, taskId: task && /^t[a-f0-9]{8}$/.test(task) ? task : undefined }); },
    component: lazy(() => import('./TestsPanel')),
  },
  {
    type: 'shared-conversation', title: 'Shared conversation', description: 'Talk with several agents in one conversation, and mention any of them with @name.',
    icon: MessagesSquare, category: 'Agents', multiplicity: 'resource', contexts: ['pinned'], defaultContext: 'pinned', minSize: { width: 380, height: 300 }, defaultSize: { width: 640 }, renderer: 'always',
    resourceKey: (pp) => (typeof pp.roomId === 'string' ? `shared-conversation:${pp.roomId}` : undefined),
    titleFor: () => 'Conversation',
    parse: (raw) => { const o = p.obj(raw), id = p.str(o.roomId, 32); return clean({ roomId: id && /^[a-f0-9]{32}$/.test(id) ? id : undefined, sides: sidesOf(o.sides), works: sidesOf(o.works) }); },
    component: lazy(() => import('./SharedConversationPanel')),
  },
  {
    type: 'integration', title: 'Changes', description: 'Review what a teammate changed for a task, and choose what goes into the project.',
    icon: GitCompareArrows, category: 'Agents', multiplicity: 'resource', contexts: ['follow', 'pinned'], defaultContext: 'follow', minSize: { width: 340, height: 260 }, defaultSize: { width: 560 }, renderer: 'always',
    resourceKey: (pp) => (typeof pp.teamId === 'string' && typeof pp.taskId === 'string' ? `integration:${pp.teamId}:${pp.taskId}` : undefined),
    parse: (raw) => { const o = p.obj(raw), team = p.str(o.teamId, 32), task = p.str(o.taskId, 9); return clean({ teamId: team && /^[a-f0-9]{32}$/.test(team) ? team : undefined, taskId: task && /^t[a-f0-9]{8}$/.test(task) ? task : undefined, path: p.str(o.path, REL_MAX) }); },
    component: lazy(() => import('./IntegrationPanel')),
  },
  ...(['activity', 'requests', 'context', 'changes'] as const).map((view): PanelTypeDef<any> => ({
    type: `managed-${view}`, title: { activity: 'Runtime activity', requests: 'Agent requests', context: 'Agent context & config', changes: 'Agent changes' }[view],
    // the tab says it short (the library keeps the full name): Runtime, Requests, Context, Changes
    titleFor: () => ({ activity: 'Runtime', requests: 'Requests', context: 'Context', changes: 'Changes' })[view],
    description: 'Look inside one agent’s conversation, or follow the teammate selected in this team.', icon: { activity: Activity, requests: CheckSquare, context: BookOpen, changes: FileDiff }[view], category: 'Agents', multiplicity: 'resource', contexts: ['follow', 'pinned'], defaultContext: 'pinned', minSize: { width: 300, height: 240 }, defaultSize: { width: 400 },
    resourceKey: (pp) => typeof pp.sessionId === 'string' ? `managed-${view}:${pp.sessionId}` : undefined,
    parse: (raw) => { const o = p.obj(raw), id = p.str(o.sessionId, 32); return clean({ sessionId: id && /^[a-f0-9]{32}$/.test(id) ? id : undefined, view, eventId: p.str(o.eventId, 100), filter: p.str(o.filter, 200) }); },
    component: lazy(() => import('./ManagedPanels')),
  })),
  {
    type: 'projects',
    title: 'Projects',
    description: 'See where each project stands, with its agents, activity and summary.',
    icon: FolderKanban,
    category: 'Work',
    multiplicity: 'directory',
    contexts: both,
    defaultContext: 'follow',
    minSize: { width: 300, height: 220 },
    defaultSize: { width: 520 },
    parse: (raw) => {
      const o = p.obj(raw);
      return clean({ projectId: p.str(o.projectId, 200) });
    },
    component: lazy(() => import('./ProjectsPanel')),
  },
  {
    // Issues and Releases (2026-11-19, package B1; docs/issues/notes/B1.md): an issue's resource identity is its project and
    // id, so opening it from a task, a release, a link or the palette focuses the panel already showing it, and a panel
    // showing one keeps it through saved layouts. With no issue it is the project's list or board (or every project's).
    type: 'issues',
    title: 'Issues',
    description: 'Capture, sort and track a project’s issues, from the first report to the fix.',
    icon: Bug,
    category: 'Work',
    module: 'issues',
    multiplicity: 'resource',
    resourceKey: (pp) => (typeof pp.issueId === 'string' && typeof pp.issueProject === 'string' ? `issue:${pp.issueProject}:${pp.issueId}` : undefined),
    contexts: both,
    defaultContext: 'follow',
    minSize: { width: 320, height: 240 },
    defaultSize: { width: 760 },
    parse: (raw) => {
      const o = p.obj(raw);
      const id = (v: unknown) => { const s = p.str(v, 160); return s && ISSUE_REF_RE.test(s) ? s : undefined; };
      const issueId = id(o.issueId), issueProject = id(o.issueProject);
      const list = (v: unknown, allowed: readonly string[]) => { const s = p.str(v, 200); return s && s.split(',').every((x) => allowed.includes(x)) ? s : undefined; };
      return clean({
        issueId: issueId && issueProject ? issueId : undefined, issueProject: issueId && issueProject ? issueProject : undefined,
        key: issueId && issueProject ? (() => { const k = p.str(o.key, 20); return k && /^[A-Z][A-Z0-9]{1,7}-\d{1,7}$/.test(k) ? k : undefined; })() : undefined,
        view: p.oneOf(o.view, ['list', 'board'] as const), all: p.bool(o.all) || undefined, q: p.str(o.q, 200),
        status: list(o.status, ['open', 'all', 'inbox', 'backlog', 'ready', 'in-progress', 'blocked', 'testing', 'closed', 'cancelled']),
        type: p.oneOf(o.type, ['bug', 'idea', 'improvement', 'general'] as const), priority: p.oneOf(o.priority, ['none', 'low', 'medium', 'high', 'urgent'] as const),
        team: id(o.team), version: id(o.version), sort: p.oneOf(o.sort, ['updated', 'created', 'priority', 'number'] as const),
        capture: (() => { const c = p.str(o.capture, 40); return c && /^d[a-z0-9]{6,36}$/.test(c) ? c : undefined; })(),
      });
    },
    titleFor: (pp) => (typeof pp.key === 'string' ? pp.key : undefined),
    component: lazy(() => import('./IssuesPanel')),
  },
  {
    // Releases (2026-11-20, package B2; docs/issues/notes/B2.md): versions, exact builds, releases and their notes, install
    // attempts and observed running state. One build, version or release is a resource (project and id), so openRelease
    // focuses the panel already showing it and a pinned detail keeps it through saved layouts. With none it is the
    // project's lists (or every project's overview). Opening or restoring it reads only; recording here executes nothing.
    type: 'releases',
    title: 'Releases',
    description: 'A log of your planned versions, builds and releases. It doesn’t build or publish anything.',
    icon: Rocket,
    category: 'Work',
    module: 'issues',
    multiplicity: 'resource',
    resourceKey: (pp) => {
      if (typeof pp.projectId !== 'string') return undefined;
      if (typeof pp.releaseId === 'string') return `release:${pp.projectId}:${pp.releaseId}`;
      if (typeof pp.buildRef === 'string') return `release-build:${pp.projectId}:${pp.buildRef}`;
      if (typeof pp.versionId === 'string') return `release-version:${pp.projectId}:${pp.versionId}`;
      return undefined;
    },
    contexts: both,
    defaultContext: 'follow',
    minSize: { width: 320, height: 240 },
    defaultSize: { width: 760 },
    parse: (raw) => {
      const o = p.obj(raw);
      const id = (v: unknown) => { const s = p.str(v, 160); return s && ISSUE_REF_RE.test(s) ? s : undefined; };
      const projectId = id(o.projectId);
      // a build, version or release belongs to a project: without one it is dropped, never guessed
      return clean({
        projectId, buildRef: projectId ? id(o.buildRef) : undefined, versionId: projectId ? id(o.versionId) : undefined, releaseId: projectId ? id(o.releaseId) : undefined,
        tab: p.oneOf(o.tab, ['versions', 'builds', 'releases', 'running'] as const), all: p.bool(o.all) || undefined,
      });
    },
    titleFor: (pp) => (typeof pp.buildRef === 'string' && /^B\d{1,7}$/i.test(pp.buildRef) ? `Build ${pp.buildRef.toUpperCase()}` : undefined),
    component: lazy(() => import('./ReleasesPanel')),
  },
  {
    // Shared projects (2026-11-22, package 3A; docs/collab/progress/3A.md): the list, one project's detail, the identity and
    // the connection settings. Opening or restoring it only reads; sharing, inviting, joining, leaving and forgetting each
    // happen only on that action's own button. A layout keeps which project or view it shows, never an invitation.
    type: 'shared-projects',
    title: 'Shared projects',
    description: 'Share a project with other people, invite them and see who is connected.',
    icon: Share2,
    category: 'Work',
    module: 'collaboration',
    multiplicity: 'directory',
    contexts: ['pinned'],
    defaultContext: 'pinned',
    minSize: { width: 340, height: 260 },
    defaultSize: { width: 620 },
    parse: (raw) => {
      const o = p.obj(raw);
      const id = p.str(o.projectId, 40);
      // the shared project's workspace tab (package 3E): a registry id, lowercase letters, digits and dashes
      const tab = p.str(o.tab, 32);
      return clean({ projectId: id && SHARED_PROJECT_ID_RE.test(id) ? id : undefined, view: p.oneOf(o.view, ['projects', 'identity', 'connection'] as const), tab: tab && /^[a-z][a-z0-9-]{0,31}$/.test(tab) ? tab : undefined });
    },
    component: lazy(() => import('./SharedProjectsPanel')),
  },
  {
    // The shared call (2026-11-22, package 6A; docs/collab/progress/6A.md): voice, camera and screen sharing for one shared
    // project's people, peer to peer. Opening or restoring it captures nothing; joining asks for the microphone only. Kept
    // mounted while its tab is hidden, so a call is not cut by switching tabs; closing the panel leaves the call.
    type: 'shared-call',
    title: 'Shared call',
    description: 'Talk with the people in a shared project by voice, camera or screen share.',
    icon: Phone,
    category: 'Work',
    module: 'collaboration',
    multiplicity: 'resource',
    resourceKey: (pp) => (typeof pp.projectId === 'string' ? `shared-call:${pp.projectId}` : undefined),
    contexts: ['pinned'],
    defaultContext: 'pinned',
    minSize: { width: 340, height: 300 },
    defaultSize: { width: 640 },
    renderer: 'always',
    parse: (raw) => {
      const o = p.obj(raw);
      const id = p.str(o.projectId, 40);
      return clean({ projectId: id && SHARED_PROJECT_ID_RE.test(id) ? id : undefined });
    },
    component: lazy(() => import('../collab/call/CallPanel')),
  },
  {
    // Local models (2026-11-22, the owner: "why is that in settings at all?!"): a place of its own instead of a section of
    // System. The tab shown (cockpit plan C4) or the walk, Set up a local model (C7), is the panel's own parameter: a
    // layout choice, kept with the workspace. Opening it reads; it installs, downloads and starts nothing by itself.
    type: 'local-models',
    title: 'Local models',
    description: 'Run AI models on this PC: set up engines, download models and start servers. Opening it installs, downloads and starts nothing.',
    icon: Cpu,
    category: 'Work',
    module: 'local-models',
    multiplicity: 'directory',
    contexts: ['pinned'],
    defaultContext: 'pinned',
    minSize: { width: 320, height: 240 },
    defaultSize: { width: 900 },
    // localPlace (2026-11-24): the top tab, Recommended · Find a model · On this PC · Other computers · Advanced; localTab: Advanced's inner tab
    parse: (raw) => clean({ localTab: p.oneOf(p.obj(raw).localTab, ['hardware', 'engines', 'models', 'servers', 'setup'] as const), localPlace: p.oneOf(p.obj(raw).localPlace, ['recommended', 'find', 'here', 'others', 'advanced'] as const) }),
    component: lazy(() => import('./LocalModelsPanel')),
  },
  {
    // Image and video (cockpit plan M1, 2026-11-22; docs/LOCAL-MEDIA.md): ComfyUI as an engine, its own place after Local
    // models, in two modes (Creative Studio and the Advanced Workflow Editor) with Setup behind a door. The mode, Setup's tab
    // and the editor's profile are the panel's own parameters. Opening it reads; nothing starts until a Start (or Create) is pressed.
    type: 'local-media',
    title: 'Image and video',
    description: 'Make images and video on this PC with ComfyUI, in Creative Studio or the Advanced Workflow Editor. Opening it starts nothing.',
    icon: Clapperboard,
    category: 'Work',
    module: 'local-media',
    multiplicity: 'directory',
    contexts: ['pinned'],
    defaultContext: 'pinned',
    minSize: { width: 320, height: 240 },
    defaultSize: { width: 900 },
    parse: (raw) => { const o = p.obj(raw), profile = p.str(o.editorProfile, 8); return clean({ mediaMode: p.oneOf(o.mediaMode, ['studio', 'editor'] as const), mediaTab: p.oneOf(o.mediaTab, ['comfyui', 'servers', 'generate'] as const), editorProfile: profile && /^[a-f0-9]{8}$/.test(profile) ? profile : undefined }); },
    component: lazy(() => import('./ImageVideoPanel')),
  },
  {
    type: 'agents',
    title: 'Agents',
    description: 'Search and open every agent conversation on this PC.',
    icon: Bot,
    category: 'Agents',
    multiplicity: 'directory',
    contexts: both,
    defaultContext: 'follow',
    minSize: { width: 280, height: 220 },
    defaultSize: { width: 360 },
    parse: (raw) => {
      const o = p.obj(raw);
      return clean({ view: p.oneOf(o.view, ['live', 'projects', 'all'] as const), provider: p.oneOf(o.provider, ['all', 'claude', 'codex', 'antigravity', 'grok', 'cursor', 'opencode', 'local'] as const), q: p.str(o.q, 200) });
    },
    component: lazy(() => import('./AgentsPanel')),
  },
  {
    type: 'conversation',
    title: 'Conversation',
    description: 'Read one conversation in full and send its agent a message.',
    icon: MessagesSquare,
    category: 'Agents',
    multiplicity: 'resource',
    resourceKey: (pp) => (typeof pp.sessionKey === 'string' ? `conversation:${pp.sessionKey.toLowerCase()}` : undefined),
    contexts: ['pinned'],
    defaultContext: 'pinned',
    minSize: { width: 340, height: 260 },
    defaultSize: { width: 560 },
    renderer: 'always',
    parse: (raw) => {
      const o = p.obj(raw);
      const key = p.str(o.sessionKey, 240);
      return clean({ sessionKey: key && SESSION_KEY_RE.test(key) ? key : undefined, title: p.str(o.title, 160), scrollTop: p.num(o.scrollTop, 0, 10000000), followTail: p.bool(o.followTail), side: p.oneOf(o.side, ['open', 'closed'] as const), work: p.oneOf(o.work, ['open', 'closed'] as const) });
    },
    titleFor: (pp) => (typeof pp.title === 'string' ? pp.title : undefined),
    component: lazy(() => import('./ConversationPanel')),
  },
  {
    type: 'canvas',
    title: 'Canvas',
    description: 'See your agents as cards, with their projects, links and handoffs.',
    icon: Waypoints,
    category: 'Agents',
    // the Canvas module's (upgrade plan 5.2); a team's map (scope team:<id>) is the Team Workspace's and shows either way
    module: 'canvas',
    moduleFor: (pp) => (typeof pp.scope === 'string' && pp.scope.startsWith('team:') ? undefined : 'canvas'),
    multiplicity: 'directory',
    contexts: withLinked,
    defaultContext: 'follow',
    minSize: { width: 420, height: 300 },
    defaultSize: { width: 760 },
    renderer: 'always',
    parse: (raw) => {
      const o = p.obj(raw);
      const scope = p.str(o.scope, 200);
      return clean({ scope: scope && /^(all|project:[A-Za-z0-9_-]{1,160}|team:[a-f0-9]{32})$/.test(scope) ? scope : undefined });
    },
    component: lazy(() => import('./CanvasPanel')),
  },
  {
    type: 'activity',
    title: 'Live Activity',
    description: 'Watch what your agents read, search, change and run.',
    icon: Activity,
    category: 'Agents',
    module: 'activity',
    multiplicity: 'directory',
    contexts: withLinked,
    defaultContext: 'follow',
    minSize: { width: 300, height: 220 },
    defaultSize: { width: 420 },
    parse: (raw) => {
      const o = p.obj(raw);
      const session = p.str(o.session, 240);
      return clean({ session: session && SESSION_KEY_RE.test(session) ? session : undefined, eventId: p.str(o.eventId, 200), windowMin: p.num(o.windowMin, 5, 10080), groups: Array.isArray(o.groups) ? o.groups.filter((g): g is string => typeof g === 'string' && /^[a-z]{1,20}$/.test(g)).slice(0, 12) : undefined });
    },
    component: lazy(() => import('./ActivityPanel')),
  },
  {
    type: 'changes',
    title: 'Change preview',
    description: 'See the details behind one activity event: the diff, the file or the result.',
    icon: FileDiff,
    category: 'Agents',
    module: 'activity',
    multiplicity: 'directory',
    contexts: ['linked', 'pinned'],
    defaultContext: 'linked',
    minSize: { width: 300, height: 200 },
    defaultSize: { width: 460 },
    parse: (raw) => {
      const o = p.obj(raw);
      return clean({ eventId: p.str(o.eventId, 200) });
    },
    component: lazy(() => import('./ChangesPanel')),
  },
  {
    type: 'memory',
    title: 'Memory',
    description: 'Search and read the notes folder you chose, and review suggested memory changes.',
    icon: BookOpen,
    category: 'Knowledge',
    multiplicity: 'directory',
    contexts: both,
    defaultContext: 'follow',
    minSize: { width: 320, height: 240 },
    defaultSize: { width: 520 },
    parse: (raw) => {
      const o = p.obj(raw);
      return clean({ path: p.str(o.path, 600), heading: p.str(o.heading, 300), q: p.str(o.q, 200), view: p.oneOf(o.view, ['notes', 'review'] as const) });
    },
    titleFor: (pp) => (typeof pp.path === 'string' ? pp.path.split('/').pop()?.replace(/\.md$/i, '') : undefined),
    component: lazy(() => import('./MemoryPanel')),
  },
  {
    type: 'vault-changes',
    title: 'Note changes',
    description: 'Review the changes your agents made to your notes, then keep or discard them.',
    icon: GitCommitHorizontal,
    category: 'Knowledge',
    multiplicity: 'directory',
    contexts: ['pinned'],
    defaultContext: 'pinned',
    minSize: { width: 420, height: 300 },
    defaultSize: { width: 920 },
    parse: (raw) => {
      const o = p.obj(raw);
      return clean({ tab: p.oneOf(o.tab, ['changes', 'history'] as const), view: p.oneOf(o.view, ['unified', 'split'] as const) });
    },
    component: lazy(() => import('./VaultChangesPanel')),
  },
  {
    type: 'graph',
    title: 'Graph',
    description: 'A 3D map of a project’s code or your notes’ links, with Live Activity marks.',
    icon: Network,
    category: 'Knowledge',
    module: 'graph',
    multiplicity: 'directory',
    contexts: withLinked,
    defaultContext: 'follow',
    minSize: { width: 340, height: 260 },
    defaultSize: { width: 640 },
    parse: (raw) => {
      const o = p.obj(raw);
      return clean({ ns: p.str(o.ns, 120), frame: p.oneOf(o.frame, ['open', 'orbit'] as const), live: p.bool(o.live) });
    },
    component: lazy(() => import('./GraphPanel')),
  },
  {
    type: 'explorer',
    title: 'Explorer',
    description: 'Browse project folders and your notes, find files and open them.',
    icon: FolderTree,
    category: 'Work',
    multiplicity: 'directory',
    contexts: both,
    defaultContext: 'follow',
    minSize: { width: 220, height: 220 },
    defaultSize: { width: 300 },
    parse: (raw) => {
      const o = p.obj(raw);
      return clean({ ...fileRef(o), showHidden: p.bool(o.showHidden) });
    },
    component: lazy(() => import('./ExplorerPanel')),
  },
  {
    type: 'diff-review',
    title: 'Diff review',
    description: 'See a project’s uncommitted changes: Git status and the working-tree or staged diff.',
    icon: Diff,
    category: 'Work',
    multiplicity: 'directory',
    contexts: both,
    defaultContext: 'follow',
    minSize: { width: 320, height: 220 },
    defaultSize: { width: 620 },
    parse: (raw) => {
      const o = p.obj(raw);
      return clean({ root: typeof o.root === 'string' && ROOT_RE.test(o.root) ? o.root : undefined, staged: p.bool(o.staged), file: p.str(o.file, REL_MAX) });
    },
    component: lazy(() => import('./DiffReviewPanel')),
  },
  {
    type: 'editor',
    title: 'Editor',
    description: 'Edit and preview text and Markdown files, with save and recovery.',
    icon: FileText,
    category: 'Work',
    multiplicity: 'resource',
    resourceKey: (pp) => (typeof pp.root === 'string' && typeof pp.path === 'string' ? `file:${pp.root}:${pp.path.toLowerCase()}` : undefined),
    contexts: ['pinned'],
    defaultContext: 'pinned',
    minSize: { width: 320, height: 200 },
    defaultSize: { width: 620 },
    renderer: 'always',
    parse: (raw) => {
      const o = p.obj(raw);
      return clean({ ...fileRef(o), view: p.oneOf(o.view, ['edit', 'preview', 'split'] as const) });
    },
    titleFor: (pp) => (typeof pp.path === 'string' ? pp.path.split('/').pop() : undefined),
    component: lazy(() => import('./EditorPanel')),
  },
  {
    type: 'terminal',
    title: 'Terminal',
    description: 'A PowerShell terminal in a project folder that starts and stops only when you tell it to.',
    icon: SquareTerminal,
    category: 'Work',
    multiplicity: 'resource',
    resourceKey: (pp) => (typeof pp.terminalId === 'string' ? `terminal:${pp.terminalId}` : undefined),
    contexts: ['pinned'],
    defaultContext: 'pinned',
    minSize: { width: 320, height: 160 },
    defaultSize: { height: 260 },
    requires: ['terminal'],
    renderer: 'always',
    parse: (raw) => {
      const o = p.obj(raw);
      const id = p.str(o.terminalId, 80);
      return clean({ terminalId: id && /^[A-Za-z0-9_-]{1,80}$/.test(id) ? id : undefined, ...fileRef(o) });
    },
    component: lazy(() => import('./TerminalPanel')),
  },
  {
    type: 'notes',
    title: 'Notes',
    description: 'Quick notes kept in Lattice Aspect, separate from your notes folder.',
    icon: StickyNote,
    category: 'Knowledge',
    multiplicity: 'directory',
    contexts: both,
    defaultContext: 'follow',
    minSize: { width: 300, height: 220 },
    defaultSize: { width: 460 },
    parse: (raw) => {
      const o = p.obj(raw);
      return clean({ noteId: p.str(o.noteId, 160), q: p.str(o.q, 200), tag: p.str(o.tag, 40) });
    },
    component: lazy(() => import('./NotesPanel')),
  },
  {
    type: 'tasks',
    title: 'Tasks',
    description: 'Simple checklists linked to projects, files and conversations.',
    icon: CheckSquare,
    category: 'Knowledge',
    multiplicity: 'directory',
    contexts: both,
    defaultContext: 'follow',
    minSize: { width: 280, height: 200 },
    defaultSize: { width: 380 },
    parse: (raw) => {
      const o = p.obj(raw);
      return clean({ listId: p.str(o.listId, 160) });
    },
    component: lazy(() => import('./TasksPanel')),
  },
  {
    type: 'browser',
    title: 'Browser',
    description: 'A separate web view for research and previews, without the app’s access or your browser’s sign-ins.',
    icon: Globe,
    category: 'Work',
    multiplicity: 'resource',
    contexts: ['pinned'],
    defaultContext: 'pinned',
    minSize: { width: 360, height: 240 },
    defaultSize: { width: 680 },
    requires: ['desktop'],
    renderer: 'always',
    parse: (raw) => {
      const o = p.obj(raw);
      const url = p.str(o.url, 2048);
      return clean({ url: url && /^https?:\/\//i.test(url) ? url : undefined, trusted: p.bool(o.trusted), browserId: p.str(o.browserId, 80) });
    },
    component: lazy(() => import('./BrowserPanel')),
  },
  {
    type: 'media',
    title: 'Media',
    description: 'View images, 3D models (STL, 3MF) and PDFs, and compare them side by side.',
    icon: Image,
    category: 'Work',
    multiplicity: 'resource',
    resourceKey: (pp) => (typeof pp.root === 'string' && typeof pp.path === 'string' ? `media:${pp.root}:${pp.path.toLowerCase()}` : undefined),
    contexts: ['pinned'],
    defaultContext: 'pinned',
    minSize: { width: 300, height: 220 },
    defaultSize: { width: 560 },
    parse: (raw) => {
      const o = p.obj(raw);
      const cmp = p.obj(o.compare);
      const compare = fileRef(cmp);
      return clean({ ...fileRef(o), compare: compare.root && compare.path ? { root: compare.root, path: compare.path } : undefined, fit: p.oneOf(o.fit, ['fit', 'actual'] as const) });
    },
    titleFor: (pp) => (typeof pp.path === 'string' ? pp.path.split('/').pop() : undefined),
    component: lazy(() => import('./MediaPanel')),
  },
  {
    type: 'agent-setup',
    title: 'Agents on this PC',
    description: 'See which AI agents are on this PC and set each one up to work with Lattice Aspect.',
    icon: Bot,
    category: 'System',
    multiplicity: 'directory',
    contexts: ['pinned'],
    defaultContext: 'pinned',
    minSize: { width: 320, height: 220 },
    defaultSize: { width: 460 },
    parse: () => ({}),
    component: lazy(() => import('./AgentSetupPanel')),
  },
  {
    type: 'integrations',
    title: 'Tools & Integrations',
    description: 'See every connection: AI providers, shared tools, desktop apps, your notes and graphs.',
    icon: Plug,
    category: 'System',
    multiplicity: 'directory',
    contexts: ['pinned'],
    defaultContext: 'pinned',
    minSize: { width: 320, height: 220 },
    defaultSize: { width: 480 },
    parse: () => ({}),
    component: lazy(() => import('./IntegrationsPanel')),
  },
  {
    type: 'connections',
    title: 'Connections',
    description: 'Turn skills, assistants and data sources on or off, and see what each can reach.',
    icon: Cable,
    category: 'System',
    multiplicity: 'directory',
    contexts: ['pinned'],
    defaultContext: 'pinned',
    minSize: { width: 320, height: 220 },
    defaultSize: { width: 480 },
    parse: () => ({}),
    component: lazy(() => import('./ConnectionsPanel')),
  },
  {
    type: 'system',
    title: 'System',
    description: 'Check the app’s health, your agents’ usage and this PC’s CPU, memory and disk.',
    icon: Gauge,
    category: 'System',
    multiplicity: 'directory',
    contexts: ['pinned'],
    defaultContext: 'pinned',
    minSize: { width: 300, height: 200 },
    defaultSize: { width: 420 },
    // no parameters since Local models became its own panel (2026-11-22): a workspace saved before then may still carry the
    // `localTab` System took for it, which is dropped here like any unknown key, so that System opens as it was
    parse: () => ({}),
    component: lazy(() => import('./SystemPanel')),
  },
  {
    type: 'native-workspace',
    title: 'Swarm',
    description: 'Describe a goal and let a team of agents work on it. Nothing starts until you click Start.',
    icon: Workflow,
    category: 'Agents',
    multiplicity: 'directory',
    contexts: ['pinned'],
    defaultContext: 'pinned',
    // The compact Swarm layout stacks its fields. Leave room for adjacent project and agent panels.
    minSize: { width: 340, height: 240 },
    defaultSize: { width: 980 },
    // references only (2026-12-09): which step is shown and which swarm; the draft itself never goes into the saved layout
    parse: (raw) => {
      const o = p.obj(raw);
      return clean({
        screen: p.oneOf(o.screen, ['goal', 'team', 'rules', 'live', 'review'] as const),
        runId: p.str(o.runId, 160),
      });
    },
    component: lazy(() => import('../swarm/SwarmView')),
  },
  {
    type: 'usage',
    title: 'Usage',
    description: 'See how much of each AI tool’s limits is left and when it resets. Refreshing only reads again and starts nothing.',
    icon: ChartNoAxesColumn,
    category: 'System',
    multiplicity: 'directory',
    contexts: ['pinned'],
    defaultContext: 'pinned',
    minSize: { width: 300, height: 220 },
    defaultSize: { width: 720 },
    parse: () => ({}),
    component: lazy(() => import('./UsagePanel')),
  },
  {
    type: 'theme-studio',
    title: 'Theme Studio',
    description: 'Change the app’s look: pick a theme, adjust its colours and try it before you apply it.',
    icon: Paintbrush,
    category: 'System',
    multiplicity: 'directory',
    contexts: ['pinned'],
    defaultContext: 'pinned',
    minSize: { width: 320, height: 300 },
    defaultSize: { width: 1180 },
    parse: () => ({}),
    component: lazy(() => import('../themes/studio/ThemeStudioPanel')),
  },
  {
    type: 'voice',
    title: 'Voice',
    description: 'Talk to Lattice Aspect by voice, using ChatGPT, Codex, Claude or a local model.',
    icon: Mic,
    category: 'System',
    module: 'voice',
    multiplicity: 'directory',
    contexts: ['pinned'],
    defaultContext: 'pinned',
    minSize: { width: 300, height: 260 },
    defaultSize: { width: 400 },
    parse: () => ({}),
    component: lazy(() => import('../voice/VoicePanel')),
  },
];

/** A panel whose type this build does not know (a newer build's), or that cannot load: shown, never dropped. */
export const UNAVAILABLE: PanelTypeDef<PanelParams> = {
  type: 'unavailable',
  title: 'Unavailable panel',
  description: 'A tool this version can’t show.',
  icon: TriangleAlert,
  category: 'System',
  multiplicity: 'resource',
  contexts: ['pinned'],
  defaultContext: 'pinned',
  minSize: { width: 220, height: 140 },
  parse: (raw) => {
    const o = p.obj(raw);
    return clean({ originalType: p.str(o.originalType, 40), reason: p.str(o.reason, 300), module: p.str(o.module, 40) });
  },
  component: lazy(() => import('./UnavailablePanel')),
};

const BY_TYPE = new Map<string, PanelTypeDef<any>>([...PANEL_TYPES.map((t) => [t.type, t] as const), [UNAVAILABLE.type, UNAVAILABLE]]);

export function panelType(type: string): PanelTypeDef<any> | undefined {
  return BY_TYPE.get(type);
}

export function knownPanelType(type: unknown): type is string {
  return typeof type === 'string' && PANEL_TYPE_RE.test(type) && BY_TYPE.has(type);
}

/**
 * The tools a person can be offered now: every type whose module is on (upgrade plan 1.10). The Panel Library, the
 * palette and the "+" menus list these. PANEL_TYPES stays the whole registry: a panel of a switched-off module is still
 * a known type, so its record is kept and it says the module is off.
 */
export function offeredPanelTypes(): PanelTypeDef<any>[] {
  return whereModuleOn(PANEL_TYPES);
}

/** The module a known type (with these parameters, when it says by them) belongs to, when that module is off; undefined
 * when the tool can be shown. */
export function panelModuleOff(type: string, params?: unknown): ModuleId | undefined {
  const def = BY_TYPE.get(type);
  const owner = def?.moduleFor && params !== undefined ? def.moduleFor(def.parse(params)) : def?.module;
  return owner && !moduleOn(owner) ? owner : undefined;
}

export const CATEGORY_ORDER: PanelCategory[] = ['Work', 'Agents', 'Knowledge', 'System'];

/** The library's icon for the app window popout command and similar generic uses. */
export const PopoutIcon = AppWindow;
