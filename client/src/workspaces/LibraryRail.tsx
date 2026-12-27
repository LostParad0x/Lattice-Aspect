import { useMemo, useState } from 'react';
import { Activity, AppWindow, Bot, ChevronDown, ChevronRight, Code2, Copy, Download, Hammer, LayoutPanelLeft, LayoutTemplate, Palette, PanelLeftClose, PanelLeftOpen, Pencil, Pin, PinOff, RotateCcw, Save, Search, Settings, SquareDashed, Star, Telescope, Trash2, User, Users, Waypoints, type LucideIcon } from 'lucide-react';
import { CATEGORY_ORDER, offeredPanelTypes } from '../panels/registry';
import type { PanelTypeDef } from '../panels/types';
import { docks } from './dock';
import { useWorkspaces } from './store';
import { wsApi } from './api';
import { loadProposals, proposals, proposerName, startingPoints, userTemplates, type StartingPoint } from './templates';
import { openMenu, type MenuEntry } from './Menu';
import { askSaveTemplate, invoke, menuItem, type CommandContext } from './commands';
import { windowOf } from './WorkspaceWindows';
import { LIBRARY_MIME } from './DockHost';
import { useProjects } from './hooks';
import { desktop } from './desktop';
import { teamsApi, teamsListQuery } from '../teams/teams-api';
import { listedTools, toolTitle, useShownTools } from './beginner';
import { useInNav } from './nav-tools';
import { LibraryMore } from './BeginnerSwitch';

export const WORKSPACE_ICONS: Record<string, LucideIcon> = { 'square-dashed': SquareDashed, hammer: Hammer, telescope: Telescope, waypoints: Waypoints, palette: Palette, user: User, users: Users, layout: LayoutPanelLeft, code: Code2, activity: Activity, bot: Bot };

export function workspaceIcon(name?: string): LucideIcon {
  return (name && WORKSPACE_ICONS[name]) || LayoutPanelLeft;
}

/** Workspaces (saved arrangements) and the Panel Library (the toolbox). Opening a tool never starts an agent. */
export function LibraryRail({ onOpenSettings }: { onOpenSettings: () => void }) {
  const prefs = useWorkspaces((s) => s.prefs);
  const collapsed = !prefs.library.open;
  const setLibrary = (patch: Partial<typeof prefs.library>) => {
    useWorkspaces.getState().setPrefs({ library: { ...prefs.library, ...patch } });
    void wsApi.prefs({ library: patch }).catch(() => undefined);
  };
  return (
    <aside className={`sw-rail${collapsed ? ' collapsed' : ''}`} aria-label="Workspaces and Panel Library" style={collapsed ? undefined : { width: prefs.library.width }}>
      <div className="sw-rail-scroll">
        <WorkspaceList collapsed={collapsed} />
        <Library collapsed={collapsed} favorites={prefs.library.favorites} collapsedSections={prefs.library.collapsed} onPrefs={setLibrary} />
      </div>
      <div className="sw-rail-foot">
        <button className="sw-rail-btn" onClick={onOpenSettings} title="Settings" aria-label="Settings">
          <Settings size={15} aria-hidden />
          {collapsed ? null : <span>Settings</span>}
        </button>
        <button className="sw-rail-btn icon" onClick={() => setLibrary({ open: collapsed })} title={collapsed ? 'Show the library (Ctrl+B)' : 'Collapse the library (Ctrl+B)'} aria-label={collapsed ? 'Show the library' : 'Collapse the library'}>
          {collapsed ? <PanelLeftOpen size={15} /> : <PanelLeftClose size={15} />}
        </button>
      </div>
    </aside>
  );
}

/**
 * The workspaces, standing in the navigation above the places (2026-11-03, revived from the earlier rail; the daily-use
 * audit found no list of them on screen): the current one marked, each with where it is shown when that is another
 * window, and Ctrl+1…9 for the first nine. A click switches; the right-click menu holds that workspace's actions.
 */
export function WorkspaceList({ collapsed }: { collapsed: boolean }) {
  const workspaces = useWorkspaces((s) => s.workspaces);
  const activeId = useWorkspaces((s) => s.activeId);
  const snapshots = useWorkspaces((s) => s.snapshots);
  // re-read when a workspace window opens or closes, so the hints stay true
  useWorkspaces((s) => s.wins);
  const projects = useProjects();

  const menuFor = (id: string): MenuEntry[] => {
    const ws = workspaces.find((w) => w.id === id);
    if (!ws) return [];
    const snaps = snapshots.filter((s) => s.workspaceId === id);
    const main: CommandContext = { target: docks.main };
    const here = (): CommandContext => ({ target: docks.current() });
    return [
      menuItem('workspace.switch', { workspace: id }, main, { id: 'open', label: 'Open' }),
      menuItem('workspace.rename', { workspace: id }, here, { id: 'rename', label: 'Rename…', icon: <Pencil size={13} /> }),
      menuItem('workspace.duplicate', { workspace: id }, here, { id: 'dup', label: 'Duplicate', icon: <Copy size={13} /> }),
      saveTemplateEntry(ws.id, ws.name),
      'separator',
      menuItem('workspace.snapshot', { suggested: `${ws.name} · ${new Date().toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}` }, here, { id: 'snap', label: 'Save a copy of this layout…', icon: <Save size={13} />, disabled: id !== activeId }),
      {
        id: 'restore',
        label: 'Restore a saved layout',
        icon: <RotateCcw size={13} />,
        disabled: !snaps.length,
        items: snaps.length ? snaps.slice(0, 20).map((s) => menuItem('workspace.restore-snapshot', { snapshot: s.id }, here, { id: `rs-${s.id}`, label: s.name })) : undefined,
      },
      menuItem('workspace.export', { workspaces: [id] }, here, { id: 'export', label: 'Export arrangement…', icon: <Download size={13} /> }),
      'separator',
      menuItem('workspace.remove', { workspace: id }, here, { id: 'remove', label: 'Remove workspace…', icon: <Trash2 size={13} />, danger: true }),
    ];
  };

  return (
    <nav className="ide-places ide-ws-list" aria-label="Workspaces">
      {workspaces.map((w, i) => {
        const Icon = workspaceIcon(w.icon);
        const project = w.projectId ? projects.find((p) => p.id === w.projectId)?.name : undefined;
        const on = w.id === activeId;
        const where = on ? undefined : windowOf(w.id);
        const key = i < 9 ? `Ctrl+${i + 1}` : undefined;
        return (
          <button
            key={w.id}
            className={`ide-place${on ? ' on' : ''}`}
            data-tilt="6"
            aria-current={on ? 'true' : undefined}
            onClick={() => void invoke('workspace.switch', { workspace: w.id }, { target: docks.main })}
            onContextMenu={(e) => {
              e.preventDefault();
              openMenu({ x: e.clientX, y: e.clientY, entries: menuFor(w.id), doc: e.currentTarget.ownerDocument, label: `${w.name} workspace` });
            }}
            title={[`${w.name}${project ? ` · ${project}` : ''}`, on ? 'Shown here' : where ? `Shown in its ${where}` : undefined, key ? `${key} switches to it` : undefined, 'Right-click for its actions'].filter(Boolean).join('\n')}
          >
            <Icon size={16} aria-hidden />
            {collapsed ? null : <span className="sw-ws-name">{w.name}</span>}
            {collapsed || !where ? null : <span className="sw-ws-proj">{where}</span>}
          </button>
        );
      })}
    </nav>
  );
}

/** "Save as template…" (commands.ts, kept here for the callers that import it from the rail). */
export { askSaveTemplate };
export function saveTemplateEntry(workspaceId: string, _name: string): MenuEntry {
  return menuItem('workspace.save-template', { workspace: workspaceId }, () => ({ target: docks.current() }), { id: 'save-template', label: 'Save as template…', icon: <LayoutTemplate size={13} /> });
}

/**
 * The New workspace entries: the owner’s saved starting points, Coordinate, Build and Empty, then the rest under "More", then
 * any an agent proposed (Herdr H6), under Proposed with who proposed each; choosing one shows why and its tools first.
 */
export function newWorkspaceEntries(projectId: string | null, hasTeam: boolean): MenuEntry[] {
  const { main, more } = startingPoints(userTemplates(), hasTeam);
  // read again for the next opening: this one shows the proposals as last read
  void loadProposals();
  const here = () => ({ target: docks.current() });
  const proposed: MenuEntry[] = proposals().map((p) => ({
    id: `p-${p.id}`,
    label: p.template.name,
    icon: <Icon size={13} name={p.template.icon} />,
    hint: `by ${proposerName(p.proposedBy)}`,
    items: [menuItem('proposal.create', { proposal: p.id, project: projectId }, here, { id: 'create', label: 'Review and create…', hint: `${p.template.panels.length} tools` }), menuItem('proposal.dismiss', { proposal: p.id }, here, { id: 'dismiss', label: 'Dismiss…', danger: true })],
  }));
  const entry = (t: StartingPoint): MenuEntry => {
    const Icon = workspaceIcon(t.icon);
    return menuItem('workspace.new', { template: t.id, project: projectId }, () => ({ target: docks.current() }), { id: `t-${t.id}`, label: t.name, icon: <Icon size={13} />, hint: t.user ? 'yours' : t.count ? `${t.count} tools` : 'empty' });
  };
  return [...main.map(entry), ...(more.length ? (['separator', { id: 'more', label: 'More starting points', items: more.map(entry) }] as MenuEntry[]) : []), ...(proposed.length ? (['separator', { heading: 'Proposed' }, ...proposed] as MenuEntry[]) : [])];
}

function Icon({ name, size }: { name?: string; size: number }) {
  const I = workspaceIcon(name);
  return <I size={size} />;
}

export function Library({ collapsed, favorites, collapsedSections, onPrefs, bare }: { collapsed: boolean; favorites: string[]; collapsedSections: string[]; onPrefs: (p: { favorites?: string[]; collapsed?: string[] }) => void; bare?: boolean }) {
  const [q, setQ] = useState('');
  const openTypes = useWorkspaces((s) => s.openTypes);
  const hasWs = useWorkspaces((s) => !!s.activeId);
  const needle = q.trim().toLowerCase();
  // the beginner's view (upgrade plan 5.4) lists a shorter set until a search, which finds every tool
  const shown = useShownTools();
  // the tools of a module that is switched off are not listed (upgrade plan 1.10)
  const { listed: matches, hidden } = useMemo(() => listedTools(offeredPanelTypes(), shown, needle), [needle, shown]);
  const favs = matches.filter((t) => favorites.includes(t.type));

  const inNav = useInNav();
  const here = (): CommandContext => ({ target: docks.current() });
  const itemMenu = (def: PanelTypeDef, x: number, y: number, doc: Document) => {
    const fav = favorites.includes(def.type), kept = inNav(def.type);
    openMenu({
      x,
      y,
      doc,
      label: `${def.title} actions`,
      entries: [
        menuItem('tool.open', { type: def.type }, here, { id: 'open', label: openTypes[def.type] ? `Go to ${def.title}` : `Open ${def.title}`, disabled: !hasWs }),
        menuItem('tool.open', { type: def.type, another: true }, here, { id: 'another', label: 'Open another', disabled: !hasWs }),
        menuItem('tool.open', { type: def.type, another: true, floating: true }, here, { id: 'float', label: 'Open floating', disabled: !hasWs }),
        menuItem('tool.open', { type: def.type, window: true }, here, { id: 'window', label: 'Open in a new window', icon: <AppWindow size={13} />, disabled: !hasWs || !desktop.canPopout }),
        'separator',
        menuItem('library.favorite', { type: def.type, on: !fav }, here, { id: 'fav', label: fav ? 'Remove from favorites' : 'Add to favorites', icon: <Star size={13} /> }),
        menuItem('nav.tool', { type: def.type, on: !kept }, here, { id: 'nav', label: kept ? 'Take out of the sidebar' : 'Keep in the sidebar', icon: kept ? <PinOff size={13} /> : <Pin size={13} /> }),
      ],
    });
  };

  const item = (def: PanelTypeDef) => {
    const Icon = def.icon;
    const n = openTypes[def.type] ?? 0, kept = inNav(def.type), name = toolTitle(def.type, def.title, !!shown);
    return (
      <li key={def.type} className="sw-lib-row">
        <button
          className={`sw-lib-item${n ? ' open' : ''}`}
          draggable={hasWs}
          disabled={!hasWs}
          onDragStart={(e) => {
            e.dataTransfer.setData(LIBRARY_MIME, def.type);
            e.dataTransfer.effectAllowed = 'copy';
          }}
          onClick={(e) => void invoke('tool.open', { type: def.type, ...(e.ctrlKey ? { another: true } : {}) }, here())}
          onContextMenu={(e) => {
            e.preventDefault();
            itemMenu(def, e.clientX, e.clientY, e.currentTarget.ownerDocument);
          }}
          title={`${def.description}${n ? `\n${n} open in this workspace. Click to go to it, or Ctrl+click to open another.` : '\nClick to open, or drag to place it.'}`}
        >
          <Icon size={15} aria-hidden />
          {collapsed ? null : (
            <>
              <span className="sw-lib-name">{name}</span>
              {n ? <span className="sw-lib-count" aria-label={`${n} open`}>{n}</span> : null}
            </>
          )}
        </button>
        {/* one click keeps a tool in the sidebar (2026-12-21): the tools used every day are not looked up here each time */}
        {collapsed ? null : (
          <button className={`sw-icon-btn sw-lib-keep${kept ? ' on' : ''}`} aria-pressed={kept} title={kept ? 'In the sidebar. Click to take it out.' : 'Keep in the sidebar'} aria-label={`Keep ${name} in the sidebar`} onClick={() => void invoke('nav.tool', { type: def.type, on: !kept }, here())}>
            <Pin size={13} />
          </button>
        )}
      </li>
    );
  };

  return (
    <section className="sw-sec" aria-label="Panel Library">
      {bare ? null : <header className="sw-sec-head">{collapsed ? null : <h2>Panel Library</h2>}</header>}
      {collapsed ? null : (
        <label className="sw-lib-search">
          <Search size={13} aria-hidden />
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Find a tool" aria-label="Find a tool in the library" />
        </label>
      )}
      {favs.length && !collapsed ? (
        <div className="sw-lib-group">
          <div className="sw-lib-cat">
            <Star size={11} aria-hidden /> Favorites
          </div>
          <ul role="list">{favs.map(item)}</ul>
        </div>
      ) : null}
      {CATEGORY_ORDER.map((cat) => {
        const list = matches.filter((t) => t.category === cat);
        if (!list.length) return null;
        const shut = collapsedSections.includes(cat) && !needle;
        return (
          <div className="sw-lib-group" key={cat}>
            {collapsed ? (
              <div className="sw-lib-sep" />
            ) : (
              <button className="sw-lib-cat" aria-expanded={!shut} onClick={() => onPrefs({ collapsed: shut ? collapsedSections.filter((c) => c !== cat) : [...collapsedSections, cat] })}>
                {shut ? <ChevronRight size={11} aria-hidden /> : <ChevronDown size={11} aria-hidden />} {cat}
              </button>
            )}
            {shut ? null : <ul role="list">{list.map(item)}</ul>}
          </div>
        );
      })}
      {!matches.length ? <p className="sw-lib-none">No tool matches “{q}”.</p> : null}
      {collapsed ? null : <LibraryMore hidden={hidden} />}
    </section>
  );
}

/** Whether any team exists (the Team starting point is offered only then): the shared list if read, else one read. */
export async function hasTeams(): Promise<boolean> {
  const known = teamsListQuery.get().data;
  if (known) return known.teams.length > 0;
  return teamsApi.list().then((r) => r.teams.length > 0, () => false);
}
