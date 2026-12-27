import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Activity, AppWindow, ArrowDown, ArrowUp, BookOpen, Bot, Bug, ChevronDown, ChevronRight, Clapperboard, Code2, Copy, Cpu, Download, FolderOpen, GitBranch, GitCommitHorizontal, House, LayoutDashboard, LayoutTemplate, ListChecks, MessagesSquare, Mic, MonitorSmartphone, MoreHorizontal, PanelLeftClose, PanelLeftOpen, Pencil, Pin, PinOff, Plug, Plus, RotateCcw, Save, Settings, Share2, SlidersHorizontal, Trash2, UserMinus, Workflow, X, type LucideIcon } from 'lucide-react';
import { KNOWLEDGE_TOOLS, type KnowledgeTool, type PanelRecord, type PinnedItem } from '@shared/workspaces';
import type { ModuleId } from '@shared/modules';
import { NAV_PLACES, navOrder, navToolType, type NavTools } from '@shared/nav-tools';
import { moduleOn, useModules, whereModuleOn } from '../modules';
import { offeredPanelTypes, panelModuleOff } from '../panels/registry';
import type { PanelTypeDef } from '../panels/types';
import { useVoiceCalling } from '../voice/calling';
import { stateLine, useCrew, type CrewMember, type Session as RosterSession } from './crew';
import { isPinned, openPin, togglePin, unpin, usePins } from './pins';
import { EDIT_NAV_TOOLS, keepNavItem, moveNavItem } from './nav-tools';
import { NavToolsEditor, type NavEntry } from './NavToolsEditor';
import type { Backend } from '@shared/unified';
import { PARTICIPANT_STATE_LABEL, type TeamParticipantView } from '@shared/teams';
import { useApp } from '../store';
import { adopt, teamsApi, useTeam } from '../teams/teams-api';
import { archiveAgent } from '../agents/archive';
import { openSecondSessionDialog, SecondSessionDialogHost } from '../agents/SecondSessionDialog';
import { AgentMark, identStyle } from '../teams/identity';
import { dock, docks } from './dock';
import { useWorkspaces } from './store';
import { moveToNewWindow, openInWindow, restackEntry, windowOf } from './WorkspaceWindows';
import { OPEN_PRESETS, restorePreset, saveCurrentAs } from './presets';
import { wsApi } from './api';
import { openExport } from '../share/store';
import { openMenuAt, type MenuEntry } from './Menu';
import { TEMPLATES, userTemplate } from './templates';
import { useLiveProjects } from './hooks';
import { hasTeams, Library, newWorkspaceEntries, saveTemplateEntry, workspaceIcon, WorkspaceList } from './LibraryRail';
import { OPEN_TOOL_LIBRARY } from './DockHost';
import { ProjectTree } from './ProjectTree';
import { MODES, modeOf, switchMode } from './modes';
import { RailUsage, useUsageReadingOn } from '../platform/RailUsage';
import { shownPlaces, useBeginner, useShownTools } from './beginner';
import { BeginnerNavRow } from './BeginnerSwitch';
import { useIssueCounts } from '../issues/counts';
import { useGlide } from '../ui/glide';

/**
 * The navigation (2026-10-11, the approved Build reference; simplified 2026-10-28 at the owner’s request, "simplify the UI and
 * make it more user friendly"): the one way to move around. The workspace card holds the modes and the layout actions;
 * below it every workspace stands listed (2026-11-03: Ctrl+1…9 switch to the first nine); then the places you go (each
 * opens or focuses a real tool in this workspace), the project's files and the agents. Tools are added from "Add a tool" at the foot. Opening a place never starts an agent, sends a message
 * or changes a permission; removing an agent asks first.
 */
const PROVIDER: Record<Backend, string> = { claude: 'Claude', codex: 'Codex', antigravity: 'Gemini', grok: 'Grok', cursor: 'Cursor (removed)', opencode: 'OpenCode', local: 'Local' };
// sections open by default; the stored list holds the ones toggled from their default (prefs.library.collapsed)
const DEFAULT_OPEN: Record<string, boolean> = { project: true, team: true, wslist: true };
// in the workspace frame the agents are the strip above the panels, so the files start folded and Pinned open
const FRAME_OPEN: Record<string, boolean> = { project: false, team: true, pinned: true, wslist: true };

/** New workspace, from the list's + (the same entries as the workspace card's New workspace). */
async function openNewMenu(el: HTMLElement, projectId: string | null): Promise<void> {
  const team = await hasTeams();
  openMenuAt(el, newWorkspaceEntries(projectId, team), 'New workspace');
}

interface Place {
  id: string;
  label: string;
  icon: LucideIcon;
  /** The panel types (and the team view) that make this place the current one. */
  match: (type: string, view?: string) => boolean;
  /** The panels of this workspace that are this place, in the order to try (2026-11-03: every place focuses one first). */
  shows: (rec: PanelRecord, teamId?: string) => boolean;
  /** Opens the place's tool: another one beside those open when `another` (Ctrl-click or middle-click). */
  open: (teamId: string | undefined, another: boolean) => void;
  /** The optional module the whole place belongs to (shared/modules.ts): its row is not shown while that module is off. */
  module?: ModuleId;
  /** Optional install-channel gate (A4): when set to `'v2'`, the place is hidden in `v1`. */
  channel?: 'v2';
  /** The panel type, for a tool the person keeps in the sidebar that has no standard place (2026-12-21, shared/nav-tools.ts). */
  tool?: string;
}

/** Filters channel-gated navigation places so v2-only entries (such as Swarm) stay hidden in `v1`. */
export function whereChannelOn<T extends { channel?: 'v2' }>(items: readonly T[], installChannel?: 'v1' | 'v2'): T[] {
  return items.filter((item) => !item.channel || installChannel === item.channel);
}

/** The first panel of this workspace (in the order of `prefer`) that this place shows, else undefined. */
function placePanel(prefer: (rec: PanelRecord) => number): string | undefined {
  const records = useWorkspaces.getState().active()?.panels ?? {};
  let best: { id: string; rank: number } | undefined;
  for (const p of dock.api?.panels ?? []) {
    const rec = records[p.id];
    const rank = rec ? prefer(rec) : -1;
    if (rank >= 0 && (!best || rank < best.rank)) best = { id: p.id, rank };
  }
  return best?.id;
}

/**
 * Going to a place (2026-11-03): its panel in this workspace comes forward; when there is none it opens. Ctrl-click or a
 * middle click opens another beside it instead. Nothing is started, sent or granted.
 */
function goTo(place: Place, teamId: string | undefined, another: boolean): void {
  if (!another) {
    const order = PLACE_ORDER[place.id];
    const id = placePanel((rec) => (place.shows(rec, teamId) ? (order ? Math.max(0, order().indexOf(rec.type)) : 0) : -1));
    if (id) return dock.focus(id);
  }
  place.open(teamId, another);
}

const KNOWLEDGE: readonly KnowledgeTool[] = KNOWLEDGE_TOOLS;
/** The Knowledge tool used last (prefs.knowledge, kept by the service with the other prefs), else Memory. A tool whose
 * module is switched off (the Graph, upgrade plan 1.10) is never the one the place opens. */
function lastKnowledge(): KnowledgeTool {
  const pref = useWorkspaces.getState().prefs.knowledge;
  return pref && KNOWLEDGE.includes(pref) && !panelModuleOff(pref) ? pref : 'memory';
}
function noteKnowledge(type: string): void {
  const k = type as KnowledgeTool;
  if (!KNOWLEDGE.includes(k) || useWorkspaces.getState().prefs.knowledge === k) return;
  useWorkspaces.getState().setPrefs({ knowledge: k });
  void wsApi.prefs({ knowledge: k }).catch(() => undefined);
}
/** Places whose panels are tried in an order of their own (the rest: the layout's order). */
const PLACE_ORDER: Record<string, () => string[]> = {
  knowledge: () => [lastKnowledge(), ...KNOWLEDGE.filter((k) => k !== lastKnowledge()), 'browser'],
  conversations: () => ['shared-conversation', 'conversation'],
  activity: () => ['managed-activity', 'activity'],
};

const isTeam = (rec: PanelRecord, teamId: string | undefined, view?: (v: string | undefined) => boolean) => rec.type === 'team' && rec.params.teamId === teamId && (!view || view(typeof rec.params.view === 'string' ? rec.params.view : undefined));
const another = (yes: boolean) => (yes ? { another: true } : {});

/**
 * Shared projects (2026-11-22, package 3A): the Shared projects panel of this workspace comes forward, else one opens on
 * the list. A layout action like its neighbours': it reads and shares, joins or sends nothing. It belongs to the
 * collaboration module, so it has no row while that is off.
 */
export const SHARED_PLACE: Place = { id: 'shared-projects', label: 'Shared projects', icon: Share2, module: 'collaboration', match: (t) => t === 'shared-projects', shows: (r) => r.type === 'shared-projects', open: (_t, a) => void dock.open('shared-projects', {}, another(a)) };

/**
 * Swarm (Activation Sweep Track E, gated to v2 in A4; the guided Swarm screens since 2026-12-09): opens or focuses the
 * Swarm panel. A layout action like its neighbours': opening it starts, sends, or grants nothing. Hidden in v1. The
 * native runtime detail it used to hold (tracks, hosts and compute) is in System, under Native architecture.
 */
export const SWARM_PLACE: Place = { id: 'swarm', label: 'Swarm', icon: Workflow, channel: 'v2', match: (t) => t === 'native-workspace', shows: (r) => r.type === 'native-workspace', open: (_t, a) => void dock.open('native-workspace', {}, another(a)) };

const PLACES: Place[] = [
  { id: 'home', label: 'Home', icon: House, match: (t) => t === 'projects', shows: (r) => r.type === 'projects', open: (_t, a) => void dock.open('projects', {}, another(a)) },
  // the Explorer: a file open in an Editor is not the place to browse from (2026-11-03)
  { id: 'code', label: 'Code', icon: Code2, match: (t) => ['editor', 'explorer', 'terminal', 'media'].includes(t), shows: (r) => r.type === 'explorer', open: (_t, a) => void dock.open('explorer', {}, another(a)) },
  {
    id: 'agents', label: 'Agents', icon: Bot,
    match: (t, v) => t === 'agents' || t === 'new-managed' || (t === 'team' && v !== 'tasks' && v !== 'activity'),
    shows: (r, teamId) => (teamId ? isTeam(r, teamId, (v) => v !== 'tasks' && v !== 'activity') : r.type === 'agents'),
    open: (teamId, a) => void (teamId ? dock.open('team', { teamId }, another(a)) : dock.open('agents', {}, another(a))),
  },
  {
    id: 'conversations', label: 'Conversations', icon: MessagesSquare,
    match: (t) => t === 'conversation' || t === 'shared-conversation',
    shows: (r) => r.type === 'shared-conversation' || r.type === 'conversation',
    open: (teamId, a) => void dock.open(teamId ? 'shared-conversation' : 'conversation', {}, another(a)),
  },
  {
    id: 'tasks', label: 'Tasks', icon: ListChecks,
    match: (t, v) => t === 'tasks' || (t === 'team' && v === 'tasks'),
    shows: (r, teamId) => (teamId ? isTeam(r, teamId, (v) => v === 'tasks') : r.type === 'tasks'),
    open: (teamId, a) => void (teamId ? dock.open('team', { teamId, view: 'tasks' }, another(a)) : dock.open('tasks', {}, another(a))),
  },
  {
    id: 'activity', label: 'Runs & Activity', icon: Activity,
    match: (t, v) => ['activity', 'managed-activity', 'managed-requests', 'managed-changes', 'managed-context', 'integration', 'tests', 'changes'].includes(t) || (t === 'team' && v === 'activity'),
    shows: (r) => r.type === 'managed-activity' || r.type === 'activity',
    // with no team, Live Activity; while that module is off (upgrade plan 5.2), an agent's own runtime activity, which is the core's
    open: (teamId, a) => void (teamId || !moduleOn('activity') ? dock.open('managed-activity', {}, { ...another(a), ...(teamId ? { context: { mode: 'follow' } } : {}) }) : dock.open('activity', {}, another(a))),
  },
  // the one of Memory, Notes and Graph used last (2026-11-03), not always Memory
  { id: 'knowledge', label: 'Knowledge', icon: BookOpen, match: (t) => ['memory', 'notes', 'graph', 'browser'].includes(t), shows: (r) => KNOWLEDGE.includes(r.type as KnowledgeTool), open: (_t, a) => void dock.open(lastKnowledge(), {}, another(a)) },
  // beside Knowledge (2026-11-10): the changes agents made to the notes, reviewed and approved like a commit
  { id: 'vault-changes', label: 'Note changes', icon: GitCommitHorizontal, match: (t) => t === 'vault-changes', shows: (r) => r.type === 'vault-changes', open: (_t, a) => void dock.open('vault-changes', {}, another(a)) },
  { id: 'integrations', label: 'Integrations', icon: Plug, match: (t) => t === 'integrations' || t === 'system', shows: (r) => r.type === 'integrations', open: (_t, a) => void dock.open('integrations', {}, another(a)) },
  SHARED_PLACE,
  SWARM_PLACE,
];

/**
 * Issues (2026-11-20, the owner: "we also need to add a button to the issues board in the main tool selection, not buried
 * in the add a tool section"): the Issues panel of this workspace comes forward, else one opens on the board. A layout
 * action like its neighbours'; no record changes. It belongs to the issues module, so it has no row while that is off.
 */
export const ISSUES_PLACE: Place = { id: 'issues', label: 'Issues', icon: Bug, module: 'issues', match: (t) => t === 'issues', shows: (r) => r.type === 'issues', open: (_t, a) => void dock.open('issues', { view: 'board' }, another(a)) };

/**
 * Local models (2026-11-22, the owner: "why is that in settings at all?!"): its own place, after Voice with the other
 * places people work in, instead of a section at the foot of System. The Local models panel of this workspace comes
 * forward on the tab it keeps, else a new one opens on Hardware. A layout action like its neighbours'; it
 * installs, downloads and starts nothing. It belongs to the local-models module, so it has no row while that is off.
 */
export const LOCAL_MODELS_PLACE: Place = { id: 'local-models', label: 'Local models', icon: Cpu, module: 'local-models', match: (t) => t === 'local-models', shows: (r) => r.type === 'local-models', open: (_t, a) => void dock.open('local-models', {}, another(a)) };

/**
 * Image and video (cockpit plan M1, 2026-11-22; the owner's rule that day: a feature people work in is its own panel with a
 * navigation entry): ComfyUI as an engine, after Local models. The panel of this workspace comes forward on the tab it
 * keeps, else a new one opens on ComfyUI. A layout action like its neighbours'; it starts nothing. It belongs to the
 * local-media module, so it has no row while that is off.
 */
export const LOCAL_MEDIA_PLACE: Place = { id: 'local-media', label: 'Image and video', icon: Clapperboard, module: 'local-media', match: (t) => t === 'local-media', shows: (r) => r.type === 'local-media', open: (_t, a) => void dock.open('local-media', {}, another(a)) };

/**
 * The places in the workspace frame (2026-10-30, from the reference Aura showed the owner, approved as recommended): Workspace
 * (the project's overview), Agents, Conversations, Issues (2026-11-20), Voice, Local models (2026-11-22), Image and video
 * (2026-11-22), Files, Knowledge, Runs & activity, then Settings. Tasks is the conversation's tab and a tool; Integrations opens from Settings
 * and the tool list.
 */
export const FRAME_PLACES: Place[] = [
  { id: 'workspace', label: 'Workspace', icon: LayoutDashboard, match: (t) => t === 'projects', shows: (r) => r.type === 'projects', open: (_t, a) => void dock.open('projects', {}, another(a)) },
  PLACES[2]!,
  PLACES[3]!,
  ISSUES_PLACE,
  { id: 'voice', label: 'Voice', icon: Mic, module: 'voice', match: (t) => t === 'voice', shows: (r) => r.type === 'voice', open: (_t, a) => void dock.open('voice', {}, another(a)) },
  SWARM_PLACE,
  LOCAL_MODELS_PLACE,
  LOCAL_MEDIA_PLACE,
  { ...PLACES[1]!, id: 'files', label: 'Files', icon: FolderOpen },
  PLACES[6]!,
  PLACES[7]!,
  { ...PLACES[5]!, label: 'Runs & activity' },
  SHARED_PLACE,
];

/** A sidebar entry for a tool with no standard place: it goes to the tool's panel in this workspace, else opens one. */
function toolPlace(def: PanelTypeDef): Place {
  return { id: `tool:${def.type}`, tool: def.type, label: def.title, icon: def.icon, match: (t) => t === def.type, shows: (r) => r.type === def.type, open: (_t, a) => void dock.open(def.type, {}, another(a)) };
}

/**
 * The sidebar's tools (2026-12-21): the person's own list, or the standard one. An entry whose module is off, whose channel
 * is another, or whose tool this version does not know has no row; it stays in the saved list and comes back with it.
 */
export function sidebarPlaces(nav: NavTools | undefined, installChannel?: 'v1' | 'v2'): Place[] {
  const standard = new Map(whereChannelOn(whereModuleOn(FRAME_PLACES), installChannel).map((p) => [p.id, p]));
  const tools = new Map(offeredPanelTypes().map((d) => [d.type, d]));
  return navOrder(nav).flatMap((id) => {
    const type = navToolType(id), def = type ? tools.get(type) : undefined;
    const place = type ? (def ? toolPlace(def) : undefined) : standard.get(id);
    return place ? [place] : [];
  });
}

/** Everything the sidebar could list and does not: the standard places first, then the other tools by name. */
function otherEntries(listed: readonly Place[], installChannel?: 'v1' | 'v2'): NavEntry[] {
  const here = new Set(listed.map((p) => p.id));
  const stands = new Set<string>(NAV_PLACES.map((p) => p.tool));
  const about = new Map(offeredPanelTypes().map((d) => [d.type, d.description]));
  return [
    ...sidebarPlaces(undefined, installChannel).filter((p) => !here.has(p.id)).map((p) => ({ id: p.id, label: p.label, icon: p.icon, about: about.get(NAV_PLACES.find((x) => x.id === p.id)?.tool ?? '') })),
    ...offeredPanelTypes().filter((d) => !stands.has(d.type) && !here.has(`tool:${d.type}`)).map((d) => ({ id: `tool:${d.type}`, label: d.title, icon: d.icon, about: d.description })).sort((a, b) => a.label.localeCompare(b.label)),
  ];
}
const editSidebar = () => void window.dispatchEvent(new Event(EDIT_NAV_TOOLS));

const frameOn = () => typeof document !== 'undefined' && document.documentElement.hasAttribute('data-frame');

export function NavRail({ onOpenSettings, onOpenSetup }: { onOpenSettings: () => void; onOpenSetup?: () => void }) {
  const prefs = useWorkspaces((s) => s.prefs);
  // the places are listed again once the service has said which modules are on (upgrade plan 5.2: the rail renders first)
  useModules();
  const collapsed = !prefs.library.open;
  const toggled = prefs.library.collapsed;
  const setLibrary = (patch: Partial<typeof prefs.library>) => {
    useWorkspaces.getState().setPrefs({ library: { ...useWorkspaces.getState().prefs.library, ...patch } });
    void wsApi.prefs({ library: patch }).catch(() => undefined);
  };
  const frame = frameOn();
  const isOpen = (id: string) => (frame ? FRAME_OPEN : DEFAULT_OPEN)[id] !== toggled.includes(`nav:${id}`);
  const flip = (id: string) => setLibrary({ collapsed: toggled.includes(`nav:${id}`) ? toggled.filter((x) => x !== `nav:${id}`) : [...toggled, `nav:${id}`] });
  const ws = useWorkspaces((s) => s.workspaces.find((w) => w.id === s.activeId));
  const { data: team, error: teamError } = useTeam(ws?.teamId, !!ws?.teamId);
  const projects = useLiveProjects();
  const projectId = ws?.teamId ? team?.team.projectId : ws?.projectId ?? undefined;
  const project = projectId ? projects.find((p) => p.id === projectId) : undefined;

  return (
    <aside className={`sw-rail ide-nav${collapsed ? ' collapsed' : ''}`} aria-label="Navigation" style={collapsed ? undefined : { width: prefs.library.width }}>
      <div className="sw-rail-scroll ide-nav-scroll">
        <WorkspaceCard collapsed={collapsed} onOpenSettings={onOpenSettings} />
        {/* Home (2026-11-09): the dashboard was reachable only with no workspace at all; a row of its own shows it any time */}
        {frame ? (
          <nav className="ide-places ide-ws-list ide-home-row" aria-label="Home">
            <button className={`ide-place${ws ? '' : ' on'}`} data-tilt="6" aria-current={ws ? undefined : 'page'} onClick={() => void dock.showHome()} title="Home">
              <House size={16} aria-hidden />
              {collapsed ? null : <span>Home</span>}
            </button>
          </nav>
        ) : null}
        {onOpenSetup ? <nav className="ide-places ide-ws-list" aria-label="Setup"><button type="button" className="ide-place" title="Set up" aria-label="Set up" onClick={onOpenSetup}>
          <ListChecks size={16} aria-hidden />{collapsed ? null : <span>Set up</span>}
        </button></nav> : null}
        {/* styled as the workspace card's own section: its heading steps aside in the narrow icon rail, the list stays */}
        <Section id="wslist" look="workspace" title="Workspaces" open={collapsed || isOpen('wslist')} onToggle={() => flip('wslist')} collapsed={collapsed}
          action={<button className="sw-icon-btn" onClick={(e) => void openNewMenu(e.currentTarget, ws?.projectId ?? null)} title="New workspace" aria-label="New workspace"><Plus size={14} /></button>}>
          <WorkspaceList collapsed={collapsed} />
        </Section>
        {/* a place that belongs to a switched-off module has no row (upgrade plan 1.10) */}
        <Places collapsed={collapsed} teamId={ws?.teamId} places={frame ? undefined : whereModuleOn(PLACES)} onOpenSettings={frame ? onOpenSettings : undefined} />
        <BeginnerNavRow collapsed={collapsed} />
        {frame ? <Pinned collapsed={collapsed} open={isOpen('pinned')} onToggle={() => flip('pinned')} /> : null}
        {project?.rootPath && !collapsed ? (
          <Section id="project" title="Project" open={isOpen('project')} onToggle={() => flip('project')}>
            <ProjectTree key={project.id} projectId={project.id} name={project.rootPath.split(/[\\/]/).filter(Boolean).pop() ?? project.name} />
          </Section>
        ) : null}
        {frame ? null : (
          <Section id="team" title={ws?.teamId ? 'Team' : 'Agents'} open={collapsed || isOpen('team')} onToggle={() => flip('team')} collapsed={collapsed}
            action={<button className="sw-icon-btn" onClick={() => (ws?.teamId ? dock.open('team', { teamId: ws.teamId }) : dock.open('new-managed', projectId ? { projectId } : {}))} title={ws?.teamId ? 'Add a teammate' : 'New agent'} aria-label={ws?.teamId ? 'Add a teammate' : 'New agent'}><Plus size={14} /></button>}>
            {ws?.teamId ? <TeamRoster teamId={ws.teamId} participants={team?.participants} error={teamError} collapsed={collapsed} /> : <AgentRoster projectId={projectId} collapsed={collapsed} />}
          </Section>
        )}
      </div>
      <div className="sw-rail-foot ide-nav-foot">
        <ToolLibrary collapsed={collapsed} editable={frame} favorites={prefs.library.favorites} collapsedSections={prefs.library.collapsed} onPrefs={(p) => setLibrary(p)} />
        {frame ? null : (
          <button className="sw-rail-btn icon" onClick={onOpenSettings} title="Settings" aria-label="Settings">
            <Settings size={15} aria-hidden />
          </button>
        )}
        <button className="sw-rail-btn icon" onClick={() => setLibrary({ open: collapsed })} title={collapsed ? 'Show the navigation (Ctrl+B)' : 'Collapse the navigation (Ctrl+B)'} aria-label={collapsed ? 'Show the navigation' : 'Collapse the navigation'}>
          {collapsed ? <PanelLeftOpen size={15} /> : <PanelLeftClose size={15} />}
        </button>
      </div>
      <SecondSessionDialogHost />
    </aside>
  );
}

function Section({ id, look, title, open, onToggle, action, collapsed, children }: { id: string; look?: string; title: string; open: boolean; onToggle: () => void; action?: React.ReactNode; collapsed?: boolean; children: React.ReactNode }) {
  if (collapsed) return <section className="ide-nav-sec" aria-label={title}><div className="sw-lib-sep" />{children}</section>;
  return (
    <section className={`ide-nav-sec s-${look ?? id}`} aria-label={title}>
      <header className="ide-nav-head">
        <button className="ide-nav-title" aria-expanded={open} onClick={onToggle}>
          <span>{title}</span>
          {open ? <ChevronDown size={13} aria-hidden /> : <ChevronRight size={13} aria-hidden />}
        </button>
        {action}
      </header>
      {open ? children : null}
    </section>
  );
}

/** The workspace: its name, what it is for, and every workspace action (mode, new, layout, rename, template, snapshot,
 * export, remove). Switching is the list below it (2026-11-03). */
function WorkspaceCard({ collapsed, onOpenSettings }: { collapsed: boolean; onOpenSettings: () => void }) {
  const workspaces = useWorkspaces((s) => s.workspaces);
  const activeId = useWorkspaces((s) => s.activeId);
  const snapshots = useWorkspaces((s) => s.snapshots);
  const removed = useWorkspaces((s) => s.removed);
  const history = useWorkspaces((s) => s.history);
  const popouts = useWorkspaces((s) => s.popouts);
  const form = useWorkspaces((s) => s.form);
  const presets = useWorkspaces((s) => s.prefs.presets);
  const ask = useApp((s) => s.ask);
  const confirm = useApp((s) => s.confirm);
  const ws = workspaces.find((w) => w.id === activeId);
  const Icon = workspaceIcon(ws?.icon);
  const [title, sub] = useMemo(() => {
    if (!ws) return ['Home', workspaces.length ? 'No workspace open' : 'No workspace yet'];
    const parts = ws.name.split(' · ');
    // an empty workspace bound to a team (a starter's landing) is that team's workspace, not an "Empty" one
    const kind = modeOf(ws)?.label ?? (ws.teamId && ws.templateId === 'empty' ? 'Team' : undefined) ?? TEMPLATES.find((t) => t.id === ws.templateId)?.name ?? (ws.templateId ? userTemplate(ws.templateId)?.name : undefined);
    // the second line says only what the name does not ("Build" / "Build workspace" said it twice)
    return parts.length > 1 ? [parts[0]!, `${parts.slice(1).join(' · ')} workspace`] : [ws.name, kind && kind.toLowerCase() !== ws.name.toLowerCase() ? `${kind} workspace` : 'Workspace'];
  }, [ws, workspaces.length]);
  const menu = async (el: HTMLElement) => {
    const team = await hasTeams();
    const snaps = snapshots.filter((s) => s.workspaceId === activeId);
    const mode = modeOf(ws);
    const entries: MenuEntry[] = [
      // the four modes (2026-10-11) live here now instead of the top bar: each opens a workspace of that kind
      { heading: 'Mode' },
      ...MODES.map((m) => {
        const I = m.icon;
        return { id: `mode-${m.id}`, label: m.label, icon: <I size={13} />, checked: mode?.id === m.id, onSelect: () => void switchMode(m.id) };
      }),
      'separator',
      // several windows (2026-11-03): a workspace in a window of its own, and named sets of windows
      { heading: 'Windows' },
      ...(ws ? [{ id: 'win-move', label: 'Move this workspace to a new window', icon: <AppWindow size={13} />, hint: 'the main window shows another', disabled: workspaces.length < 2, onSelect: () => void moveToNewWindow(ws.id) }] : []),
      {
        id: 'win-open',
        label: 'Open in a new window',
        icon: <AppWindow size={13} />,
        disabled: workspaces.length < 2,
        items: workspaces
          .filter((w) => w.id !== activeId)
          .map((w) => {
            const I = workspaceIcon(w.icon);
            const where = windowOf(w.id);
            return { id: `win-${w.id}`, label: w.name, icon: <I size={13} />, ...(where ? { hint: where, checked: true } : {}), onSelect: () => openInWindow(w.id) };
          }),
      },
      {
        id: 'win-presets',
        label: 'Window presets',
        icon: <MonitorSmartphone size={13} />,
        items: [
          ...(presets ?? []).map((p) => ({ id: `wp-${p.id}`, label: p.name, hint: `${1 + p.windows.length} window${p.windows.length ? 's' : ''}`, onSelect: () => void restorePreset(p.id) })),
          ...(presets?.length ? (['separator'] as MenuEntry[]) : []),
          { id: 'wp-save', label: 'Save these windows as a preset…', icon: <Save size={13} />, onSelect: async () => { const r = await ask({ title: 'Save these windows as a preset', message: 'Saves what each window shows and where it sits on screen.', input: { label: 'Name', placeholder: 'Mission Control', required: true }, confirmLabel: 'Save' }); if (r.ok && r.value) await saveCurrentAs(r.value); } },
          { id: 'wp-manage', label: 'Manage presets…', icon: <Pencil size={13} />, onSelect: () => void window.dispatchEvent(new Event(OPEN_PRESETS)) },
        ],
      },
      'separator',
      { id: 'new', label: 'New workspace', icon: <Plus size={13} />, items: newWorkspaceEntries(ws?.projectId ?? null, team) },
      ...(ws
        ? ([
            { id: 'rename', label: 'Rename…', icon: <Pencil size={13} />, onSelect: async () => { const r = await ask({ title: 'Rename workspace', input: { label: 'Name', initial: ws.name, required: true }, confirmLabel: 'Rename' }); if (r.ok && r.value) await dock.rename(ws.id, r.value); } },
            { id: 'dup', label: 'Duplicate', icon: <Copy size={13} />, onSelect: () => void dock.duplicate(ws.id) },
            saveTemplateEntry(ws.id, ws.name),
            { id: 'pin', label: isPinned(useWorkspaces.getState().prefs.pinned ?? [], 'workspace', ws.id) ? 'Unpin from the navigation' : 'Pin to the navigation', icon: <Pin size={13} />, onSelect: () => togglePin({ kind: 'workspace', ref: ws.id, label: ws.name }) },
            { id: 'snap', label: 'Save a copy of this layout…', icon: <Save size={13} />, onSelect: async () => { const r = await ask({ title: 'Save a copy of this layout', input: { label: 'Name', initial: `${ws.name} · ${new Date().toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}`, required: true }, confirmLabel: 'Save' }); if (r.ok && r.value) await dock.snapshot(r.value); } },
            { id: 'restore', label: 'Restore a saved layout', icon: <RotateCcw size={13} />, disabled: !snaps.length, items: snaps.length ? snaps.slice(0, 20).map((s) => ({ id: `rs-${s.id}`, label: s.name, onSelect: () => void dock.restoreSnapshot(s.id) })) : undefined },
            { id: 'export', label: 'Export arrangement…', icon: <Download size={13} />, onSelect: () => window.open(wsApi.exportUrl([ws.id]), '_blank') },
            { id: 'share', label: 'Export to share…', hint: 'panels and places only', icon: <Download size={13} />, onSelect: () => openExport({ kind: 'workspace', id: ws.id }) },
            ...(removed.length ? [{ id: 'removed', label: 'Restore a removed workspace', icon: <RotateCcw size={13} />, items: removed.map((w) => ({ id: `rr-${w.id}`, label: w.name, onSelect: () => void dock.restoreRemoved(w.id) })) }] : []),
            {
              id: 'layout',
              label: 'Layout',
              icon: <LayoutTemplate size={13} />,
              items: [
                { id: 'undo', label: 'Undo layout change', hint: 'Ctrl+Alt+Z', disabled: !history.canUndo, onSelect: () => void dock.undo() },
                { id: 'redo', label: 'Redo layout change', hint: 'Ctrl+Alt+Y', disabled: !history.canRedo, onSelect: () => void dock.redo() },
                { id: 'reopen', label: 'Reopen closed panel', hint: 'Ctrl+Shift+T', onSelect: () => void dock.reopenClosed() },
                { id: 'recover', label: 'Recover misplaced panels', hint: 'back into view', onSelect: () => dock.recover() },
                ...(popouts ? [{ id: 'popouts', label: `Bring back ${popouts} window${popouts === 1 ? '' : 's'}`, icon: <AppWindow size={13} />, onSelect: () => dock.bringBackPopouts() }] : []),
                restackEntry(form, !!ws.portraitLayout, () => docks.main.restackFromOther()),
              ],
            },
            'separator',
            { id: 'remove', label: 'Remove workspace…', icon: <Trash2 size={13} />, danger: true, onSelect: async () => { const ok = await confirm(`Remove “${ws.name}”?`, 'Only the layout is removed, and you can bring it back from Settings. Its projects, files, conversations, terminals and drafts are kept.', true); if (ok) await dock.remove(ws.id); } },
          ] as MenuEntry[])
        : []),
      'separator',
      { id: 'settings', label: 'Settings…', onSelect: onOpenSettings },
    ];
    openMenuAt(el, entries, 'Workspace');
  };
  if (collapsed)
    return (
      <button className="ide-ws-card collapsed" onClick={(e) => void menu(e.currentTarget)} title={`${ws?.name ?? 'No workspace'}: modes and layout`} aria-label={`Workspace ${ws?.name ?? 'none'}. Menu`}>
        <span className="ide-ws-tile"><Icon size={16} aria-hidden /></span>
      </button>
    );
  return (
    <section className="ide-nav-sec s-workspace" aria-label="Workspace">
      <button className="ide-ws-card" data-tilt="5" onClick={(e) => void menu(e.currentTarget)} title={`${ws?.name ?? 'No workspace'}: mode, layout, template and saved layouts`} aria-label={`Workspace ${ws?.name ?? 'none'}. Menu`}>
        <span className="ide-ws-tile"><Icon size={17} aria-hidden /></span>
        <span className="ide-ws-text">
          <b>{title}</b>
          <small>{sub}</small>
        </span>
        <ChevronDown size={14} className="ide-ws-chev" aria-hidden />
      </button>
    </section>
  );
}

/** What the shorter view shows of a list: its own places, and every tool the person chose themselves. */
const inShorterView = (places: Place[], shown: ReadonlySet<string> | undefined): Place[] => (shown ? places.filter((p) => p.tool || shownPlaces([p], shown).length) : places);

function Places({ collapsed, teamId, places, onOpenSettings }: { collapsed: boolean; teamId?: string; places?: Place[]; onOpenSettings?: () => void }) {
  const activeRec = useWorkspaces((s) => (s.activePanelId ? s.workspaces.find((w) => w.id === s.activeId)?.panels[s.activePanelId] : undefined));
  const installChannel = useApp((s) => s.ws?.installChannel);
  const calling = useVoiceCalling((s) => s.calling);
  const type = activeRec?.type ?? '', view = typeof activeRec?.params.view === 'string' ? activeRec.params.view : undefined;
  // the Knowledge tool in use is the one the place opens next time
  useEffect(() => noteKnowledge(type), [type]);
  // the beginner's view (upgrade plan 5.4): fewer places until one of their tools is used; all of them otherwise
  const shown = useShownTools();
  // the plain navigation's fixed list, or the workspace frame's: the person's own (2026-12-21)
  const saved = useWorkspaces((s) => s.prefs.nav);
  const visible = inShorterView(places ? whereChannelOn(places, installChannel) : sidebarPlaces(saved, installChannel), shown);
  // a tool kept here by itself is the current one, not also the place that groups it (Notes beside Knowledge)
  const own = visible.find((p) => p.tool === type && !!type);
  const rowMenu = (p: Place, i: number): MenuEntry[] => {
    const up = visible[i - 1], down = visible[i + 1];
    return [
      { id: 'open', label: `Go to ${p.label}`, onSelect: () => goTo(p, teamId, false) },
      { id: 'another', label: 'Open another', onSelect: () => goTo(p, teamId, true) },
      'separator',
      { id: 'up', label: 'Move up', icon: <ArrowUp size={13} />, disabled: !up, onSelect: () => up && moveNavItem(p.id, up.id) },
      { id: 'down', label: 'Move down', icon: <ArrowDown size={13} />, disabled: !down, onSelect: () => down && moveNavItem(p.id, down.id) },
      { id: 'out', label: 'Take out of the sidebar', icon: <PinOff size={13} />, onSelect: () => keepNavItem(p.id, false) },
      'separator',
      { id: 'edit', label: 'Edit the sidebar…', icon: <SlidersHorizontal size={13} />, onSelect: editSidebar },
    ];
  };
  // Issues' quiet count of what waits in the Inbox across projects (2026-11-20): the counts every reader shares
  const inbox = useIssueCounts(visible.some((p) => p.id === 'issues')).data?.totals.byStatus.inbox ?? 0;
  // one hover highlight glides between the places (UI package 2, ui/glide.ts); the current place keeps its own look
  const nav = useRef<HTMLElement>(null);
  useGlide(nav, { rows: '.ide-place', className: 'g-place' });
  return (
    <nav className="ide-places" aria-label="Places" ref={nav}>
      {visible.map((p, i) => {
        const Icon = p.icon;
        const on = !!type && (own ? p === own : p.match(type, view));
        const live = p.id === 'voice' && calling;
        return (
          <button
            key={p.id}
            className={`ide-place${on ? ' on' : ''}`}
            data-tilt="6"
            aria-current={on ? 'true' : undefined}
            onClick={(e) => goTo(p, teamId, e.ctrlKey || e.metaKey)}
            onMouseDown={(e) => e.button === 1 && e.preventDefault()}
            onAuxClick={(e) => {
              if (e.button !== 1) return;
              e.preventDefault();
              goTo(p, teamId, true);
            }}
            onContextMenu={places ? undefined : (e) => { e.preventDefault(); openMenuAt(e.currentTarget, rowMenu(p, i), p.label); }}
            title={`${collapsed ? `${p.label}${live ? ' (in a call)' : ''}\n` : live ? 'A call is live\n' : ''}Ctrl-click or middle-click to open another`}
          >
            <Icon size={16} aria-hidden />
            {collapsed ? null : <span>{shown && p.id === 'knowledge' ? 'Your notes' : p.label}</span>}
            {live ? <i className="fr-live" aria-label="in a call" /> : null}
            {p.id === 'issues' && inbox > 0 && !collapsed ? <em className="ide-place-count" title={`${inbox} issue${inbox === 1 ? '' : 's'} in the Inbox across your projects`}>{inbox}<span> in Inbox</span></em> : null}
          </button>
        );
      })}
      {onOpenSettings ? (
        <button className="ide-place" data-tilt="6" onClick={onOpenSettings} title="Settings">
          <Settings size={16} aria-hidden />
          {collapsed ? null : <span>Settings</span>}
        </button>
      ) : null}
    </nav>
  );
}

/** What is pinned to the navigation (pins.ts): each opens its workspace, project or conversation; × or its menu unpins. Below the pins, each connected agent's weekly usage (RailUsage). */
function Pinned({ collapsed, open, onToggle }: { collapsed: boolean; open: boolean; onToggle: () => void }) {
  const pins = usePins();
  const beginner = !!useBeginner()?.on, readingOn = useUsageReadingOn();
  const workspaces = useWorkspaces((s) => s.workspaces);
  const iconOf = (p: PinnedItem): LucideIcon => (p.kind === 'workspace' ? workspaceIcon(workspaces.find((w) => w.id === p.ref)?.icon) : p.kind === 'project' ? FolderOpen : MessagesSquare);
  const items = (
    <ul className="fr-pins" role="list">
      {pins.map((p) => {
        const I = iconOf(p);
        const what = p.kind === 'workspace' ? 'Switch to this workspace' : p.kind === 'project' ? 'Open this project’s overview' : 'Open this conversation';
        return (
          <li key={`${p.kind}:${p.ref}`} className="fr-pin" onContextMenu={(e) => { e.preventDefault(); openMenuAt(e.currentTarget, [{ id: 'unpin', label: 'Unpin', icon: <PinOff size={13} />, onSelect: () => unpin(p) }], p.label); }}>
            <button className="ide-place fr-pin-main" onClick={() => openPin(p)} title={`${p.label}: ${what.toLowerCase()}`}>
              <I size={15} aria-hidden />
              {collapsed ? null : <span>{p.label}</span>}
            </button>
            {collapsed ? null : <button className="fr-pin-x sw-icon-btn" onClick={() => unpin(p)} title="Unpin" aria-label={`Unpin ${p.label}`}><X size={12} /></button>}
          </li>
        );
      })}
    </ul>
  );
  if (collapsed) return pins.length ? <section className="ide-nav-sec" aria-label="Pinned"><div className="sw-lib-sep" />{items}</section> : null;
  // with nothing pinned the section steps aside (2026-11-09: its heading and a sentence on how to pin sat there for good;
  // pinning is in a workspace's menu and on an agent's card); the weekly usage keeps its place under it
  return (
    <>
      {pins.length ? <Section id="pinned" title="Pinned" open={open} onToggle={onToggle}>{items}</Section> : null}
      {/* in the beginner's view the block waits until a reading is on: lines about readings that are off mean nothing yet */}
      {!beginner || readingOn ? <section className="ide-nav-sec s-usage" aria-label="Weekly usage"><RailUsage /></section> : null}
    </>
  );
}

const STATE_TONE: Record<string, string> = { working: 'busy', 'running-tools': 'busy', preparing: 'busy', 'waiting-approval': 'waits', paused: 'off', removed: 'off', unavailable: 'bad', failed: 'bad', blocked: 'bad' };

/** The team's agents: identity, provider, role and state; a click selects one (agent panels that follow show it). */
function TeamRoster({ teamId, participants, error, collapsed }: { teamId: string; participants?: TeamParticipantView[]; error?: string; collapsed: boolean }) {
  const focus = useWorkspaces((s) => s.teamFocus[teamId]?.participantId);
  // a team that was deleted (or cannot be read) says so and offers to unbind it, instead of loading forever
  if (!participants && error) return <p className="ide-nav-note">This workspace’s team can’t be found. <button className="ide-link" onClick={() => dock.setWorkspaceTeam(null)}>Show no team here</button></p>;
  if (!participants) return <p className="ide-nav-note">Loading the team…</p>;
  const members = participants.filter((p) => p.state !== 'removed');
  return (
    <ul className="ide-roster" role="list">
      {members.map((p) => (
        <li key={p.id} className={`ide-agent${focus === p.id ? ' on' : ''}`} style={identStyle(p.color)} onContextMenu={(e) => { e.preventDefault(); openMenuAt(e.currentTarget, teammateMenu(teamId, p), `@${p.handle}`); }}>
          <button className="ide-agent-main" aria-pressed={focus === p.id} onClick={() => useWorkspaces.getState().setTeamFocus(teamId, focus === p.id ? undefined : p.id)} title={`@${p.handle} · ${p.role} · ${PROVIDER[p.provider]} ${p.model}${p.effort ? ` (${p.effort})` : ''}\n${PARTICIPANT_STATE_LABEL[p.state]}: ${p.detail}\nClick to show this agent in the team’s panels.`}>
            <span className="ide-agent-tile"><AgentMark slot={p.color} size={collapsed ? 11 : 12} /></span>
            {collapsed ? null : (
              <span className="ide-agent-text">
                <b>@{p.handle}</b>
                <small>{p.role} · {PROVIDER[p.provider]}</small>
              </span>
            )}
            <i className={`ide-agent-dot t-${STATE_TONE[p.state] ?? 'ok'}`} aria-label={PARTICIPANT_STATE_LABEL[p.state]} />
          </button>
          {collapsed ? null : (
            <button className="ide-agent-more sw-icon-btn" title={`@${p.handle}: open or remove`} aria-label={`@${p.handle} actions`} onClick={(e) => openMenuAt(e.currentTarget, teammateMenu(teamId, p), `@${p.handle}`)}>
              <MoreHorizontal size={14} />
            </button>
          )}
        </li>
      ))}
    </ul>
  );
}

const CREW_DOT: Record<CrewMember['tone'], string> = { busy: 'busy', tools: 'busy', waits: 'waits', bad: 'bad', off: 'off', idle: 'ok' };
const PROVIDER_TILE = (m: CrewMember) => (m.kind === 'agent' ? <Bot size={14} aria-hidden /> : <AgentMark slot={m.slot} size={12} />);

/**
 * Without a team (2026-11-03): the same crew the agent strip shows (crew.ts), the owner’s own Claude and Codex sessions as well
 * as the agents the app started, each opening its conversation.
 */
function AgentRoster({ projectId, collapsed }: { projectId?: string; collapsed: boolean }) {
  const crew = useCrew();
  if (!crew.ready) return <p className="ide-nav-note">Loading agents…</p>;
  if (!crew.members.length) return collapsed ? null : <p className="ide-nav-note">No conversations here yet. <button className="ide-link" onClick={() => dock.open('new-managed', projectId ? { projectId } : {})}>New agent</button></p>;
  return (
    <ul className="ide-roster" role="list">
      {crew.members.map((m) => {
        const line = stateLine(m);
        const entries = m.session ? agentMenu(m.session) : sessionMenu(m);
        return (
          <li key={m.key} className="ide-agent" style={identStyle(m.slot)} onContextMenu={(e) => { e.preventDefault(); openMenuAt(e.currentTarget, entries, m.name); }}>
            <button className="ide-agent-main" onClick={() => dock.open('conversation', { sessionKey: m.sessionKey, title: m.name })} title={`${m.name} · ${m.role}${m.doing ? ` · ${m.doing}` : ''}\n${line}\nClick to open its conversation.`}>
              <span className={`ide-agent-tile p-${m.provider}`}>{PROVIDER_TILE(m)}</span>
              {collapsed ? null : (
                <span className="ide-agent-text">
                  <b>{m.name}</b>
                  <small>{m.role} · {line}</small>
                </span>
              )}
              <i className={`ide-agent-dot t-${CREW_DOT[m.tone]}`} aria-label={m.state} />
            </button>
            {collapsed ? null : (
              <button className="ide-agent-more sw-icon-btn" title={`${m.name}: open${m.session ? ' or remove' : ' or pin'}`} aria-label={`${m.name} actions`} onClick={(e) => openMenuAt(e.currentTarget, entries, m.name)}>
                <MoreHorizontal size={14} />
              </button>
            )}
          </li>
        );
      })}
      {crew.total > crew.members.length ? <li className="ide-nav-note">and {crew.total - crew.members.length} more in Agents</li> : null}
    </ul>
  );
}


/** An observed session's menu (one the owner runs in the Claude or Codex app or a CLI): open, pin. It is not the app's to remove. */
function sessionMenu(m: CrewMember): MenuEntry[] {
  return [
    { id: 'open', label: 'Open conversation', icon: <MessagesSquare size={13} />, onSelect: () => dock.open('conversation', { sessionKey: m.sessionKey, title: m.name }) },
    pinEntry(m.sessionKey, m.name),
  ];
}

/**
 * Removing agents once you are done with them (the owner, 2026-10-28). A teammate leaves its team (the Team panel's own removal); an agent outside a team
 * has its Agentic OS record archived, which takes it out of every list. Both ask first, and neither deletes the provider's
 * own history, files or worktrees. The service refuses while the agent is mid-turn or has queued sends, and says so.
 */
function pinEntry(sessionKey: string, label: string): MenuEntry {
  const pinned = isPinned(useWorkspaces.getState().prefs.pinned ?? [], 'conversation', sessionKey);
  return { id: 'pin', label: pinned ? 'Unpin conversation' : 'Pin conversation', icon: pinned ? <PinOff size={13} /> : <Pin size={13} />, onSelect: () => togglePin({ kind: 'conversation', ref: sessionKey, label }) };
}

export function teammateMenu(teamId: string, p: TeamParticipantView): MenuEntry[] {
  return [
    { id: 'open', label: 'Open conversation', icon: <MessagesSquare size={13} />, onSelect: () => dock.open('conversation', { sessionKey: `${p.provider}:${p.sessionId}`, title: `@${p.handle}` }) },
    { id: 'team', label: 'Open the Team panel', onSelect: () => dock.open('team', { teamId }) },
    pinEntry(`${p.provider}:${p.sessionId}`, `@${p.handle}`),
    'separator',
    { id: 'remove', label: 'Remove from team…', icon: <UserMinus size={13} />, danger: true, onSelect: () => void removeTeammate(teamId, p) },
  ];
}

export function agentMenu(s: RosterSession): MenuEntry[] {
  return [
    { id: 'open', label: 'Open conversation', icon: <MessagesSquare size={13} />, onSelect: () => dock.open('conversation', { sessionKey: `${s.provider}:${s.id}`, title: s.title }) },
    {
      id: 'second-session',
      label: 'Start a second conversation (new worktree)',
      icon: <GitBranch size={13} />,
      disabled: !s.projectId,
      title: !s.projectId
        ? 'Link the agent to a project with a Git repository first. The new conversation needs its own worktree.'
        : 'Start a separate conversation for this agent in a new Git worktree.',
      onSelect: () => openSecondSessionDialog(s),
    },
    pinEntry(`${s.provider}:${s.id}`, s.title),
    'separator',
    { id: 'remove', label: 'Archive agent…', icon: <Trash2 size={13} />, danger: true, onSelect: () => void archiveAgent(s) },
  ];
}

async function removeTeammate(teamId: string, p: TeamParticipantView): Promise<void> {
  const app = useApp.getState();
  const ok = await app.confirm(`Remove @${p.handle} from the team?`, 'It stops taking part in the team’s conversation, tasks and runs. Its conversation, files and worktree are kept.', true);
  if (!ok) return;
  try {
    adopt(await teamsApi.removeParticipant(teamId, p.id));
    app.toast(`@${p.handle} was removed from the team.`, 'ok');
  } catch (e) {
    app.toast(`@${p.handle} was not removed: ${(e as Error).message}`, 'warn');
  }
}

/**
 * "Add a tool" (2026-10-28): the Panel Library as a popover from the navigation's foot instead of a standing section.
 * Click a tool to open it, or drag it onto the workspace to place it; the popover steps aside while a drag is under way.
 */
const EDITOR_WIDTH = 320;
function ToolLibrary({ collapsed, editable, favorites, collapsedSections, onPrefs }: { collapsed: boolean; editable: boolean; favorites: string[]; collapsedSections: string[]; onPrefs: (p: { favorites?: string[]; collapsed?: string[] }) => void }) {
  const hasWs = useWorkspaces((s) => !!s.activeId);
  const [view, setView] = useState<'add' | 'edit' | null>(null);
  const open = !!view;
  const [dragging, setDragging] = useState(false);
  const nav = useWorkspaces((s) => s.prefs.nav), shown = useShownTools();
  const installChannel = useApp((s) => s.ws?.installChannel);
  const editor = useRef<HTMLButtonElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const show = () => setView('add'), edit = () => setView('edit');
    window.addEventListener(OPEN_TOOL_LIBRARY, show);
    if (editable) window.addEventListener(EDIT_NAV_TOOLS, edit);
    return () => {
      window.removeEventListener(OPEN_TOOL_LIBRARY, show);
      window.removeEventListener(EDIT_NAV_TOOLS, edit);
    };
  }, [editable]);
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!pop.current?.contains(t) && !button.current?.contains(t) && !editor.current?.contains(t)) setView(null);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setView(null);
    };
    document.addEventListener('pointerdown', away);
    document.addEventListener('keydown', key);
    requestAnimationFrame(() => pop.current?.querySelector<HTMLElement>(view === 'edit' ? '.nte-grip' : '.sw-lib-search input')?.focus());
    return () => {
      document.removeEventListener('pointerdown', away);
      document.removeEventListener('keydown', key);
    };
  }, [open, view]);
  const listed = view === 'edit' ? inShorterView(sidebarPlaces(nav, installChannel), shown).map((p) => (shown && p.id === 'knowledge' ? { ...p, label: 'Your notes' } : p)) : [];
  const r = open ? button.current?.getBoundingClientRect() : undefined;
  // the editor stands beside the sidebar, so the list being changed stays in view; over it only where there is no room
  const beside = view === 'edit' ? (button.current?.closest('.ide-nav')?.getBoundingClientRect().right ?? 0) + 8 : 0;
  const editLeft = r && beside + EDITOR_WIDTH + 8 <= window.innerWidth ? beside : r?.left;
  return (
    <>
      <button ref={button} className={`sw-rail-btn ide-add-tool${view === 'add' ? ' on' : ''}${collapsed ? ' icon' : ''}`} disabled={!hasWs} aria-expanded={view === 'add'} onClick={() => setView((v) => (v === 'add' ? null : 'add'))} title="Add a tool to this workspace" aria-label="Add a tool">
        <Plus size={15} aria-hidden />
        {collapsed ? null : <span>Add a tool</span>}
      </button>
      {editable ? (
        <button ref={editor} className="sw-rail-btn icon" aria-expanded={view === 'edit'} onClick={() => setView((v) => (v === 'edit' ? null : 'edit'))} title="Choose the tools in this sidebar" aria-label="Edit the sidebar">
          <SlidersHorizontal size={15} aria-hidden />
        </button>
      ) : null}
      {view === 'edit' && r
        ? createPortal(
            <div ref={pop} className="ide-tool-pop edit" role="dialog" aria-label="Edit the sidebar" style={{ left: editLeft, width: EDITOR_WIDTH, bottom: window.innerHeight - r.bottom, maxHeight: Math.min(900, r.bottom - 60) }}>
              <header className="ide-tool-pop-head">
                <b>Edit the sidebar</b>
                <span>Keep the tools you use most, in your order</span>
                <button className="sw-icon-btn" onClick={() => setView(null)} aria-label="Close"><X size={13} /></button>
              </header>
              <NavToolsEditor entries={listed} others={otherEntries(listed, installChannel)} />
            </div>,
            document.body,
          )
        : null}
      {view === 'add' && r
        ? createPortal(
            <div
              ref={pop}
              className={`ide-tool-pop${dragging ? ' dragging' : ''}`}
              role="dialog"
              aria-label="Add a tool"
              style={{ left: r.left, bottom: window.innerHeight - r.top + 6 }}
              onDragStart={() => setDragging(true)}
              onDragEnd={() => {
                setDragging(false);
                setView(null);
              }}
              onClick={(e) => {
                if ((e.target as HTMLElement).closest('.sw-lib-item')) setView(null);
              }}
            >
              <header className="ide-tool-pop-head">
                <b>Add a tool</b>
                <span>Click to open, drag to place, or pin to the sidebar</span>
                <button className="sw-icon-btn" onClick={() => setView(null)} aria-label="Close"><X size={13} /></button>
              </header>
              <Library collapsed={false} bare favorites={favorites} collapsedSections={collapsedSections} onPrefs={onPrefs} />
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
