/*
 * Agent-proposed workspace starting points (Herdr H6 step 2, 2026-11-07; pattern after herdr-app 207dbdc (Apache-2.0),
 * its layout documents of row, column, stack and block nodes and its synchronous `check`, rewritten here: nothing of
 * Herdr's code is copied).
 *
 * An agent describes an arrangement in a small grammar; it is compiled into Dockview's serialized layout and checked with
 * the existing sanitizers and the `UserTemplate` rules (shared/workspaces.ts), so a proposal can name panel types and
 * where they sit, and nothing else: never a session, a file, a terminal, a URL, a draft or an approval, and no panel
 * parameters. Problems come back at once, each naming the field. A valid proposal is only stored: nothing exists until
 * The owner clicks it under Proposed in the starting points, and making a workspace from it gives every panel and group a new
 * id and starts, sends and grants nothing.
 *
 * The grammar (JSON):
 *   node   = { "row": [node, ...] } | { "column": [node, ...] } | { "stack": [panel, ...] } | panel, each with an optional
 *            "weight" (its share beside its siblings, default 1)
 *   panel  = { "panel": "<panel type>", "weight"?: n, "context"?: "follow" | "pinned" | "linked", "group"?: "a" | "b" | "c" | "d" }
 * A row lays its children side by side, a column one above the other, a stack shows its panels as tabs of one group.
 */
import { arrangementFromTemplate, LINK_GROUPS, layoutPanelIds, remapLayoutIds, sanitizeUserTemplates, WS_ID_RE, type LinkGroup, type PanelContextMode, type SerializedGridNode, type SerializedLayout, type UserTemplate, type UserTemplatePanel, type WorkspaceRecord } from './workspaces.js';

export const PROPOSAL_LIMITS = {
  /** Proposals kept at once; the next is refused until the owner creates or dismisses one. */
  proposals: 20,
  panels: 24,
  /** Nesting of rows, columns and stacks. */
  depth: 6,
  children: 12,
  name: 80,
  reason: 400,
  /** The proposal as JSON, in characters. */
  bytes: 16_000,
  problems: 20,
} as const;

/**
 * The panel types a proposal may name: the Panel Library's own (client/src/panels/registry.ts, checked by
 * workspace-proposals.test.ts). Each opens empty in a workspace made from a proposal, as from a template.
 */
export const PROPOSABLE_PANEL_TYPES = [
  'new-managed', 'team', 'tests', 'shared-conversation', 'integration', 'managed-activity', 'managed-requests', 'managed-context', 'managed-changes', 'projects', 'agents', 'conversation', 'canvas', 'activity',
  'changes', 'memory', 'vault-changes', 'graph', 'explorer', 'diff-review', 'editor', 'terminal', 'notes', 'tasks', 'browser', 'media', 'agent-setup', 'integrations', 'connections', 'system', 'theme-studio', 'usage', 'voice',
  // Issues and Releases (2026-11-20, G1: the panels B1 and B2 registered; applying a proposal opens no panel of a module that is off: dock.open, as for the other module panels)
  'issues', 'releases',
  // Shared projects (2026-11-22, package 3A): opening it only reads; a proposal never opens it while the collaboration module is off (dock.open)
  'shared-projects',
  // the shared call (2026-11-22, package 6A): opening it captures nothing; never opened while the collaboration module is off (dock.open)
  'shared-call',
  // Local models (2026-11-22): a panel of its own instead of a section of System; a module panel like the two above
  'local-models',
  // Image and video (2026-11-22, cockpit plan M1): ComfyUI as an engine, a module panel like Local models
  'local-media',
  // Swarm (WP-8, Track G; the guided Swarm screens since 2026-12-09): opening it starts, sends or grants nothing
  'native-workspace',
] as const;

/** These panels need a selected record or start a shell when opened. Agent navigation opens other library panels empty. */
export const CONTEXTUAL_OR_ACTIVE_PANELS: ReadonlySet<string> = new Set(['team', 'tests', 'shared-conversation', 'integration', 'managed-activity', 'managed-requests', 'managed-context', 'managed-changes', 'diff-review', 'terminal']);
export const NAVIGABLE_PANELS = PROPOSABLE_PANEL_TYPES.filter(t => !CONTEXTUAL_OR_ACTIVE_PANELS.has(t)) as unknown as readonly [string, ...string[]];

/** Workspace icons a proposal may name (client/src/workspaces/LibraryRail.tsx WORKSPACE_ICONS). */
export const PROPOSAL_ICONS = ['square-dashed', 'hammer', 'telescope', 'waypoints', 'palette', 'user', 'users', 'layout', 'code', 'activity', 'bot'] as const;

/** Field names that would carry a reference or a parameter: refused with a reason that says which. */
const REFERENCES = /^(session|sessions|sessionid|sessionkey|conversation|conversationid|agent|agentid|file|files|path|root|dir|folder|terminal|terminalid|pty|command|cmd|url|uri|href|link|src|address|draft|draftid|approval|approvals|grant|grants|token|key|team|teamid|task|taskid|project|projectid|room|roomid)$/i;
const PARAMETERS = /^(params|parameters|props|options|args|view|title|id|state|config|settings|data)$/i;
const URL_RE = /\b(?:[a-z][a-z0-9+.-]*:\/\/|www\.)\S+|\b(?:file|data|javascript|vscode|claude|codex|hermes):\S+/i;
const PATH_RE = /\b[A-Z]:[\\/]|\\\\[^\s\\]+\\|(?:^|\s)~[\\/]|(?:^|\s)\/(?:home|Users|root|etc|var|tmp)\//i;

export interface ProposalInput {
  name: string;
  reason: string;
  icon?: string;
  layout: unknown;
}

export type ProposalCheck = { ok: true; template: Omit<UserTemplate, 'id' | 'createdAt' | 'updatedAt'> } | { ok: false; problems: string[] };

type Leaf = { type: string; context: PanelContextMode; group?: LinkGroup; weight: number };
type Tree = { kind: 'row' | 'column'; weight: number; children: Tree[] } | { kind: 'stack'; weight: number; panels: Leaf[] };

const plainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v) && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);

/** Checks the proposal's text fields: present, bounded, and free of links and paths. */
function text(field: string, v: unknown, max: number, problems: string[], required: boolean): string | undefined {
  if (v === undefined && !required) return undefined;
  if (typeof v !== 'string' || !v.trim()) {
    problems.push(`${field}: required text.`);
    return undefined;
  }
  const s = v.replace(/\p{Cc}/gu, ' ').trim();
  if (s.length > max) problems.push(`${field}: at most ${max} characters (got ${s.length}).`);
  if (URL_RE.test(s)) problems.push(`${field}: contains a URL or link; a proposal names panel types and placement only.`);
  else if (PATH_RE.test(s)) problems.push(`${field}: contains a file path; a proposal names panel types and placement only.`);
  return s.slice(0, max);
}

function refused(at: string, key: string): string {
  if (REFERENCES.test(key)) return `${at}.${key}: a reference is not allowed; a proposal names panel types and placement only, never a session, a file, a terminal, a URL, a draft or an approval.`;
  if (PARAMETERS.test(key)) return `${at}.${key}: panel parameters are not allowed; each panel opens empty, as from a template.`;
  return `${at}.${key}: unknown field.`;
}

/** Validates the grammar into a tree, collecting every problem with the field it is in. */
function parseNode(v: unknown, at: string, depth: number, problems: string[], count: { panels: number }): Tree | undefined {
  if (!plainObject(v)) {
    problems.push(`${at}: expected an object with one of "row", "column", "stack" or "panel".`);
    return undefined;
  }
  if (depth > PROPOSAL_LIMITS.depth) {
    problems.push(`${at}: nested deeper than ${PROPOSAL_LIMITS.depth} levels.`);
    return undefined;
  }
  const kinds = (['row', 'column', 'stack', 'panel'] as const).filter((k) => k in v);
  if (kinds.length !== 1) {
    problems.push(`${at}: needs exactly one of "row", "column", "stack" or "panel"${kinds.length ? ` (has ${kinds.join(' and ')})` : ''}.`);
    return undefined;
  }
  const kind = kinds[0]!;
  const allowed = kind === 'panel' ? ['panel', 'weight', 'context', 'group'] : [kind, 'weight'];
  for (const key of Object.keys(v)) if (!allowed.includes(key)) problems.push(refused(at, key));
  let weight = 1;
  if (v.weight !== undefined) {
    if (typeof v.weight !== 'number' || !Number.isFinite(v.weight) || v.weight < 0.05 || v.weight > 100) problems.push(`${at}.weight: a number from 0.05 to 100.`);
    else weight = v.weight;
  }
  if (kind === 'panel') {
    const leaf = parseLeaf(v, at, problems, count);
    return leaf ? { kind: 'stack', weight, panels: [{ ...leaf, weight }] } : undefined;
  }
  const list = v[kind];
  if (!Array.isArray(list) || !list.length) {
    problems.push(`${at}.${kind}: a non-empty list.`);
    return undefined;
  }
  if (list.length > PROPOSAL_LIMITS.children) problems.push(`${at}.${kind}: at most ${PROPOSAL_LIMITS.children} entries.`);
  const items = list.slice(0, PROPOSAL_LIMITS.children);
  if (kind === 'stack') {
    const panels: Leaf[] = [];
    items.forEach((x, i) => {
      const where = `${at}.stack[${i}]`;
      if (!plainObject(x) || !('panel' in x)) {
        problems.push(`${where}: a stack holds panels only ({ "panel": "<type>" }).`);
        return;
      }
      for (const key of Object.keys(x)) if (!['panel', 'context', 'group'].includes(key)) problems.push(key === 'weight' ? `${where}.weight: panels in a stack share one group; weigh the stack instead.` : refused(where, key));
      const leaf = parseLeaf(x, where, problems, count);
      if (leaf) panels.push({ ...leaf, weight: 1 });
    });
    return panels.length ? { kind: 'stack', weight, panels } : undefined;
  }
  const children = items.map((x, i) => parseNode(x, `${at}.${kind}[${i}]`, depth + 1, problems, count)).filter((c): c is Tree => !!c);
  return children.length ? { kind, weight, children } : undefined;
}

function parseLeaf(v: Record<string, unknown>, at: string, problems: string[], count: { panels: number }): Omit<Leaf, 'weight'> | undefined {
  const type = v.panel;
  if (typeof type !== 'string' || !(PROPOSABLE_PANEL_TYPES as readonly string[]).includes(type)) {
    const shown = typeof type === 'string' ? `"${type.slice(0, 60)}"` : typeof type;
    problems.push(`${at}.panel: unknown panel type ${shown}. Panel types: ${PROPOSABLE_PANEL_TYPES.join(', ')}.`);
    return undefined;
  }
  if (++count.panels > PROPOSAL_LIMITS.panels) {
    if (count.panels === PROPOSAL_LIMITS.panels + 1) problems.push(`${at}: at most ${PROPOSAL_LIMITS.panels} panels in a proposal.`);
    return undefined;
  }
  let context: PanelContextMode = 'follow';
  if (v.context !== undefined) {
    if (v.context === 'follow' || v.context === 'pinned' || v.context === 'linked') context = v.context;
    else problems.push(`${at}.context: "follow", "pinned" or "linked".`);
  }
  let group: LinkGroup | undefined;
  if (v.group !== undefined) {
    group = LINK_GROUPS.find((g) => g === v.group);
    if (!group) problems.push(`${at}.group: one of ${LINK_GROUPS.join(', ')}.`);
    else if (context !== 'linked') problems.push(`${at}.group: only for a panel with "context": "linked".`);
  }
  return { type, context, ...(context === 'linked' && group ? { group } : {}) };
}

/**
 * The tree as Dockview's serialized layout, on a 1000 by 700 grid: a row is a horizontal branch, a column a vertical one,
 * and a row inside a row (or a column inside a column) joins its parent's branch, since Dockview's branches alternate.
 */
function compile(tree: Tree): { panels: UserTemplatePanel[]; layout: SerializedLayout } {
  const panels: UserTemplatePanel[] = [];
  const views: SerializedLayout['panels'] = {};
  let groups = 0;
  const leaf = (t: Extract<Tree, { kind: 'stack' }>, size: number): SerializedGridNode => {
    const ids = t.panels.map((p) => {
      const key = `p_t${panels.length + 1}`;
      panels.push({ key, type: p.type, context: p.context, ...(p.group ? { group: p.group } : {}) });
      views[key] = { id: key, contentComponent: p.type };
      return key;
    });
    return { type: 'leaf', data: { id: `g_t${++groups}`, views: ids, activeView: ids[0]! }, size };
  };
  /** The children of a branch running `dir`, flattened through same-direction containers, with their shares. */
  const flat = (t: Tree, dir: 'row' | 'column', share: number): Array<{ t: Tree; share: number }> => {
    if (t.kind !== dir) return [{ t, share }];
    const total = t.children.reduce((s, c) => s + c.weight, 0);
    return t.children.flatMap((c) => flat(c, dir, (share * c.weight) / total));
  };
  const node = (t: Tree, along: number, across: number, size: number): SerializedGridNode => {
    if (t.kind === 'stack') return leaf(t, size);
    const kids = flat(t, t.kind, 1);
    return { type: 'branch', size, data: kids.map((k) => node(k.t, across, Math.round(along * k.share), Math.max(1, Math.round(along * k.share)))) };
  };
  const width = 1000;
  const height = 700;
  // the root branch runs across the grid's width (HORIZONTAL) for a row or a single group, and down its height for a column
  const orientation = tree.kind === 'column' ? 'VERTICAL' : 'HORIZONTAL';
  const rootTree: Tree = tree.kind === 'stack' ? { kind: 'row', weight: 1, children: [tree] } : tree;
  const along = orientation === 'HORIZONTAL' ? width : height;
  const across = orientation === 'HORIZONTAL' ? height : width;
  const root = node(rootTree, along, across, across);
  return { panels, layout: { grid: { root, width, height, orientation }, panels: views, activeGroup: 'g_t1' } };
}

/**
 * Checks a proposal and compiles it: every problem at once, each naming its field, or the starting point it describes,
 * as `sanitizeUserTemplates` keeps it (panel types and placement only).
 */
export function checkProposal(raw: unknown): ProposalCheck {
  const problems: string[] = [];
  if (!plainObject(raw)) return { ok: false, problems: ['The proposal must be an object with name, reason and layout.'] };
  let size = 0;
  try {
    size = JSON.stringify(raw).length;
  } catch {
    return { ok: false, problems: ['The proposal cannot be read as JSON.'] };
  }
  if (size > PROPOSAL_LIMITS.bytes) return { ok: false, problems: [`The proposal is too large (${size} characters; at most ${PROPOSAL_LIMITS.bytes}).`] };
  for (const key of Object.keys(raw)) if (!['name', 'reason', 'icon', 'layout'].includes(key)) problems.push(refused('proposal', key).replace(/^proposal\./, ''));
  const name = text('name', raw.name, PROPOSAL_LIMITS.name, problems, true);
  const reason = text('reason', raw.reason, PROPOSAL_LIMITS.reason, problems, true);
  let icon: string | undefined;
  if (raw.icon !== undefined) {
    if (typeof raw.icon === 'string' && (PROPOSAL_ICONS as readonly string[]).includes(raw.icon)) icon = raw.icon;
    else problems.push(`icon: one of ${PROPOSAL_ICONS.join(', ')}.`);
  }
  const tree = raw.layout === undefined ? (problems.push('layout: required.'), undefined) : parseNode(raw.layout, 'layout', 1, problems, { panels: 0 });
  if (problems.length || !tree || !name || !reason) return { ok: false, problems: problems.length ? problems.slice(0, PROPOSAL_LIMITS.problems) : ['layout: no panel to place.'] };
  const { panels, layout } = compile(tree);
  // the existing rules decide what is kept: a proposal that loses anything to them is refused, never stored trimmed
  const now = new Date().toISOString();
  const kept = sanitizeUserTemplates([{ id: 'wp_check', name, ...(icon ? { icon } : {}), panels, layout, createdAt: now, updatedAt: now }])[0];
  if (!kept || kept.panels.length !== panels.length || !kept.layout || layoutPanelIds(kept.layout).length !== panels.length) return { ok: false, problems: ['layout: the arrangement could not be built within the workspace rules.'] };
  return { ok: true, template: { name: kept.name, ...(kept.icon ? { icon: kept.icon } : {}), panels: kept.panels, layout: kept.layout } };
}

/** A proposal as stored: the checked starting point, who proposed it and why. */
export interface WorkspaceProposal {
  id: string;
  revision: number;
  proposedBy: string;
  reason: string;
  template: UserTemplate;
  /** The proposer's request id, so a retry finds this proposal instead of making a second. */
  requestId?: string;
  createdAt: string;
  updatedAt: string;
}

export const PROPOSAL_ID_RE = /^wp_[a-z0-9]{6,32}$/;
export const PROPOSER_RE = /^[a-z][a-z0-9-]{1,39}$/;

/**
 * A stored proposal checked again on load: the template through `sanitizeUserTemplates` and the proposal's own fields
 * bounded. Anything that fails is dropped.
 */
export function sanitizeProposals(raw: unknown): WorkspaceProposal[] {
  if (!Array.isArray(raw)) return [];
  const out: WorkspaceProposal[] = [];
  for (const x of raw.slice(0, PROPOSAL_LIMITS.proposals)) {
    if (!plainObject(x)) continue;
    const { id, revision, proposedBy, reason, requestId, createdAt, updatedAt } = x;
    if (typeof id !== 'string' || !PROPOSAL_ID_RE.test(id) || out.some((o) => o.id === id)) continue;
    if (typeof proposedBy !== 'string' || !PROPOSER_RE.test(proposedBy) || typeof reason !== 'string' || !reason.trim()) continue;
    if (typeof revision !== 'number' || !Number.isInteger(revision) || revision < 1) continue;
    const t = sanitizeUserTemplates([x.template])[0];
    if (!t || t.id !== id || !t.layout) continue;
    const at = (v: unknown) => (typeof v === 'string' && v.length >= 4 && v.length <= 40 ? v : new Date().toISOString());
    out.push({ id, revision, proposedBy, reason: reason.replace(/\p{Cc}/gu, ' ').slice(0, PROPOSAL_LIMITS.reason), template: t, ...(typeof requestId === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(requestId) ? { requestId } : {}), createdAt: at(createdAt), updatedAt: at(updatedAt) });
  }
  return out;
}

/**
 * A new workspace's panels and layout from a proposal: `arrangementFromTemplate` gives every panel a fresh id and empty
 * parameters, and every group gets a fresh id too, so the workspace shares no id with the proposal or another workspace.
 */
export function arrangementFromProposal(t: UserTemplate, newId: (kind: 'p' | 'g') => string, now: string, projectId: string | null): Pick<WorkspaceRecord, 'layout' | 'panels'> {
  const made = arrangementFromTemplate(t, () => newId('p'), now, projectId);
  const groupIds = (n: SerializedGridNode | undefined): string[] => (!n ? [] : n.type === 'leaf' ? [(n.data as { id: string }).id] : (n.data as SerializedGridNode[]).flatMap(groupIds));
  const map = new Map<string, string>();
  for (const g of groupIds(made.layout?.grid.root)) if (WS_ID_RE.test(g) && !map.has(g)) map.set(g, newId('g'));
  return { layout: made.layout ? remapLayoutIds(made.layout, map) : null, panels: made.panels };
}
