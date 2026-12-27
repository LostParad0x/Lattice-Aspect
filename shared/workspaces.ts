import { z } from 'zod/v3';
import { parsePlacement, WORKSPACE_WINDOW_PREFIX, type ArrangementForm, type WindowPlacement } from './windows.js';
import type { BeginnerView } from './beginner.js';
import type { NavTools } from './nav-tools.js';

export { WORKSPACE_WINDOW_PREFIX };

/**
 * The spatial workspace (2026-10-08, the owner’s direction): "Agentic OS is the environment. The Panel Library is the
 * toolbox. A workspace is the arrangement I need at that moment."
 *
 * A workspace is an arrangement of panels: not a project, not an execution permission. Its records hold presentation
 * and validated resource references only, never credentials, provider addresses, transcripts, approvals or commands
 * to run. Restoring, importing or duplicating one sends nothing, starts nothing and grants nothing. The docking
 * renderer's layout (Dockview's JSON) is presentation: it is never the authority for a session's identity, a
 * permission, a transcript or a process.
 */

export const WORKSPACES_SCHEMA_VERSION = 1;

export const WS_LIMITS = {
  workspaces: 64,
  /** Panels in one workspace. */
  panels: 80,
  snapshots: 60,
  closed: 40,
  removed: 20,
  /** One workspace's serialized layout. */
  layoutBytes: 600_000,
  /** One panel's parameters. */
  paramsBytes: 8_000,
  name: 80,
  /** Nesting of the grid's splits. */
  depth: 14,
  floating: 24,
  popouts: 8,
  /** Workspaces open in windows of their own beside the main window (2026-11-03). */
  windows: 6,
  /** Named window presets (2026-11-03). */
  presets: 24,
  /** Starting points saved from an arrangement (2026-11-03, `UserTemplate`). */
  templates: 24,
  /** Arrangements of one workspace kept for clients other than the PC's own window (2026-11-06, `layouts`). */
  profiles: 8,
} as const;

// ---------------------------------------------------------------- arrangements per client (2026-11-06, Herdr H4)

/**
 * Shared structure, private view (2026-11-06; pattern after herdr-app 207dbdc (Apache-2.0), mirror.rs). A workspace's
 * panel records, name and project are one, shared by every client. Where the panels sit and which workspace is shown are
 * kept per client profile, decided by the service from the request, never from anything the page sends:
 * - `desktop`: the app's own window on the PC (the shell's cookie, server/spatial/routes.ts `profileOf`);
 * - `door:<device>`: a device paired through the remote door;
 * - `tab`: any other page holding the page key (a browser tab).
 * The desktop's arrangement stays where it always was (`layout`, `portraitLayout`, `revision`, `prefs.activeWorkspaceId`),
 * so nothing migrates; the others are kept apart in `layouts` and `prefs.active`. A tab or a door device that resizes or
 * rearranges never moves the desktop's layout or revision; a panel it adds or closes is a shared change.
 */
export type ClientProfile = 'desktop' | 'tab' | `door:${string}`;
export type ProfileKind = 'desktop' | 'door' | 'tab';
export const PROFILE_RE = /^(?:desktop|tab|door:[A-Za-z0-9_-]{1,40})$/;
export const profileKind = (p: ClientProfile): ProfileKind => (p === 'desktop' ? 'desktop' : p === 'tab' ? 'tab' : 'door');
/** The workspace shown last by each profile other than the desktop: at most this many are remembered. */
export const ACTIVE_PROFILES_MAX = 16;

/**
 * One client profile's own arrangement of a workspace: both window shapes, its panels' viewing state (2026-11-06, `view`,
 * by panel id: only VIEW_PARAM_KEYS), and how often it was saved.
 */
export interface ProfileLayout {
  layout: SerializedLayout | null;
  portraitLayout?: SerializedLayout;
  view?: Record<string, Record<string, JsonValue>>;
  revision: number;
  updatedAt: string;
}

/**
 * A panel's transient viewing state (2026-11-06, the owner: "keep semantic panel configuration shared where appropriate, but
 * separate transient viewing state by client profile"): where it is scrolled, the tab chosen inside it, a search or
 * filter typed into it, how it is zoomed or framed, what is folded. Kept per client, so scrolling on the iPad never moves
 * the PC's. Everything else a panel carries is what it shows (its session, file, folder, URL, team, task, note, list,
 * terminal, scope or mode) and stays shared. `*` applies to every type; a key a type does not list is semantic.
 */
export const VIEW_PARAM_KEYS: Readonly<Record<string, readonly string[]>> = {
  '*': ['scrollTop', 'scrollLeft', 'followTail', 'zoom', 'collapsed'],
  team: ['view'],
  agents: ['view', 'provider', 'q'],
  activity: ['windowMin', 'groups'],
  memory: ['view', 'q'],
  graph: ['frame'],
  explorer: ['showHidden'],
  editor: ['view'],
  notes: ['q', 'tag'],
  media: ['fit'],
  'managed-activity': ['filter'],
  'managed-requests': ['filter'],
  'managed-context': ['filter'],
  'managed-changes': ['filter'],
};

/** Whether a parameter of this panel type is viewing state (VIEW_PARAM_KEYS). */
export const isViewParam = (type: string, key: string): boolean => VIEW_PARAM_KEYS['*']!.includes(key) || !!VIEW_PARAM_KEYS[type]?.includes(key);

/** A panel's parameters split into what it shows (shared) and how it is being viewed (per client). */
export function splitParams(rec: Pick<PanelRecord, 'type' | 'params'>): { semantic: Record<string, JsonValue>; view: Record<string, JsonValue> } {
  const semantic: Record<string, JsonValue> = {}, view: Record<string, JsonValue> = {};
  for (const [k, v] of Object.entries(rec.params)) (isViewParam(rec.type, k) ? view : semantic)[k] = v;
  return { semantic, view };
}

/** Panel types are plain tokens; a type this build does not know (a newer build's) is kept and shown as unavailable. */
export const PANEL_TYPE_RE = /^[a-z][a-z0-9-]{0,39}$/;
/** Workspace, panel, snapshot and Dockview group ids. */
export const WS_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;

export type PanelContextMode = 'follow' | 'pinned' | 'linked';
export const LINK_GROUPS = ['a', 'b', 'c', 'd'] as const;
export type LinkGroup = (typeof LINK_GROUPS)[number];

/**
 * Which project a panel shows. Follow: the workspace's project (read views only follow; a composer, an editor's file
 * and a terminal's folder never change with it). Pinned: its own projectId. Linked: read views sharing one selection
 * (an activity event, a node, a file) in a link group.
 */
export interface PanelContext {
  mode: PanelContextMode;
  projectId?: string | null;
  group?: LinkGroup;
}

export type JsonValue = string | number | boolean | null | JsonValue[] | { [k: string]: JsonValue };

export interface PanelRecord {
  id: string;
  type: string;
  /** The panel's own validated parameters (a session key, a file reference, a scope): references, never content. */
  params: Record<string, JsonValue>;
  context: PanelContext;
  createdAt: string;
}

/** The four modes (client/src/workspaces/modes.ts). A record may carry a token a newer build knows; only these count. */
export const MODE_IDS = ['build', 'research', 'coordinate', 'monitor'] as const;
export type ModeId = (typeof MODE_IDS)[number];
const TOKEN_RE = /^[a-z][a-z0-9-]{0,39}$/;

export interface WorkspaceRecord {
  id: string;
  name: string;
  icon?: string;
  /** The workspace's project context (optional; a workspace may span several projects or none). */
  projectId: string | null;
  /** The Team Workspace this arrangement shows (docs/TEAM-WORKSPACE.md): its header names the team, and agent panels that
   * follow it show the selected teammate. A reference only: binding starts, sends and grants nothing. */
  teamId?: string;
  templateId?: string;
  /** The mode this workspace was chosen for (2026-11-03): "Use this workspace as Build" sets it on an arrangement the owner
   * built himself, without rearranging it. It outranks the template's mode. Older builds ignore it. */
  modeId?: string;
  /** Set on workspaces brought in by import: their browser panels wait for a click before loading anything. */
  imported?: boolean;
  /** Dockview's serialized layout (sanitized), or null when it was unusable and the panels are recovered as tabs. It is
   * the landscape arrangement: the one a window shows unless it is taller than wide. */
  layout: SerializedLayout | null;
  /** The arrangement a window shows while it is taller than wide (2026-11-03; `layoutForForm`). Absent until the workspace
   * is arranged in portrait: it is then restacked from the landscape one. Older builds ignore it. */
  portraitLayout?: SerializedLayout;
  panels: Record<string, PanelRecord>;
  createdAt: string;
  updatedAt: string;
  revision: number;
  /** The arrangements of clients other than the desktop, by profile (2026-11-06). Kept by the service only: the payload a
   * client reads never carries it, and what a client sends here is ignored. Older builds drop it on their next save. */
  layouts?: Record<string, ProfileLayout>;
}

export interface WorkspaceSnapshot {
  id: string;
  workspaceId: string;
  name: string;
  createdAt: string;
  projectId: string | null;
  layout: SerializedLayout | null;
  /** 2026-11-03: absent in older snapshots, and when the workspace had no portrait arrangement of its own. */
  portraitLayout?: SerializedLayout;
  panels: Record<string, PanelRecord>;
}

/** A closed panel, kept so it can be reopened with its context (its resources, drafts and sessions were never touched). */
export interface ClosedPanel {
  id: string;
  workspaceId: string;
  title: string;
  record: PanelRecord;
  closedAt: string;
  /** Where it was: a neighbour to dock beside on reopening (best effort). */
  near?: { panelId: string; direction: 'right' | 'left' | 'above' | 'below' | 'within' };
}

export type BackdropKind = 'scene' | 'abstract' | 'plain';

/** The interface scales offered as one click each (2026-10-11); any value in 0.8–1.6 can still be set by the slider. */
export const UI_SCALE_PRESETS = [1, 1.1, 1.25, 1.35, 1.5] as const;
/** Reading text sizes offered as one click each; the stored value may be anything in TEXT_SCALE_RANGE. */
export const TEXT_SCALE_PRESETS = [1, 1.1, 1.2, 1.3] as const;
export const TEXT_SCALE_RANGE = [0.9, 1.5] as const;

/** Something pinned to the navigation (2026-10-30, the workspace frame): what it opens and the label shown. */
export interface PinnedItem {
  kind: 'workspace' | 'project' | 'conversation';
  /** The workspace id, the project id, or the conversation's session key (provider:id). */
  ref: string;
  label: string;
}
export const PINNED_LIMIT = 16;

export interface ShellPrefs {
  /** The workspace the desktop window shows (a tab or door client reads its own here, from `active`). */
  activeWorkspaceId?: string;
  /** The workspace each other client profile shows (2026-11-06). Kept by the service only, like `layouts`. */
  active?: Record<string, string>;
  library: { open: boolean; width: number; favorites: string[]; collapsed: string[] };
  /** The interface scale (1 = Windows' own DPI scaling, nothing added). */
  uiScale: number;
  /** 'auto' (2026-10-11): the desktop app picks a scale for the screen (larger on a tall screen, client/src/workspaces/
   * scale.ts); 'fixed': uiScale as chosen. Absent: automatic while uiScale is still the default 1, else fixed. */
  uiScaleMode?: 'auto' | 'fixed';
  /** Reading text size (2026-10-11, the owner’s "Agent Operations" brief): the text of conversations, the editor and the
   * terminal on top of the interface scale, so text can grow without enlarging the whole interface. Absent: 1. */
  textScale?: number;
  backdrop: { kind: BackdropKind; dim: number };
  /* `legacyShell` opened the previous four-view interface until it was removed (2026-11-10). A file or a patch that
   * still carries it is read and the key dropped (normalizeState, prefsPatchSchema strips unknown keys). */
  /** The Getting started guide was closed once (2026-10-27): it opens by itself only until then, and from Settings or
   * the palette afterwards. Absent: it opens when the app starts. */
  gettingStartedSeen?: boolean;
  /** Pinned to the navigation, in order (2026-10-30). Opening one sends, starts and grants nothing. Absent: none. */
  pinned?: PinnedItem[];
  /** The workspaces open in windows of their own now (2026-11-03), reopened where they were when the app starts. */
  windows?: WorkspaceWindow[];
  /** Named sets of windows (2026-11-03): "Mission Control" and the like. */
  presets?: WindowPreset[];
  /** Starting points saved from arrangements the owner built (2026-11-03, "Save as template…"). Older builds ignore them. */
  templates?: UserTemplate[];
  /** Where a tool opened from the navigation, the palette or "Add a tool" goes (2026-11-03): beside the focused group,
   * as a tab in it, or floating. Absent: beside. */
  newTools?: NewToolPlacement;
  /** The Knowledge tool used last (2026-11-03): the navigation's Knowledge place opens it. Absent: Memory. */
  knowledge?: KnowledgeTool;
  /** The beginner's view (upgrade plan 5.4, shared/beginner.ts). Absent: the full workspace, as every setup from before. */
  beginner?: BeginnerView;
  /** The tools in the sidebar as the person arranged them (2026-12-21, shared/nav-tools.ts). Absent: the standard list. */
  nav?: NavTools;
}

export const KNOWLEDGE_TOOLS = ['memory', 'notes', 'graph'] as const;
export type KnowledgeTool = (typeof KNOWLEDGE_TOOLS)[number];

export const NEW_TOOL_PLACEMENTS = ['beside', 'tab', 'floating'] as const;
export type NewToolPlacement = (typeof NEW_TOOL_PLACEMENTS)[number];

/** One panel of a saved starting point: its type, how it follows a project, and its view. Never a session, a file, a
 * terminal, a URL, a draft or an approval. */
export interface UserTemplatePanel {
  key: string;
  type: string;
  context: PanelContextMode;
  group?: LinkGroup;
  /** A panel's own view token (the Team panel's Tasks view); nothing else of its parameters is kept. */
  view?: string;
}

/**
 * A starting point saved from an arrangement (2026-11-03): its panel types and where they sit, in both window shapes,
 * including floating panels and panel windows. The layouts name the panels by their keys and carry no parameters or
 * titles (a title can name a conversation). Making a workspace from it starts, sends and grants nothing.
 */
export interface UserTemplate {
  id: string;
  name: string;
  icon?: string;
  panels: UserTemplatePanel[];
  layout: SerializedLayout | null;
  portraitLayout?: SerializedLayout;
  createdAt: string;
  updatedAt: string;
}

/** Window ids: the frame name of a workspace window is `aos-ws-<id>` (WORKSPACE_WINDOW_PREFIX). */
export const WINDOW_ID_RE = /^[a-z0-9]{1,24}$/;

/**
 * A workspace shown in a window of its own (2026-11-03, docs/MULTI-MONITOR.md). The window is drawn by the main page, so
 * it shares its one script, store and service connection: it never opens a second conversation, and closing it only
 * unmounts views. A workspace is shown in one window at a time.
 */
export interface WorkspaceWindow {
  id: string;
  workspaceId: string;
  placement?: WindowPlacement;
}

/** One window of a preset: the workspace it shows and where (its monitor, box and maximized state). */
export interface PresetWindow {
  workspaceId: string;
  placement?: WindowPlacement;
}

/**
 * A named set of windows (2026-11-03, the owner: "named multi-window presets"): the main window and each workspace window, the
 * workspace each shows and where it sits. Restoring one only moves windows and changes what they show: it sends, starts
 * and grants nothing, and a window it closes stops nothing.
 */
export interface WindowPreset {
  id: string;
  name: string;
  main: { workspaceId?: string; placement?: WindowPlacement };
  windows: PresetWindow[];
  createdAt: string;
  updatedAt: string;
}

export interface WorkspacesState {
  schemaVersion: number;
  revision: number;
  workspaces: WorkspaceRecord[];
  order: string[];
  snapshots: WorkspaceSnapshot[];
  closed: ClosedPanel[];
  /** Workspaces removed by the user: recoverable (the arrangement only; nothing they referenced was deleted). */
  removed: WorkspaceRecord[];
  prefs: ShellPrefs;
  updatedAt: string;
}

/** What the service tells the client about the store besides its state. */
export interface WorkspacesPayload {
  state: WorkspacesState;
  /** Set when the stored file could not be used as is: it was kept, and why. */
  recovery?: { reason: string; keptAs?: string };
  /** Set when changes are not being saved (a newer build's file is kept untouched). */
  readOnly?: string;
  /** Which client the service took this page for (2026-11-06): the desktop window, a door device or a tab. */
  profile?: ProfileKind;
}

// ---------------------------------------------------------------- Dockview's serialized layout (the parts kept)

export interface SerializedGroupState {
  id: string;
  views: string[];
  activeView?: string;
  [k: string]: unknown;
}

export interface SerializedGridNode {
  type: 'leaf' | 'branch';
  data: SerializedGroupState | SerializedGridNode[];
  size?: number;
  visible?: boolean;
}

export interface SerializedGrid {
  root: SerializedGridNode;
  width: number;
  height: number;
  orientation: 'HORIZONTAL' | 'VERTICAL';
  [k: string]: unknown;
}

export interface SerializedPanelState {
  id: string;
  contentComponent?: string;
  tabComponent?: string;
  title?: string;
  renderer?: 'always' | 'onlyWhenVisible';
  params?: Record<string, JsonValue>;
  minimumWidth?: number;
  minimumHeight?: number;
  maximumWidth?: number;
  maximumHeight?: number;
}

export interface SerializedLayout {
  grid: SerializedGrid;
  panels: Record<string, SerializedPanelState>;
  activeGroup?: string;
  floatingGroups?: Array<{ data?: SerializedGroupState; grid?: SerializedGrid; position: Record<string, number> }>;
  /** `window` (2026-10-24): the popout's real place, monitor and maximized state, beside Dockview's own box. */
  popoutGroups?: Array<{ data?: SerializedGroupState; grid?: SerializedGrid; url?: string; gridReferenceGroup?: string; position: Record<string, number> | null; window?: WindowPlacement }>;
}

// ---------------------------------------------------------------- JSON values

/** True when `v` is plain JSON within `depth` and `budget` characters (no functions, no prototypes, no cycles). */
export function plainJson(v: unknown, depth = 6, budget = { left: WS_LIMITS.paramsBytes }): v is JsonValue {
  if (budget.left < 0) return false;
  if (v === null) return true;
  switch (typeof v) {
    case 'string':
      budget.left -= v.length + 2;
      return budget.left >= 0;
    case 'number':
      budget.left -= 8;
      return Number.isFinite(v) && budget.left >= 0;
    case 'boolean':
      budget.left -= 5;
      return budget.left >= 0;
    case 'object': {
      if (depth <= 0) return false;
      if (Array.isArray(v)) {
        budget.left -= 2;
        return v.length <= 500 && v.every((x) => plainJson(x, depth - 1, budget));
      }
      const proto = Object.getPrototypeOf(v);
      if (proto !== Object.prototype && proto !== null) return false;
      const entries = Object.entries(v as Record<string, unknown>);
      if (entries.length > 200) return false;
      for (const [k, x] of entries) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') return false;
        budget.left -= k.length + 3;
        if (!plainJson(x, depth - 1, budget)) return false;
      }
      return budget.left >= 0;
    }
    default:
      return false;
  }
}

const finite = (n: unknown, lo: number, hi: number): number | undefined => (typeof n === 'number' && Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : undefined);
const shortText = (s: unknown, max: number): string | undefined => (typeof s === 'string' ? s.replace(/\p{Cc}/gu, ' ').slice(0, max) : undefined);

// ---------------------------------------------------------------- layout sanitizer

/**
 * Keeps only what Dockview needs from a stored or imported layout, checked: known shapes, finite clamped numbers,
 * bounded counts and nesting, plain JSON parameters, same-origin popout pages, and only panels the workspace's own
 * records name. Returns null (with problems) when the layout is unusable; the panel records survive either way.
 */
export function sanitizeLayout(raw: unknown, panelIds: ReadonlySet<string>): { layout: SerializedLayout | null; problems: string[]; dropped: string[] } {
  const problems: string[] = [];
  const dropped: string[] = [];
  const fail = (why: string) => ({ layout: null, problems: [...problems, why], dropped });
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fail('The layout is not an object.');
  let size = 0;
  try {
    size = JSON.stringify(raw).length;
  } catch {
    return fail('The layout cannot be serialized.');
  }
  if (size > WS_LIMITS.layoutBytes) return fail(`The layout is too large (${size} characters).`);
  const src = raw as Record<string, unknown>;

  // panels: the workspace's own records only, each checked
  const panels: Record<string, SerializedPanelState> = {};
  const rawPanels = src.panels && typeof src.panels === 'object' && !Array.isArray(src.panels) ? (src.panels as Record<string, unknown>) : undefined;
  if (!rawPanels) return fail('The layout has no panel list.');
  for (const [id, p] of Object.entries(rawPanels)) {
    if (!WS_ID_RE.test(id) || !p || typeof p !== 'object') {
      dropped.push(id);
      continue;
    }
    if (!panelIds.has(id)) {
      dropped.push(id);
      continue;
    }
    const q = p as Record<string, unknown>;
    const type = typeof q.contentComponent === 'string' && PANEL_TYPE_RE.test(q.contentComponent) ? q.contentComponent : undefined;
    if (!type) {
      dropped.push(id);
      continue;
    }
    const params = q.params === undefined ? undefined : plainJson(q.params) && q.params && typeof q.params === 'object' && !Array.isArray(q.params) ? (q.params as Record<string, JsonValue>) : undefined;
    const out: SerializedPanelState = { id, contentComponent: type };
    const title = shortText(q.title, 120);
    if (title !== undefined) out.title = title;
    if (typeof q.tabComponent === 'string' && PANEL_TYPE_RE.test(q.tabComponent)) out.tabComponent = q.tabComponent;
    if (q.renderer === 'always' || q.renderer === 'onlyWhenVisible') out.renderer = q.renderer;
    if (params) out.params = params;
    for (const k of ['minimumWidth', 'minimumHeight', 'maximumWidth', 'maximumHeight'] as const) {
      const n = finite(q[k], 0, 100_000);
      if (n !== undefined) out[k] = n;
    }
    panels[id] = out;
  }
  const known = new Set(Object.keys(panels));
  const seen = new Set<string>();
  let groups = 0;

  const group = (d: unknown): SerializedGroupState | undefined => {
    if (!d || typeof d !== 'object' || Array.isArray(d)) return undefined;
    const g = d as Record<string, unknown>;
    if (typeof g.id !== 'string' || !WS_ID_RE.test(g.id)) return undefined;
    if (++groups > 400) return undefined;
    const views = Array.isArray(g.views) ? g.views.filter((v): v is string => typeof v === 'string' && known.has(v) && !seen.has(v)) : [];
    for (const v of views) seen.add(v);
    const out: SerializedGroupState = { id: g.id, views };
    if (typeof g.activeView === 'string' && views.includes(g.activeView)) out.activeView = g.activeView;
    else if (views[0]) out.activeView = views[0];
    // Dockview's own small group options (locked, hidden header, header position) pass through when they are simple
    for (const k of ['locked', 'hideHeader', 'headerPosition', 'skipSetActive']) {
      const x = g[k];
      if (typeof x === 'boolean' || (typeof x === 'string' && x.length <= 20)) out[k] = x;
    }
    return out;
  };

  const node = (n: unknown, depth: number): SerializedGridNode | undefined => {
    if (!n || typeof n !== 'object' || depth > WS_LIMITS.depth) return undefined;
    const x = n as Record<string, unknown>;
    const size = finite(x.size, 0, 100_000);
    const visible = typeof x.visible === 'boolean' ? x.visible : undefined;
    if (x.type === 'leaf') {
      const data = group(x.data);
      if (!data) return undefined;
      return { type: 'leaf', data, ...(size !== undefined ? { size } : {}), ...(visible !== undefined ? { visible } : {}) };
    }
    if (x.type === 'branch' && Array.isArray(x.data)) {
      if (x.data.length > 64) return undefined;
      const kids = x.data.map((c) => node(c, depth + 1)).filter((c): c is SerializedGridNode => !!c);
      if (!kids.length) return undefined;
      return { type: 'branch', data: kids, ...(size !== undefined ? { size } : {}), ...(visible !== undefined ? { visible } : {}) };
    }
    return undefined;
  };

  const grid = (g: unknown): SerializedGrid | undefined => {
    if (!g || typeof g !== 'object') return undefined;
    const x = g as Record<string, unknown>;
    const root = node(x.root, 0);
    if (!root) return undefined;
    const orientation = x.orientation === 'VERTICAL' ? 'VERTICAL' : 'HORIZONTAL';
    return { root, width: finite(x.width, 0, 100_000) ?? 1000, height: finite(x.height, 0, 100_000) ?? 700, orientation };
  };

  const main = grid(src.grid);
  if (!main) return fail('The layout has no usable grid.');
  const out: SerializedLayout = { grid: main, panels };
  if (typeof src.activeGroup === 'string' && WS_ID_RE.test(src.activeGroup)) out.activeGroup = src.activeGroup;

  const box = (b: unknown, anchored: boolean): Record<string, number> | undefined => {
    if (!b || typeof b !== 'object') return undefined;
    const x = b as Record<string, unknown>;
    const r: Record<string, number> = {};
    for (const k of anchored ? ['left', 'top', 'right', 'bottom'] : ['left', 'top']) {
      const n = finite(x[k], -20_000, 40_000);
      if (n !== undefined) r[k] = n;
    }
    const w = finite(x.width, 80, 20_000);
    const h = finite(x.height, 60, 20_000);
    if (w === undefined || h === undefined) return undefined;
    r.width = w;
    r.height = h;
    return r;
  };

  if (Array.isArray(src.floatingGroups)) {
    const floats: NonNullable<SerializedLayout['floatingGroups']> = [];
    for (const f of src.floatingGroups.slice(0, WS_LIMITS.floating)) {
      if (!f || typeof f !== 'object') continue;
      const x = f as Record<string, unknown>;
      const position = box(x.position, true);
      if (!position) continue;
      if (x.grid) {
        const g = grid(x.grid);
        if (g) floats.push({ grid: g, position });
      } else {
        const d = group(x.data);
        if (d && d.views.length) floats.push({ data: d, position });
      }
    }
    if (floats.length) out.floatingGroups = floats;
  }
  if (Array.isArray(src.popoutGroups)) {
    const pops: NonNullable<SerializedLayout['popoutGroups']> = [];
    for (const p of src.popoutGroups.slice(0, WS_LIMITS.popouts)) {
      if (!p || typeof p !== 'object') continue;
      const x = p as Record<string, unknown>;
      // a popout page is this app's own blank page; anything else is refused (never another origin or a script URL)
      const url = typeof x.url === 'string' && /^\/popout\.html(\?[A-Za-z0-9=&_-]{0,80})?$/.test(x.url) ? x.url : undefined;
      if (x.url !== undefined && !url) {
        problems.push('A popout window pointed at another page and was docked back.');
        continue;
      }
      const position = x.position === null ? null : (box(x.position, false) ?? null);
      const ref = typeof x.gridReferenceGroup === 'string' && WS_ID_RE.test(x.gridReferenceGroup) ? x.gridReferenceGroup : undefined;
      const placement = parsePlacement(x.window);
      const entry: NonNullable<SerializedLayout['popoutGroups']>[number] = { position, ...(url ? { url } : {}), ...(ref ? { gridReferenceGroup: ref } : {}), ...(placement ? { window: placement } : {}) };
      if (x.grid) {
        const g = grid(x.grid);
        if (!g) continue;
        entry.grid = g;
      } else {
        const d = group(x.data);
        if (!d || !d.views.length) continue;
        entry.data = d;
      }
      pops.push(entry);
    }
    if (pops.length) out.popoutGroups = pops;
  }
  // panels the layout's groups do not show are not kept in the layout (their records remain and are recovered as tabs)
  for (const id of Object.keys(panels)) if (!seen.has(id)) delete panels[id];
  return { layout: out, problems, dropped };
}

/** Every panel id a layout shows, in order. */
export function layoutPanelIds(layout: SerializedLayout | null | undefined): string[] {
  if (!layout) return [];
  const ids: string[] = [];
  const walk = (n: SerializedGridNode) => {
    if (n.type === 'leaf') ids.push(...(n.data as SerializedGroupState).views);
    else for (const c of n.data as SerializedGridNode[]) walk(c);
  };
  walk(layout.grid.root);
  for (const f of layout.floatingGroups ?? []) {
    if (f.grid) walk(f.grid.root);
    else if (f.data) ids.push(...f.data.views);
  }
  for (const p of layout.popoutGroups ?? []) {
    if (p.grid) walk(p.grid.root);
    else if (p.data) ids.push(...p.data.views);
  }
  return ids;
}

// ---------------------------------------------------------------- an arrangement per window shape (2026-11-03)

/**
 * The arrangement turned on its side: side-by-side columns become stacked rows, and the splits inside them turn too. The
 * grid's proportions are kept (Dockview scales them to the window), floating panels and panel windows stay as they were.
 * This is the first portrait arrangement of a workspace, before it is arranged in portrait by hand, and the reverse.
 */
export function restackLayout(layout: SerializedLayout): SerializedLayout {
  const copy = JSON.parse(JSON.stringify(layout)) as SerializedLayout;
  copy.grid = { ...copy.grid, orientation: copy.grid.orientation === 'VERTICAL' ? 'HORIZONTAL' : 'VERTICAL', width: copy.grid.height, height: copy.grid.width };
  return copy;
}

/** The arrangement a window of this shape shows: its own, else the other one restacked, else none (panels as tabs). */
export function layoutForForm(ws: Pick<WorkspaceRecord, 'layout' | 'portraitLayout'>, form: ArrangementForm): SerializedLayout | null {
  if (form === 'portrait') return ws.portraitLayout ?? (ws.layout ? restackLayout(ws.layout) : null);
  return ws.layout ?? (ws.portraitLayout ? restackLayout(ws.portraitLayout) : null);
}

/** The workspace with the arrangement for this shape replaced (the other one is left as it is). */
export function withFormLayout<T extends Pick<WorkspaceRecord, 'layout' | 'portraitLayout'>>(ws: T, form: ArrangementForm, layout: SerializedLayout | null): T {
  if (form === 'landscape') return { ...ws, layout };
  const next = { ...ws };
  if (layout) next.portraitLayout = layout;
  else delete next.portraitLayout;
  return next;
}

function groupIds(n: SerializedGridNode, out: Set<string>): Set<string> {
  if (n.type === 'leaf') out.add((n.data as SerializedGroupState).id);
  else for (const c of n.data as SerializedGridNode[]) groupIds(c, out);
  return out;
}

/** The grid without these panels: emptied groups go, and so do emptied splits (one empty group stays if nothing is left). */
function pruneGrid(grid: SerializedGrid, drop: ReadonlySet<string>): SerializedGrid {
  const prune = (n: SerializedGridNode): SerializedGridNode | undefined => {
    if (n.type === 'leaf') {
      const g = n.data as SerializedGroupState;
      if (!g.views.some((v) => drop.has(v))) return n;
      const views = g.views.filter((v) => !drop.has(v));
      if (!views.length) return undefined;
      return { ...n, data: { ...g, views, activeView: g.activeView && views.includes(g.activeView) ? g.activeView : views[0] } };
    }
    const kids = (n.data as SerializedGridNode[]).map(prune).filter((c): c is SerializedGridNode => !!c);
    return kids.length ? { ...n, data: kids } : undefined;
  };
  const root = prune(grid.root);
  if (root && root.type === 'branch') return { ...grid, root };
  const first = [...groupIds(grid.root, new Set())][0] ?? 'g_empty';
  return { ...grid, root: { type: 'branch', data: root ? [root] : [{ type: 'leaf', data: { id: first, views: [] } }] } };
}

/**
 * The arrangement a window switches to, keeping the panel windows open now (2026-11-03). Those windows sit on other
 * monitors and have nothing to do with this window's shape, so they stay as they are: the target's own panel windows give
 * way to them, and the panels they show leave the target's grid and floating groups.
 */
export function keepPanelWindows(target: SerializedLayout | null, current: SerializedLayout | null): SerializedLayout | null {
  const pops = current?.popoutGroups ?? [];
  if (!target || (!pops.length && !target.popoutGroups?.length)) return target;
  const inPops = new Set<string>();
  const shown = (p: NonNullable<SerializedLayout['popoutGroups']>[number]) => (p.grid ? layoutPanelIds({ grid: p.grid, panels: {} }) : (p.data?.views ?? []));
  for (const p of pops) for (const id of shown(p)) inPops.add(id);
  const grid = pruneGrid(target.grid, inPops);
  const ids = groupIds(grid.root, new Set());
  const floatingGroups = (target.floatingGroups ?? [])
    .map((f) => (f.grid ? { ...f, grid: pruneGrid(f.grid, inPops) } : f.data ? { ...f, data: { ...f.data, views: f.data.views.filter((v) => !inPops.has(v)) } } : f))
    .filter((f) => (f.grid ? layoutPanelIds({ grid: f.grid, panels: {} }).length : f.data?.views.length));
  const panels = { ...target.panels };
  for (const id of inPops) if (current?.panels[id]) panels[id] = current.panels[id]!;
  const out: SerializedLayout = { ...target, grid, panels };
  if (floatingGroups.length) out.floatingGroups = floatingGroups;
  else delete out.floatingGroups;
  // a panel window goes back into the group it came from when it closes; a group this arrangement lacks is let go
  if (pops.length)
    out.popoutGroups = pops.map((p) => {
      if (!p.gridReferenceGroup || ids.has(p.gridReferenceGroup)) return p;
      const q = { ...p };
      delete q.gridReferenceGroup;
      return q;
    });
  else delete out.popoutGroups;
  return out;
}

// ---------------------------------------------------------------- what each client profile sees (2026-11-06)

/** The most recently saved `max` of a workspace's profile arrangements (the oldest go first). */
export function capProfiles(m: Record<string, ProfileLayout>, max: number = WS_LIMITS.profiles): Record<string, ProfileLayout> {
  const keys = Object.keys(m);
  if (keys.length <= max) return m;
  const keep = new Set(keys.sort((a, b) => (m[b]!.updatedAt || '').localeCompare(m[a]!.updatedAt || '')).slice(0, max));
  return Object.fromEntries(Object.entries(m).filter(([k]) => keep.has(k)));
}

/**
 * Profile arrangements as stored, checked: known profile names other than the desktop's, layouts sanitized against the
 * workspace's own panels, sane revisions, at most WS_LIMITS.profiles. Undefined when none is left.
 */
export function sanitizeProfileLayouts(raw: unknown, panels: Readonly<Record<string, Pick<PanelRecord, 'type'>>>): Record<string, ProfileLayout> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const panelIds = new Set(Object.keys(panels));
  const out: Record<string, ProfileLayout> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>).slice(0, 64)) {
    if (k === 'desktop' || !PROFILE_RE.test(k) || !v || typeof v !== 'object' || Array.isArray(v)) continue;
    const x = v as Record<string, unknown>;
    const layout = x.layout == null ? null : sanitizeLayout(x.layout, panelIds).layout;
    const portraitLayout = x.portraitLayout == null ? null : sanitizeLayout(x.portraitLayout, panelIds).layout;
    const view = sanitizeProfileView(x.view, panels);
    const revision = typeof x.revision === 'number' && Number.isInteger(x.revision) && x.revision >= 0 ? x.revision : 0;
    const updatedAt = typeof x.updatedAt === 'string' && x.updatedAt.length <= 40 ? x.updatedAt : '';
    out[k] = { layout, ...(portraitLayout ? { portraitLayout } : {}), ...(view ? { view } : {}), revision, updatedAt };
  }
  const capped = capProfiles(out);
  return Object.keys(capped).length ? capped : undefined;
}

/** A profile's viewing state, checked: only panels the workspace has, only their VIEW_PARAM_KEYS, small plain JSON. */
export function sanitizeProfileView(raw: unknown, panels: Readonly<Record<string, Pick<PanelRecord, 'type'>>>): Record<string, Record<string, JsonValue>> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, Record<string, JsonValue>> = {};
  for (const [id, v] of Object.entries(raw as Record<string, unknown>)) {
    const rec = panels[id];
    if (!rec || !WS_ID_RE.test(id) || !v || typeof v !== 'object' || Array.isArray(v)) continue;
    const kept = Object.fromEntries(Object.entries(v as Record<string, unknown>).filter(([k]) => isViewParam(rec.type, k)));
    if (Object.keys(kept).length && plainJson(kept)) out[id] = kept as Record<string, JsonValue>;
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * A workspace as one client profile sees it. The desktop: the record as stored. Another profile: its own arrangement when
 * it has one (else the desktop's, until it saves one), with a revision that moves when either its own arrangement or the
 * shared structure changes (the two counters only ever rise, so their sum does too). `layouts` is never shown.
 */
export function viewForProfile(ws: WorkspaceRecord, profile: ClientProfile): WorkspaceRecord {
  const { layouts, ...rest } = ws;
  if (profile === 'desktop') return rest;
  const own = layouts?.[profile];
  if (!own) return rest;
  // what each panel shows is shared; how it is viewed here is this client's own (none yet: the panel starts unscrolled)
  const panels: Record<string, PanelRecord> = {};
  for (const [id, rec] of Object.entries(ws.panels)) panels[id] = { ...rec, params: { ...splitParams(rec).semantic, ...(own.view?.[id] ?? {}) } };
  const out: WorkspaceRecord = { ...rest, panels, layout: own.layout, revision: ws.revision + own.revision };
  if (own.portraitLayout) out.portraitLayout = own.portraitLayout;
  else delete out.portraitLayout;
  return out;
}

/** The whole state as one client profile sees it: its arrangements and its active workspace; the profile maps stay behind. */
export function stateForProfile(state: WorkspacesState, profile: ClientProfile): WorkspacesState {
  const { active, ...prefs } = state.prefs;
  const mine = profile === 'desktop' ? undefined : active?.[profile];
  const known = !!mine && state.workspaces.some((w) => w.id === mine);
  return {
    ...state,
    workspaces: state.workspaces.map((w) => viewForProfile(w, profile)),
    removed: state.removed.map((w) => viewForProfile(w, 'desktop')),
    prefs: { ...prefs, ...(known ? { activeWorkspaceId: mine } : {}) },
  };
}

/** JSON with every object's keys in order: two records with the same contents compare equal whatever order they were built in. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v as object).sort().filter((k) => (v as Record<string, unknown>)[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonicalJson((v as Record<string, unknown>)[k])}`).join(',')}}`;
  return JSON.stringify(v) ?? 'null';
}

/**
 * The part of a workspace every client shares: its panels (what each shows, without its viewing state, VIEW_PARAM_KEYS)
 * and what names it. Where the panels sit, and how each is scrolled, filtered or zoomed, is not part of it.
 */
export function sharedStructure(ws: Pick<WorkspaceRecord, 'name' | 'icon' | 'projectId' | 'teamId' | 'templateId' | 'modeId' | 'imported' | 'panels'>): string {
  const panels = Object.fromEntries(Object.entries(ws.panels).map(([id, rec]) => [id, { ...rec, params: splitParams(rec).semantic }]));
  return canonicalJson({ name: ws.name, icon: ws.icon, projectId: ws.projectId, teamId: ws.teamId, templateId: ws.templateId, modeId: ws.modeId, imported: ws.imported, panels });
}

/**
 * After a save was refused because the workspace changed elsewhere (2026-11-06): when this client's own arrangement was not
 * what changed (another client added, closed or changed a panel), the change can be taken in without asking. Panels added
 * here stay, panels closed here stay closed, a panel changed only elsewhere takes the other's record, and a panel added
 * elsewhere is kept (it then shows as a tab). Undefined when this client's arrangement itself changed: the user decides.
 */
export function mergeAfterConflict(input: { base: Record<string, PanelRecord>; mine: Record<string, PanelRecord>; theirs: Record<string, PanelRecord>; baseLayout: SerializedLayout | null; theirLayout: SerializedLayout | null }): Record<string, PanelRecord> | undefined {
  const { base, mine, theirs } = input;
  if (canonicalJson(input.baseLayout) !== canonicalJson(input.theirLayout)) return undefined;
  const merged: Record<string, PanelRecord> = { ...theirs };
  for (const [id, rec] of Object.entries(mine)) {
    if (!base[id]) merged[id] = rec;
    else if (theirs[id] && canonicalJson(rec) !== canonicalJson(base[id])) merged[id] = rec;
  }
  for (const id of Object.keys(base)) if (!mine[id]) delete merged[id];
  return Object.keys(merged).length <= WS_LIMITS.panels ? merged : undefined;
}

// ---------------------------------------------------------------- schemas (records, prefs, import)

const isoish = z.string().min(4).max(40);
const wsId = z.string().regex(WS_ID_RE);
const nameSchema = z
  .string()
  .transform((s) => s.replace(/\p{Cc}/gu, ' ').trim())
  .pipe(z.string().min(1).max(WS_LIMITS.name));

export const panelContextSchema = z.object({
  mode: z.enum(['follow', 'pinned', 'linked']),
  projectId: z.string().max(200).nullable().optional(),
  group: z.enum(LINK_GROUPS).optional(),
});

export const panelRecordSchema = z.object({
  id: wsId,
  type: z.string().regex(PANEL_TYPE_RE),
  params: z.record(z.unknown()).refine((p) => plainJson(p), 'Panel parameters must be small plain JSON'),
  context: panelContextSchema,
  createdAt: isoish,
});

const panelsSchema = z
  .record(panelRecordSchema)
  .refine((r) => Object.keys(r).length <= WS_LIMITS.panels, `At most ${WS_LIMITS.panels} panels in a workspace`)
  .refine((r) => Object.entries(r).every(([k, v]) => k === v.id), 'Panel keys must match their ids');

export const workspaceInputSchema = z.object({
  id: wsId,
  name: nameSchema,
  icon: z.string().max(40).optional(),
  projectId: z.string().max(200).nullable(),
  teamId: z.string().regex(/^[a-f0-9]{32}$/).optional(),
  templateId: z.string().max(40).optional(),
  // a token, not an enum: a newer build's mode is kept rather than failing the whole record
  modeId: z.string().regex(TOKEN_RE).optional(),
  imported: z.boolean().optional(),
  layout: z.unknown(),
  portraitLayout: z.unknown().optional(),
  panels: panelsSchema,
  createdAt: isoish,
  updatedAt: isoish.optional(),
  revision: z.number().int().min(0).optional(),
});
export type WorkspaceInput = z.infer<typeof workspaceInputSchema>;

export const workspacePutSchema = z.object({ baseRevision: z.number().int().min(0), workspace: workspaceInputSchema });

export const prefsPatchSchema = z.object({
  activeWorkspaceId: wsId.optional(),
  library: z
    .object({
      open: z.boolean().optional(),
      width: z.number().min(160).max(520).optional(),
      favorites: z.array(z.string().regex(PANEL_TYPE_RE)).max(40).optional(),
      collapsed: z.array(z.string().max(40)).max(40).optional(),
    })
    .optional(),
  uiScale: z.number().min(0.8).max(1.6).optional(),
  uiScaleMode: z.enum(['auto', 'fixed']).optional(),
  textScale: z.number().min(TEXT_SCALE_RANGE[0]).max(TEXT_SCALE_RANGE[1]).optional(),
  backdrop: z.object({ kind: z.enum(['scene', 'abstract', 'plain']).optional(), dim: z.number().min(0).max(1).optional() }).optional(),
  gettingStartedSeen: z.boolean().optional(),
  pinned: z.array(z.object({ kind: z.enum(['workspace', 'project', 'conversation']), ref: z.string().min(1).max(200), label: z.string().min(1).max(120) })).max(PINNED_LIMIT).optional(),
  // checked again by sanitizeWindows and sanitizePresets (placements, one window per workspace, limits)
  windows: z.array(z.object({ id: z.string().regex(WINDOW_ID_RE), workspaceId: wsId, placement: z.unknown().optional() })).max(WS_LIMITS.windows).optional(),
  presets: z
    .array(
      z.object({
        id: wsId,
        name: nameSchema,
        main: z.object({ workspaceId: wsId.optional(), placement: z.unknown().optional() }),
        windows: z.array(z.object({ workspaceId: wsId, placement: z.unknown().optional() })).max(WS_LIMITS.windows),
        createdAt: isoish,
        updatedAt: isoish,
      }),
    )
    .max(WS_LIMITS.presets)
    .optional(),
  // checked again, one by one, by sanitizeUserTemplates
  templates: z.array(z.unknown()).max(WS_LIMITS.templates).optional(),
  newTools: z.enum(NEW_TOOL_PLACEMENTS).optional(),
  knowledge: z.enum(KNOWLEDGE_TOOLS).optional(),
  // the beginner's view (upgrade plan 5.4): on or off, and tools opened while on (added to what is kept; at most
  // BEGINNER_USED_MAX, shared/beginner.ts mergeBeginner)
  beginner: z.object({ on: z.boolean().optional(), used: z.array(z.string().regex(PANEL_TYPE_RE)).max(40).optional() }).optional(),
  // the sidebar's tools (2026-12-21), checked again by sanitizeNavTools; null goes back to the standard list
  nav: z.object({ order: z.array(z.string().max(60)).max(80), hidden: z.array(z.string().max(60)).max(80) }).nullable().optional(),
});
export type PrefsPatch = z.infer<typeof prefsPatchSchema>;

const cleanName = (s: unknown): string | undefined => {
  if (typeof s !== 'string') return undefined;
  const n = s.replace(/\p{Cc}/gu, ' ').trim().slice(0, WS_LIMITS.name);
  return n || undefined;
};

/**
 * The open workspace windows as stored (2026-11-03), checked: known shapes, sane placements, at most WS_LIMITS.windows,
 * one window per workspace, and (when `known` is given) only workspaces that still exist.
 */
export function sanitizeWindows(raw: unknown, known?: ReadonlySet<string>): WorkspaceWindow[] {
  if (!Array.isArray(raw)) return [];
  const out: WorkspaceWindow[] = [];
  for (const x of raw) {
    if (out.length >= WS_LIMITS.windows) break;
    const w = x as Record<string, unknown> | null;
    if (!w || typeof w.id !== 'string' || !WINDOW_ID_RE.test(w.id) || typeof w.workspaceId !== 'string' || !WS_ID_RE.test(w.workspaceId)) continue;
    if (known && !known.has(w.workspaceId)) continue;
    if (out.some((o) => o.id === w.id || o.workspaceId === w.workspaceId)) continue;
    const placement = parsePlacement(w.placement);
    out.push({ id: w.id, workspaceId: w.workspaceId, ...(placement ? { placement } : {}) });
  }
  return out;
}

/**
 * Window presets as stored (2026-11-03), checked. A preset may name a workspace that was removed since: it is kept, and
 * restoring the preset says which window it skipped. No workspace is in two of a preset's windows.
 */
export function sanitizePresets(raw: unknown): WindowPreset[] {
  if (!Array.isArray(raw)) return [];
  const out: WindowPreset[] = [];
  for (const x of raw) {
    if (out.length >= WS_LIMITS.presets) break;
    const p = x as Record<string, unknown> | null;
    const name = cleanName(p?.name);
    if (!p || typeof p.id !== 'string' || !WS_ID_RE.test(p.id) || !name || out.some((o) => o.id === p.id)) continue;
    const m = (p.main ?? {}) as Record<string, unknown>;
    const mainWs = typeof m.workspaceId === 'string' && WS_ID_RE.test(m.workspaceId) ? m.workspaceId : undefined;
    const mainPlace = parsePlacement(m.placement);
    const windows: PresetWindow[] = [];
    for (const w of Array.isArray(p.windows) ? p.windows : []) {
      if (windows.length >= WS_LIMITS.windows) break;
      const e = w as Record<string, unknown> | null;
      if (!e || typeof e.workspaceId !== 'string' || !WS_ID_RE.test(e.workspaceId) || e.workspaceId === mainWs || windows.some((o) => o.workspaceId === e.workspaceId)) continue;
      const placement = parsePlacement(e.placement);
      windows.push({ workspaceId: e.workspaceId, ...(placement ? { placement } : {}) });
    }
    const at = (v: unknown, fallback: string) => (typeof v === 'string' && v.length >= 4 && v.length <= 40 ? v : fallback);
    const createdAt = at(p.createdAt, new Date().toISOString());
    out.push({ id: p.id, name, main: { ...(mainWs ? { workspaceId: mainWs } : {}), ...(mainPlace ? { placement: mainPlace } : {}) }, windows, createdAt, updatedAt: at(p.updatedAt, createdAt) });
  }
  return out;
}

// ---------------------------------------------------------------- starting points saved from an arrangement (2026-11-03)

/** The layout with its panel ids renamed (`map`), every other string left as it is. */
export function remapLayoutIds(layout: SerializedLayout, map: ReadonlyMap<string, string>): SerializedLayout {
  const text = JSON.stringify(layout).replace(/"([A-Za-z0-9_-]{1,80})"/g, (m, id: string) => (map.has(id) ? `"${map.get(id)}"` : m));
  return JSON.parse(text) as SerializedLayout;
}

/** A template's layout as kept: sanitized against its keys, with no panel parameters or titles. */
function templateLayout(raw: unknown, keys: ReadonlySet<string>): SerializedLayout | null {
  if (raw == null) return null;
  const { layout } = sanitizeLayout(raw, keys);
  if (!layout || !layoutPanelIds(layout).length) return null;
  for (const p of Object.values(layout.panels)) {
    delete p.params;
    delete p.title;
  }
  return layout;
}

/**
 * Saved starting points as stored, checked: known shapes, bounded counts, panel types and view tokens only, and layouts
 * sanitized against the template's own keys. Anything else a stored or sent template carries is dropped.
 */
export function sanitizeUserTemplates(raw: unknown): UserTemplate[] {
  if (!Array.isArray(raw)) return [];
  const out: UserTemplate[] = [];
  for (const x of raw) {
    if (out.length >= WS_LIMITS.templates) break;
    const t = x as Record<string, unknown> | null;
    const name = cleanName(t?.name);
    if (!t || typeof t.id !== 'string' || !WS_ID_RE.test(t.id) || !name || out.some((o) => o.id === t.id)) continue;
    const panels: UserTemplatePanel[] = [];
    for (const q of Array.isArray(t.panels) ? t.panels.slice(0, WS_LIMITS.panels) : []) {
      const p = q as Record<string, unknown> | null;
      if (!p || typeof p.key !== 'string' || !WS_ID_RE.test(p.key) || typeof p.type !== 'string' || !PANEL_TYPE_RE.test(p.type) || panels.some((o) => o.key === p.key)) continue;
      const context = p.context === 'pinned' || p.context === 'linked' ? p.context : 'follow';
      const group = LINK_GROUPS.find((g) => g === p.group);
      const view = typeof p.view === 'string' && TOKEN_RE.test(p.view) ? p.view : undefined;
      panels.push({ key: p.key, type: p.type, context, ...(context === 'linked' && group ? { group } : {}), ...(view ? { view } : {}) });
    }
    if (!panels.length) continue;
    const keys = new Set(panels.map((p) => p.key));
    const layout = templateLayout(t.layout, keys);
    const portraitLayout = templateLayout(t.portraitLayout, keys);
    const at = (v: unknown, fallback: string) => (typeof v === 'string' && v.length >= 4 && v.length <= 40 ? v : fallback);
    const createdAt = at(t.createdAt, new Date().toISOString());
    const icon = typeof t.icon === 'string' && TOKEN_RE.test(t.icon) ? t.icon : undefined;
    out.push({ id: t.id, name, ...(icon ? { icon } : {}), panels, layout, ...(portraitLayout ? { portraitLayout } : {}), createdAt, updatedAt: at(t.updatedAt, createdAt) });
  }
  return out;
}

/**
 * A starting point from an arrangement: each panel's type, context mode and link group, and its view when `view` keeps
 * one; the layouts renamed to the template's keys. A pinned panel's project, its session, file, terminal, URL and draft
 * are left behind.
 */
export function templateFromWorkspace(ws: Pick<WorkspaceRecord, 'icon' | 'layout' | 'portraitLayout' | 'panels'>, meta: { id: string; name: string; now: string }, view: (rec: PanelRecord) => string | undefined = () => undefined): UserTemplate {
  const map = new Map<string, string>();
  const panels: UserTemplatePanel[] = [];
  const shown = new Set([...layoutPanelIds(ws.layout), ...layoutPanelIds(ws.portraitLayout)]);
  // the panels in the order the arrangement shows them, then any it does not show (they come back as tabs)
  const order = [...shown].filter((id) => ws.panels[id]).concat(Object.keys(ws.panels).filter((id) => !shown.has(id)));
  for (const id of order) {
    const rec = ws.panels[id]!;
    const key = `p_t${panels.length + 1}`;
    map.set(id, key);
    const v = view(rec);
    panels.push({ key, type: rec.type, context: rec.context.mode, ...(rec.context.mode === 'linked' && rec.context.group ? { group: rec.context.group } : {}), ...(v ? { view: v } : {}) });
  }
  const raw = { id: meta.id, name: meta.name, icon: ws.icon, panels, layout: ws.layout ? remapLayoutIds(ws.layout, map) : null, portraitLayout: ws.portraitLayout ? remapLayoutIds(ws.portraitLayout, map) : undefined, createdAt: meta.now, updatedAt: meta.now };
  return sanitizeUserTemplates([raw])[0] ?? { id: meta.id, name: meta.name, panels: [], layout: null, createdAt: meta.now, updatedAt: meta.now };
}

/** A new workspace's panels and layouts from a starting point: a fresh id for each panel, nothing referenced. */
export function arrangementFromTemplate(t: UserTemplate, newId: () => string, now: string, projectId: string | null): Pick<WorkspaceRecord, 'layout' | 'portraitLayout' | 'panels'> {
  const map = new Map<string, string>();
  const panels: Record<string, PanelRecord> = {};
  for (const p of t.panels) {
    const id = newId();
    map.set(p.key, id);
    const context: PanelContext = p.context === 'pinned' ? { mode: 'pinned', ...(projectId ? { projectId } : {}) } : p.context === 'linked' ? { mode: 'linked', ...(p.group ? { group: p.group } : {}) } : { mode: 'follow' };
    panels[id] = { id, type: p.type, params: p.view ? { view: p.view } : {}, context, createdAt: now };
  }
  return { layout: t.layout ? remapLayoutIds(t.layout, map) : null, ...(t.portraitLayout ? { portraitLayout: remapLayoutIds(t.portraitLayout, map) } : {}), panels };
}

export const snapshotCreateSchema = z.object({ name: nameSchema });
export const orderSchema = z.object({ order: z.array(wsId).max(WS_LIMITS.workspaces) });
export const closedPushSchema = z.object({
  workspaceId: wsId,
  title: z.string().max(160),
  record: panelRecordSchema,
  near: z.object({ panelId: wsId, direction: z.enum(['right', 'left', 'above', 'below', 'within']) }).optional(),
});

export const workspacesExportSchema = z.object({
  schema: z.literal('agentic-os.workspaces'),
  schemaVersion: z.number().int(),
  exportedAt: z.string().max(40),
  workspaces: z.array(z.unknown()).max(WS_LIMITS.workspaces),
});

export function defaultPrefs(): ShellPrefs {
  return { library: { open: true, width: 232, favorites: [], collapsed: [] }, uiScale: 1, backdrop: { kind: 'scene', dim: 0.35 } };
}

export function emptyWorkspacesState(now = new Date().toISOString()): WorkspacesState {
  return { schemaVersion: WORKSPACES_SCHEMA_VERSION, revision: 0, workspaces: [], order: [], snapshots: [], closed: [], removed: [], prefs: defaultPrefs(), updatedAt: now };
}
