import type { AgentAppConversation, AgentOrigin, AgentProvider, AgentState, ISODate } from './types.js';
import type { AttentionItem, DispatchView, HandoffOutcome, ProjectRole } from './orchestration.js';
import type { CardActivity } from './activity.js';

/**
 * The Canvas (docs/CANVAS.md): agents as cards on a workspace. Three layers stay apart:
 *  - truth (projects, sessions, dispatches, attention), read each time and never copied as authority;
 *  - relationships the owner makes (project associations, collaboration links), domain data in the orchestration store;
 *  - presentation (positions, pins, viewport, lock), inert data in data/canvas/state.json.
 * Nothing here sends, starts, stops or grants anything.
 */

/** "all" or "project:<id>". */
export type CanvasScope = string;
export const SCOPE_RE = /^(all|project:[A-Za-z0-9_-]{1,160})$/;

/** Stable card ids: a native session, a project, or the attention card. Never titles or process ids. */
/** Every runtime's card (2026-11-06: with only Claude and Codex here, one Gemini, Grok or Local card made the whole
 * layout unsaveable, "That layout cannot be saved"). Managed ids are 32 hex, native ones UUIDs. */
export const NODE_RE = /^(agent:(claude|codex|antigravity|grok|cursor|opencode|local):[0-9a-f][0-9a-f-]{7,63}|project:[A-Za-z0-9_-]{1,160}|attention)$/i;

export const agentNodeId = (provider: AgentProvider, sessionId: string) => `agent:${provider}:${sessionId.toLowerCase()}`;
export const projectNodeId = (projectId: string) => `project:${projectId}`;
export const sessionKeyOf = (nodeId: string) => (nodeId.startsWith('agent:') ? nodeId.slice('agent:'.length) : undefined);

// ---------------------------------------------------------------- relationships (domain data)

/** An agent shown as taking part in a project. Changes nothing about the session itself. */
export interface ProjectAssociation {
  id: string;
  projectId: string;
  /** provider:sessionId */
  sessionKey: string;
  role?: ProjectRole['role'];
  createdAt: ISODate;
  rev: number;
  /** A removal leaves a tombstone, so a stale window cannot bring it back unnoticed. */
  removedAt?: ISODate;
  removedRev?: number;
}

export type LinkKind = 'review' | 'collaborate';

/** "Review with" or "collaborate with", between two agents within a project. Sends nothing. */
export interface CollaborationLink {
  id: string;
  projectId: string;
  sourceKey: string;
  targetKey: string;
  kind: LinkKind;
  createdAt: ISODate;
  rev: number;
  removedAt?: ISODate;
  removedRev?: number;
}

/** Where an agent's project membership comes from. Observed and manual are kept apart. */
export interface Membership {
  projectId: string;
  basis: 'observed' | 'manual';
  role?: ProjectRole['role'];
  associationId?: string;
}

/** Whether a session is shown under a project: its observed project, or a manual association. */
export function inProject(a: { projectId?: string; memberships?: Array<{ projectId: string }> }, projectId: string): boolean {
  return a.projectId === projectId || !!a.memberships?.some((m) => m.projectId === projectId);
}

/** The projects a session is shown under, observed first. */
export function projectsOf(a: { projectId?: string; memberships?: Array<{ projectId: string }> }): string[] {
  return [...new Set([...(a.projectId ? [a.projectId] : []), ...(a.memberships ?? []).map((m) => m.projectId)])];
}

/**
 * The one membership resolver: the observed primary project, then manual associations. A manual association for the
 * observed project is folded into that entry (its id kept, so it can be unlinked without touching the observation).
 */
export function resolveMemberships(primary: string | undefined, manual: Array<Pick<ProjectAssociation, 'id' | 'projectId' | 'role'>>): Membership[] {
  const out: Membership[] = primary ? [{ projectId: primary, basis: 'observed' }] : [];
  for (const m of manual) {
    const same = out.find((x) => x.projectId === m.projectId);
    if (same) Object.assign(same, { associationId: m.id, ...(m.role ? { role: m.role } : {}) });
    else out.push({ projectId: m.projectId, basis: 'manual', associationId: m.id, ...(m.role ? { role: m.role } : {}) });
  }
  return out;
}

// ---------------------------------------------------------------- presentation (inert data)

export interface NodePlacement {
  x: number;
  y: number;
  /** Shown in this scope even when not otherwise relevant. */
  pinned?: boolean;
  /** Removed from this canvas (the session itself is untouched). */
  hidden?: boolean;
  /** The title when the card was placed: names the card if its session later cannot be found. Never used to find a session. */
  label?: string;
}

export interface ScopeLayout {
  scope: CanvasScope;
  rev: number;
  nodes: Record<string, NodePlacement>;
  viewport?: { x: number; y: number; zoom: number };
  locked?: boolean;
  snap?: boolean;
  deskWidth?: number;
  savedAt?: ISODate;
}

export const LAYOUT_LIMITS = { nodes: 600, coord: 1_000_000, zoomMin: 0.05, zoomMax: 4, deskMin: 320, deskMax: 1400 } as const;

// ---------------------------------------------------------------- the projection the page draws

export interface CanvasAgent {
  nodeId: string;
  key: string;
  provider: AgentProvider;
  sessionId: string;
  title: string;
  state: AgentState;
  stateSource: string;
  origin: AgentOrigin;
  model?: string;
  effort?: string;
  lastActivityAt?: ISODate;
  /** The observed primary project (folder or files touched), if any. */
  primaryProjectId?: string;
  memberships: Membership[];
  app?: AgentAppConversation;
  /** An Agentic OS turn running in the session (the only kind "Stop" can stop). */
  ownedTurnId?: string;
  attention: number;
  /** A pinned or saved card whose session is no longer in the recent list, or cannot be found. */
  unavailable?: string;
  /** The session is older than the recent list but was found read-only. */
  aged?: boolean;
  /** Live Activity's newest observed operation for this session, as one line. Observation, never a permission. */
  activity?: CardActivity;
}

export interface CanvasProject {
  nodeId: string;
  id: string;
  name: string;
  rootPath?: string;
  vaultNotePath?: string;
  roles: ProjectRole[];
}

export type CanvasEdgeType = 'membership' | 'collaboration' | 'dispatch' | 'attention';

export interface CanvasEdge {
  id: string;
  type: CanvasEdgeType;
  source: string;
  target: string;
  /** membership */
  basis?: 'observed' | 'manual';
  role?: ProjectRole['role'];
  associationId?: string;
  /** collaboration */
  linkId?: string;
  kind?: LinkKind;
  projectId?: string;
  /** dispatch: the newest entry's outcome and state, and how many there are for this pair */
  outcome?: HandoffOutcome;
  state?: DispatchView['state'];
  count?: number;
  dispatchIds?: string[];
  /** attention */
  attentionKeys?: string[];
}

export interface CanvasView {
  scope: CanvasScope;
  checkedAt: ISODate;
  layout: ScopeLayout;
  /** Positions for cards without a saved one (deterministic); saved only when the page saves the layout. */
  seeds: Record<string, { x: number; y: number }>;
  projects: CanvasProject[];
  agents: CanvasAgent[];
  edges: CanvasEdge[];
  attention: AttentionItem[];
  /** The handoffs behind the dispatch lines, without their text (the outbox list shows the full entry). */
  dispatches: CanvasDispatch[];
  /** Relevant agents left out to keep the canvas readable; they are in Add agent. */
  omitted?: number;
  /** Sources that could not be read: the picture may be incomplete. */
  partial: string[];
  relationsRev: number;
  orchestration: { enabled: boolean; disabledReason?: string };
  /** The layout store is read-only (written by a newer build): positions show but are not saved. */
  layoutReadOnly?: string;
}

/** A handoff as a dispatch line's popover shows it. */
export interface CanvasDispatch {
  id: string;
  sourceKey: string;
  targetKey: string;
  projectId?: string;
  route: DispatchView['route'];
  state: DispatchView['state'];
  stateReason?: string;
  outcome: HandoffOutcome;
  objective?: string;
  work: DispatchView['work']['state'];
  resolution?: 'resolved' | 'blocked';
  canCancel: boolean;
  canApprove: boolean;
  createdAt: ISODate;
  updatedAt: ISODate;
}

/** A canvas exported as a file: layouts and relationships only, inert. */
export interface CanvasExport {
  kind: 'agentic-os-canvas';
  schemaVersion: number;
  exportedAt: ISODate;
  layouts: Record<string, ScopeLayout>;
  relationships: { associations: ProjectAssociation[]; links: CollaborationLink[] };
}

/** Every agent the Canvas could add: the discovered sessions, searchable. */
export interface CanvasCandidate {
  key: string;
  nodeId: string;
  provider: AgentProvider;
  title: string;
  state: AgentState;
  primaryProjectId?: string;
  lastActivityAt?: ISODate;
  app?: boolean;
  /** Older than the recent list; found by its session id. */
  aged?: boolean;
}
