import { create } from 'zustand';
import type { ClosedPanel, LinkGroup, PanelContext, PanelRecord, ProfileKind, ShellPrefs, WorkspaceRecord, WorkspaceSnapshot } from '@shared/workspaces';
import { defaultPrefs } from '@shared/workspaces';
import type { ArrangementForm } from '@shared/windows';
import { wsApi } from './api';

/**
 * The shell's presentation state: the saved arrangements, the active one, the library and the linked selections. The
 * Dockview layout itself is applied and read by the dock controller (dock.ts); this store is what React renders from.
 */

/** What linked read views share: one selected event, session, node or file. Selecting sends and changes nothing. */
export interface LinkSelection {
  eventId?: string;
  sessionKey?: string;
  nodeId?: string;
  projectId?: string;
  file?: { root: string; path: string };
  /** The panel that made the selection, so a panel never follows its own choice back into a filter. */
  source?: string;
  /** Bumped on every selection, so selecting the same thing again re-focuses it. */
  seq: number;
}

export type SaveState = { state: 'saved' | 'pending' | 'saving' | 'failed' | 'conflict' | 'read-only'; error?: string; at?: string };

/** What a window's dock reports about itself (dock.ts): the main window's is kept at the top of this store. */
export interface DockUi {
  save: SaveState;
  history: { canUndo: boolean; canRedo: boolean };
  /** Panels open in the workspace this window shows, by type (for the library's open-instance marks). */
  openTypes: Record<string, number>;
  activePanelId?: string;
  maximized: boolean;
  popouts: number;
  /** Which of the workspace's arrangements this window shows (2026-11-03): portrait while it is taller than wide. */
  form: ArrangementForm;
}

/** A workspace window (2026-11-03): the workspace it shows, and its dock's own state. */
export interface WinUi extends DockUi {
  workspaceId: string;
}

interface WsState {
  status: 'loading' | 'ready' | 'error';
  error?: string;
  readOnly?: string;
  recovery?: { reason: string; keptAs?: string };
  /** Which client the service took this page for (2026-11-06): the PC's own window, a door device or a browser tab. Its
   * arrangements and active workspace are its own; panels are shared. Absent: an older service (the desktop's). */
  profile?: ProfileKind;
  workspaces: WorkspaceRecord[];
  order: string[];
  snapshots: WorkspaceSnapshot[];
  closed: ClosedPanel[];
  removed: WorkspaceRecord[];
  prefs: ShellPrefs;
  activeId?: string;
  save: SaveState;
  links: Partial<Record<LinkGroup, LinkSelection>>;
  /** The teammate selected in each team (Team panel, Canvas, conversation): agent panels set to follow show it.
   * Selecting sends and changes nothing. Without a selection they follow whoever is working. */
  teamFocus: Record<string, { participantId?: string; taskId?: string; seq: number }>;
  /** In a workspace without a team (2026-10-11): the managed conversation its Conversation panel showed last, by
   * workspace id. Agent panels set to follow show it. Showing sends and changes nothing. */
  convoFocus: Record<string, string>;
  history: { canUndo: boolean; canRedo: boolean };
  /** Panels open in the active workspace, by type (for the library's open-instance marks). */
  openTypes: Record<string, number>;
  activePanelId?: string;
  maximized: boolean;
  popouts: number;
  /** The main window's arrangement form (2026-11-03). */
  form: ArrangementForm;
  /** The workspace windows open now, by frame name (2026-11-03). The main window's state is the fields above. */
  wins: Record<string, WinUi>;
  /** Bumped when panel titles or records change so tabs re-render. */
  rev: number;

  load(): Promise<void>;
  active(): WorkspaceRecord | undefined;
  setRecords(updater: (ws: WorkspaceRecord) => WorkspaceRecord): void;
  /** The same for a given workspace (the one a workspace window shows). */
  setRecordsOf(workspaceId: string | undefined, updater: (ws: WorkspaceRecord) => WorkspaceRecord): void;
  replaceWorkspace(ws: WorkspaceRecord): void;
  /** Sets a panel's context in the given workspace (the active one when none is given). */
  setPanelContext(panelId: string, ctx: PanelContext, workspaceId?: string): void;
  setWinUi(name: string, patch: Partial<WinUi>): void;
  dropWin(name: string): void;
  setLink(group: LinkGroup, sel: Omit<LinkSelection, 'seq'>): void;
  setTeamFocus(teamId: string, participantId: string | undefined): void;
  /** Selects a task (and its owner) in a team: the Changes inspector and follow-mode agent panels show it. */
  setTeamTask(teamId: string, taskId: string | undefined, ownerId?: string): void;
  setConvoFocus(workspaceId: string, sessionId: string): void;
  setPrefs(patch: Partial<ShellPrefs>): void;
}

export const useWorkspaces = create<WsState>((set, get) => ({
  status: 'loading',
  workspaces: [],
  order: [],
  snapshots: [],
  closed: [],
  removed: [],
  prefs: defaultPrefs(),
  save: { state: 'saved' },
  links: {},
  teamFocus: {},
  convoFocus: {},
  history: { canUndo: false, canRedo: false },
  openTypes: {},
  maximized: false,
  popouts: 0,
  form: 'landscape',
  wins: {},
  rev: 0,

  async load() {
    try {
      const payload = await wsApi.load();
      const s = payload.state;
      const ordered = s.order.map((id) => s.workspaces.find((w) => w.id === id)).filter((w): w is WorkspaceRecord => !!w);
      set({
        status: 'ready',
        workspaces: ordered,
        order: s.order,
        snapshots: s.snapshots,
        closed: s.closed,
        removed: s.removed,
        prefs: s.prefs,
        // The app opens on Home (the owner, 2026-11-09, to Home as the opening screen: "go ahead and run these fixes"). The
        // workspace shown last stays in prefs.activeWorkspaceId: it is one click away in the navigation, and it is where a
        // panel opened from Home lands (dock.ts showLastWorkspace). A later reload of the workspaces in the same page (a
        // conflict resolved, an import) keeps the workspace that is on screen.
        activeId: get().status === 'ready' && ordered.some((w) => w.id === get().activeId) ? get().activeId : undefined,
        readOnly: payload.readOnly,
        recovery: payload.recovery,
        profile: payload.profile,
        save: payload.readOnly ? { state: 'read-only', error: payload.readOnly } : { state: 'saved' },
      });
    } catch (err) {
      set({ status: 'error', error: (err as Error).message });
    }
  },

  active() {
    const { workspaces, activeId } = get();
    return workspaces.find((w) => w.id === activeId);
  },

  setRecords(updater) {
    get().setRecordsOf(get().activeId, updater);
  },

  setRecordsOf(workspaceId, updater) {
    const ws = workspaceId ? get().workspaces.find((w) => w.id === workspaceId) : undefined;
    if (!ws) return;
    const next = updater(ws);
    set((s) => ({ workspaces: s.workspaces.map((w) => (w.id === next.id ? next : w)), rev: s.rev + 1 }));
  },

  replaceWorkspace(ws) {
    set((s) => ({ workspaces: s.workspaces.some((w) => w.id === ws.id) ? s.workspaces.map((w) => (w.id === ws.id ? ws : w)) : [...s.workspaces, ws], order: s.order.includes(ws.id) ? s.order : [...s.order, ws.id], rev: s.rev + 1 }));
  },

  setPanelContext(panelId, ctx, workspaceId) {
    get().setRecordsOf(workspaceId ?? get().activeId, (ws) => {
      const rec = ws.panels[panelId];
      if (!rec) return ws;
      return { ...ws, panels: { ...ws.panels, [panelId]: { ...rec, context: ctx } } };
    });
  },

  setLink(group, sel) {
    set((s) => ({ links: { ...s.links, [group]: { ...sel, seq: (s.links[group]?.seq ?? 0) + 1 } } }));
  },

  setTeamFocus(teamId, participantId) {
    set((s) => ({ teamFocus: { ...s.teamFocus, [teamId]: { participantId, taskId: s.teamFocus[teamId]?.taskId, seq: (s.teamFocus[teamId]?.seq ?? 0) + 1 } } }));
  },

  setTeamTask(teamId, taskId, ownerId) {
    set((s) => ({ teamFocus: { ...s.teamFocus, [teamId]: { participantId: ownerId ?? s.teamFocus[teamId]?.participantId, taskId, seq: (s.teamFocus[teamId]?.seq ?? 0) + 1 } } }));
  },

  setConvoFocus(workspaceId, sessionId) {
    if (get().convoFocus[workspaceId] !== sessionId) set((s) => ({ convoFocus: { ...s.convoFocus, [workspaceId]: sessionId } }));
  },

  setWinUi(name, patch) {
    set((s) => {
      const cur = s.wins[name];
      if (!cur && !patch.workspaceId) return {};
      const base: WinUi = cur ?? { workspaceId: patch.workspaceId!, save: { state: 'saved' }, history: { canUndo: false, canRedo: false }, openTypes: {}, maximized: false, popouts: 0, form: 'landscape' };
      return { wins: { ...s.wins, [name]: { ...base, ...patch } } };
    });
  },

  dropWin(name) {
    if (!get().wins[name]) return;
    set((s) => {
      const wins = { ...s.wins };
      delete wins[name];
      return { wins };
    });
  },

  setPrefs(patch) {
    set((s) => ({ prefs: { ...s.prefs, ...patch, library: { ...s.prefs.library, ...(patch.library ?? {}) }, backdrop: { ...s.prefs.backdrop, ...(patch.backdrop ?? {}) } } }));
  },
}));

/** Home keeps the last main workspace's appearance without activating it or changing panel targets. */
export function mainThemeWorkspace(s: Pick<WsState, 'activeId' | 'prefs' | 'workspaces'>): string | undefined {
  const id = s.activeId ?? s.prefs.activeWorkspaceId;
  return id && s.workspaces.some(w => w.id === id) ? id : undefined;
}

/** A panel's record: in the main window's workspace, else in the one a workspace window shows. */
export function recordOf(panelId: string): PanelRecord | undefined {
  const st = useWorkspaces.getState();
  const shown = [st.activeId, ...Object.values(st.wins).map((w) => w.workspaceId)];
  for (const id of shown) {
    const rec = st.workspaces.find((w) => w.id === id)?.panels[panelId];
    if (rec) return rec;
  }
  return undefined;
}
