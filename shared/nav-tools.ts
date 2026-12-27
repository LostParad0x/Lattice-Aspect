import { PANEL_TYPE_RE } from './workspaces.js';

/**
 * The tools in the sidebar (2026-12-21, the owner: "Users need to be able to set the tools they use all the time instead of
 * constantly clicking "Add a tool""). The standard list is NAV_PLACES; a person can keep any other tool there, take any of
 * them out and put them in their own order. Only what the sidebar lists changes: no panel, agent, session or permission.
 *
 * An entry is a standard place by its id ("issues"), or another tool by its panel type ("tool:canvas"). What is kept is the
 * person's order and the standard places they took out, so a place a later version adds still appears, in its usual spot.
 * No value at all is the standard list. Kept with the shell's preferences (data/workspaces/state.json).
 */
export interface NavTools { order: string[]; hidden: string[] }

/** The workspace frame's places in their standard order (client NavRail.tsx FRAME_PLACES), each with the tool it stands for. */
export const NAV_PLACES = [
  { id: 'workspace', tool: 'projects' },
  { id: 'agents', tool: 'agents' },
  { id: 'conversations', tool: 'conversation' },
  { id: 'issues', tool: 'issues' },
  { id: 'voice', tool: 'voice' },
  { id: 'swarm', tool: 'native-workspace' },
  { id: 'local-models', tool: 'local-models' },
  { id: 'local-media', tool: 'local-media' },
  { id: 'files', tool: 'explorer' },
  { id: 'knowledge', tool: 'memory' },
  { id: 'vault-changes', tool: 'vault-changes' },
  { id: 'activity', tool: 'activity' },
  { id: 'shared-projects', tool: 'shared-projects' },
] as const;
const STANDARD: readonly string[] = NAV_PLACES.map((p) => p.id);

const TOOL = 'tool:';
export const NAV_ITEMS_MAX = 80;
/** A sidebar entry's id: a place's, or `tool:` and a panel type. */
export const NAV_ITEM_RE = new RegExp(`^(?:${TOOL})?${PANEL_TYPE_RE.source.slice(1)}`);

/** The sidebar entry that stands for a tool: its standard place when it has one, else an entry of its own. */
export const navItemOf = (type: string): string => NAV_PLACES.find((p) => p.tool === type)?.id ?? `${TOOL}${type}`;
/** The panel type of an entry that is a tool of its own; undefined for a standard place. */
export const navToolType = (id: string): string | undefined => (id.startsWith(TOOL) ? id.slice(TOOL.length) : undefined);

const ids = (raw: unknown): string[] => (Array.isArray(raw) ? [...new Set(raw.filter((x): x is string => typeof x === 'string' && NAV_ITEM_RE.test(x)))].slice(0, NAV_ITEMS_MAX) : []);

/** The stored value as this build trusts it. Undefined: the standard list. */
export function sanitizeNavTools(raw: unknown): NavTools | undefined {
  const v = raw as { order?: unknown; hidden?: unknown } | null | undefined;
  if (!v || typeof v !== 'object' || !Array.isArray(v.order)) return undefined;
  const order = ids(v.order);
  return { order, hidden: ids(v.hidden).filter((id) => !order.includes(id)) };
}

/** Every entry in order. A standard place the saved list does not know follows the one before it in the standard list. */
export function navOrder(saved: NavTools | undefined): string[] {
  if (!saved) return [...STANDARD];
  const out = [...saved.order];
  STANDARD.forEach((id, i) => {
    if (out.includes(id) || saved.hidden.includes(id)) return;
    const before = STANDARD.slice(0, i).reverse().find((x) => out.includes(x));
    out.splice(before ? out.indexOf(before) + 1 : 0, 0, id);
  });
  return out;
}

/** What to keep for a list: nothing when it is the standard one, so it goes on following it. */
export function navSaved(order: readonly string[]): NavTools | undefined {
  const next = ids(order);
  return next.length === STANDARD.length && next.every((id, i) => id === STANDARD[i]) ? undefined : { order: next, hidden: STANDARD.filter((id) => !next.includes(id)) };
}

/** The list with an entry added at its end, or taken out. */
export function navKeep(order: readonly string[], id: string, on: boolean): string[] {
  if (on) return order.includes(id) ? [...order] : [...order, id];
  return order.filter((x) => x !== id);
}

/** The list with an entry moved to where another one stands (one going down lands after it, one going up before it). */
export function navMove(order: readonly string[], id: string, to: string): string[] {
  const from = order.indexOf(id), at = order.indexOf(to);
  if (from < 0 || at < 0 || from === at) return [...order];
  const out = order.filter((x) => x !== id);
  out.splice(at, 0, id);
  return out;
}
