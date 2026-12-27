import { useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { ArrowLeftToLine, ChevronDown, CircleAlert, FolderGit2, LayoutTemplate, Plus, RotateCcw, Smartphone, X } from 'lucide-react';
import { useApp } from '../store';
import { NeedsYouBell } from '../components/TopBarMenus';
import { docks, type DockController } from './dock';
import { BranchChip } from './TopBar';
import { useHealth } from './ideQueries';
import { serviceWords } from './serviceWords';
import { useLiveProjects } from './hooks';
import { useWorkspaces } from './store';
import { DockHost, toolMenuEntries } from './DockHost';
import { AppBoundary } from './AppBoundary';
import { workspaceIcon } from './LibraryRail';
import { openMenuAt, type MenuEntry } from './Menu';
import { TEMPLATES } from './templates';
import { invoke, menuItem, openInWindow, type CommandContext } from './commands';
import { monitorOf, workspaceWindows, type OpenWindow } from './ownWindows';

/**
 * What each workspace window shows (2026-11-03, docs/MULTI-MONITOR.md): a slim strip with the workspace's name (its menu
 * switches what the window shows), its project and branch, Add a tool, Needs you, the service's health and Show in the
 * main window, then its own dock. Ctrl+B there hides or shows the strip. The main page draws it into the window's page,
 * so the window has no script, store or connection of its own.
 */
export function WorkspaceWindowsHost() {
  const list = useSyncExternalStore(workspaceWindows.subscribe, workspaceWindows.list);
  // each window catches its own render errors (AppBoundary.tsx): one that throws shows the error there, not a blank main window
  return <>{list.map((w) => createPortal(<AppBoundary name="This workspace window" redraw><WorkspaceWindow entry={w} /></AppBoundary>, w.root, w.name))}</>;
}

function WorkspaceWindow({ entry }: { entry: OpenWindow }) {
  const { ctrl, name } = entry;
  const wsId = useWorkspaces((s) => s.wins[name]?.workspaceId);
  const ws = useWorkspaces((s) => s.workspaces.find((w) => w.id === wsId));
  const workspaces = useWorkspaces((s) => s.workspaces);
  const form = useWorkspaces((s) => s.wins[name]?.form ?? 'landscape');
  const save = useWorkspaces((s) => s.wins[name]?.save);
  const history = useWorkspaces((s) => s.wins[name]?.history);
  const Icon = workspaceIcon(ws?.icon);
  const shownIn = (id: string) => {
    const d = docks.byWorkspace(id);
    return !d ? undefined : d === ctrl ? 'here' : windowOf(id);
  };

  const menu = (el: HTMLElement) => {
    const here: CommandContext = { target: ctrl };
    const entries: MenuEntry[] = [
      { heading: 'Show in this window' },
      ...workspaces.map((w) => {
        const I = workspaceIcon(w.icon);
        const where = shownIn(w.id);
        return menuItem('workspace.switch', { workspace: w.id }, here, { id: w.id, label: w.name, icon: <I size={13} />, checked: where === 'here', ...(where && where !== 'here' ? { hint: where } : {}) });
      }),
      'separator',
      { id: 'new', label: 'New workspace here', icon: <Plus size={13} />, items: TEMPLATES.map((t) => menuItem('workspace.new', { template: t.id, project: ws?.projectId ?? null }, here, { id: `t-${t.id}`, label: t.name, hint: t.panels.length ? `${t.panels.length} tools` : 'empty' })) },
      {
        id: 'layout',
        label: 'Layout',
        icon: <LayoutTemplate size={13} />,
        items: [
          menuItem('layout.undo', {}, here, { id: 'undo', label: 'Undo layout change', hint: 'Ctrl+Alt+Z', disabled: !history?.canUndo }),
          menuItem('layout.redo', {}, here, { id: 'redo', label: 'Redo layout change', hint: 'Ctrl+Alt+Y', disabled: !history?.canRedo }),
          menuItem('layout.reopen-closed', {}, here, { id: 'reopen', label: 'Reopen closed panel', hint: 'Ctrl+Shift+T' }),
          menuItem('layout.recover', {}, here, { id: 'recover', label: 'Recover misplaced panels', hint: 'back into view' }),
          restackEntry(form, !!ws?.portraitLayout, here),
        ],
      },
      'separator',
      menuItem('window.to-main', { window: name }, here, { id: 'to-main', label: 'Show in the main window', icon: <ArrowLeftToLine size={13} />, ...hintOf(monitorOf('main')) }),
      menuItem('window.close', { window: name }, here, { id: 'close', label: 'Close this window', icon: <X size={13} />, hint: 'nothing in it stops' }),
    ];
    openMenuAt(el, entries, 'This window');
  };
  const addTool = (el: HTMLElement) =>
    openMenuAt(
      el,
      toolMenuEntries((type) => void invoke('tool.open', { type, focus: true }, { target: ctrl })),
      'Add a tool',
    );

  return (
    <div className="sw-shell ide-shell sw-wswin" data-window={name}>
      <header className="sw-wswin-top" aria-label="Workspace window">
        <button className="ide-ws-card sw-wswin-ws" onClick={(e) => menu(e.currentTarget)} title={`${ws?.name ?? 'Workspace'}: switch what this window shows, or bring it back to the main window`} aria-label={`Workspace ${ws?.name ?? 'none'}. Menu`}>
          <span className="ide-ws-tile">
            <Icon size={15} aria-hidden />
          </span>
          <b>{ws?.name ?? 'Workspace'}</b>
          <ChevronDown size={13} className="ide-ws-chev" aria-hidden />
        </button>
        {form === 'portrait' ? (
          <span className="sw-wswin-chip" title="This window is taller than wide, so it shows the workspace’s portrait arrangement. It goes back to the landscape one on its own">
            <Smartphone size={11} aria-hidden /> Portrait arrangement
          </span>
        ) : null}
        {save?.state === 'conflict' ? (
          <span className="sw-wswin-chip warn" role="status">
            Changed elsewhere
            <button className="btn sm ghost" onClick={() => void ctrl.resolveConflict(true)}>Keep this</button>
            <button className="btn sm ghost" onClick={() => void ctrl.resolveConflict(false)}>Load the other</button>
          </span>
        ) : save?.state === 'failed' ? (
          <span className="sw-wswin-chip warn" role="status" title={save.error}>Not saved yet</span>
        ) : null}
        {ws ? <WindowProject ctrl={ctrl} projectId={ws.projectId ?? undefined} /> : null}
        <span className="sw-wswin-fill" data-panel-notice aria-live="polite" aria-atomic="true" />
        <button className="btn sm ghost sw-wswin-btn" onClick={(e) => addTool(e.currentTarget)} title="Add a tool to this window" aria-label="Add a tool">
          <Plus size={13} aria-hidden /> Add a tool
        </button>
        <NeedsYouBell />
        <HealthDot />
        <button className="sw-icon-btn sw-wswin-btn" onClick={() => void workspaceWindows.toMain(name)} title="Show this workspace in the main window (this window closes. Nothing in it stops)" aria-label="Show in the main window">
          <ArrowLeftToLine size={14} />
        </button>
      </header>
      <main className="sw-dock" aria-label={ws ? `Workspace ${ws.name}` : 'Workspace'}>
        {ws ? (
          <DockHost ctrl={ctrl} />
        ) : (
          <div className="sw-loading">
            This workspace is no longer there.
            <button className="btn sm" onClick={() => void workspaceWindows.close(name)}>
              <RotateCcw size={12} /> Close this window
            </button>
          </div>
        )}
      </main>
    </div>
  );
}

const hintOf = (where: string | undefined) => (where ? { hint: where } : {});

/** The workspace's project in a workspace window, as the top bar shows it: its menu sets this window's workspace project. */
function WindowProject({ ctrl, projectId }: { ctrl: DockController; projectId?: string }) {
  const projects = useLiveProjects();
  const project = projectId ? projects.find((p) => p.id === projectId) : undefined;
  const menu = (el: HTMLElement) =>
    openMenuAt(
      el,
      [
        { heading: 'Workspace project' },
        menuItem('workspace.set-project', { project: null }, { target: ctrl }, { id: 'none', label: 'No project', checked: !projectId }),
        'separator',
        ...projects.map((p) => menuItem('workspace.set-project', { project: p.id }, { target: ctrl }, { id: p.id, label: p.name, ...(p.rootPath ? {} : { hint: 'no folder' }), checked: projectId === p.id })),
      ],
      'Workspace project',
    );
  return (
    <div className="ide-context sw-wswin-context">
      <button className={`ide-chip${project ? '' : ' quiet'}`} onClick={(e) => menu(e.currentTarget)} title={`${project?.name ?? 'No project'}\n${project?.rootPath ? `${project.rootPath}\n` : ''}This workspace’s project.`} aria-label={`Project: ${project?.name ?? 'none'}. Change`}>
        <FolderGit2 size={14} aria-hidden />
        <span className="ide-chip-text">{project?.name ?? 'No project'}</span>
        <ChevronDown size={12} aria-hidden />
      </button>
      {project?.rootPath ? <BranchChip projectId={project.id} /> : null}
    </div>
  );
}

/** The local service's health as one dot (the status bar says it in words in the main window). */
function HealthDot() {
  const { data: health, error } = useHealth();
  const { online, text: service } = serviceWords(health, error);
  const text = online ? service : `${service}${error ? `: ${error}` : ''}`;
  return (
    <span className={`ide-st-health sw-wswin-health${online ? ' ok' : ' bad'}`} role="status" title={text} aria-label={text}>
      {online ? <i className="ide-st-dot" aria-hidden /> : <CircleAlert size={13} aria-hidden />}
    </span>
  );
}

/** "Restack" in a Layout menu: this shape's arrangement made again from the other one's, turned (undo brings it back). */
export function restackEntry(form: 'landscape' | 'portrait', hasPortrait: boolean, on: CommandContext | (() => void)): MenuEntry {
  const entry = form === 'portrait' ? { id: 'restack', label: 'Restack from the landscape arrangement', hint: 'portrait now' } : { id: 'restack', label: 'Restack from the portrait arrangement', disabled: !hasPortrait, ...(hasPortrait ? {} : { hint: 'none yet' }) };
  // a closure is NavRail.tsx's, until its menus migrate to the registry (a later round)
  return typeof on === 'function' ? { ...entry, onSelect: on } : menuItem('layout.restack', {}, on, entry);
}

/** Says where a workspace is shown, for menus, with its monitor ("own window · Above"): undefined when it is in no window. */
export function windowOf(workspaceId: string): string | undefined {
  const d = docks.byWorkspace(workspaceId);
  if (!d) return undefined;
  const monitor = monitorOf(d.name);
  return `${d.isMain ? 'main window' : 'own window'}${monitor ? ` · ${monitor}` : ''}`;
}

/**
 * "Move this workspace to a new window" (2026-11-03): the main window's workspace goes to a window of its own, and the
 * main window shows the workspace it showed before (else the next one not in a window). Nothing in it stops or reloads
 * beyond being drawn again.
 */
export async function moveToNewWindow(workspaceId: string): Promise<void> {
  const app = useApp.getState();
  const st = useWorkspaces.getState();
  const ws = st.workspaces.find((w) => w.id === workspaceId);
  if (!ws) return;
  if (docks.byWorkspace(workspaceId) !== docks.main) return openInWindow(workspaceId);
  const free = st.workspaces.filter((w) => w.id !== workspaceId && !docks.byWorkspace(w.id));
  const next = free.find((w) => w.id === recentOther(workspaceId)) ?? free[0];
  if (!next) return app.toast('Every other workspace is already in a window of its own, so the main window would have nothing to show. Make a workspace first, or bring one back.', 'warn');
  await docks.main.flush();
  await docks.main.switchTo(next.id);
  const w = await workspaceWindows.openWorkspace(workspaceId);
  if (w) app.toast(`Moved “${ws.name}” to its own window${monitorOf(w.name) ? ` (${monitorOf(w.name)})` : ''}. The main window shows “${next.name}”.`, 'ok');
  else await docks.main.switchTo(workspaceId);
}

/** The workspace shown in the main window before this one, as the workspace list remembers it. */
let previous: string | undefined;
let shown: string | undefined;
useWorkspaces.subscribe((s) => {
  if (s.activeId && s.activeId !== shown) {
    previous = shown;
    shown = s.activeId;
  }
});
const recentOther = (id: string) => (previous !== id ? previous : undefined);

/** Opens a workspace in a new window (commands.ts, kept here for the callers that import it from this file). */
export { openInWindow };
