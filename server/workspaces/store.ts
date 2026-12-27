import fs from 'node:fs';
import path from 'node:path';
import {
  ACTIVE_PROFILES_MAX,
  PINNED_LIMIT,
  PROFILE_RE,
  TEXT_SCALE_RANGE,
  WORKSPACES_SCHEMA_VERSION,
  WS_ID_RE,
  WS_LIMITS,
  defaultPrefs,
  emptyWorkspacesState,
  panelRecordSchema,
  sanitizeLayout,
  sanitizePresets,
  sanitizeUserTemplates,
  sanitizeWindows,
  NEW_TOOL_PLACEMENTS,
  KNOWLEDGE_TOOLS,
  capProfiles,
  layoutPanelIds,
  profileKind,
  sanitizeProfileLayouts,
  sanitizeProfileView,
  sharedStructure,
  splitParams,
  stateForProfile,
  viewForProfile,
  workspaceInputSchema,
  type ClientProfile,
  type ProfileLayout,
  type SerializedLayout,
  type ClosedPanel,
  type PanelRecord,
  type PinnedItem,
  type PrefsPatch,
  type ShellPrefs,
  type WorkspaceInput,
  type WorkspaceRecord,
  type WorkspaceSnapshot,
  type WorkspacesPayload,
  type WorkspacesState,
} from '../../shared/workspaces.js';
import { mergeBeginner, sanitizeBeginner } from '../../shared/beginner.js';
import { sanitizeNavTools } from '../../shared/nav-tools.js';
import { writeJsonAtomic } from '../store.js';
import { newId, nowIso } from '../lib/ids.js';
import { coded } from '../lib/http.js';

/**
 * Workspace presentation state (data/workspaces/state.json): arrangements, named snapshots, recently closed panels and
 * the shell's own preferences. Kept apart from workspace.json, which holds projects and sessions. Every write is atomic
 * and keeps the previous good file as state.json.bak. A file this build cannot use is never overwritten: a damaged one
 * is kept beside it under a new name, and a newer build's file is left untouched while nothing is saved.
 */
export class WorkspaceStore {
  readonly dir: string;
  readonly file: string;
  readonly bak: string;
  state: WorkspacesState;
  recovery?: WorkspacesPayload['recovery'];
  readOnly?: string;

  constructor(dataDir: string) {
    this.dir = path.join(dataDir, 'workspaces');
    this.file = path.join(this.dir, 'state.json');
    this.bak = `${this.file}.bak`;
    this.state = this.load();
  }

  private load(): WorkspacesState {
    if (!fs.existsSync(this.file)) return emptyWorkspacesState();
    let raw: unknown;
    try {
      raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch (err) {
      return this.recoverFrom(`The saved workspaces could not be read (${(err as Error).message}).`, true);
    }
    const version = (raw as { schemaVersion?: unknown })?.schemaVersion;
    if (typeof version === 'number' && version > WORKSPACES_SCHEMA_VERSION) {
      // a newer build wrote this: leave it exactly as it is and save nothing until the user decides
      this.readOnly = `The saved workspaces were written by a newer Lattice Aspect (schema ${version}). They are kept untouched, and changes here are not saved.`;
      const fromBak = this.readBackup();
      return fromBak ?? emptyWorkspacesState();
    }
    try {
      return normalizeState(raw);
    } catch (err) {
      return this.recoverFrom(`The saved workspaces were not usable (${(err as Error).message}).`, true);
    }
  }

  private readBackup(): WorkspacesState | undefined {
    try {
      if (!fs.existsSync(this.bak)) return undefined;
      const raw = JSON.parse(fs.readFileSync(this.bak, 'utf8'));
      if (typeof raw?.schemaVersion === 'number' && raw.schemaVersion > WORKSPACES_SCHEMA_VERSION) return undefined;
      return normalizeState(raw);
    } catch {
      return undefined;
    }
  }

  /** Keeps the unusable file under a new name, then starts from the last good backup (or empty). */
  private recoverFrom(reason: string, keepAside: boolean): WorkspacesState {
    let keptAs: string | undefined;
    if (keepAside) {
      keptAs = `${this.file}.unreadable-${new Date().toISOString().replace(/[:.]/g, '-')}`;
      try {
        fs.renameSync(this.file, keptAs);
      } catch {
        keptAs = undefined;
      }
    }
    const fromBak = this.readBackup();
    this.recovery = { reason: `${reason} ${fromBak ? 'The last good copy was restored.' : 'Starting with no saved workspaces.'}`, ...(keptAs ? { keptAs } : {}) };
    return fromBak ?? emptyWorkspacesState();
  }

  /** What a client reads: the state as its profile sees it (2026-11-06; shared/workspaces.ts `stateForProfile`). */
  payload(profile: ClientProfile = 'desktop'): WorkspacesPayload {
    return { state: stateForProfile(this.state, profile), profile: profileKind(profile), ...(this.recovery ? { recovery: this.recovery } : {}), ...(this.readOnly ? { readOnly: this.readOnly } : {}) };
  }

  private save(): void {
    if (this.readOnly) return;
    this.state.revision += 1;
    this.state.updatedAt = nowIso();
    fs.mkdirSync(this.dir, { recursive: true });
    if (fs.existsSync(this.file)) {
      try {
        fs.copyFileSync(this.file, this.bak);
      } catch {
        // the backup is best effort; the write itself is still atomic
      }
    }
    writeJsonAtomic(this.file, this.state);
  }

  private requireWritable(): void {
    if (this.readOnly) throw coded(this.readOnly, 'READ_ONLY');
  }

  get(id: string): WorkspaceRecord | undefined {
    return this.state.workspaces.find((w) => w.id === id);
  }

  /** A new arrangement (from a template, a duplicate or an empty start). Its id is the client's (checked) or a new one. */
  create(input: WorkspaceInput): WorkspaceRecord {
    this.requireWritable();
    if (this.state.workspaces.length >= WS_LIMITS.workspaces) throw coded(`You can keep up to ${WS_LIMITS.workspaces} workspaces. Remove one before adding another.`, 'BAD_REQUEST');
    const id = input.id && !this.get(input.id) ? input.id : newId('ws');
    const now = nowIso();
    const record = toRecord({ ...input, id }, { createdAt: input.createdAt || now, revision: 1 });
    this.state.workspaces.push(record);
    this.state.order = [...this.state.order.filter((x) => x !== id), id];
    if (!this.state.prefs.activeWorkspaceId) this.state.prefs.activeWorkspaceId = id;
    this.save();
    return record;
  }

  /**
   * Saves one arrangement if nobody else changed it since `baseRevision` (another window, a restored snapshot). The
   * desktop saves as it always did. Any other profile (2026-11-06) saves where its panels sit to its own arrangement and
   * leaves the desktop's layout and revision exactly as they are; only a change to the shared structure (a panel added,
   * closed or changed, the name or project) is taken into the record, and that moves the shared revision.
   */
  put(id: string, baseRevision: number, input: WorkspaceInput, profile: ClientProfile = 'desktop'): WorkspaceRecord {
    this.requireWritable();
    if (input.id !== id) throw coded('This layout belongs to a different workspace. Reopen the workspace and try again.', 'BAD_REQUEST');
    const i = this.state.workspaces.findIndex((w) => w.id === id);
    if (i < 0) throw coded('We couldn’t find this workspace. Check your list of workspaces and try again.', 'NOT_FOUND');
    const cur = this.state.workspaces[i]!;
    const own = profile === 'desktop' ? undefined : cur.layouts?.[profile];
    if (cur.revision + (own?.revision ?? 0) !== baseRevision) throw coded('The layout changed in another window. Check the latest layout before saving again.', 'CONFLICT', { current: viewForProfile(cur, profile) });
    const record = this.commit(i, toRecord(input, { createdAt: cur.createdAt, revision: cur.revision + 1 }), profile);
    this.save();
    return viewForProfile(record, profile);
  }

  /**
   * Puts a workspace as one profile sent it (with the shared revision already raised) in place of the stored one. The
   * desktop's replaces the record, the other profiles' arrangements following its panels. Another profile's goes to its
   * own arrangement; the record takes only a changed shared structure, and the desktop's arrangement only follows a panel
   * that was closed. Unchanged structure leaves the record exactly as it was.
   */
  private commit(i: number, sent: WorkspaceRecord, profile: ClientProfile): WorkspaceRecord {
    const cur = this.state.workspaces[i]!;
    let record: WorkspaceRecord;
    if (profile === 'desktop') record = withProfiles(sent, cur.layouts);
    else {
      // what its panels show is shared; how they are scrolled, filtered or zoomed here is its own (2026-11-06), so the
      // desktop's records keep their own viewing state whatever this client sends
      let shared = cur;
      if (sharedStructure(sent) !== sharedStructure(cur)) {
        const panels: Record<string, PanelRecord> = {};
        for (const [id, rec] of Object.entries(sent.panels)) panels[id] = { ...rec, params: { ...splitParams(rec).semantic, ...(cur.panels[id] ? splitParams(cur.panels[id]!).view : {}) } };
        shared = withProfiles({ ...sent, panels, layout: relayout(cur.layout, panels) }, cur.layouts);
        const portrait = cur.portraitLayout ? relayout(cur.portraitLayout, panels) : null;
        if (portrait) shared.portraitLayout = portrait;
        else delete shared.portraitLayout;
      }
      const own = cur.layouts?.[profile];
      const viewing = sanitizeProfileView(Object.fromEntries(Object.entries(sent.panels).map(([id, rec]) => [id, splitParams(rec).view])), sent.panels);
      const view: ProfileLayout = { layout: sent.layout, ...(sent.portraitLayout ? { portraitLayout: sent.portraitLayout } : {}), ...(viewing ? { view: viewing } : {}), revision: (own?.revision ?? 0) + 1, updatedAt: nowIso() };
      record = { ...shared, layouts: capProfiles({ ...(shared.layouts ?? {}), [profile]: view }) };
    }
    this.state.workspaces[i] = record;
    return record;
  }

  /**
   * "Use this arrangement on the PC" (2026-11-06): a tab's or door device's own arrangement of a workspace becomes the
   * desktop's. Asked for by hand and confirmed on the page; the desktop's arrangement it replaces is kept as a snapshot.
   */
  useOnDesktop(id: string, profile: ClientProfile): WorkspaceRecord {
    this.requireWritable();
    if (profile === 'desktop') throw coded('This window already uses the layout saved on this PC.', 'BAD_REQUEST');
    const i = this.state.workspaces.findIndex((w) => w.id === id);
    if (i < 0) throw coded('We couldn’t find this workspace. Check your list of workspaces and try again.', 'NOT_FOUND');
    const cur = this.state.workspaces[i]!;
    const own = cur.layouts?.[profile];
    if (!own) throw coded('You’re seeing the PC layout. This workspace has no separate layout on this device yet.', 'BAD_REQUEST');
    const before: WorkspaceSnapshot = { id: newId('snap'), workspaceId: cur.id, name: `Before using another screen’s arrangement`, createdAt: nowIso(), projectId: cur.projectId, layout: cur.layout, ...(cur.portraitLayout ? { portraitLayout: cur.portraitLayout } : {}), panels: cur.panels };
    const next: WorkspaceRecord = { ...cur, layout: own.layout, updatedAt: nowIso(), revision: cur.revision + 1 };
    if (own.portraitLayout) next.portraitLayout = own.portraitLayout;
    else delete next.portraitLayout;
    this.state.workspaces[i] = next;
    this.state.snapshots = [before, ...this.state.snapshots].slice(0, WS_LIMITS.snapshots);
    this.save();
    return viewForProfile(next, profile);
  }

  /** Removes the arrangement only (kept among the removed for recovery). Projects, documents, sessions and drafts are untouched. */
  remove(id: string): void {
    this.requireWritable();
    const ws = this.get(id);
    if (!ws) throw coded('We couldn’t find this workspace. Check your list of workspaces and try again.', 'NOT_FOUND');
    this.state.workspaces = this.state.workspaces.filter((w) => w.id !== id);
    this.state.order = this.state.order.filter((x) => x !== id);
    this.state.removed = [ws, ...this.state.removed.filter((w) => w.id !== id)].slice(0, WS_LIMITS.removed);
    if (this.state.prefs.activeWorkspaceId === id) this.state.prefs.activeWorkspaceId = this.state.order[0];
    // another client showing it shows the desktop's choice next (2026-11-06)
    if (this.state.prefs.active && Object.values(this.state.prefs.active).includes(id)) this.state.prefs.active = Object.fromEntries(Object.entries(this.state.prefs.active).filter(([, w]) => w !== id));
    // a window that showed it is no longer reopened (closing it stopped nothing); presets keep naming it, and say so
    if (this.state.prefs.windows?.some((w) => w.workspaceId === id)) this.state.prefs.windows = this.state.prefs.windows.filter((w) => w.workspaceId !== id);
    this.save();
  }

  restoreRemoved(id: string): WorkspaceRecord {
    this.requireWritable();
    const ws = this.state.removed.find((w) => w.id === id);
    if (!ws) throw coded('This workspace is no longer available to restore.', 'NOT_FOUND');
    if (this.state.workspaces.length >= WS_LIMITS.workspaces) throw coded(`You can keep up to ${WS_LIMITS.workspaces} workspaces. Remove one before adding another.`, 'BAD_REQUEST');
    const restored = { ...ws, id: this.get(ws.id) ? newId('ws') : ws.id, revision: ws.revision + 1, updatedAt: nowIso() };
    this.state.removed = this.state.removed.filter((w) => w.id !== id);
    this.state.workspaces.push(restored);
    this.state.order.push(restored.id);
    this.save();
    return restored;
  }

  setOrder(order: string[]): void {
    this.requireWritable();
    const known = new Set(this.state.workspaces.map((w) => w.id));
    const next = order.filter((id, i) => known.has(id) && order.indexOf(id) === i);
    for (const w of this.state.workspaces) if (!next.includes(w.id)) next.push(w.id);
    this.state.order = next;
    this.save();
  }

  /**
   * Changes the shell's preferences. A tab or door device (2026-11-06) keeps its own active workspace in `active` and
   * never sets the desktop's, nor the PC's open workspace windows; the rest of the preferences are shared.
   */
  patchPrefs(patch: PrefsPatch, profile: ClientProfile = 'desktop'): ShellPrefs {
    this.requireWritable();
    const cur = this.state.prefs;
    const desktop = profile === 'desktop';
    const p: PrefsPatch = desktop ? patch : { ...patch, activeWorkspaceId: undefined, windows: undefined };
    const mine = !desktop && patch.activeWorkspaceId !== undefined && this.get(patch.activeWorkspaceId) ? patch.activeWorkspaceId : undefined;
    const next: ShellPrefs = {
      ...cur,
      ...(p.activeWorkspaceId !== undefined && this.get(p.activeWorkspaceId) ? { activeWorkspaceId: p.activeWorkspaceId } : {}),
      ...(mine ? { active: capActive({ ...(cur.active ?? {}), [profile]: mine }, profile) } : {}),
      library: { ...cur.library, ...(p.library ?? {}) },
      ...(p.uiScale !== undefined ? { uiScale: p.uiScale } : {}),
      ...(p.uiScaleMode !== undefined ? { uiScaleMode: p.uiScaleMode } : {}),
      ...(p.textScale !== undefined ? { textScale: p.textScale } : {}),
      backdrop: { ...cur.backdrop, ...(p.backdrop ?? {}) },
      ...(p.gettingStartedSeen !== undefined ? { gettingStartedSeen: p.gettingStartedSeen } : {}),
      ...(p.pinned !== undefined ? { pinned: p.pinned } : {}),
      ...(p.windows !== undefined ? { windows: sanitizeWindows(p.windows, new Set(this.state.workspaces.map((w) => w.id))) } : {}),
      ...(p.presets !== undefined ? { presets: sanitizePresets(p.presets) } : {}),
      ...(p.templates !== undefined ? { templates: sanitizeUserTemplates(p.templates) } : {}),
      ...(p.newTools !== undefined ? { newTools: p.newTools } : {}),
      ...(p.knowledge !== undefined ? { knowledge: p.knowledge } : {}),
    };
    // the beginner's view (upgrade plan 5.4): on or off restamps its time; tools noted as used are added to those kept
    const beginner = p.beginner ? mergeBeginner(cur.beginner, p.beginner, nowIso()) : cur.beginner;
    if (beginner) next.beginner = beginner;
    // the sidebar's tools (2026-12-21): a list replaces the one kept, null goes back to the standard list
    if (p.nav !== undefined) {
      const nav = p.nav ? sanitizeNavTools(p.nav) : undefined;
      if (nav) next.nav = nav;
      else delete next.nav;
    }
    this.state.prefs = next;
    this.save();
    return stateForProfile(this.state, profile).prefs;
  }

  /** A named copy of an arrangement as it is saved now (as the profile asking sees it, 2026-11-06). */
  snapshot(workspaceId: string, name: string, profile: ClientProfile = 'desktop'): WorkspaceSnapshot {
    this.requireWritable();
    const found = this.get(workspaceId);
    if (!found) throw coded('We couldn’t find this workspace. Check your list of workspaces and try again.', 'NOT_FOUND');
    const ws = viewForProfile(found, profile);
    const snap: WorkspaceSnapshot = { id: newId('snap'), workspaceId, name, createdAt: nowIso(), projectId: ws.projectId, layout: ws.layout, ...(ws.portraitLayout ? { portraitLayout: ws.portraitLayout } : {}), panels: ws.panels };
    this.state.snapshots = [snap, ...this.state.snapshots].slice(0, WS_LIMITS.snapshots);
    this.save();
    return snap;
  }

  /**
   * Puts a snapshot's arrangement back (the current one is snapshotted first, so nothing is lost). Layout only. Restored
   * from a tab or door device (2026-11-06), the arrangement becomes that profile's own; its panels are shared.
   */
  restoreSnapshot(snapshotId: string, profile: ClientProfile = 'desktop'): WorkspaceRecord {
    this.requireWritable();
    const snap = this.state.snapshots.find((s) => s.id === snapshotId);
    if (!snap) throw coded('We couldn’t find this saved layout. Check the list of saved layouts and try again.', 'NOT_FOUND');
    const i = this.state.workspaces.findIndex((w) => w.id === snap.workspaceId);
    if (i < 0) throw coded('The workspace for this saved layout was removed. Restore the workspace first.', 'NOT_FOUND');
    const cur = this.state.workspaces[i]!;
    const shown = viewForProfile(cur, profile);
    const before: WorkspaceSnapshot = { id: newId('snap'), workspaceId: cur.id, name: `Before restoring “${snap.name}”`, createdAt: nowIso(), projectId: shown.projectId, layout: shown.layout, ...(shown.portraitLayout ? { portraitLayout: shown.portraitLayout } : {}), panels: shown.panels };
    // both arrangements come back as they were; a snapshot without a portrait one restacks the landscape one again
    const sent: WorkspaceRecord = { ...viewForProfile(cur, 'desktop'), projectId: snap.projectId, layout: snap.layout, panels: snap.panels, updatedAt: nowIso(), revision: cur.revision + 1 };
    if (snap.portraitLayout) sent.portraitLayout = snap.portraitLayout;
    else delete sent.portraitLayout;
    const next = this.commit(i, sent, profile);
    this.state.snapshots = [before, ...this.state.snapshots].slice(0, WS_LIMITS.snapshots);
    this.save();
    return viewForProfile(next, profile);
  }

  removeSnapshot(snapshotId: string): void {
    this.requireWritable();
    if (!this.state.snapshots.some((s) => s.id === snapshotId)) throw coded('We couldn’t find this saved layout. Check the list of saved layouts and try again.', 'NOT_FOUND');
    this.state.snapshots = this.state.snapshots.filter((s) => s.id !== snapshotId);
    this.save();
  }

  pushClosed(entry: Omit<ClosedPanel, 'id' | 'closedAt'>): ClosedPanel {
    this.requireWritable();
    const closed: ClosedPanel = { ...entry, id: newId('closed'), closedAt: nowIso() };
    this.state.closed = [closed, ...this.state.closed.filter((c) => c.record.id !== entry.record.id)].slice(0, WS_LIMITS.closed);
    this.save();
    return closed;
  }

  takeClosed(id: string): ClosedPanel {
    this.requireWritable();
    const c = this.state.closed.find((x) => x.id === id);
    if (!c) throw coded('This panel is no longer available to reopen. You can add a new one from the Panel Library.', 'NOT_FOUND');
    this.state.closed = this.state.closed.filter((x) => x.id !== id);
    this.save();
    return c;
  }

  /** Arrangements only, for a file the user saves: no drafts, no closed panels, nothing live. */
  exportBundle(ids?: string[]): { schema: 'agentic-os.workspaces'; schemaVersion: number; exportedAt: string; workspaces: WorkspaceRecord[] } {
    const pick = ids?.length ? this.state.workspaces.filter((w) => ids.includes(w.id)) : this.state.workspaces;
    return { schema: 'agentic-os.workspaces', schemaVersion: WORKSPACES_SCHEMA_VERSION, exportedAt: nowIso(), workspaces: pick.map(stripLive) };
  }

  /**
   * Adds the workspaces of an exported file as new arrangements (new ids, marked imported). Each is validated; a
   * malformed one is skipped with its reason. Importing sends, starts and grants nothing, and replaces nothing.
   */
  importBundle(raw: { schemaVersion: number; workspaces: unknown[] }): { added: WorkspaceRecord[]; skipped: string[] } {
    this.requireWritable();
    if (raw.schemaVersion > WORKSPACES_SCHEMA_VERSION) throw coded(`This file needs a newer version of Lattice Aspect (schema ${raw.schemaVersion}). Update the app and try again. Nothing was imported.`, 'BAD_REQUEST');
    const added: WorkspaceRecord[] = [];
    const skipped: string[] = [];
    for (const [i, w] of raw.workspaces.entries()) {
      if (this.state.workspaces.length >= WS_LIMITS.workspaces) {
        skipped.push(`#${i + 1}: the workspace limit is reached`);
        continue;
      }
      const parsed = workspaceInputSchema.safeParse(w);
      if (!parsed.success) {
        skipped.push(`#${i + 1}: ${parsed.error.issues.slice(0, 2).map((x) => `${x.path.join('.')}: ${x.message}`).join('; ')}`);
        continue;
      }
      const id = newId('ws');
      const now = nowIso();
      const rec = stripLive(toRecord({ ...parsed.data, id, imported: true, name: parsed.data.name }, { createdAt: now, revision: 1 }));
      this.state.workspaces.push(rec);
      this.state.order.push(id);
      added.push(rec);
    }
    if (added.length) this.save();
    return { added, skipped };
  }
}

/** Removes what must never travel or be replayed: terminal session ids, browser trust, conversation drafts. */
/** Pins read from the file: known kinds, bounded strings, at most PINNED_LIMIT, nothing else carried. */
function sanitizePins(raw: unknown[]): PinnedItem[] {
  const kinds = new Set(['workspace', 'project', 'conversation']);
  return raw
    .filter((x): x is PinnedItem => !!x && typeof x === 'object' && kinds.has((x as PinnedItem).kind) && typeof (x as PinnedItem).ref === 'string' && typeof (x as PinnedItem).label === 'string')
    .filter((x) => x.ref.length > 0 && x.ref.length <= 200 && x.label.length > 0 && x.label.length <= 120)
    .slice(0, PINNED_LIMIT)
    .map((x) => ({ kind: x.kind, ref: x.ref, label: x.label }));
}

function stripLive(ws: WorkspaceRecord): WorkspaceRecord {
  const panels: Record<string, PanelRecord> = {};
  for (const [id, p] of Object.entries(ws.panels)) {
    const params = { ...p.params };
    delete params.terminalId;
    delete params.trusted;
    delete params.draft;
    panels[id] = { ...p, params };
  }
  // other clients' arrangements name paired devices: they stay on this PC (2026-11-06)
  const { layouts: _others, ...rest } = ws;
  return { ...rest, panels };
}

/** A layout still right for these panels as it is (the very same object), or sanitized again when one of its panels went. */
function relayout(layout: SerializedLayout | null, panels: Record<string, PanelRecord>): SerializedLayout | null {
  if (!layout) return null;
  if (layoutPanelIds(layout).every((id) => panels[id])) return layout;
  const out = sanitizeLayout(layout, new Set(Object.keys(panels))).layout;
  return out && layoutPanelIds(out).length ? out : null;
}

/** The record with the other profiles' arrangements carried over (2026-11-06), each following the record's panels. */
function withProfiles(record: WorkspaceRecord, layouts: WorkspaceRecord['layouts']): WorkspaceRecord {
  const out: WorkspaceRecord = { ...record };
  delete out.layouts;
  if (!layouts || !Object.keys(layouts).length) return out;
  const kept: Record<string, ProfileLayout> = {};
  for (const [k, v] of Object.entries(layouts)) {
    const portrait = v.portraitLayout ? relayout(v.portraitLayout, record.panels) : null;
    const view = v.view ? sanitizeProfileView(v.view, record.panels) : undefined;
    kept[k] = { layout: relayout(v.layout, record.panels), ...(portrait ? { portraitLayout: portrait } : {}), ...(view ? { view } : {}), revision: v.revision, updatedAt: v.updatedAt };
  }
  out.layouts = kept;
  return out;
}

/** The active workspace of each profile other than the desktop, the newest kept last, at most ACTIVE_PROFILES_MAX. */
function capActive(m: Record<string, string>, newest?: string): Record<string, string> {
  const entries = Object.entries(m).filter(([k, v]) => k !== 'desktop' && PROFILE_RE.test(k) && WS_ID_RE.test(v) && k !== newest);
  const last = newest && m[newest] ? [[newest, m[newest]!] as [string, string]] : [];
  return Object.fromEntries([...entries.slice(-(ACTIVE_PROFILES_MAX - last.length)), ...last]);
}

function toRecord(input: WorkspaceInput, meta: { createdAt: string; revision: number }): WorkspaceRecord {
  const panels: Record<string, PanelRecord> = {};
  for (const [id, p] of Object.entries(input.panels)) panels[id] = { ...p, params: p.params as PanelRecord['params'], context: { mode: p.context.mode, ...(p.context.projectId !== undefined ? { projectId: p.context.projectId } : {}), ...(p.context.group ? { group: p.context.group } : {}) } };
  const { layout } = input.layout == null ? { layout: null } : sanitizeLayout(input.layout, new Set(Object.keys(panels)));
  const portraitLayout = input.portraitLayout == null ? null : sanitizeLayout(input.portraitLayout, new Set(Object.keys(panels))).layout;
  return {
    id: input.id,
    name: input.name,
    ...(input.icon ? { icon: input.icon } : {}),
    projectId: input.projectId ?? null,
    ...(input.teamId ? { teamId: input.teamId } : {}),
    ...(input.templateId ? { templateId: input.templateId } : {}),
    ...(input.modeId ? { modeId: input.modeId } : {}),
    ...(input.imported ? { imported: true } : {}),
    layout,
    ...(portraitLayout ? { portraitLayout } : {}),
    panels,
    createdAt: meta.createdAt,
    updatedAt: nowIso(),
    revision: meta.revision,
  };
}

/** A record read from the file with the other clients' arrangements it carried (2026-11-06), checked against its panels. */
function withStoredProfiles(record: WorkspaceRecord, raw: unknown): WorkspaceRecord {
  const layouts = sanitizeProfileLayouts((raw as { layouts?: unknown } | null)?.layouts, record.panels);
  return layouts ? { ...record, layouts } : record;
}

/** `prefs.active` read from the file: other profiles naming workspaces that exist. Undefined when none is left. */
function activeOf(raw: unknown, ids: ReadonlySet<string>): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const kept = capActive(Object.fromEntries(Object.entries(raw as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === 'string' && ids.has(e[1]))));
  return Object.keys(kept).length ? kept : undefined;
}

/** Rebuilds a stored state with every record checked; anything malformed is dropped rather than trusted. */
function normalizeState(raw: unknown): WorkspacesState {
  if (!raw || typeof raw !== 'object') throw new Error('not an object');
  const s = raw as Record<string, unknown>;
  const base = emptyWorkspacesState();
  const workspaces: WorkspaceRecord[] = [];
  for (const w of Array.isArray(s.workspaces) ? s.workspaces.slice(0, WS_LIMITS.workspaces) : []) {
    const parsed = workspaceInputSchema.safeParse(w);
    if (!parsed.success) continue;
    if (workspaces.some((x) => x.id === parsed.data.id)) continue;
    workspaces.push(withStoredProfiles(toRecord(parsed.data, { createdAt: parsed.data.createdAt, revision: parsed.data.revision ?? 1 }), w));
  }
  const ids = new Set(workspaces.map((w) => w.id));
  const order = (Array.isArray(s.order) ? s.order : []).filter((x): x is string => typeof x === 'string' && ids.has(x));
  for (const w of workspaces) if (!order.includes(w.id)) order.push(w.id);
  const snapshots: WorkspaceSnapshot[] = [];
  for (const x of Array.isArray(s.snapshots) ? s.snapshots.slice(0, WS_LIMITS.snapshots) : []) {
    const sn = x as Record<string, unknown>;
    if (!sn || typeof sn.id !== 'string' || !WS_ID_RE.test(sn.id) || typeof sn.workspaceId !== 'string' || typeof sn.name !== 'string') continue;
    const parsed = workspaceInputSchema.safeParse({ id: sn.workspaceId, name: sn.name, projectId: sn.projectId ?? null, layout: sn.layout, portraitLayout: sn.portraitLayout, panels: sn.panels ?? {}, createdAt: sn.createdAt ?? nowIso() });
    if (!parsed.success) continue;
    const rec = toRecord(parsed.data, { createdAt: parsed.data.createdAt, revision: 1 });
    snapshots.push({ id: sn.id, workspaceId: sn.workspaceId, name: rec.name, createdAt: typeof sn.createdAt === 'string' ? sn.createdAt : nowIso(), projectId: rec.projectId, layout: rec.layout, ...(rec.portraitLayout ? { portraitLayout: rec.portraitLayout } : {}), panels: rec.panels });
  }
  const closed: ClosedPanel[] = [];
  for (const x of Array.isArray(s.closed) ? s.closed.slice(0, WS_LIMITS.closed) : []) {
    const c = x as Record<string, unknown>;
    const rec = panelRecordSchema.safeParse(c?.record);
    if (!rec.success || typeof c.id !== 'string' || typeof c.workspaceId !== 'string') continue;
    // where it was (beside which panel), so reopening it after a restart puts it back there
    const near = c.near as { panelId?: unknown; direction?: unknown } | undefined;
    const nearOk = !!near && typeof near.panelId === 'string' && WS_ID_RE.test(near.panelId) && ['right', 'left', 'above', 'below', 'within'].includes(String(near.direction));
    closed.push({ id: c.id, workspaceId: c.workspaceId, title: typeof c.title === 'string' ? c.title.slice(0, 160) : rec.data.type, record: rec.data as PanelRecord, closedAt: typeof c.closedAt === 'string' ? c.closedAt : nowIso(), ...(nearOk ? { near: { panelId: near!.panelId as string, direction: near!.direction as 'within' } } : {}) });
  }
  const removed: WorkspaceRecord[] = [];
  for (const w of Array.isArray(s.removed) ? s.removed.slice(0, WS_LIMITS.removed) : []) {
    const parsed = workspaceInputSchema.safeParse(w);
    if (parsed.success) removed.push(withStoredProfiles(toRecord(parsed.data, { createdAt: parsed.data.createdAt, revision: parsed.data.revision ?? 1 }), w));
  }
  const p = (s.prefs ?? {}) as Partial<ShellPrefs>;
  const def = defaultPrefs();
  const prefs: ShellPrefs = {
    ...(typeof p.activeWorkspaceId === 'string' && ids.has(p.activeWorkspaceId) ? { activeWorkspaceId: p.activeWorkspaceId } : order[0] ? { activeWorkspaceId: order[0] } : {}),
    library: {
      open: typeof p.library?.open === 'boolean' ? p.library.open : def.library.open,
      width: typeof p.library?.width === 'number' && p.library.width >= 160 && p.library.width <= 520 ? p.library.width : def.library.width,
      favorites: Array.isArray(p.library?.favorites) ? p.library.favorites.filter((x): x is string => typeof x === 'string').slice(0, 40) : [],
      collapsed: Array.isArray(p.library?.collapsed) ? p.library.collapsed.filter((x): x is string => typeof x === 'string').slice(0, 40) : [],
    },
    uiScale: typeof p.uiScale === 'number' && p.uiScale >= 0.8 && p.uiScale <= 1.6 ? p.uiScale : def.uiScale,
    ...(p.uiScaleMode === 'auto' || p.uiScaleMode === 'fixed' ? { uiScaleMode: p.uiScaleMode } : {}),
    ...(typeof p.textScale === 'number' && p.textScale >= TEXT_SCALE_RANGE[0] && p.textScale <= TEXT_SCALE_RANGE[1] ? { textScale: p.textScale } : {}),
    backdrop: {
      kind: p.backdrop?.kind === 'abstract' || p.backdrop?.kind === 'plain' || p.backdrop?.kind === 'scene' ? p.backdrop.kind : def.backdrop.kind,
      dim: typeof p.backdrop?.dim === 'number' && p.backdrop.dim >= 0 && p.backdrop.dim <= 1 ? p.backdrop.dim : def.backdrop.dim,
    },
    // 2026-11-10: `legacyShell` (the previous interface, removed) is read and left out, so an older file opens the workspace
    ...(typeof p.gettingStartedSeen === 'boolean' ? { gettingStartedSeen: p.gettingStartedSeen } : {}),
    ...(Array.isArray(p.pinned) ? { pinned: sanitizePins(p.pinned) } : {}),
    ...(Array.isArray(p.windows) ? { windows: sanitizeWindows(p.windows, ids) } : {}),
    ...(Array.isArray(p.presets) ? { presets: sanitizePresets(p.presets) } : {}),
    // 2026-11-03: saved starting points and where new tools open, both fields an older build leaves out when it reads
    ...(Array.isArray(p.templates) ? { templates: sanitizeUserTemplates(p.templates) } : {}),
    ...(NEW_TOOL_PLACEMENTS.includes(p.newTools as never) ? { newTools: p.newTools } : {}),
    // 2026-11-03: the Knowledge place's last-used tool
    ...(KNOWLEDGE_TOOLS.includes(p.knowledge as never) ? { knowledge: p.knowledge } : {}),
    // 2026-11-06: the workspace each other client shows (an older build leaves it out when it reads)
    ...(activeOf(p.active, ids) ? { active: activeOf(p.active, ids)! } : {}),
    // 2026-11-10: the beginner's view (upgrade plan 5.4); a file without it keeps the full workspace
    ...(sanitizeBeginner(p.beginner) ? { beginner: sanitizeBeginner(p.beginner)! } : {}),
    // 2026-12-21: the sidebar's tools; a file without it shows the standard list (an older build leaves it out when it reads)
    ...(sanitizeNavTools(p.nav) ? { nav: sanitizeNavTools(p.nav)! } : {}),
  };
  return { ...base, revision: typeof s.revision === 'number' && Number.isInteger(s.revision) && s.revision >= 0 ? s.revision : 0, workspaces, order, snapshots, closed, removed, prefs, updatedAt: typeof s.updatedAt === 'string' ? s.updatedAt : base.updatedAt };
}
