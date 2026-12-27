import type { DockviewApi, DockviewGroupPanel, IDockviewPanel, SerializedDockview } from 'dockview-react';
import { arrangementFromTemplate, keepPanelWindows, layoutForForm, layoutPanelIds, mergeAfterConflict, restackLayout, sanitizeLayout, withFormLayout, WS_LIMITS, type PanelContext, type PanelRecord, type SerializedLayout, type WorkspaceRecord } from '@shared/workspaces';
import { arrangementForm, withMonitor, type ArrangementForm } from '@shared/windows';
import { knownPanelType, panelModuleOff, panelType } from '../panels/registry';
import { moduleOffNote } from '../modules';
import type { PanelParams } from '../panels/types';
import { useApp } from '../store';
import { useWorkspaces, type DockUi } from './store';
import { wsApi } from './api';
import { template, userTemplate } from './templates';
import { desktop } from './desktop';
import { windowScales } from './windows';
import { popoutPanelIds, splitDirection, windowLabel } from './placement';
import { toolTitle } from './beginner';

/**
 * The dock controllers: the one place that drives Dockview. Each applies an arrangement, reads it back to save it, keeps
 * the app's own layout history (undo and redo of arrangements, apart from any text undo), and performs every layout
 * action the menus, the keyboard and drag and drop offer. A layout action never starts, sends, ends or retargets
 * anything: panels carry references, and what they reference lives in services and stores.
 *
 * One controller per window (2026-11-03, docs/MULTI-MONITOR.md): the main window's, and one for each workspace shown in
 * a window of its own. Every window is drawn by the main page, so they share one store and one connection; each shows
 * its own workspace, and a workspace is shown in one window at a time. Each also keeps two arrangements of its workspace,
 * landscape and portrait, and shows the one that fits its window's shape. `dock` sends each call to the right one.
 */

export type DockDirection = 'right' | 'left' | 'above' | 'below' | 'within';
export const POPOUT_URL = '/popout.html';
const SAVE_DELAY = 700;
const HISTORY_DELAY = 350;
const HISTORY_MAX = 60;
/** A window resized past portrait (or back) settles this long before its other arrangement is laid out. */
const FORM_DELAY = 450;

interface HistEntry {
  layout: SerializedLayout | null;
  panels: Record<string, PanelRecord>;
  key: string;
}

type Guard = () => Promise<boolean>;

const now = () => new Date().toISOString();
const rand = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
export const newPanelId = () => `p_${rand()}`;
export const newWorkspaceId = () => `ws_${rand()}`;

/** Panels with unsaved work, by panel id: closing one asks first, whichever window it is in. */
const guards = new Map<string, Guard>();
/** Titles the panels set themselves (a conversation's name), by panel id. */
const titles = new Map<string, string>();

function titleOf(rec: PanelRecord): string {
  const def = panelType(rec.type);
  if (!def) return 'Unavailable panel';
  return def.titleFor?.(def.parse(rec.params)) ?? toolTitle(def.type, def.title);
}

export class DockController {
  api?: DockviewApi;
  /** The window this dock is in: the main window, or a workspace window. */
  win?: Window;
  /** A workspace window's workspace (the main window's is the store's active one). */
  private boundId?: string;
  /** The arrangement shown: portrait while the window is taller than wide (2026-11-03). */
  private form: ArrangementForm = 'landscape';
  private formTimer?: number;
  private applying = 0;
  private subs: Array<{ dispose(): void }> = [];
  private saveTimer?: number;
  private dirty = false;
  private saving?: Promise<void>;
  private histTimer?: number;
  private hist = new Map<string, { past: HistEntry[]; future: HistEntry[]; current?: HistEntry }>();
  private moving = new Set<string>();
  /** Panels being closed by an explicit close (after their guard said yes). */
  private closingOk = new Set<string>();
  /** The floating box a "focused" floating group came from. */
  private focusedFloat?: { groupId: string; box: { x: number; y: number; width: number; height: number } };
  /** Until then, Dockview's own settling after an apply re-baselines history instead of recording a change. */
  private quietUntil = 0;
  /** Set when a record (a panel's parameters or context, the workspace's name or project) changed, not just the layout. */
  private recordsChanged = false;
  /** The page is going away (a reload, the app quitting): nothing more is recorded, see freeze(). */
  private frozen = false;
  private finalSnap?: { layout: SerializedLayout | null; panels: Record<string, PanelRecord> };
  /** The panels as the service last had them, by workspace (2026-11-06): what a change made elsewhere is merged against. */
  private basePanels = new Map<string, Record<string, PanelRecord>>();

  constructor(readonly name: string) {}

  get isMain(): boolean {
    return this.name === 'main';
  }

  /** The workspace this window shows: the main window's active one, or the one this workspace window was given. */
  wsId(): string | undefined {
    return this.isMain ? useWorkspaces.getState().activeId : this.boundId;
  }

  ws(): WorkspaceRecord | undefined {
    const id = this.wsId();
    return id ? useWorkspaces.getState().workspaces.find((w) => w.id === id) : undefined;
  }

  /** Which arrangement this window shows now. */
  arrangement(): ArrangementForm {
    return this.form;
  }

  /** This dock's own state (save, history, counts) as the interface reads it. */
  uiNow(): DockUi {
    const st = useWorkspaces.getState();
    return this.isMain ? st : (st.wins[this.name] ?? { save: { state: 'saved' }, history: { canUndo: false, canRedo: false }, openTypes: {}, maximized: false, popouts: 0, form: this.form });
  }

  private ui(patch: Partial<DockUi>): void {
    if (this.isMain) useWorkspaces.setState(patch);
    else if (this.boundId) useWorkspaces.getState().setWinUi(this.name, patch);
  }

  private setRecords(updater: (ws: WorkspaceRecord) => WorkspaceRecord): void {
    useWorkspaces.getState().setRecordsOf(this.wsId(), updater);
  }

  /** A workspace window's own window and workspace, before its dock is attached. */
  bindWindow(win: Window, workspaceId: string): void {
    this.win = win;
    this.boundId = workspaceId;
    useWorkspaces.getState().setWinUi(this.name, { workspaceId, form: arrangementForm(win.innerWidth, win.innerHeight) });
  }

  /** Shows another workspace here: the main window's active one, or this workspace window's own. */
  private bind(id: string): void {
    if (this.isMain) {
      useWorkspaces.setState(s => ({ activeId: id, prefs: { ...s.prefs, activeWorkspaceId: id } }));
      void wsApi.prefs({ activeWorkspaceId: id }).catch(() => undefined);
    } else {
      this.boundId = id;
      useWorkspaces.getState().setWinUi(this.name, { workspaceId: id });
      docks.hooks?.changed();
    }
  }

  /** Brings this dock's window forward (another window asked for the workspace it shows). */
  focusWindow(): void {
    try {
      (this.win ?? window).focus();
    } catch {
      // the window is closing
    }
  }

  attach(api: DockviewApi, win: Window = window): void {
    this.detach();
    this.api = api;
    this.win = win;
    this.form = arrangementForm(win.innerWidth, win.innerHeight);
    this.ui({ form: this.form });
    // A window resize (or a zoom change) lays the panels out again in proportion; it is not a change to the arrangement,
    // so it is neither saved nor recorded (2026-10-11: a briefly narrow window kept its squeezed proportions for good).
    // Resized or turned past portrait (or back), the window shows that shape's own arrangement once it settles.
    const onResize = () => {
      this.quietUntil = Math.max(this.quietUntil, Date.now() + 1000);
      win.clearTimeout(this.formTimer);
      this.formTimer = win.setTimeout(() => void this.setForm(arrangementForm(win.innerWidth, win.innerHeight)), FORM_DELAY);
    };
    win.addEventListener('resize', onResize);
    this.subs.push({ dispose: () => { win.removeEventListener('resize', onResize); win.clearTimeout(this.formTimer); } });
    // The main page going away closes every window. Registered before Dockview's own (it adds one when a popout opens),
    // so it sees the popouts still in their windows. A workspace window's own closing is handled where it opens.
    if (this.isMain) {
      const onLeave = () => void docks.freeze();
      window.addEventListener('beforeunload', onLeave);
      this.subs.push({ dispose: () => window.removeEventListener('beforeunload', onLeave) });
    }
    // the window used last is where a command without a panel of its own goes (the palette, a shortcut, the navigation)
    this.subs.push({ dispose: docks.track(win, this) });
    this.subs.push(
      api.onDidLayoutChange(() => {
        if (this.applying) return;
        // settling after an apply, a resize or a zoom change: history re-baselines (scheduleHistory), nothing is saved
        if (Date.now() < this.quietUntil) {
          this.scheduleHistory();
          return;
        }
        this.markDirty();
        this.scheduleHistory();
        this.syncMeta();
      }),
      api.onDidRemovePanel((panel) => {
        if (this.applying) return;
        this.panelRemoved(panel);
      }),
      // a title a panel set while its tab was being created is applied once the tab exists
      api.onDidAddPanel((panel) => queueMicrotask(() => this.refreshTitle(panel.id))),
      api.onDidActivePanelChange((e) => {
        const id = (e as unknown as { panel?: IDockviewPanel })?.panel?.id ?? (e as unknown as IDockviewPanel | undefined)?.id;
        this.ui({ activePanelId: id });
      }),
      api.onDidMaximizedGroupChange(() => this.ui({ maximized: api.hasMaximizedGroup() })),
      api.onDidAddPopoutGroup(() => this.syncMeta()),
      api.onDidRemovePopoutGroup(() => this.syncMeta()),
      api.onDidOpenPopoutWindowFail(() => useApp.getState().toast('The panel couldn’t open in a new window, so it stays here.', 'warn')),
      // a popout window moved, resized, maximized or changed monitor: its place is saved with the arrangement
      { dispose: windowScales.subscribe(() => { if (api.groups.some((g) => g.api.location.type === 'popout')) this.markDirty(); }) },
    );
    const ws = this.ws();
    if (ws) void this.apply(ws);
  }

  detach(): void {
    for (const s of this.subs) s.dispose();
    this.subs = [];
    this.api = undefined;
  }

  // ---------------------------------------------------------------- applying and saving

  /**
   * Lays out an arrangement: the one for this window's shape, or the one given. Records the layout does not show are
   * recovered as tabs; unknown types show as unavailable.
   */
  async apply(ws: WorkspaceRecord, opts: { reuse?: boolean; keepHistory?: boolean; layout?: SerializedLayout | null } = {}): Promise<void> {
    const api = this.api;
    if (!api) return;
    const records = ws.panels;
    if (!opts.keepHistory) this.basePanels.set(ws.id, records);
    const source = opts.layout !== undefined ? opts.layout : layoutForForm(ws, this.form);
    let layout = source ? sanitizeLayout(source, new Set(Object.keys(records))).layout : null;
    if (layout) {
      for (const p of Object.values(layout.panels)) {
        const rec = records[p.id];
        p.contentComponent = rec && knownPanelType(rec.type) ? rec.type : 'unavailable';
        p.params = {};
        // one renderer for every panel: Dockview 8.3/8.4 loses a visible panel's content when a group mixes the two
        // modes and a kept-alive panel is restored after it (its renderPanel detaches the active one)
        p.renderer = 'always';
        p.title = rec ? titleOf(rec) : 'Unavailable panel';
      }
      // an older desktop shell cannot host popout windows: their panels come back as tabs in the main window
      if (layout.popoutGroups?.length && !desktop.canPopout) layout = { ...layout, popoutGroups: undefined };
      if (layout.popoutGroups?.length) layout = await this.clampPopouts(layout);
      // each reopened popout window goes back to its own monitor, or onto one connected now (windows.ts)
      windowScales.expect((layout.popoutGroups ?? []).filter((p) => p.window).map((p) => ({ panelIds: popoutPanelIds(p), placement: p.window! })));
    }
    this.applying++;
    try {
      if (!opts.reuse) api.clear();
      if (layout) {
        try {
          api.fromJSON(layout as unknown as SerializedDockview, { reuseExistingPanels: !!opts.reuse });
        } catch (err) {
          console.warn('[workspaces] layout could not be applied, recovering panels as tabs:', (err as Error).message);
          api.clear();
          layout = null;
        }
      } else if (opts.reuse) api.clear();
      const shown = new Set(api.panels.map((p) => p.id));
      for (const rec of Object.values(records)) if (!shown.has(rec.id)) this.addRecord(rec, this.firstGridGroup() ? { referenceGroup: this.firstGridGroup()!, direction: 'within' } : undefined, true);
      for (const p of api.panels) this.refreshTitle(p.id);
    } finally {
      this.applying--;
    }
    if (!opts.keepHistory) {
      const h = this.histOf(ws.id);
      h.current = this.entry();
    }
    this.quietUntil = Date.now() + 900;
    this.syncMeta();
  }

  private async clampPopouts(layout: SerializedLayout): Promise<SerializedLayout> {
    const boxes = (layout.popoutGroups ?? []).map((p) => p.position);
    const clamped = await desktop.clampBoxes(boxes.map((b) => (b ? { x: b.left ?? 0, y: b.top ?? 0, width: b.width ?? 600, height: b.height ?? 400 } : null)));
    if (!clamped) return layout;
    return { ...layout, popoutGroups: (layout.popoutGroups ?? []).map((p, i) => ({ ...p, position: clamped[i] ? { left: clamped[i]!.x, top: clamped[i]!.y, width: clamped[i]!.width, height: clamped[i]!.height } : p.position })) };
  }

  /** The arrangement shown, as stored: Dockview's layout (sanitized) and the panels' own records. */
  serialize(): { layout: SerializedLayout | null; panels: Record<string, PanelRecord> } | undefined {
    const api = this.api;
    const ws = this.ws();
    if (!api || !ws) return undefined;
    const saved = layoutForForm(ws, this.form);
    let json: unknown;
    try {
      json = api.toJSON();
    } catch {
      return { layout: saved, panels: ws.panels };
    }
    const { layout } = sanitizeLayout(json, new Set(Object.keys(ws.panels)));
    return { layout: layout && layoutPanelIds(layout).length ? this.withPlacements(layout, saved) : null, panels: ws.panels };
  }

  /**
   * The window changed shape (2026-11-03): what is shown is saved as the old shape's arrangement, then the new shape's is
   * laid out (restacked from the other the first time). The panel windows open now stay as they are. Nothing closes,
   * starts or sends: the same panels, with the same records, are arranged another way.
   */
  async setForm(form: ArrangementForm): Promise<void> {
    if (form === this.form) return;
    const ws = this.ws();
    if (!this.api || !ws || this.frozen) {
      this.form = form;
      this.ui({ form });
      return;
    }
    await this.flush();
    const shown = this.serialize()?.layout ?? null;
    this.form = form;
    this.ui({ form });
    const fresh = this.ws() ?? ws;
    await this.apply(fresh, { reuse: true, layout: keepPanelWindows(layoutForForm(fresh, form), shown) });
  }

  /**
   * Arranges this window's shape again from the other shape's arrangement, turned (the Layout menu's "Restack"). The
   * arrangement it replaces can be had back with Undo.
   */
  restackFromOther(): void {
    const ws = this.ws();
    if (!this.api || !ws) return;
    const other = this.form === 'portrait' ? ws.layout : (ws.portraitLayout ?? null);
    if (!other) return;
    // the arrangement it replaces goes on the history now: the settling after an apply is not recorded
    const before = this.entry();
    void this.apply(ws, { reuse: true, keepHistory: true, layout: keepPanelWindows(restackLayout(other), before?.layout ?? null) }).then(() => {
      const h = this.histOf(ws.id);
      if (before) {
        h.past.push(before);
        if (h.past.length > HISTORY_MAX) h.past.shift();
      }
      h.future = [];
      h.current = this.entry();
      this.markRecordsChanged();
      this.syncHistory();
    });
  }

  /** Each popout window's real place (box, monitor, maximized) beside Dockview's box, as the desktop shell reports it. */
  private withPlacements(layout: SerializedLayout, saved: SerializedLayout | null): SerializedLayout {
    const api = this.api;
    if (!api || !layout.popoutGroups?.length) return layout;
    const byPanel = new Map<string, string>();
    for (const g of api.groups) {
      const loc = g.api.location as { type: string; getWindow?: () => Window };
      if (loc.type !== 'popout') continue;
      let name = '';
      try {
        name = loc.getWindow?.().name ?? '';
      } catch {
        // the window is closing
      }
      if (name) for (const p of g.panels) byPanel.set(p.id, name);
    }
    const before = new Map<string, NonNullable<SerializedLayout['popoutGroups']>[number]['window']>();
    for (const p of saved?.popoutGroups ?? []) if (p.window) for (const id of popoutPanelIds(p)) before.set(id, p.window);
    return {
      ...layout,
      popoutGroups: layout.popoutGroups.map((p) => {
        const ids = popoutPanelIds(p);
        const name = ids.map((id) => byPanel.get(id)).find(Boolean);
        // with its monitor described (2026-11-06), so a renumbered monitor is found again
        const placement = (name ? withMonitor(windowScales.placementOf(name), windowScales.geometryOf(name)) : undefined) ?? ids.map((id) => before.get(id)).find(Boolean);
        return placement ? { ...p, window: placement } : p;
      }),
    };
  }

  markRecordsChanged(): void {
    this.recordsChanged = true;
    this.markDirty();
  }

  /**
   * The page is going away (a reload, or the app quitting; 2026-10-24, multi-monitor). As their windows close, Dockview
   * docks every popout back into this window, which is not the user's arrangement: it would be saved and the windows lost
   * on the next start. What is shown now is saved once, and nothing after it is recorded.
   */
  freeze(): Promise<void> {
    if (this.frozen) return this.saving ?? Promise.resolve();
    const snap = this.api && this.ws() ? this.serialize() : undefined;
    this.frozen = true;
    window.clearTimeout(this.saveTimer);
    if (!snap) return Promise.resolve();
    this.finalSnap = snap;
    this.dirty = true;
    return this.flush();
  }

  /** Quitting was called off (the app stays open for recovery): arrangements are recorded again. */
  unfreeze(): void {
    this.frozen = false;
    this.finalSnap = undefined;
  }

  markDirty(): void {
    const st = useWorkspaces.getState();
    if (st.readOnly || this.frozen) return;
    this.dirty = true;
    if (this.uiNow().save.state !== 'conflict') this.ui({ save: { state: 'pending' } });
    window.clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => void this.flush(), SAVE_DELAY);
  }

  /** Saves now if anything changed (before switching workspaces, closing a window, quitting). */
  async flush(): Promise<void> {
    window.clearTimeout(this.saveTimer);
    if (this.saving) await this.saving;
    if (!this.dirty) return;
    const st = useWorkspaces.getState();
    const ws = this.ws();
    const save = this.uiNow().save;
    if (!ws || st.readOnly || save.state === 'conflict') return;
    this.dirty = false;
    const snap = this.finalSnap ?? this.serialize();
    this.finalSnap = undefined;
    if (!snap) return;
    // nothing changed (a switch, or a restore that settled to the same layout): no write
    const form = this.form;
    const stored = form === 'portrait' ? (ws.portraitLayout ?? null) : ws.layout;
    if (!this.recordsChanged && save.state !== 'failed' && JSON.stringify(snap.layout) === JSON.stringify(stored)) {
      this.ui({ save: { state: 'saved', at: save.at } });
      return;
    }
    this.recordsChanged = false;
    // the arrangement for this window's shape; the other shape's is kept as it is
    const next: WorkspaceRecord = withFormLayout({ ...ws, panels: snap.panels }, form, snap.layout);
    this.ui({ save: { state: 'saving' } });
    this.saving = (async () => {
      try {
        const saved = await wsApi.put(next, ws.revision);
        // the store keeps the arrangement as last saved (the live one is Dockview's); records stay as they are now
        const cur = useWorkspaces.getState().workspaces.find((w) => w.id === ws.id) ?? next;
        useWorkspaces.getState().replaceWorkspace({ ...withFormLayout(cur, form, snap.layout), revision: saved.revision, updatedAt: saved.updatedAt });
        this.basePanels.set(ws.id, snap.panels);
        this.ui({ save: { state: this.dirty ? 'pending' : 'saved', at: now() } });
      } catch (err) {
        const e = err as { status?: number; message?: string };
        // another client changed only the shared panels (2026-11-06): taken in, and this save made again, without asking
        if (e.status === 409 && (await this.takeInChange(ws, form, snap).catch(() => false))) this.ui({ save: { state: this.dirty ? 'pending' : 'saved', at: now() } });
        else if (e.status === 409) this.ui({ save: { state: 'conflict', error: 'This workspace was changed in another window since it was opened here.' } });
        else {
          this.dirty = true;
          this.ui({ save: { state: 'failed', error: e.message ?? 'The arrangement could not be saved.' } });
          window.clearTimeout(this.saveTimer);
          this.saveTimer = window.setTimeout(() => void this.flush(), 5000);
        }
      } finally {
        this.saving = undefined;
      }
    })();
    await this.saving;
  }

  /**
   * A save refused because the workspace changed elsewhere (2026-11-06, shared structure, private view): when this window's
   * own arrangement is as it was (another client, a door device or a tab, added, closed or changed a panel), the panels are
   * merged (shared/workspaces.ts `mergeAfterConflict`) and saved again at once; a panel added elsewhere shows here as a tab.
   * False when this window's arrangement itself changed: the conflict is the user's to settle.
   */
  private async takeInChange(ws: WorkspaceRecord, form: ArrangementForm, snap: { layout: SerializedLayout | null; panels: Record<string, PanelRecord> }): Promise<boolean> {
    const base = this.basePanels.get(ws.id);
    if (!base) return false;
    const theirs = (await wsApi.load()).state.workspaces.find((w) => w.id === ws.id);
    if (!theirs) return false;
    const mine = (form === 'portrait' ? ws.portraitLayout : ws.layout) ?? null;
    const their = (form === 'portrait' ? theirs.portraitLayout : theirs.layout) ?? null;
    const panels = mergeAfterConflict({ base, mine: snap.panels, theirs: theirs.panels, baseLayout: mine, theirLayout: their });
    if (!panels) return false;
    const cur = useWorkspaces.getState().workspaces.find((w) => w.id === ws.id) ?? ws;
    const layout = snap.layout ? sanitizeLayout(snap.layout, new Set(Object.keys(panels))).layout : null;
    const next: WorkspaceRecord = withFormLayout({ ...cur, panels }, form, layout);
    const saved = await wsApi.put(next, theirs.revision);
    useWorkspaces.getState().replaceWorkspace({ ...next, revision: saved.revision, updatedAt: saved.updatedAt });
    this.basePanels.set(ws.id, panels);
    // panels added or closed elsewhere: this window shows the merged set (added ones as tabs), arranged as it was
    if (Object.keys(snap.panels).sort().join() !== Object.keys(panels).sort().join() && this.wsId() === ws.id) await this.apply({ ...next, revision: saved.revision }, { reuse: true, keepHistory: true, layout });
    return true;
  }

  /**
   * "Use this arrangement on the PC" (2026-11-06): in a browser tab or on a door device, this workspace's arrangement here
   * becomes the PC window's. Asked first; the PC's own arrangement is kept as a snapshot. Layout only: nothing is sent,
   * started or closed.
   */
  async useOnPc(): Promise<void> {
    const ws = this.ws();
    const st = useWorkspaces.getState();
    if (!ws || !st.profile || st.profile === 'desktop') return;
    const r = await useApp.getState().ask({ title: 'Use this arrangement on the PC?', message: `The PC’s window shows “${ws.name}” arranged as it is here. The PC’s layout is saved first. Nothing is sent, started or closed.`, confirmLabel: 'Use on the PC' });
    if (!r.ok) return;
    await this.flush();
    try {
      const saved = await wsApi.useOnPc(ws.id);
      const cur = useWorkspaces.getState().workspaces.find((w) => w.id === ws.id) ?? ws;
      useWorkspaces.getState().replaceWorkspace({ ...cur, revision: saved.revision, updatedAt: saved.updatedAt });
      const payload = await wsApi.load();
      useWorkspaces.setState({ snapshots: payload.state.snapshots });
      useApp.getState().toast(`The PC now shows “${ws.name}” arranged as it is here.`, 'ok');
    } catch (err) {
      useApp.getState().toast(`The arrangement was not used on the PC: ${(err as Error).message}`, 'danger');
    }
  }

  /** After a conflict: keep this window's arrangement (saved over the other), or load the other one. */
  async resolveConflict(keepMine: boolean): Promise<void> {
    const ws = this.ws();
    if (!ws) return;
    const payload = await wsApi.load();
    const theirs = payload.state.workspaces.find((w) => w.id === ws.id);
    if (!theirs) {
      this.ui({ save: { state: 'failed', error: 'This workspace was removed in another window.' } });
      return;
    }
    if (keepMine) {
      useWorkspaces.getState().replaceWorkspace({ ...ws, revision: theirs.revision });
      this.ui({ save: { state: 'pending' } });
      this.dirty = true;
      await this.flush();
    } else {
      useWorkspaces.getState().replaceWorkspace(theirs);
      this.ui({ save: { state: 'saved' } });
      this.dirty = false;
      await this.apply(theirs);
    }
  }

  // ---------------------------------------------------------------- workspaces

  async switchTo(id: string): Promise<void> {
    const st = useWorkspaces.getState();
    if (this.wsId() === id) return;
    const target = st.workspaces.find((w) => w.id === id);
    if (!target) return;
    // a workspace is shown in one window at a time: the window showing it comes forward instead
    const shown = docks.byWorkspace(id);
    if (shown && shown !== this) {
      shown.focusWindow();
      useApp.getState().toast(`“${target.name}” is open in ${shown.isMain ? 'the main window' : 'its own window'}.`, 'info');
      return;
    }
    if (docks.sharesPanels(target, this)) {
      useApp.getState().toast(`“${target.name}” shares panels with a workspace open in another window, so it cannot be shown beside it.`, 'warn');
      return;
    }
    await this.flush();
    this.bind(id);
    await this.apply(target);
  }

  /**
   * Shows Home in the main window (2026-11-09; a layout action): the open workspace's arrangement is saved first and
   * nothing in it stops. The workspaces stay as they are, and the next start opens the last one again (the choice is not
   * stored). The dock lets go of its panels' host, so the next workspace shown attaches a new one.
   */
  async showHome(): Promise<void> {
    if (!this.isMain || !useWorkspaces.getState().activeId) return;
    await this.flush();
    this.detach();
    useWorkspaces.setState({ activeId: undefined });
  }

  /**
   * From Home, brings back the workspace the main window showed last (else the one changed last) and answers whether its
   * dock is ready for a panel. A layout action. The dock attaches as the workspace mounts, so this waits for it, one
   * second at most.
   */
  async showLastWorkspace(): Promise<boolean> {
    const st = useWorkspaces.getState();
    if (!this.isMain) return !!this.api;
    if (!st.activeId) {
      const last = st.workspaces.find((w) => w.id === st.prefs.activeWorkspaceId) ?? [...st.workspaces].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
      if (!last) return false;
      await this.switchTo(last.id);
    }
    return this.dockReady();
  }

  /**
   * Where a click on Home lands (2026-11-20; a layout action, AGENTS.md rule 7): the workspace this window shows, else the
   * most recently changed one that no other window shows or shares panels with, else a new Empty one. A workspace shown in
   * another window only brings that window forward (switchTo), so a click that chose it opened nothing. Answers whether
   * the dock is ready for a panel, waiting for it as showLastWorkspace does.
   */
  async showForHome(projectId: string | null): Promise<boolean> {
    if (this.wsId() && this.api) return true;
    if (!this.wsId()) {
      const free = homeWorkspace(useWorkspaces.getState().workspaces, (w) => {
        const shown = docks.byWorkspace(w.id);
        return (!!shown && shown !== this) || docks.sharesPanels(w, this);
      });
      if (free) await this.switchTo(free.id);
      else if (!(await this.createFromTemplate('empty', undefined, projectId))) return false;
      if (!this.wsId()) return false;
    }
    return this.dockReady();
  }

  /** The dock attaches as the workspace mounts (DockHost), after React has drawn it: waited for, one second at most. */
  private async dockReady(): Promise<boolean> {
    for (let i = 0; i < 40 && !this.api; i++) await new Promise((r) => setTimeout(r, 25));
    return !!this.api;
  }

  /** A new arrangement from a template (or empty). Nothing in it starts: a terminal offers New session. */
  async createFromTemplate(templateId: string, name?: string, projectId: string | null = null, bind: { teamId?: string; params?: Record<string, PanelParams> } = {}): Promise<WorkspaceRecord | undefined> {
    const mine = userTemplate(templateId);
    const t = template(templateId) ?? template('empty')!;
    const st = useWorkspaces.getState();
    if (st.workspaces.length >= WS_LIMITS.workspaces) {
      useApp.getState().toast(`At most ${WS_LIMITS.workspaces} workspaces.`, 'warn');
      return undefined;
    }
    const base = name?.trim() || (mine ?? t).name;
    const taken = new Set(st.workspaces.map((w) => w.name.toLowerCase()));
    let label = base;
    for (let i = 2; taken.has(label.toLowerCase()); i++) label = `${base} ${i}`;
    // a starting point the owner saved (2026-11-03): its arrangement as saved, with new panels that reference nothing
    if (mine) {
      const made: WorkspaceRecord = { id: newWorkspaceId(), name: label, icon: mine.icon ?? 'layout', projectId, templateId: mine.id, ...arrangementFromTemplate(mine, newPanelId, now(), projectId), createdAt: now(), updatedAt: now(), revision: 0 };
      try {
        const created = await wsApi.create(made);
        useWorkspaces.getState().replaceWorkspace(created);
        await this.switchTo(created.id);
        return created;
      } catch (err) {
        useApp.getState().toast(`The workspace could not be created: ${(err as Error).message}`, 'danger');
        return undefined;
      }
    }
    const ws: WorkspaceRecord = { id: newWorkspaceId(), name: label, icon: t.icon, projectId, ...(bind.teamId ? { teamId: bind.teamId } : {}), templateId: t.id, layout: null, panels: {}, createdAt: now(), updatedAt: now(), revision: 0 };
    let created: WorkspaceRecord;
    try {
      created = await wsApi.create(ws);
    } catch (err) {
      useApp.getState().toast(`The workspace could not be created: ${(err as Error).message}`, 'danger');
      return undefined;
    }
    await this.flush();
    useWorkspaces.getState().replaceWorkspace(created);
    this.bind(created.id);
    await this.apply(created);
    // the template's panels, laid out by the same calls a user's actions make
    const ids = new Map<string, string>();
    for (const tp of t.panels) {
      const ref = tp.at && tp.at.ref !== '*' ? ids.get(tp.at.ref) : undefined;
      const params = { ...(tp.params ?? {}), ...(bind.params?.[tp.key] ?? {}) };
      // a built-in starting point leaves out, without a word, a tool of a module that is switched off (upgrade plan 5.2):
      // the rest of the arrangement still makes sense, and the panels placed beside it fall back to the default place
      if (panelModuleOff(tp.type, params)) continue;
      const id = this.open(tp.type, params, {
        another: true,
        ...(tp.context ? { context: { mode: tp.context } } : {}),
        // '*': along the whole workspace's edge (a full-width row or full-height column)
        position: tp.at?.ref === '*' && ids.size ? { direction: tp.at.direction } : ref ? { referencePanel: ref, direction: tp.at!.direction } : undefined,
        share: tp.share,
        inactive: true,
      });
      if (id) ids.set(tp.key, id);
    }
    const first = ids.values().next().value;
    if (first) this.focus(first);
    this.markDirty();
    await this.flush();
    return this.ws();
  }

  /** A copy of an arrangement: the same references and layout, never a second process or a moved resource. Its panel
   * windows are copied too (2026-11-03; they were docked back before), so the copy is the arrangement as the owner left it. */
  async duplicate(id: string): Promise<void> {
    await this.flush();
    const st = useWorkspaces.getState();
    const src = st.workspaces.find((w) => w.id === id);
    if (!src) return;
    const remap = new Map<string, string>();
    const panels: Record<string, PanelRecord> = {};
    for (const rec of Object.values(src.panels)) {
      const nid = newPanelId();
      remap.set(rec.id, nid);
      // a terminal view keeps pointing at its session (one process, shown in two places); nothing new is started
      panels[nid] = { ...rec, id: nid, createdAt: now() };
    }
    const remapped = (from: SerializedLayout | null | undefined): SerializedLayout | null => {
      if (!from) return null;
      const text = JSON.stringify(from).replace(/"(p_[A-Za-z0-9]+)"/g, (m, pid: string) => (remap.has(pid) ? `"${remap.get(pid)}"` : m));
      return JSON.parse(text) as SerializedLayout;
    };
    const copy: WorkspaceRecord = { ...src, id: newWorkspaceId(), name: `${src.name} copy`.slice(0, WS_LIMITS.name), layout: remapped(src.layout), panels, createdAt: now(), updatedAt: now(), revision: 0 };
    // both arrangements are copied
    const portrait = remapped(src.portraitLayout);
    if (portrait) copy.portraitLayout = portrait;
    else delete copy.portraitLayout;
    try {
      const created = await wsApi.create(copy);
      useWorkspaces.getState().replaceWorkspace(created);
      await this.switchTo(created.id);
    } catch (err) {
      useApp.getState().toast(`The workspace could not be duplicated: ${(err as Error).message}`, 'danger');
    }
  }

  async rename(id: string, name: string): Promise<void> {
    const n = name.trim().slice(0, WS_LIMITS.name);
    if (!n) return;
    const st = useWorkspaces.getState();
    const ws = st.workspaces.find((w) => w.id === id);
    if (!ws) return;
    if (id === this.wsId()) {
      st.replaceWorkspace({ ...ws, name: n });
      this.markRecordsChanged();
      await this.flush();
      return;
    }
    try {
      const saved = await wsApi.put({ ...ws, name: n }, ws.revision);
      useWorkspaces.getState().replaceWorkspace(saved);
    } catch (err) {
      useApp.getState().toast(`Rename failed: ${(err as Error).message}`, 'danger');
    }
  }

  /** Binds the active arrangement to a Team Workspace (and its project), or unbinds it. Nothing starts or moves. */
  setWorkspaceTeam(teamId: string | null, projectId?: string | null): void {
    const ws = this.ws();
    if (!ws) return;
    const next: WorkspaceRecord = { ...ws, ...(projectId !== undefined ? { projectId } : {}) };
    if (teamId) next.teamId = teamId;
    else delete next.teamId;
    useWorkspaces.getState().replaceWorkspace(next);
    this.markRecordsChanged();
  }

  /** A permanently deleted team (2026-10-11): every arrangement bound to it is unbound and keeps its panels; a panel that
   * still names the team says it is gone and offers the team list. */
  async forgetTeam(teamId: string): Promise<void> {
    const st = useWorkspaces.getState();
    for (const ws of st.workspaces.filter((w) => w.teamId === teamId)) {
      const shown = docks.byWorkspace(ws.id);
      if (shown) { shown.setWorkspaceTeam(null); continue; }
      const next: WorkspaceRecord = { ...ws };
      delete next.teamId;
      try {
        const saved = await wsApi.put(next, ws.revision);
        useWorkspaces.getState().replaceWorkspace(saved);
      } catch {
        // that workspace shows the team as unavailable, with a way to unbind it
      }
    }
  }

  /** A new arrangement for one team: its board, conversation, map and the selected teammate's requests and records. */
  async openTeamLayout(team: { id: string; name: string; projectId?: string; roomId?: string }): Promise<void> {
    const existing = useWorkspaces.getState().workspaces.find((w) => w.teamId === team.id);
    if (existing) return this.switchTo(existing.id);
    // Three areas need room: below 1700 px the conversation and the changes share one tabbed area.
    const wide = ((this.win ?? globalThis).innerWidth ?? 1920) >= 1700;
    await this.createFromTemplate(wide ? 'team' : 'team-compact', team.name, team.projectId ?? null, { teamId: team.id, params: { team: { teamId: team.id }, conversation: team.roomId ? { roomId: team.roomId } : {}, canvas: { scope: `team:${team.id}` }, timeline: { teamId: team.id, view: 'activity' } } });
  }

  /** Sets the workspace's project. Following read views update; composers, editors and terminals do not move. */
  setWorkspaceProject(projectId: string | null): void {
    const ws = this.ws();
    if (!ws || ws.projectId === projectId) return;
    useWorkspaces.getState().replaceWorkspace({ ...ws, projectId });
    this.markRecordsChanged();
  }

  /**
   * Removes the arrangement only (recoverable). Its projects, files, sessions and drafts are untouched. A workspace window
   * showing it closes first (closing a window stops nothing); the main window then shows another workspace.
   */
  async remove(id: string): Promise<void> {
    const shown = docks.byWorkspace(id);
    if (shown && !shown.isMain) await docks.hooks?.close(shown.name);
    await this.flush();
    try {
      const payload = await wsApi.remove(id);
      const s = payload.state;
      const st = useWorkspaces.getState();
      const wasActive = st.activeId === id;
      useWorkspaces.setState({ workspaces: s.order.map((x) => s.workspaces.find((w) => w.id === x)).filter((w): w is WorkspaceRecord => !!w), order: s.order, removed: s.removed, snapshots: s.snapshots });
      if (wasActive && this.isMain) {
        // the next one not already shown in a workspace window
        const next = s.order.find((x) => !docks.byWorkspace(x) || docks.byWorkspace(x) === this);
        useWorkspaces.setState(state => ({ activeId: next, prefs: { ...state.prefs, activeWorkspaceId: next } }));
        if (next && next !== s.prefs.activeWorkspaceId) void wsApi.prefs({ activeWorkspaceId: next }).catch(() => undefined);
        const nws = this.ws();
        if (nws) await this.apply(nws);
        else this.applyEmpty();
      }
    } catch (err) {
      useApp.getState().toast(`The workspace could not be removed: ${(err as Error).message}`, 'danger');
    }
  }

  applyEmpty(): void {
    if (!this.api) return;
    this.applying++;
    try {
      this.api.clear();
    } finally {
      this.applying--;
    }
    this.syncMeta();
  }

  async restoreRemoved(id: string): Promise<void> {
    try {
      const ws = await wsApi.restoreRemoved(id);
      useWorkspaces.setState((s) => ({ removed: s.removed.filter((w) => w.id !== id) }));
      useWorkspaces.getState().replaceWorkspace(ws);
      await this.switchTo(ws.id);
    } catch (err) {
      useApp.getState().toast((err as Error).message, 'danger');
    }
  }

  async snapshot(name: string): Promise<void> {
    await this.flush();
    const ws = this.ws();
    if (!ws) return;
    try {
      const snap = await wsApi.snapshot(ws.id, name);
      useWorkspaces.setState((s) => ({ snapshots: [snap, ...s.snapshots] }));
      useApp.getState().toast(`Saved “${snap.name}”`, 'ok');
    } catch (err) {
      useApp.getState().toast(`The layout couldn’t be saved: ${(err as Error).message}`, 'danger');
    }
  }

  /** Puts a named snapshot's arrangement back (the current one is kept as a snapshot first). Layout only. */
  async restoreSnapshot(snapshotId: string): Promise<void> {
    await this.flush();
    try {
      const ws = await wsApi.restoreSnapshot(snapshotId);
      const payload = await wsApi.load();
      useWorkspaces.setState({ snapshots: payload.state.snapshots });
      useWorkspaces.getState().replaceWorkspace(ws);
      if (this.wsId() !== ws.id) this.bind(ws.id);
      await this.apply(ws);
    } catch (err) {
      useApp.getState().toast(`The saved layout couldn’t be restored: ${(err as Error).message}`, 'danger');
    }
  }

  // ---------------------------------------------------------------- panels

  /** A workspace's layout history in this window's shape: undo in portrait steps through portrait arrangements. */
  private histOf(id: string) {
    const key = `${id}:${this.form}`;
    let h = this.hist.get(key);
    if (!h) {
      h = { past: [], future: [] };
      this.hist.set(key, h);
    }
    return h;
  }

  private entry(): HistEntry | undefined {
    const s = this.serialize();
    if (!s) return undefined;
    return { layout: s.layout, panels: s.panels, key: JSON.stringify([s.layout, Object.keys(s.panels).sort()]) };
  }

  private scheduleHistory(): void {
    window.clearTimeout(this.histTimer);
    this.histTimer = window.setTimeout(() => {
      const ws = this.ws();
      if (!ws) return;
      const h = this.histOf(ws.id);
      const e = this.entry();
      if (!e || e.key === h.current?.key) return;
      if (Date.now() < this.quietUntil) {
        h.current = e;
        return;
      }
      if (h.current) h.past.push(h.current);
      if (h.past.length > HISTORY_MAX) h.past.shift();
      h.current = e;
      h.future = [];
      this.syncHistory();
    }, HISTORY_DELAY);
  }

  private syncHistory(): void {
    const ws = this.ws();
    const h = ws ? this.hist.get(`${ws.id}:${this.form}`) : undefined;
    this.ui({ history: { canUndo: !!h?.past.length, canRedo: !!h?.future.length } });
  }

  /** Layout undo (never text undo): the previous arrangement, with the panels it held. */
  async undo(): Promise<void> {
    const ws = this.ws();
    if (!ws) return;
    window.clearTimeout(this.histTimer);
    const h = this.histOf(ws.id);
    const prev = h.past.pop();
    if (!prev) return;
    if (h.current) h.future.push(h.current);
    h.current = prev;
    await this.applyEntry(ws, prev);
  }

  async redo(): Promise<void> {
    const ws = this.ws();
    if (!ws) return;
    window.clearTimeout(this.histTimer);
    const h = this.histOf(ws.id);
    const next = h.future.pop();
    if (!next) return;
    if (h.current) h.past.push(h.current);
    h.current = next;
    await this.applyEntry(ws, next);
  }

  private async applyEntry(ws: WorkspaceRecord, e: HistEntry): Promise<void> {
    const merged = withFormLayout({ ...ws, panels: e.panels }, this.form, e.layout);
    useWorkspaces.getState().replaceWorkspace(merged);
    // a panel back from history is no longer "recently closed"
    useWorkspaces.setState((s) => ({ closed: s.closed.filter((c) => !e.panels[c.record.id]) }));
    await this.apply(merged, { reuse: true, keepHistory: true, layout: e.layout });
    this.markRecordsChanged();
    this.syncHistory();
  }

  /**
   * A group in the main layout that is shown. (A group popped out to its own window leaves a hidden placeholder in
   * the layout, so that it can come back to the same place; nothing is ever put into that placeholder.)
   */
  private firstGridGroup(): DockviewGroupPanel | undefined {
    return this.api?.groups.find((g) => g.api.location.type === 'grid' && g.api.isVisible);
  }

  /**
   * Where a panel opened from another one goes (a file from the Explorer, a link in a note): into the group already
   * showing panels of its kind, else beside the source when there is room, else into the largest other group. It never
   * covers the panel it was opened from.
   */
  private placeNear(sourceId: string, type: string, minWidth: number): { referenceGroup?: DockviewGroupPanel; referencePanel?: string; direction: DockDirection } | undefined {
    const api = this.api;
    const src = api?.getPanel(sourceId);
    if (!api || !src) return this.defaultPosition(minWidth);
    const records = this.ws()?.panels ?? {};
    const srcLoc = src.api.location.type;
    const kind = api.panels.find((p) => p.id !== sourceId && records[p.id]?.type === type && p.group !== src.group && p.api.location.type !== 'popout');
    if (kind) return { referenceGroup: kind.group, direction: 'within' };
    const others = api.groups.filter((g) => g !== src.group && g.api.location.type === 'grid' && g.api.isVisible).sort((a, b) => b.api.width * b.api.height - a.api.width * a.api.height);
    if (srcLoc === 'grid') {
      const minHeight = panelType(type)?.minSize.height ?? 140;
      const here = splitDirection(src.group.api.width, src.group.api.height, minWidth, minHeight);
      if (here !== 'within' || !others.length) return { referencePanel: sourceId, direction: here === 'within' ? 'right' : here };
      return { referenceGroup: others[0]!, direction: splitDirection(others[0]!.api.width, others[0]!.api.height, minWidth, minHeight) };
    }
    // from a floating panel or another window: into the main layout
    if (others.length) return { referenceGroup: others[0]!, direction: 'within' };
    return this.defaultPosition(minWidth);
  }

  /**
   * Where a new panel goes when nothing says where: beside the focused group (or as a tab in it when the owner chose "tab" in
   * Settings, 2026-11-03), split the way that group's shape allows. "Floating" is handled by `open`.
   */
  private defaultPosition(minWidth: number, minHeight = 140): { referenceGroup?: DockviewGroupPanel; direction: DockDirection } | undefined {
    const api = this.api;
    if (!api || !api.panels.length) return undefined;
    let group = api.activeGroup;
    if (!group || group.api.location.type !== 'grid' || !group.api.isVisible) group = this.firstGridGroup();
    // everything else is floating or in its own window: the new panel starts the main layout again
    if (!group) return { direction: 'right' };
    if (useWorkspaces.getState().prefs.newTools === 'tab') return { referenceGroup: group, direction: 'within' };
    return { referenceGroup: group, direction: splitDirection(group.api.width, group.api.height, minWidth, minHeight) };
  }

  /** "Opened beside Canvas": where a tool opened with no place of its own went (2026-11-03), said briefly. */
  private sayWhere(position: { referenceGroup?: DockviewGroupPanel; direction: DockDirection } | undefined, floating: boolean, title: string): void {
    let where: string | undefined;
    if (floating) where = 'floating';
    else if (position?.referenceGroup) {
      const near = position.referenceGroup.activePanel?.title ?? 'the focused panel';
      where = position.direction === 'within' ? `as a tab with ${near}` : position.direction === 'below' ? `below ${near}` : position.direction === 'above' ? `above ${near}` : `beside ${near}`;
    } else if (position) where = 'in the main layout';
    if (where) useApp.getState().toast(`Opened ${title} ${where}.`, 'placement');
  }

  private addRecord(rec: PanelRecord, position: { referenceGroup?: DockviewGroupPanel; referencePanel?: string; direction: DockDirection } | undefined, inactive = false, extra: { initialWidth?: number; initialHeight?: number; floating?: { width: number; height: number } } = {}): void {
    const api = this.api;
    if (!api) return;
    const def = panelType(rec.type);
    const known = !!def && knownPanelType(rec.type);
    const opts: Record<string, unknown> = {
      id: rec.id,
      component: known ? rec.type : 'unavailable',
      title: titleOf(rec),
      params: {},
      renderer: 'always',
      minimumWidth: def?.minSize.width ?? 220,
      minimumHeight: def?.minSize.height ?? 140,
      inactive,
      ...(extra.initialWidth ? { initialWidth: extra.initialWidth } : {}),
      ...(extra.initialHeight ? { initialHeight: extra.initialHeight } : {}),
    };
    if (extra.floating) opts.floating = extra.floating;
    else if (position) opts.position = position.referencePanel ? { referencePanel: position.referencePanel, direction: position.direction } : position.referenceGroup ? { referenceGroup: position.referenceGroup, direction: position.direction } : { direction: position.direction === 'within' ? 'right' : position.direction };
    api.addPanel(opts as unknown as Parameters<DockviewApi['addPanel']>[0]);
  }

  private findPanel(pred: (rec: PanelRecord) => boolean): string | undefined {
    const ws = this.ws();
    const api = this.api;
    if (!ws || !api) return undefined;
    const active = api.activePanel?.id;
    const ids = api.panels.map((p) => p.id).filter((id) => ws.panels[id] && pred(ws.panels[id]!));
    return ids.includes(active ?? '') ? active : ids[ids.length - 1];
  }

  /**
   * Opens a panel, or focuses the one already showing it: a directory panel (one per workspace unless "Open another")
   * or the panel showing the same resource. `params` are references; opening never starts or sends anything.
   */
  /**
   * The Changes inspector for a team's task (2026-10-10): the task becomes the team's selection, and an inspector in
   * this workspace that follows the team shows it; otherwise one opens pinned to that task. Opening changes nothing.
   */
  openChanges(teamId: string, taskId: string, ownerId?: string): string | undefined {
    useWorkspaces.getState().setTeamTask(teamId, taskId, ownerId);
    const following = this.ws()?.teamId === teamId ? this.findPanel((r) => r.type === 'integration' && r.context.mode === 'follow') : undefined;
    if (following) { this.setParams(following, { teamId, taskId }); this.focus(following); return following; }
    return this.open('integration', { teamId, taskId }, { context: { mode: 'pinned' } });
  }

  /**
   * A file from the navigation (2026-10-11): into the group already showing files of that kind, else wherever a new
   * panel goes. An open file is focused, and an empty editor waiting for a file takes it; nothing is opened twice.
   */
  openFile(root: string, path: string, kind: 'editor' | 'media' = 'editor'): string | undefined {
    const records = this.ws()?.panels ?? {};
    const near = this.api?.panels.find((p) => records[p.id]?.type === kind && p.api.location.type === 'grid' && p.group.api.isVisible);
    return this.open(kind, { root, path }, near ? { position: { referenceGroup: near.group, direction: 'within' } } : {});
  }

  open(type: string, params: PanelParams = {}, opts: { another?: boolean; context?: PanelContext; position?: { referencePanel?: string; referenceGroup?: DockviewGroupPanel; direction: DockDirection }; floating?: boolean; share?: number; inactive?: boolean; from?: string } = {}): string | undefined {
    const api = this.api;
    const ws = this.ws();
    const def = panelType(type);
    // a tool of a module that is switched off (upgrade plan 1.10) opens nowhere, whoever asked: a command, a link, a drop.
    // By its parameters where the tool says by them (5.2): a team's map is the core's, the Canvas is its module's
    const off = panelModuleOff(type, params);
    if (off) {
      useApp.getState().toast(moduleOffNote(off), 'warn');
      return undefined;
    }
    // Home is showing in the main window (2026-11-09): the bell, a notice or the palette opened nothing while no workspace
    // was up. The last workspace comes back first and the panel opens in it; the caller gets no panel id, as when nothing
    // could open. Once the workspace is back this branch is not taken again. With no workspace at all (a new install: the
    // navigation's entries did nothing from Home, package T2), a new Empty one is made first, as a click on Home does.
    if (def && this.isMain && !useWorkspaces.getState().activeId) {
      const back = useWorkspaces.getState().workspaces.length ? this.showLastWorkspace() : this.showForHome(null);
      void back.then((ready) => { if (ready && useWorkspaces.getState().activeId) this.open(type, params, opts); });
      return undefined;
    }
    if (!api || !ws || !def) return undefined;
    // A palette or library open carries no session. Bind only to a conversation still open
    // in this workspace. Team follow mode, an explicit context and a requested new copy win.
    const focus = type.startsWith('managed-') && !ws.teamId && !opts.context && !opts.another && params.sessionId === undefined
      ? useWorkspaces.getState().convoFocus[ws.id] : undefined;
    const fromConversation = focus && Object.values(ws.panels).some(p => p.type === 'conversation'
      && typeof p.params.sessionKey === 'string' && p.params.sessionKey.endsWith(`:${focus}`));
    const parsed = def.parse(fromConversation ? { ...params, sessionId: focus } : params);
    if (!opts.another) {
      let existing: string | undefined;
      // A New agent panel owns a draft. Opening another destination must never retarget that draft or
      // reuse its idempotency key. Match the requested fields only, without applying parser defaults.
      if (type === 'new-managed') {
        const requested = params.projectId ?? ws.projectId;
        existing = this.findPanel(r => r.type === type && !r.params.createdSessionId && !r.params.createIntent
          && (requested == null || r.params.projectId === requested)
          && ['provider', 'localRuntime', 'localEndpoint', 'localModel', 'brief'].every(k => params[k] === undefined || r.params[k] === parsed[k]));
      } else if (def.multiplicity === 'directory') existing = this.findPanel((r) => r.type === type);
      else if (def.resourceKey) {
        const key = def.resourceKey(parsed);
        if (key) {
          existing = this.findPanel((r) => r.type === type && def.resourceKey!(def.parse(r.params)) === key);
          // no panel shows it yet: an empty one of that kind (an Editor waiting for a file) takes it
          if (!existing) existing = this.findPanel((r) => r.type === type && !def.resourceKey!(def.parse(r.params)));
        } else existing = this.findPanel((r) => r.type === type && !def.resourceKey!(def.parse(r.params)));
      } else existing = this.findPanel((r) => r.type === type && Object.keys(params).length === 0);
      if (existing) {
        if (type !== 'new-managed' && (Object.keys(params).length || (fromConversation && !ws.panels[existing]?.params.sessionId))) this.setParams(existing, parsed);
        this.focus(existing);
        return existing;
      }
    }
    if (Object.keys(ws.panels).length >= WS_LIMITS.panels) {
      useApp.getState().toast(`A workspace holds at most ${WS_LIMITS.panels} panels.`, 'warn');
      return undefined;
    }
    const id = newPanelId();
    // In a team-bound workspace an agent panel opened without a conversation follows the selected teammate.
    const ctx: PanelContext = opts.context ?? (type.startsWith('managed-') && !parsed.sessionId && ws.teamId && def.contexts.includes('follow') ? { mode: 'follow' } : { mode: def.defaultContext });
    const rec: PanelRecord = { id, type, params: parsed, context: ctx.mode === 'pinned' && ctx.projectId === undefined && ws.projectId ? { ...ctx, projectId: ws.projectId } : ctx, createdAt: now() };
    this.setRecords((w) => ({ ...w, panels: { ...w.panels, [id]: rec } }));
    // opened with no place of its own (the navigation, the palette, "Add a tool"): the owner’s preference, then a short toast
    const auto = !opts.position && !opts.from && !opts.floating && !opts.inactive && api.panels.length > 0;
    if (auto && useWorkspaces.getState().prefs.newTools === 'floating') opts = { ...opts, floating: true };
    const position = opts.position ?? (opts.from ? this.placeNear(opts.from, type, def.minSize.width) : this.defaultPosition(def.minSize.width, def.minSize.height));
    if (auto) this.sayWhere(position, !!opts.floating, titleOf(rec));
    const size: { initialWidth?: number; initialHeight?: number } = {};
    if (opts.share && position?.direction && position.direction !== 'within') {
      const area = this.areaSize();
      if (position.direction === 'right' || position.direction === 'left') size.initialWidth = Math.max(def.minSize.width, Math.round(area.width * opts.share));
      else size.initialHeight = Math.max(def.minSize.height, Math.round(area.height * opts.share));
    }
    if (opts.floating) {
      const area = this.areaSize();
      this.addRecord(rec, undefined, !!opts.inactive, { floating: { width: Math.min(area.width - 40, Math.max(def.minSize.width, def.defaultSize?.width ?? 520)), height: Math.min(area.height - 40, Math.max(def.minSize.height, def.defaultSize?.height ?? 380)) } });
    } else this.addRecord(rec, position, !!opts.inactive, size);
    this.markRecordsChanged();
    return id;
  }

  private areaSize(): { width: number; height: number } {
    const api = this.api;
    return { width: api?.width || 1200, height: api?.height || 800 };
  }

  /** Re-adds a closed panel with its record (context and references) as it was. */
  reopen(rec: PanelRecord, near?: { panelId: string; direction: DockDirection }): string | undefined {
    const api = this.api;
    const ws = this.ws();
    if (!api || !ws) return undefined;
    const def = panelType(rec.type);
    if (def?.resourceKey) {
      const key = def.resourceKey(def.parse(rec.params));
      const existing = key ? this.findPanel((r) => r.type === rec.type && def.resourceKey!(def.parse(r.params)) === key) : undefined;
      if (existing) {
        this.focus(existing);
        return existing;
      }
    }
    // a panel id shown in another window is not used twice
    const id = ws.panels[rec.id] || docks.byPanel(rec.id) ? newPanelId() : rec.id;
    const r = { ...rec, id };
    this.setRecords((w) => ({ ...w, panels: { ...w.panels, [id]: r } }));
    const pos = near && api.getPanel(near.panelId) ? { referencePanel: near.panelId, direction: near.direction } : this.defaultPosition(def?.minSize.width ?? 260, def?.minSize.height ?? 140);
    this.addRecord(r, pos);
    this.markRecordsChanged();
    return id;
  }

  async reopenClosed(closedId?: string): Promise<void> {
    const st = useWorkspaces.getState();
    const ws = this.ws();
    const c = closedId ? st.closed.find((x) => x.id === closedId) : st.closed.find((x) => x.workspaceId === ws?.id) ?? st.closed[0];
    if (!c) return;
    useWorkspaces.setState((s) => ({ closed: s.closed.filter((x) => x.id !== c.id) }));
    void wsApi.takeClosed(c.id).catch(() => undefined);
    this.reopen(c.record, c.near);
  }

  focus(panelId: string): void {
    const panel = this.api?.getPanel(panelId);
    if (!panel) return;
    panel.api.setActive();
    const loc = panel.api.location;
    if (loc.type === 'popout') {
      try {
        loc.getWindow().focus();
      } catch {
        // the window is closing
      }
    }
  }

  setParams(panelId: string, patch: PanelParams): void {
    const ws = this.ws();
    const rec = ws?.panels[panelId];
    if (!ws || !rec) return;
    const def = panelType(rec.type);
    const next = def ? def.parse({ ...rec.params, ...patch }) : { ...rec.params, ...patch };
    if (JSON.stringify(next) === JSON.stringify(rec.params)) return;
    this.setRecords((w) => ({ ...w, panels: { ...w.panels, [panelId]: { ...rec, params: next } } }));
    this.refreshTitle(panelId);
    this.markRecordsChanged();
  }

  setContext(panelId: string, ctx: PanelContext): void {
    useWorkspaces.getState().setPanelContext(panelId, ctx, this.wsId());
    this.markRecordsChanged();
  }

  /** A panel's own title (set by the panel, e.g. a conversation's name); falls back to its type's. */
  setTitle(panelId: string, title: string): void {
    titles.set(panelId, title);
    // refreshTitle compares with the tab's own title, so repeating this is cheap; the tab may not exist yet
    this.refreshTitle(panelId);
  }

  private refreshTitle(panelId: string): void {
    const panel = this.api?.getPanel(panelId);
    const rec = this.ws()?.panels[panelId];
    if (!panel || !rec) return;
    const t = (titles.get(panelId) ?? titleOf(rec)).slice(0, 120);
    if (panel.title !== t) panel.api.setTitle(t);
  }

  /** A panel with unsaved work registers a guard: closing it asks first (save, keep as a recoverable draft, discard). */
  registerGuard(panelId: string, guard: Guard): () => void {
    guards.set(panelId, guard);
    return () => {
      if (guards.get(panelId) === guard) guards.delete(panelId);
    };
  }

  /** Closes the view. It never stops an agent, ends a terminal or deletes a note; the panel can be reopened. */
  async close(panelId: string): Promise<void> {
    const panel = this.api?.getPanel(panelId);
    if (!panel) return;
    const guard = guards.get(panelId);
    if (guard && !(await guard())) return;
    this.closingOk.add(panelId);
    panel.api.close();
  }

  private panelRemoved(panel: IDockviewPanel): void {
    const ws = this.ws();
    const rec = ws?.panels[panel.id];
    guards.delete(panel.id);
    this.closingOk.delete(panel.id);
    titles.delete(panel.id);
    if (!ws || !rec) return;
    this.setRecords((w) => {
      const panels = { ...w.panels };
      delete panels[panel.id];
      return { ...w, panels };
    });
    this.recordsChanged = true;
    if (this.moving.has(panel.id)) {
      this.moving.delete(panel.id);
      return;
    }
    // remembered for "Reopen closed panel" with its context and references (its resources were never touched)
    const neighbour = panel.group?.panels.find((p) => p.id !== panel.id);
    void wsApi
      .pushClosed({ workspaceId: ws.id, title: panel.title ?? titleOf(rec), record: rec, ...(neighbour ? { near: { panelId: neighbour.id, direction: 'within' as const } } : {}) })
      .then((c) => useWorkspaces.setState((s) => ({ closed: [c, ...s.closed.filter((x) => x.record.id !== rec.id)].slice(0, WS_LIMITS.closed) })))
      .catch(() => undefined);
  }

  /** True when splitting makes sense: the panel shares its group (alone, it can only move toward a neighbour). */
  canSplit(panelId: string): boolean {
    const panel = this.api?.getPanel(panelId);
    return !!panel && panel.group.panels.length > 1;
  }

  /**
   * Splits a panel out of its group into a new group on that side, keeping the same panel and resource. A panel alone
   * in its group moves instead, past the neighbouring group on that side (nothing happens at the layout's edge).
   */
  split(panelId: string, direction: Exclude<DockDirection, 'within'>): void {
    const api = this.api;
    const panel = api?.getPanel(panelId);
    if (!api || !panel) return;
    const position = direction === 'right' ? 'right' : direction === 'left' ? 'left' : direction === 'above' ? 'top' : 'bottom';
    if (panel.group.panels.length === 1) {
      if (panel.group.api.location.type !== 'grid') return;
      const nav = direction === 'above' ? 'up' : direction === 'below' ? 'down' : direction;
      const neighbour = api.adjacentGroupInDirection(panel.group, nav) as DockviewGroupPanel | undefined;
      if (neighbour) panel.group.api.moveTo({ group: neighbour, position });
      return;
    }
    panel.api.moveTo({ group: panel.group, position });
  }

  /** Floats a panel within the window (its titlebar stays reachable), or docks a floating one back into the grid. */
  toggleFloat(panelId: string): void {
    const api = this.api;
    const panel = api?.getPanel(panelId);
    if (!api || !panel) return;
    const loc = panel.api.location.type;
    if (loc === 'popout' && this.windowPanels(panel.group).length === 1) {
      // its window closes and Dockview puts the group back where it came from
      this.closePopoutWindow(panel.group);
      return;
    }
    if (loc === 'floating' || loc === 'popout') {
      const target = this.firstGridGroup();
      if (target) panel.api.moveTo({ group: target, position: 'center' });
      else panel.group.api.moveTo({ position: 'right' });
      return;
    }
    const area = this.areaSize();
    const def = panelType(this.ws()?.panels[panelId]?.type ?? '');
    const width = Math.min(area.width - 60, Math.max(def?.minSize.width ?? 320, Math.round(area.width * 0.42)));
    const height = Math.min(area.height - 60, Math.max(def?.minSize.height ?? 220, Math.round(area.height * 0.55)));
    api.addFloatingGroup(panel, { width, height, x: Math.round((area.width - width) / 2), y: Math.round((area.height - height) / 3) });
  }

  /** Moves a panel into its own native window (app-owned; same resources, nothing duplicated). */
  async popout(panelId: string): Promise<void> {
    const api = this.api;
    const panel = api?.getPanel(panelId);
    if (!api || !panel) return;
    if (panel.api.location.type === 'popout') {
      this.focus(panelId);
      return;
    }
    if (!desktop.canPopout) {
      useApp.getState().toast('Panels open in their own windows once the Lattice Aspect desktop app is updated. It stays here for now.', 'warn');
      return;
    }
    if (!docks.panelWindowRoom()) return;
    const ok = await api.addPopoutGroup(panel, { popoutUrl: POPOUT_URL });
    if (!ok) useApp.getState().toast('The panel couldn’t open in a new window, so it stays here.', 'warn');
  }

  /** Moves a panel's whole group (every tab beside it) into a new native window (2026-10-27, multi-monitor). */
  async popoutGroup(panelId: string): Promise<void> {
    const api = this.api;
    const panel = api?.getPanel(panelId);
    if (!api || !panel) return;
    if (panel.api.location.type === 'popout') return this.focus(panelId);
    if (!desktop.canPopout) return this.popout(panelId);
    if (!docks.panelWindowRoom()) return;
    const ok = await api.addPopoutGroup(panel.group, { popoutUrl: POPOUT_URL });
    if (!ok) useApp.getState().toast('The group couldn’t open in a new window, so it stays here.', 'warn');
  }

  /**
   * The panel windows open now, one entry each: a group to move tabs into, and a label (its tabs' titles). A window that
   * holds a split grid is listed once, by its first group.
   */
  panelWindows(): Array<{ groupId: string; name: string; label: string; panels: string[] }> {
    const api = this.api;
    if (!api) return [];
    const byWindow = new Map<string, { groupId: string; name: string; panels: string[]; titles: string[] }>();
    for (const g of api.groups) {
      const name = popoutName(g);
      if (!name) continue;
      const e = byWindow.get(name) ?? { groupId: g.id, name, panels: [], titles: [] };
      for (const p of g.panels) {
        e.panels.push(p.id);
        e.titles.push(p.title ?? '');
      }
      byWindow.set(name, e);
    }
    return [...byWindow.values()].map((e) => ({ groupId: e.groupId, name: e.name, panels: e.panels, label: windowLabel(e.titles) }));
  }

  /** Moves a tab into another panel window as a tab there (reattaching it to a window that already exists). */
  moveToWindow(panelId: string, groupId: string): void {
    const api = this.api;
    const panel = api?.getPanel(panelId);
    const target = api?.getGroup(groupId) as DockviewGroupPanel | undefined;
    if (!api || !panel || !target || panel.group === target) return;
    panel.api.moveTo({ group: target, position: 'center' });
    this.focus(panelId);
  }

  /** Brings one tab from its window into the main window; the window stays while other tabs remain in it. */
  returnToMain(panelId: string): void {
    const panel = this.api?.getPanel(panelId);
    if (!panel || panel.api.location.type !== 'popout') return;
    if (this.windowPanels(panel.group).length === 1) {
      this.closePopoutWindow(panel.group);
      return;
    }
    const target = this.firstGridGroup();
    if (target) panel.api.moveTo({ group: target, position: 'center' });
    else panel.group.api.moveTo({ position: 'right' });
  }

  /** Brings every tab of a panel's window back into the main window (the window closes; nothing else does). */
  returnWindow(panelId: string): void {
    const panel = this.api?.getPanel(panelId);
    if (panel && panel.api.location.type === 'popout') this.closePopoutWindow(panel.group);
  }

  /** Every panel in the same native window as this group (one group, or a split grid of them). */
  windowPanels(group: DockviewGroupPanel): string[] {
    const name = popoutName(group);
    if (!name) return group.panels.map((p) => p.id);
    return (this.api?.groups ?? []).filter((g) => popoutName(g) === name).flatMap((g) => g.panels.map((p) => p.id));
  }

  /** Every panel in its own window comes back to where it was in the layout (its window closes). */
  bringBackPopouts(): void {
    const api = this.api;
    if (!api) return;
    for (const g of [...api.groups]) if (g.api.location.type === 'popout') this.closePopoutWindow(g);
  }

  /**
   * Moves focus to the nearest group that way in this window (Ctrl+Alt+Shift+Arrow, 2026-11-03): its grid and floating
   * groups as they are drawn now. Nothing moves; at the edge nothing happens.
   */
  focusGroup(direction: Exclude<DockDirection, 'within'>): void {
    const api = this.api;
    const from = api?.activeGroup;
    if (!api || !from) return;
    const box = (g: DockviewGroupPanel): GroupBox => {
      const r = g.element.getBoundingClientRect();
      return { x: r.left, y: r.top, w: r.width, h: r.height };
    };
    const others = api.groups.filter((g) => g !== from && g.api.location.type !== 'popout' && g.panels.length).map((g) => ({ id: g.id, box: box(g) }));
    const to = neighbourGroup(box(from), others, direction);
    const target = to ? api.getGroup(to) : undefined;
    if (target?.activePanel) this.focus(target.activePanel.id);
  }

  private closePopoutWindow(group: DockviewGroupPanel): void {
    const loc = group.api.location as { type: string; getWindow?: () => Window };
    try {
      const win = loc.getWindow?.();
      if (win && !win.closed) {
        win.close();
        return;
      }
    } catch {
      // the window is already going
    }
    const target = this.firstGridGroup();
    if (target) group.api.moveTo({ group: target, position: 'center' });
    else group.api.moveTo({ position: 'right' });
  }

  /** Focus: enlarges a panel, keeping its exact previous arrangement to restore. A floating one fills the area. */
  toggleFocus(panelId?: string): void {
    const api = this.api;
    if (!api) return;
    if (api.hasMaximizedGroup()) {
      api.exitMaximizedGroup();
      return;
    }
    if (this.focusedFloat) {
      const g = api.getGroup(this.focusedFloat.groupId) as DockviewGroupPanel | undefined;
      const box = this.focusedFloat.box;
      this.focusedFloat = undefined;
      const panel = g?.activePanel;
      if (g && panel && g.api.location.type === 'floating') api.addFloatingGroup(panel, box);
      return;
    }
    const panel = panelId ? api.getPanel(panelId) : api.activePanel;
    if (!panel) return;
    const loc = panel.api.location.type;
    if (loc === 'grid') api.maximizeGroup(panel);
    else if (loc === 'floating') {
      const el = panel.group.element.getBoundingClientRect();
      const host = (panel.group.element.closest('.dv-dockview') as HTMLElement | null)?.getBoundingClientRect();
      this.focusedFloat = { groupId: panel.group.id, box: { x: Math.round(el.left - (host?.left ?? 0)), y: Math.round(el.top - (host?.top ?? 0)), width: Math.round(el.width), height: Math.round(el.height) } };
      const area = this.areaSize();
      api.addFloatingGroup(panel, { x: 8, y: 8, width: area.width - 16, height: area.height - 16 });
    } else this.focus(panel.id);
  }

  /**
   * Moves a panel to another workspace: the same record (and so the same session, file or terminal), removed here and
   * added there. Nothing is cloned or retargeted.
   */
  async moveToWorkspace(panelId: string, targetId: string): Promise<void> {
    const st = useWorkspaces.getState();
    const ws = this.ws();
    const rec = ws?.panels[panelId];
    const target = st.workspaces.find((w) => w.id === targetId);
    const panel = this.api?.getPanel(panelId);
    if (!ws || !rec || !target || !panel || target.id === ws.id) return;
    if (Object.keys(target.panels).length >= WS_LIMITS.panels) {
      useApp.getState().toast(`“${target.name}” already holds ${WS_LIMITS.panels} panels.`, 'warn');
      return;
    }
    // shown in another window (2026-11-03): it leaves this window and joins that one, the same record
    const live = docks.byWorkspace(targetId);
    if (live && live !== this) {
      this.moving.add(panelId);
      panel.api.close();
      await this.flush();
      live.receive(rec);
      useApp.getState().toast(`Moved to “${target.name}”`, 'ok');
      return;
    }
    const moved: WorkspaceRecord = { ...target, panels: { ...target.panels, [rec.id]: rec }, layout: appendToLayout(target.layout, rec, titleOf(rec)), ...(target.portraitLayout ? { portraitLayout: appendToLayout(target.portraitLayout, rec, titleOf(rec)) } : {}) };
    try {
      const saved = await wsApi.put(moved, target.revision);
      useWorkspaces.getState().replaceWorkspace(saved);
    } catch (err) {
      useApp.getState().toast(`The panel could not be moved: ${(err as Error).message}. It stays here.`, 'danger');
      return;
    }
    // only now that it is safely there, it leaves this workspace
    this.moving.add(panelId);
    panel.api.close();
    await this.flush();
    useApp.getState().toast(`Moved to “${target.name}”`, 'ok');
  }

  /** A panel moved here from another window's workspace: the same record (so the same session, file or terminal). */
  receive(rec: PanelRecord): void {
    if (!this.api || !this.ws()) return;
    const def = panelType(rec.type);
    this.setRecords((w) => ({ ...w, panels: { ...w.panels, [rec.id]: rec } }));
    this.addRecord(rec, this.defaultPosition(def?.minSize.width ?? 260, def?.minSize.height ?? 140));
    this.markRecordsChanged();
    this.focus(rec.id);
  }

  /** Brings misplaced panels back into view and redocks popouts; nothing is removed. */
  recover(): void {
    const api = this.api;
    if (!api) return;
    if (api.hasMaximizedGroup()) api.exitMaximizedGroup();
    this.focusedFloat = undefined;
    this.bringBackPopouts();
    const area = this.areaSize();
    for (const g of [...api.groups]) {
      if (g.api.location.type !== 'floating') continue;
      const panel = g.activePanel ?? g.panels[0];
      if (!panel) continue;
      const width = Math.min(area.width - 40, Math.max(320, g.api.width));
      const height = Math.min(area.height - 40, Math.max(200, g.api.height));
      api.addFloatingGroup(panel, { x: 20, y: 20, width, height });
    }
    const ws = this.ws();
    if (ws) {
      const shown = new Set(api.panels.map((p) => p.id));
      for (const rec of Object.values(ws.panels)) if (!shown.has(rec.id)) this.addRecord(rec, this.firstGridGroup() ? { referenceGroup: this.firstGridGroup()!, direction: 'within' } : undefined);
    }
    this.markDirty();
    useApp.getState().toast('Every panel is back in view.', 'ok');
  }

  /** A safe arrangement: every panel as a tab in one group (nothing closed, nothing lost). */
  arrangeAsTabs(): void {
    const api = this.api;
    const ws = this.ws();
    if (!api || !ws) return;
    this.applying++;
    try {
      api.clear();
      let first: string | undefined;
      for (const rec of Object.values(ws.panels)) {
        this.addRecord(rec, first ? { referencePanel: first, direction: 'within' } : undefined, true);
        first = first ?? rec.id;
      }
    } finally {
      this.applying--;
    }
    this.markDirty();
    this.scheduleHistory();
    this.syncMeta();
  }

  activeRecord(): PanelRecord | undefined {
    const id = this.api?.activePanel?.id;
    return id ? this.ws()?.panels[id] : undefined;
  }

  locationOf(panelId: string): 'grid' | 'floating' | 'popout' | undefined {
    const t = this.api?.getPanel(panelId)?.api.location.type;
    return t === 'grid' || t === 'floating' || t === 'popout' ? t : undefined;
  }

  /** Updates the store's counts for the library and the top bar. */
  syncMeta(): void {
    const api = this.api;
    const ws = this.ws();
    const openTypes: Record<string, number> = {};
    if (api && ws) for (const p of api.panels) {
      const t = ws.panels[p.id]?.type;
      if (t) openTypes[t] = (openTypes[t] ?? 0) + 1;
    }
    this.ui({ openTypes, popouts: api ? api.groups.filter((g) => g.api.location.type === 'popout').length : 0, maximized: api?.hasMaximizedGroup() ?? false });
    this.syncHistory();
  }
}

/** Adds a panel to a stored (not shown) arrangement: as a tab in its first group, or as its only panel. */
export function appendToLayout(layout: SerializedLayout | null, rec: PanelRecord, title: string): SerializedLayout {
  const entry = { id: rec.id, contentComponent: rec.type, title, params: {} };
  if (!layout) {
    return { grid: { root: { type: 'branch', data: [{ type: 'leaf', data: { id: `g_${rand()}`, views: [rec.id], activeView: rec.id }, size: 1000 }], size: 700 }, width: 1000, height: 700, orientation: 'HORIZONTAL' }, panels: { [rec.id]: entry } };
  }
  const copy = JSON.parse(JSON.stringify(layout)) as SerializedLayout;
  const findLeaf = (n: SerializedLayout['grid']['root']): { views: string[]; activeView?: string } | undefined => {
    if (n.type === 'leaf') return n.data as { views: string[]; activeView?: string };
    for (const c of n.data as Array<SerializedLayout['grid']['root']>) {
      const f = findLeaf(c);
      if (f) return f;
    }
    return undefined;
  };
  const leaf = findLeaf(copy.grid.root);
  if (!leaf) return appendToLayout(null, rec, title);
  leaf.views.push(rec.id);
  leaf.activeView = rec.id;
  copy.panels[rec.id] = entry;
  return copy;
}

/** The frame name of the native window a group is in, or undefined in the main window. */
export interface GroupBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * The group to move focus to from `from` in a direction: of the groups lying past its edge that way, the closest, where
 * one beside it (overlapping across) beats one off to the side. Groups drawn at no size (behind a focused panel) are
 * left out.
 */
export function neighbourGroup(from: GroupBox, groups: ReadonlyArray<{ id: string; box: GroupBox }>, direction: Exclude<DockDirection, 'within'>): string | undefined {
  const horizontal = direction === 'left' || direction === 'right';
  const sign = direction === 'right' || direction === 'below' ? 1 : -1;
  const centre = (b: GroupBox) => (horizontal ? { a: b.x + b.w / 2, c: b.y + b.h / 2 } : { a: b.y + b.h / 2, c: b.x + b.w / 2 });
  const here = centre(from);
  let best: { id: string; score: number } | undefined;
  for (const g of groups) {
    const b = g.box;
    if (b.w < 2 || b.h < 2) continue;
    const there = centre(b);
    if ((there.a - here.a) * sign <= 1) continue;
    // the gap along the way, and how far apart across (none when they overlap across)
    const gap = horizontal ? (sign > 0 ? b.x - (from.x + from.w) : from.x - (b.x + b.w)) : sign > 0 ? b.y - (from.y + from.h) : from.y - (b.y + b.h);
    const across = horizontal ? Math.max(0, Math.max(from.y, b.y) - Math.min(from.y + from.h, b.y + b.h)) : Math.max(0, Math.max(from.x, b.x) - Math.min(from.x + from.w, b.x + b.w));
    const score = Math.max(0, gap) + across * 4 + Math.abs(there.c - here.c) * 0.01;
    if (!best || score < best.score) best = { id: g.id, score };
  }
  return best?.id;
}

function popoutName(g: DockviewGroupPanel): string | undefined {
  const loc = g.api.location as { type: string; getWindow?: () => Window };
  if (loc.type !== 'popout') return undefined;
  try {
    return loc.getWindow?.().name || undefined;
  } catch {
    return undefined;
  }
}

/** The workspace a click on Home opens in: the most recently changed one that `taken` does not rule out (shown elsewhere). */
export function homeWorkspace(workspaces: readonly WorkspaceRecord[], taken: (w: WorkspaceRecord) => boolean): WorkspaceRecord | undefined {
  return [...workspaces].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).find((w) => !taken(w));
}

// ---------------------------------------------------------------- every window's dock, and which one a call is for

/** What the workspace windows (ownWindows.ts) do for the docks: close a window, save the list of windows. */
interface WindowHooks {
  close(name: string): Promise<void>;
  changed(): void;
}

class Docks {
  readonly main = new DockController('main');
  private others = new Map<string, DockController>();
  private last?: DockController;
  /** The window used last itself: a panel window's, where a toast for what was done there is shown. */
  private lastWin?: Window;
  hooks?: WindowHooks;

  all(): DockController[] {
    return [this.main, ...this.others.values()];
  }

  /** The workspace windows' docks (not the main window's). */
  windows(): DockController[] {
    return [...this.others.values()];
  }

  get(name: string): DockController | undefined {
    return name === 'main' ? this.main : this.others.get(name);
  }

  create(name: string): DockController {
    const c = new DockController(name);
    this.others.set(name, c);
    return c;
  }

  drop(name: string): void {
    const c = this.others.get(name);
    if (!c) return;
    c.detach();
    this.others.delete(name);
    if (this.last === c) this.last = undefined;
    useWorkspaces.getState().dropWin(name);
  }

  /** The dock of the window used last (a click, a key, the window coming forward): the main window's by default. */
  current(): DockController {
    const c = this.last;
    return c && (c === this.main || this.others.get(c.name) === c) ? c : this.main;
  }

  /** The window used last (the main window, a workspace window or a panel window), while it is open. */
  lastWindow(): Window {
    const w = this.lastWin;
    try {
      return w && !w.closed ? w : window;
    } catch {
      return window;
    }
  }

  /**
   * Whether one more panel window may open (2026-11-03): at most WS_LIMITS.popouts across every window, as the desktop app
   * allows. At the limit it says so, instead of the window being refused without a word.
   */
  panelWindowRoom(): boolean {
    const names = new Set<string>();
    for (const c of this.all()) for (const g of c.api?.groups ?? []) {
      const n = popoutName(g);
      if (n) names.add(n);
    }
    if (names.size < WS_LIMITS.popouts) return true;
    useApp.getState().toast(`At most ${WS_LIMITS.popouts} panel windows can be open at a time. Move a panel back to its window first (its tab menu, Move to the main window), or move this one into a panel window already open.`, 'warn');
    return false;
  }

  /** Watches a window (a dock's own, or one of its panel windows) so that using it makes that dock the current one. */
  track(win: Window, c: DockController): () => void {
    const mark = () => {
      this.last = c;
      this.lastWin = win;
    };
    win.addEventListener('pointerdown', mark, true);
    win.addEventListener('keydown', mark, true);
    win.addEventListener('focus', mark);
    return () => {
      win.removeEventListener('pointerdown', mark, true);
      win.removeEventListener('keydown', mark, true);
      win.removeEventListener('focus', mark);
    };
  }

  byPanel(id: string): DockController | undefined {
    const all = this.all();
    // getPanel?.: a controller whose api is not Dockview's (a test stand-in) falls through to the workspace record
    return all.find((c) => !!c.api?.getPanel?.(id)) ?? all.find((c) => !!c.ws()?.panels[id]);
  }

  byWorkspace(id: string): DockController | undefined {
    return this.all().find((c) => c.wsId() === id);
  }

  byGroup(group: DockviewGroupPanel): DockController | undefined {
    return this.all().find((c) => !!c.api?.groups.includes(group));
  }

  /**
   * True when this workspace holds a panel id that a workspace shown in another window also holds (an imported copy of
   * one): calls find a panel by its id, so the two are never shown at once.
   */
  sharesPanels(ws: WorkspaceRecord, except: DockController): boolean {
    const ids = Object.keys(ws.panels);
    return this.all().some((c) => c !== except && c.wsId() !== ws.id && ids.some((id) => !!c.ws()?.panels[id]));
  }

  freeze(): Promise<void> {
    return Promise.all(this.all().map((c) => c.freeze())).then(() => undefined);
  }
}

export const docks = new Docks();

type C = DockController;
/** The dock holding this panel, else the current one. */
const forPanel = (id?: string): C => (id ? docks.byPanel(id) : undefined) ?? docks.current();

/**
 * The dock every caller uses: each call goes to the window it is about. A call naming a panel goes to the window holding
 * that panel; one naming a workspace goes to the window showing it; anything else (the palette, the navigation, a
 * shortcut, a toast's link) goes to the window used last.
 */
export const dock = {
  /** The current window's Dockview. */
  get api(): DockviewApi | undefined {
    return docks.current().api;
  },
  attach: (api: DockviewApi) => docks.main.attach(api),
  open: (...a: Parameters<C['open']>) => {
    const o = a[2] ?? {};
    const by = o.from ?? o.position?.referencePanel;
    const c = by ? forPanel(by) : o.position?.referenceGroup ? (docks.byGroup(o.position.referenceGroup) ?? docks.current()) : docks.current();
    return c.open(...a);
  },
  openFile: (...a: Parameters<C['openFile']>) => docks.current().openFile(...a),
  openChanges: (...a: Parameters<C['openChanges']>) => docks.current().openChanges(...a),
  reopenClosed: (...a: Parameters<C['reopenClosed']>) => docks.current().reopenClosed(...a),
  focus: (panelId: string) => forPanel(panelId).focus(panelId),
  close: (panelId: string) => forPanel(panelId).close(panelId),
  setParams: (panelId: string, patch: PanelParams) => forPanel(panelId).setParams(panelId, patch),
  setContext: (panelId: string, ctx: PanelContext) => forPanel(panelId).setContext(panelId, ctx),
  setTitle: (panelId: string, title: string) => forPanel(panelId).setTitle(panelId, title),
  registerGuard: (panelId: string, guard: Guard) => forPanel(panelId).registerGuard(panelId, guard),
  split: (panelId: string, direction: Exclude<DockDirection, 'within'>) => forPanel(panelId).split(panelId, direction),
  canSplit: (panelId: string) => forPanel(panelId).canSplit(panelId),
  toggleFloat: (panelId: string) => forPanel(panelId).toggleFloat(panelId),
  toggleFocus: (panelId?: string) => forPanel(panelId).toggleFocus(panelId),
  popout: (panelId: string) => forPanel(panelId).popout(panelId),
  popoutGroup: (panelId: string) => forPanel(panelId).popoutGroup(panelId),
  returnToMain: (panelId: string) => forPanel(panelId).returnToMain(panelId),
  returnWindow: (panelId: string) => forPanel(panelId).returnWindow(panelId),
  moveToWindow: (panelId: string, groupId: string) => forPanel(panelId).moveToWindow(panelId, groupId),
  moveToWorkspace: (panelId: string, targetId: string) => forPanel(panelId).moveToWorkspace(panelId, targetId),
  locationOf: (panelId: string) => forPanel(panelId).locationOf(panelId),
  /** The workspace a panel is in (the window it is shown in), else the main window's. */
  workspaceOf: (panelId: string) => docks.byPanel(panelId)?.ws() ?? useWorkspaces.getState().active(),
  panelWindows: () => docks.current().panelWindows(),
  activeRecord: () => docks.current().activeRecord(),
  switchTo: (id: string) => docks.current().switchTo(id),
  /** Home in the main window (the dashboard): a layout action. */
  showHome: () => docks.main.showHome(),
  /** From Home, which is the main window's: a workspace to open a panel in, and whether its dock is ready (a layout action). */
  showForHome: (projectId: string | null) => docks.main.showForHome(projectId),
  createFromTemplate: (...a: Parameters<C['createFromTemplate']>) => docks.current().createFromTemplate(...a),
  openTeamLayout: (...a: Parameters<C['openTeamLayout']>) => docks.current().openTeamLayout(...a),
  setWorkspaceProject: (projectId: string | null) => docks.current().setWorkspaceProject(projectId),
  setWorkspaceTeam: (teamId: string | null, projectId?: string | null) => docks.current().setWorkspaceTeam(teamId, projectId),
  forgetTeam: (teamId: string) => docks.main.forgetTeam(teamId),
  rename: (id: string, name: string) => (docks.byWorkspace(id) ?? docks.main).rename(id, name),
  duplicate: async (id: string) => {
    await docks.byWorkspace(id)?.flush();
    return docks.current().duplicate(id);
  },
  remove: (id: string) => docks.main.remove(id),
  restoreRemoved: (id: string) => docks.current().restoreRemoved(id),
  snapshot: (name: string) => docks.current().snapshot(name),
  restoreSnapshot: (snapshotId: string) => {
    const snap = useWorkspaces.getState().snapshots.find((s) => s.id === snapshotId);
    return ((snap && docks.byWorkspace(snap.workspaceId)) || docks.current()).restoreSnapshot(snapshotId);
  },
  focusGroup: (direction: Exclude<DockDirection, 'within'>) => docks.current().focusGroup(direction),
  undo: () => docks.current().undo(),
  redo: () => docks.current().redo(),
  recover: () => docks.current().recover(),
  arrangeAsTabs: () => docks.current().arrangeAsTabs(),
  bringBackPopouts: () => docks.current().bringBackPopouts(),
  resolveConflict: (keepMine: boolean) => docks.current().resolveConflict(keepMine),
  /** A tab's or door device's arrangement of the workspace shown becomes the PC's (2026-11-06; asks first). */
  useOnPc: () => docks.current().useOnPc(),
  restackFromOther: () => docks.current().restackFromOther(),
  /** Every window's arrangement is saved now (a switch elsewhere, the page going away). */
  flush: () => Promise.all(docks.all().map((c) => c.flush())).then(() => undefined),
  freeze: () => docks.freeze(),
  unfreeze: () => docks.all().forEach((c) => c.unfreeze()),
};
