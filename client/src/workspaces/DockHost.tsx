import { Component, createContext, Suspense, useCallback, useContext, useEffect, useMemo, useRef, useState, type ErrorInfo, type ReactNode } from 'react';
import { DockviewReact, type DockviewDidDropEvent, type DockviewTheme, type IDockviewHeaderActionsProps, type IDockviewPanelHeaderProps, type IDockviewPanelProps, type IWatermarkPanelProps } from 'dockview-react';
import { AppWindow, ArrowLeftToLine, ChevronDown, Link2, Maximize2, Minimize2, Monitor, MoreHorizontal, Pin, PictureInPicture2, Plus, RotateCcw, X } from 'lucide-react';
import { LINK_GROUPS, type PanelContext, type PanelContextMode } from '@shared/workspaces';
import { CATEGORY_ORDER, knownPanelType, offeredPanelTypes, PANEL_TYPES, panelModuleOff, panelType, UNAVAILABLE } from '../panels/registry';
import { moduleOffNote } from '../modules';
import { clean, type PanelParams, type PanelTypeDef, type ResolvedContext } from '../panels/types';
import { ErrorDetails } from './AppBoundary';
import { docks, POPOUT_URL, type DockController, type DockDirection } from './dock';
import { useWorkspaces } from './store';
import { wsApi } from './api';
import { lookingAt } from './crew';
import { DockWindow, useHostWorkspace, useHostWorkspaceId } from './host';
import { openMenu, openMenuAt, type MenuEntry } from './Menu';
import { overlays } from './overlays';
import { desktop, watchDocumentVisibility } from './desktop';
import { attachWindowKeys } from './keys';
import { monitorOf } from './ownWindows';
import { windowScales } from './windows';
import { attachResponseLayer } from './response-layer';
import { attachTooltips } from '../ui/tooltip';
import { useLiveProjects } from './hooks';
import { useUnsaved } from './unsaved';
import { listedTools, setBeginner, shownToolsNow, toolTitle } from './beginner';
import { QueryVisibility } from '../queries/shared';
import { useApp } from '../store';
import { themeHosts } from '../themes/runtime';
import { useThemeOf } from '../themes/useTheme';

export const LIBRARY_MIME = 'application/x-aos-panel';
/** Opens the navigation's "Add a tool" popover (NavRail.tsx). */
export const OPEN_TOOL_LIBRARY = 'aos:open-tool-library';
/** The live projects, read outside React (menus are built on click). */
const liveProjectsNow = () => (useApp.getState().ws?.projects ?? []).filter((p) => !p.archived);

/**
 * Dockview's theme, one object per kind so the prop changes only when the window's theme turns dark or light (Theme
 * Studio, 2026-11-20). dockview-core 8.4.1 reads no colour from it: `colorScheme` is a label it never consumes, and a new
 * theme prop goes through `updateOptions` → `updateTheme`, which sets the same class and gap again, with no remount and
 * the layout kept. The colours themselves are the stylesheets' (`.dockview-theme-aos`, from the --th-* properties), and
 * the root's color-scheme is the theme host's.
 */
const THEME_BASE = { name: 'agentic-os', className: 'dockview-theme-aos', gap: 10, dndOverlayMounting: 'absolute', dndPanelOverlay: 'group', dndTabIndicator: 'line' } as const;
const THEMES: Record<'dark' | 'light', DockviewTheme> = { dark: { ...THEME_BASE, colorScheme: 'dark' }, light: { ...THEME_BASE, colorScheme: 'light' } };

const COMPONENTS: Record<string, React.FunctionComponent<IDockviewPanelProps>> = Object.fromEntries([...PANEL_TYPES.map((t) => t.type), UNAVAILABLE.type].map((t) => [t, PanelFrame]));

const dirFor = (pos: string): DockDirection => (pos === 'left' ? 'left' : pos === 'right' ? 'right' : pos === 'top' ? 'above' : pos === 'bottom' ? 'below' : 'within');

/** The dock of the window a Dockview component is drawn in (2026-11-03: one per window). */
const DockCtx = createContext<DockController>(docks.main);
const useDock = () => useContext(DockCtx);

/**
 * A window's dock: the main window's (no `ctrl`), or a workspace window's. A workspace window's Dockview is laid out on
 * its own window's resize: Dockview's own resize watching runs on the main page's frames, which stop while the main
 * window is minimized.
 */
export function DockHost({ ctrl = docks.main }: { ctrl?: DockController }) {
  const own = useRef<HTMLDivElement>(null);
  const onDrop = (e: DockviewDidDropEvent) => {
    const dt = (e.nativeEvent as DragEvent).dataTransfer;
    const type = dt?.getData(LIBRARY_MIME);
    if (!type || !knownPanelType(type)) return;
    const direction = dirFor(e.position);
    const id = e.group ? ctrl.open(type, {}, { another: true, position: { referenceGroup: e.group, direction } }) : ctrl.open(type, {}, { another: true, position: undefined });
    if (id) ctrl.focus(id);
  };
  const separate = !ctrl.isMain;
  useEffect(() => () => { if (separate) ctrl.detach(); }, [ctrl, separate]);
  // the theme of the window this dock is drawn in (the main window's, or a workspace window's own)
  const windowRoot = useMemo(() => ({ get current(): Element | null { return (ctrl.win ?? window).document?.documentElement ?? null; } }), [ctrl]);
  const kind = useThemeOf(windowRoot)?.compiled.kind ?? 'dark';
  const view = (
    <DockviewReact
      className="sw-dockview"
      theme={THEMES[kind]}
      components={COMPONENTS}
      defaultTabComponent={PanelTab}
      rightHeaderActionsComponent={HeaderActions}
      leftHeaderActionsComponent={AddToGroup}
      watermarkComponent={Watermark}
      floatingGroupBounds="boundedWithinViewport"
      popoutUrl={POPOUT_URL}
      defaultRenderer="always"
      {...(separate ? { disableAutoResizing: true } : {})}
      onDidDrop={onDrop}
      onReady={(e) => {
        // a library tool dragged over the dock shows where it would land; nothing exists until it is dropped
        e.api.onUnhandledDragOver((ev) => {
          const dt = (ev.nativeEvent as DragEvent).dataTransfer;
          if (dt && Array.from(dt.types).includes(LIBRARY_MIME)) ev.accept();
        });
        e.api.onDidAddPopoutGroup((g) => {
          const w = (g as unknown as { window?: Window }).window;
          if (w?.document) {
            overlays.watch(w.document);
            attachWindowKeys(w);
            // using a panel window makes its dock the one commands go to
            w.addEventListener('pagehide', docks.track(w, ctrl), { once: true });
            // the popout's buttons and panels answer the pointer as the main window's do (decoration only)
            w.addEventListener('pagehide', attachResponseLayer(w.document), { once: true });
            // and its own styled tooltips (UI package 2, ui/tooltip.ts)
            w.addEventListener('pagehide', attachTooltips(w.document), { once: true });
            // a panel window shows the theme of the workspace that owns it, whatever the main window shows by then
            const popDoc = w.document;
            themeHosts.attach(popDoc, 'popout', () => ctrl.wsId());
            w.addEventListener('pagehide', () => themeHosts.detach(popDoc), { once: true });
            // its own monitor's scale, its own form and (reopened from a layout) its saved place
            windowScales.attach(w, () => e.api.groups.filter((x) => { const loc = x.api.location as { type: string; getWindow?: () => Window }; try { return loc.type === 'popout' && loc.getWindow?.() === w; } catch { return false; } }).flatMap((x) => x.panels.map((p) => p.id)));
          }
        });
        const win = ctrl.win ?? window;
        if (separate) {
          const fit = () => {
            const el = own.current;
            if (el && el.clientWidth && el.clientHeight) e.api.layout(el.clientWidth, el.clientHeight);
          };
          // the window's own observer (it runs on that window's frames): the dock's area also changes when the copied
          // styles finish loading, which a window reopened at its saved size gets with no resize of its own
          const Observer = (win as Window & typeof globalThis).ResizeObserver;
          const ro = Observer && own.current ? new Observer(fit) : undefined;
          if (ro && own.current) ro.observe(own.current);
          win.addEventListener('resize', fit);
          win.addEventListener('pagehide', () => { win.removeEventListener('resize', fit); ro?.disconnect(); }, { once: true });
          fit();
        }
        ctrl.attach(e.api, win);
        if (!separate) {
          const fit = () => {
            const el = own.current;
            if (!el) return;
            el.style.setProperty('--sw-dock-min-width', e.api.minimumWidth + 'px');
            el.style.setProperty('--sw-dock-min-height', e.api.minimumHeight + 'px');
          };
          e.api.onDidLayoutChange(fit);
          fit();
        }
      }}
    />
  );
  return (
    <DockWindow.Provider value={ctrl.name}>
      <DockCtx.Provider value={ctrl}>
        <div className={separate ? 'sw-dock-own' : 'sw-dock-viewport'} ref={own}>{view}</div>
      </DockCtx.Provider>
    </DockWindow.Provider>
  );
}

// ---------------------------------------------------------------- the panel frame

/** How often a conversation in view says so; the service counts it looked at for 10 s after (server/notifications/seen.ts). */
const LOOK_EVERY_MS = 4000;

/**
 * Whether the window a document is in has the keyboard focus (2026-11-06). In the desktop app the shell says so for each
 * window by name (desktop/main.ts `windowState().focus`: shown, not minimized, focused); an older shell, a browser tab or a
 * door device fall back to the document's own `hasFocus()`, kept current by the window's focus and blur.
 */
function watchWindowFocus(getDocument: () => Document | undefined, update: (focused: boolean) => void): () => void {
  let shell: Record<string, boolean> | undefined;
  let stopped = false;
  const check = () => {
    const doc = getDocument();
    if (!doc || stopped) return;
    const name = doc === document ? 'main' : doc.defaultView?.name;
    const said = name && shell ? shell[name] : undefined;
    update(said ?? doc.hasFocus());
  };
  const win = getDocument()?.defaultView ?? window;
  win.addEventListener('focus', check);
  win.addEventListener('blur', check);
  const off = desktop.bridge?.window.onState((s) => {
    shell = (s as { focus?: Record<string, boolean> }).focus;
    check();
  });
  check();
  const frame = window.requestAnimationFrame(check);
  return () => {
    stopped = true;
    window.cancelAnimationFrame(frame);
    win.removeEventListener('focus', check);
    win.removeEventListener('blur', check);
    off?.();
  };
}

function resolveContext(ctx: PanelContext, wsProject: string | null | undefined): ResolvedContext {
  const workspaceProjectId = wsProject ?? undefined;
  if (ctx.mode === 'follow') return { mode: 'follow', projectId: workspaceProjectId, workspaceProjectId };
  if (ctx.mode === 'linked') return { mode: 'linked', projectId: ctx.projectId ?? workspaceProjectId, group: ctx.group ?? 'a', workspaceProjectId };
  return { mode: 'pinned', projectId: ctx.projectId ?? undefined, workspaceProjectId };
}

function PanelFrame(props: IDockviewPanelProps) {
  const id = props.api.id;
  const ctrl = useDock();
  const rec = useHostWorkspace((w) => w?.panels[id]);
  const wsProject = useHostWorkspace((w) => w?.projectId);
  const [visible, setVisible] = useState(props.api.isVisible);
  const maximized = useWorkspaces(s => ctrl.isMain ? s.maximized : !!s.wins[ctrl.name]?.maximized);
  // React Flow sets visibility on each measured node. Keep Canvas mounted,
  // but out of painting and hit testing behind another tab or enlarged group.
  const hiddenCanvas = rec?.type === 'canvas' && (!visible ||
    (maximized && props.api.location.type === 'grid' && !props.api.isMaximized()));
  const [active, setActive] = useState(props.api.isActive);
  const [popout, setPopout] = useState(props.api.location.type === 'popout');
  const [reloadKey, setReloadKey] = useState(0);
  const ownerElement = useRef<HTMLDivElement>(null);
  const [windowVisible, setWindowVisible] = useState(true);
  useEffect(() => {
    return watchDocumentVisibility(() => ownerElement.current?.ownerDocument, setWindowVisible);
  }, [popout]);
  // done until seen (2026-11-06): a Conversation panel drawn in a shown, focused window says so about every 4 s
  const [windowFocused, setWindowFocused] = useState(false);
  useEffect(() => watchWindowFocus(() => ownerElement.current?.ownerDocument, setWindowFocused), [popout]);
  const looked = lookingAt({ type: rec?.type, params: rec?.params, visible, windowVisible, focused: windowFocused });
  useEffect(() => {
    if (!looked) return;
    const say = () => void wsApi.look(looked).catch(() => undefined);
    say();
    const timer = window.setInterval(say, LOOK_EVERY_MS);
    return () => window.clearInterval(timer);
  }, [looked]);
  useEffect(() => {
    const subs = [props.api.onDidVisibilityChange((e) => setVisible(e.isVisible)), props.api.onDidActiveChange((e) => setActive(e.isActive)), props.api.onDidLocationChange((e) => setPopout(e.location.type === 'popout'))];
    return () => subs.forEach((s) => s.dispose());
  }, [props.api]);
  // a panel of a module that is switched off (upgrade plan 1.10) keeps its place and record and says so; its tool is not
  // rendered, so nothing asks routes that no longer answer
  const off = rec && knownPanelType(rec.type) ? panelModuleOff(rec.type, rec.params) : undefined;
  const def: PanelTypeDef<PanelParams> = rec && knownPanelType(rec.type) && !off ? panelType(rec.type)! : UNAVAILABLE;
  const params = useMemo(() => (rec ? (def === UNAVAILABLE ? clean({ originalType: rec.type, ...(off ? { module: off } : {}), reason: off ? moduleOffNote(off) : knownPanelType(rec.type) ? undefined : 'This version of Lattice Aspect does not have this kind of panel.' }) : def.parse(rec.params)) : {}), [rec, def, off]);
  const context = useMemo(() => resolveContext(rec?.context ?? { mode: 'pinned' }, wsProject), [rec?.context, wsProject]);
  const setParams = useCallback((patch: Partial<PanelParams>) => ctrl.setParams(id, patch as PanelParams), [ctrl, id]);
  const setTitle = useCallback((t: string) => ctrl.setTitle(id, t), [ctrl, id]);
  if (!rec) return <div className="sw-panel-empty">This panel’s record was not found. Reopen it from the library.</div>;
  const missing = def.requires?.includes('desktop') && !desktop.available ? 'This tool needs the Lattice Aspect desktop app. It doesn’t work in a browser tab.' : undefined;
  const Comp = def.component;
  return (
    <div className="sw-panel" data-type={rec.type} ref={ownerElement} style={hiddenCanvas ? { display: 'none' } : undefined}>
      {/* a pinned or linked panel says so on a line of its own; one following its workspace (the default) says it in its
          tab's tooltip and its ⋯ menu only (2026-11-09: the line repeated on every panel of a workspace) */}
      {def.contexts.length > 1 && context.mode !== 'follow' ? <ContextBar panelId={id} def={def} ctx={rec.context} resolved={context} /> : null}
      <div className="sw-panel-body">
        {missing ? (
          <div className="sw-panel-unavailable" role="note">
            <AppWindow size={20} aria-hidden />
            <p>{missing}</p>
          </div>
        ) : (
          <PanelBoundary key={reloadKey} onReload={() => setReloadKey((k) => k + 1)} name={def.title}>
            <Suspense fallback={<div className="sw-panel-loading pulse">Loading {def.title}…</div>}>
              <QueryVisibility.Provider value={visible && windowVisible}><Comp panelId={id} params={params} setParams={setParams} context={context} visible={visible && windowVisible} active={active} setTitle={setTitle} popout={popout} /></QueryVisibility.Provider>
            </Suspense>
          </PanelBoundary>
        )}
      </div>
    </div>
  );
}

class PanelBoundary extends Component<{ children: ReactNode; onReload: () => void; name: string }, { error?: Error }> {
  override state: { error?: Error } = {};
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  override componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[panel]', this.props.name, error, info.componentStack);
  }
  override render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="sw-panel-unavailable" role="alert">
        <p>{this.props.name} stopped working. Reload it to carry on.</p>
        <button className="btn sm" onClick={this.props.onReload}>
          <RotateCcw size={12} /> Reload panel
        </button>
        <ErrorDetails text={this.state.error.message || String(this.state.error)} />
      </div>
    );
  }
}

/** The one name of each way a panel chooses what it shows (2026-11-03): the context chip, the tab's tooltip and the menus. */
export const MODE_LABEL: Record<PanelContextMode, string> = { follow: 'Following workspace', pinned: 'Pinned', linked: 'Linked' };

/** What a following panel shows: the workspace's project, or (an agent panel) its teammate or conversation. */
function followsWhat(agent: boolean, teamBound: boolean): string {
  return agent ? (teamBound ? 'the team’s selected teammate' : 'the workspace’s conversation') : 'the workspace’s project';
}

/** The panel's context, labelled: whose project it shows and how it chose it. */
function ContextBar({ panelId, def, ctx, resolved }: { panelId: string; def: PanelTypeDef<PanelParams>; ctx: PanelContext; resolved: ResolvedContext }) {
  const projects = useLiveProjects();
  const name = (id?: string) => (id ? (projects.find((p) => p.id === id)?.name ?? 'Unknown project') : 'No project');
  // Agent panels follow a teammate, not a project: following shows the team's selected (or active) teammate.
  const agent = def.type.startsWith('managed-');
  const ctrl = useDock();
  const teamBound = useHostWorkspace((w) => !!w?.teamId);
  // the Agents panel's "No project" filter (2026-11-03): pinned to no project means sessions in none, not every project
  const noProject = useHostWorkspace((w) => w?.panels[panelId]?.params?.noProject === true);
  const pinnedSession = useHostWorkspace((w) => !!w?.panels[panelId]?.params?.sessionId);
  const label = agent ? (resolved.mode === 'follow' ? `${MODE_LABEL.follow} · ${teamBound ? 'selected teammate' : 'its conversation'}` : pinnedSession ? `${MODE_LABEL.pinned} · one conversation` : 'Choose a conversation') : resolved.mode === 'linked' ? `Linked ${(resolved.group ?? 'a').toUpperCase()} · ${name(resolved.projectId)}` : resolved.mode === 'follow' ? `${MODE_LABEL.follow} · ${resolved.projectId ? name(resolved.projectId) : 'all projects'}` : `${MODE_LABEL.pinned} · ${resolved.projectId ? name(resolved.projectId) : noProject ? 'No project' : 'all projects'}`;
  const menu = (el: HTMLElement) => {
    const r = el.getBoundingClientRect();
    openMenu({ x: r.left, y: r.bottom + 2, entries: contextEntries(ctrl, panelId, def, ctx, projects, teamBound), doc: el.ownerDocument, label: 'Panel context' });
  };
  return (
    <div className={`sw-context m-${resolved.mode}`}>
      <button className="sw-context-btn" onClick={(e) => menu(e.currentTarget)} title="What this panel shows and how it follows the workspace" aria-label={`Context: ${label}. Change`}>
        {resolved.mode === 'linked' ? <Link2 size={11} aria-hidden /> : resolved.mode === 'pinned' ? <Pin size={11} aria-hidden /> : <i className="sw-follow-dot" aria-hidden />}
        <span>{label}</span>
        <ChevronDown size={11} aria-hidden />
      </button>
    </div>
  );
}

/** What a panel can show and how it follows the workspace: the context line's menu, and "Shows" in the panel menu. */
function contextEntries(dock: DockController, panelId: string, def: PanelTypeDef<PanelParams>, ctx: PanelContext, projects: Array<{ id: string; name: string }>, teamBound: boolean): MenuEntry[] {
  const entries: MenuEntry[] = [];
  const agent = def.type.startsWith('managed-');
  const follow: MenuEntry = { id: 'follow', label: MODE_LABEL.follow, hint: followsWhat(agent, teamBound), checked: ctx.mode === 'follow', onSelect: () => dock.setContext(panelId, { mode: 'follow' }) };
  if (agent) {
    entries.push(follow);
    entries.push({ id: 'pin', label: 'Pin to the conversation shown now', icon: <Pin size={13} />, checked: ctx.mode === 'pinned', onSelect: () => dock.setContext(panelId, { mode: 'pinned' }) });
    return entries;
  }
  if (def.contexts.includes('follow')) entries.push(follow);
  if (def.contexts.includes('pinned'))
    entries.push({
      id: 'pin',
      label: 'Pin to a project',
      icon: <Pin size={13} />,
      items: [
        { id: 'pin-none', label: 'All projects', checked: ctx.mode === 'pinned' && !ctx.projectId, onSelect: () => dock.setContext(panelId, { mode: 'pinned', projectId: null }) },
        'separator',
        ...projects.map((p) => ({ id: `pin-${p.id}`, label: p.name, checked: ctx.mode === 'pinned' && ctx.projectId === p.id, onSelect: () => dock.setContext(panelId, { mode: 'pinned', projectId: p.id }) })),
      ],
    });
  if (def.contexts.includes('linked'))
    entries.push({
      id: 'link',
      label: 'Link selection',
      icon: <Link2 size={13} />,
      items: LINK_GROUPS.map((g) => ({ id: `link-${g}`, label: `Group ${g.toUpperCase()}`, hint: 'shares one selection: an event, an agent', checked: ctx.mode === 'linked' && (ctx.group ?? 'a') === g, onSelect: () => dock.setContext(panelId, { mode: 'linked', group: g, projectId: ctx.projectId ?? null }) })),
    });
  return entries;
}

// ---------------------------------------------------------------- tabs, header actions, menus

/** A panel's menu (its tab's right-click and `⋯`), acting through the dock of the window it is in. */
export function panelMenuEntries(panelId: string, dock: DockController = docks.byPanel(panelId) ?? docks.main): MenuEntry[] {
  const st = useWorkspaces.getState();
  const ws = dock.ws();
  const rec = ws?.panels[panelId];
  const def = rec ? panelType(rec.type) : undefined;
  const loc = dock.locationOf(panelId);
  const others = st.workspaces.filter((w) => w.id !== ws?.id);
  // with other tabs beside it the panel splits out into a new group; alone, it moves past its neighbour that way
  const verb = dock.canSplit(panelId) ? 'Split' : 'Move';
  const shows = def && rec && def.contexts.length > 1 ? contextEntries(dock, panelId, def, rec.context, liveProjectsNow(), !!ws?.teamId) : [];
  const maximized = dock.uiNow().maximized;
  return [
    ...(shows.length ? ([{ id: 'shows', label: 'What it shows', items: shows }, 'separator'] as MenuEntry[]) : []),
    { id: 'split-right', label: `${verb} right`, hint: 'Ctrl+Alt+→', onSelect: () => dock.split(panelId, 'right') },
    { id: 'split-down', label: `${verb} down`, hint: 'Ctrl+Alt+↓', onSelect: () => dock.split(panelId, 'below') },
    { id: 'split-left', label: `${verb} left`, hint: 'Ctrl+Alt+←', onSelect: () => dock.split(panelId, 'left') },
    { id: 'split-up', label: `${verb} up`, hint: 'Ctrl+Alt+↑', onSelect: () => dock.split(panelId, 'above') },
    'separator',
    { id: 'focus', label: maximized ? 'Restore layout' : 'Focus (enlarge)', icon: maximized ? <Minimize2 size={13} /> : <Maximize2 size={13} />, hint: 'Ctrl+Shift+Enter', onSelect: () => dock.toggleFocus(panelId) },
    { id: 'float', label: loc === 'grid' ? 'Float in this window' : 'Dock into the layout', icon: loc === 'grid' ? <PictureInPicture2 size={13} /> : <ArrowLeftToLine size={13} />, onSelect: () => dock.toggleFloat(panelId) },
    ...windowEntries(dock, panelId, loc),
    'separator',
    // not offered for a tool whose module is off (a team's map stays): its open would only say the module is off
    ...(def && def.multiplicity === 'directory' && !panelModuleOff(def.type, {}) ? [{ id: 'another', label: `Open another ${def.title}`, onSelect: () => dock.open(def.type, {}, { another: true }) }] : []),
    ...(others.length ? [{ id: 'move', label: 'Move to workspace', items: others.map((w) => ({ id: `mv-${w.id}`, label: w.name, onSelect: () => void dock.moveToWorkspace(panelId, w.id) })) }] : []),
    // a tab or a door device keeps its own arrangement (2026-11-06); this makes it the PC's, asked first
    ...(st.profile && st.profile !== 'desktop' ? [{ id: 'use-on-pc', label: 'Use this arrangement on the PC…', icon: <Monitor size={13} />, onSelect: () => void dock.useOnPc() }] : []),
    'separator',
    { id: 'close', label: 'Close panel', icon: <X size={13} />, hint: 'Ctrl+Shift+W', onSelect: () => void dock.close(panelId) },
  ];
}

/**
 * The window actions for a tab (2026-10-27, multi-monitor): a new window for the tab or its whole group, into a window
 * already open, and back to the main window (the tab, or its whole window). Moving never starts, stops or sends anything.
 */
function windowEntries(dock: DockController, panelId: string, loc: ReturnType<DockController['locationOf']>): MenuEntry[] {
  const panel = dock.api?.getPanel(panelId);
  if (!panel) return [];
  const windows = dock.panelWindows();
  const own = windows.find((w) => w.panels.includes(panelId));
  const others = windows.filter((w) => w !== own);
  const into: MenuEntry[] = others.length ? [{ id: 'to-window', label: 'Move to window', icon: <AppWindow size={13} />, items: others.map((w) => ({ id: `tw-${w.groupId}`, label: w.label, ...(monitorOf(w.name) ? { hint: monitorOf(w.name) } : {}), onSelect: () => dock.moveToWindow(panelId, w.groupId) })) }] : [];
  if (loc === 'popout') {
    const several = (own?.panels.length ?? 1) > 1;
    return [
      { id: 'return', label: 'Move to the main window', icon: <ArrowLeftToLine size={13} />, onSelect: () => dock.returnToMain(panelId) },
      ...(several ? [{ id: 'return-window', label: 'Move this window’s tabs to the main window', onSelect: () => dock.returnWindow(panelId) }] : []),
      ...into,
    ];
  }
  const unavailable = desktop.canPopout ? {} : { hint: 'needs the updated app' };
  return [
    { id: 'popout', label: 'Move to a new window', icon: <AppWindow size={13} />, disabled: !desktop.canPopout, ...unavailable, onSelect: () => void dock.popout(panelId) },
    ...(panel.group.panels.length > 1 ? [{ id: 'popout-group', label: 'Move this group to a new window', disabled: !desktop.canPopout, ...unavailable, onSelect: () => void dock.popoutGroup(panelId) }] : []),
    ...into,
  ];
}

function PanelTab(props: IDockviewPanelHeaderProps) {
  const id = props.api.id;
  const dock = useDock();
  const rec = useHostWorkspace((w) => w?.panels[id]);
  const [title, setTitle] = useState(props.api.title ?? '');
  useEffect(() => {
    const sub = props.api.onDidTitleChange((e) => setTitle(e.title));
    return () => sub.dispose();
  }, [props.api]);
  const def = rec ? (panelType(rec.type) ?? UNAVAILABLE) : UNAVAILABLE;
  const Icon = def.icon;
  const unsaved = useUnsaved(id);
  const file = rec?.type === 'editor' && typeof rec.params.path === 'string' ? fileType(rec.params.path) : undefined;
  return (
    <div
      className="sw-tab"
      data-type={rec?.type}
      title={`${title}${rec && def.contexts.length > 1 ? ` · ${MODE_LABEL[rec.context.mode]}` : ''}\nDouble-click to enlarge or restore · Middle-click to close`}
      onMouseDown={(e) => {
        if (e.button === 1) {
          e.preventDefault();
          void dock.close(id);
        }
      }}
      onDoubleClick={() => dock.toggleFocus(id)}
      onContextMenu={(e) => {
        e.preventDefault();
        openMenu({ x: e.clientX, y: e.clientY, entries: panelMenuEntries(id, dock), doc: e.currentTarget.ownerDocument, label: `${title} panel` });
      }}
    >
      {file ? <span className={`ide-ftype f-${file.kind}`} aria-hidden>{file.label}</span> : <Icon size={14} className="sw-tab-icon" aria-hidden />}
      <span className="sw-tab-title">{title}</span>
      {rec?.context.mode === 'linked' ? <span className="sw-tab-link">{(rec.context.group ?? 'a').toUpperCase()}</span> : null}
      {unsaved ? <i className="sw-tab-dirty" aria-label="Unsaved changes" /> : null}
      {/* not a second control inside the tab (the tab is the control): the keyboard closes it with Ctrl+Shift+W or the
          tab's menu, the pointer with this mark or a middle click */}
      <span
        className="sw-tab-close"
        aria-hidden="true"
        title={`Close ${title} (Ctrl+Shift+W)`}
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation();
          void dock.close(id);
        }}
      >
        <X size={12} />
      </span>
    </div>
  );
}

/** An editor tab's file-type mark (2026-10-11): the extension, coloured by kind; tests get their own. */
function fileType(path: string): { kind: string; label: string } {
  const name = path.split('/').pop() ?? path;
  const ext = (/\.([A-Za-z0-9]+)$/.exec(name)?.[1] ?? '').toLowerCase();
  if (/\.(test|spec)\.[a-z]+$/i.test(name)) return { kind: 'test', label: 'T' };
  const label = ({ ts: 'TS', tsx: 'TSX', mts: 'TS', cts: 'TS', js: 'JS', jsx: 'JSX', mjs: 'JS', cjs: 'JS', json: '{ }', md: 'MD', css: 'CSS', scss: 'CSS', py: 'PY', html: 'HTML' } as Record<string, string>)[ext];
  return { kind: ext && label ? ext : 'other', label: label ?? (ext ? ext.slice(0, 3).toUpperCase() : '·') };
}

/** Every tool of the library as menu entries, by category (the "+" of a group, a workspace window's "Add a tool"). */
export function toolMenuEntries(pick: (type: string) => void): MenuEntry[] {
  const entries: MenuEntry[] = [];
  // the beginner's view (upgrade plan 5.4): the shorter set, and a last entry that shows every tool
  const { listed, hidden } = listedTools(offeredPanelTypes(), shownToolsNow());
  for (const cat of CATEGORY_ORDER) {
    entries.push({ heading: cat });
    for (const d of offeredPanelTypes().filter((x) => x.category === cat)) {
      if (!listed.includes(d)) continue;
      const Icon = d.icon;
      const needsApp = d.requires?.includes('desktop') && !desktop.available;
      entries.push({ id: d.type, label: toolTitle(d.type, d.title), icon: <Icon size={13} />, disabled: !!needsApp, ...(needsApp ? { hint: 'desktop app' } : {}), onSelect: () => pick(d.type) });
    }
  }
  if (hidden) entries.push('separator', { id: 'all-tools', label: 'Leave the beginner’s view', hint: `${hidden} more tools`, onSelect: () => setBeginner(false) });
  return entries;
}

/** "+" after a group's tabs: a library tool opens as a tab right here (a second one when one is open elsewhere). */
function AddToGroup(props: IDockviewHeaderActionsProps) {
  const dock = useDock();
  const open = (el: HTMLElement) => {
    const entries = toolMenuEntries((type) => {
      const id = dock.open(type, {}, { another: true, position: { referenceGroup: props.group, direction: 'within' } });
      if (id) dock.focus(id);
    });
    openMenuAt(el, entries, 'Add a tool here');
  };
  return (
    <div className="sw-head-add">
      <button className="sw-icon-btn" onClick={(e) => open(e.currentTarget)} title="Add a tool here" aria-label="Add a tool to this group">
        <Plus size={13} />
      </button>
    </div>
  );
}

function HeaderActions(props: IDockviewHeaderActionsProps) {
  const dock = useDock();
  const maximized = useWorkspaces((s) => (dock.isMain ? s.maximized : !!s.wins[dock.name]?.maximized));
  const panel = props.activePanel;
  const loc = props.api.location.type;
  if (!panel) return null;
  return (
    <div className="sw-head-actions">
      {loc === 'grid' ? (
        <button className="sw-icon-btn" onClick={() => dock.toggleFocus(panel.id)} title={maximized ? 'Restore the layout (Ctrl+Shift+Enter)' : 'Focus: enlarge this panel (Ctrl+Shift+Enter)'} aria-label={maximized ? 'Restore the layout' : 'Focus this panel'}>
          {maximized ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
        </button>
      ) : null}
      {loc === 'popout' ? (
        <button className="sw-icon-btn" onClick={() => dock.returnToMain(panel.id)} title="Move this tab to the main window" aria-label="Move this tab to the main window">
          <ArrowLeftToLine size={13} />
        </button>
      ) : null}
      {loc !== 'popout' ? (
        <button className="sw-icon-btn" onClick={() => dock.toggleFloat(panel.id)} title={loc === 'floating' ? 'Dock into the layout' : 'Float in this window'} aria-label={loc === 'floating' ? 'Dock this panel' : 'Float this panel'}>
          {loc === 'floating' ? <ArrowLeftToLine size={13} /> : <PictureInPicture2 size={13} />}
        </button>
      ) : null}
      <button className="sw-icon-btn" onClick={(e) => openMenu({ x: e.currentTarget.getBoundingClientRect().right - 220, y: e.currentTarget.getBoundingClientRect().bottom + 4, entries: panelMenuEntries(panel.id, dock), doc: e.currentTarget.ownerDocument, label: 'Panel actions' })} title="Panel actions" aria-label="Panel actions">
        <MoreHorizontal size={14} />
      </button>
    </div>
  );
}

// ---------------------------------------------------------------- the empty workspace

const QUICK = ['projects', 'agents', 'explorer', 'notes', 'browser', 'terminal', 'memory', 'canvas'];

function Watermark(_props: IWatermarkPanelProps) {
  const dock = useDock();
  const allClosed = useWorkspaces((s) => s.closed);
  const activeId = useHostWorkspaceId();
  const closed = useMemo(() => allClosed.filter((c) => c.workspaceId === activeId).slice(0, 4), [allClosed, activeId]);
  return (
    <div className="sw-empty" role="region" aria-label="Empty workspace">
      <div className="sw-empty-card">
        <h2>This workspace is empty</h2>
        <p>Open only the tools you need. Pick one here, or use “Add a tool” at the foot of the navigation.</p>
        <div className="sw-empty-grid">
          {QUICK.map((t) => {
            const def = panelType(t);
            // a quick tool of a module that is switched off is not offered (its open would only say so)
            if (!def || panelModuleOff(t)) return null;
            const Icon = def.icon;
            return (
              <button key={t} className="sw-empty-tool" data-tilt="7" onClick={() => dock.open(t)} title={def.description}>
                <Icon size={16} aria-hidden />
                <span>{def.title}</span>
              </button>
            );
          })}
        </div>
        <div className="sw-empty-foot">
          <button className="btn sm ghost" onClick={() => window.dispatchEvent(new Event(OPEN_TOOL_LIBRARY))}>
            All tools
          </button>
          {closed.length ? (
            <button className="btn sm ghost" onClick={() => void dock.reopenClosed()}>
              <RotateCcw size={12} /> Reopen {closed[0]!.title}
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}
