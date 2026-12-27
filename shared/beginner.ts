import { PANEL_TYPE_RE } from './workspaces.js';

/**
 * The beginner's view (upgrade plan 5.4, 2026-11-10): a plain first screen in Home's place and a shorter list of tools,
 * inside the same workspace (AGENTS.md rule 7), growing into the full one. It is only what is shown: every tool stays
 * registered and reachable (the palette searches them all, a saved panel still opens), nothing is switched off or refused.
 *
 * It is on for a setup whose first-run setup ended on a start that began fresh (no notes folder, no project: shared/setup.ts
 * setupDue), and off for every setup that existed before, which has no `beginner` preference at all and keeps the full
 * workspace exactly as it was. Settings turns it on or off for any setup; "Show all tools" in the navigation turns it off,
 * and "Fewer tools" brings it back where it was on once. Kept with the shell's preferences in data/workspaces/state.json,
 * read and written like the others (server/workspaces/store.ts normalizeState and patchPrefs): an older build that reads
 * the file leaves the key out.
 */
export interface BeginnerView {
  /** On: the first screen and the shorter lists. Off: the full workspace; the key stays so the way back is offered. */
  on: boolean;
  /** When it was last turned on or off. */
  since: string;
  /** Tools (panel types) opened while it was on: they stay in the shorter lists after their panels close. */
  used?: string[];
}

export const BEGINNER_USED_MAX = 40;

/**
 * The Panel Library's tools a newcomer sees first: a project and its files, an agent and its conversation, a team, the notes
 * folder and to-dos, and which agents are on this PC. Every other tool shows once it has been used, or with "Show all tools".
 * The app's own quick notes (Notes) are not among them: one kind of notes, under one name, is what a newcomer sees first.
 */
export const BEGINNER_TOOLS: readonly string[] = ['projects', 'explorer', 'editor', 'new-managed', 'agents', 'conversation', 'team', 'shared-conversation', 'memory', 'tasks', 'agent-setup'];

/**
 * The navigation's places a newcomer sees first (both navigations' ids: the workspace frame's and the plain one's). A
 * place also shows when a tool it opens is in the shorter list, so the plain navigation's Tasks place shows (Tasks is a
 * first tool). Voice, Runs & activity and Integrations show once one of their tools has been used, or with "Show all
 * tools". Settings and Home are always there.
 */
export const BEGINNER_PLACES: readonly string[] = ['home', 'workspace', 'agents', 'conversations', 'files', 'code', 'knowledge'];

/** The stored value as this build trusts it: a boolean, a time, and known-looking panel types only. Undefined: none. */
export function sanitizeBeginner(raw: unknown): BeginnerView | undefined {
  const v = raw as { on?: unknown; since?: unknown; used?: unknown } | null;
  if (!v || typeof v !== 'object' || typeof v.on !== 'boolean') return undefined;
  const since = typeof v.since === 'string' && v.since.length <= 40 && !Number.isNaN(Date.parse(v.since)) ? v.since : new Date(0).toISOString();
  // the newest are kept when there are more than the limit: a tool used just now must not be the one dropped
  const used = Array.isArray(v.used) ? [...new Set(v.used.filter((t): t is string => typeof t === 'string' && PANEL_TYPE_RE.test(t)))].slice(-BEGINNER_USED_MAX) : [];
  return { on: v.on, since, ...(used.length ? { used } : {}) };
}

/**
 * A change to the stored value: `on` restamps `since` only when it changes; `used` is added to what is kept, never
 * replaced, so two windows noting different tools both keep theirs.
 */
export function mergeBeginner(cur: BeginnerView | undefined, patch: { on?: boolean; used?: readonly string[] }, now: string): BeginnerView | undefined {
  const on = patch.on ?? cur?.on;
  if (on === undefined) return cur;
  const used = [...(cur?.used ?? []), ...(patch.used ?? [])];
  return sanitizeBeginner({ on, since: cur && cur.on === on ? cur.since : now, used });
}

/**
 * The tools the shorter lists show, or undefined while the full lists are shown. A tool shows when it is in the first set,
 * was opened while the view was on, or has a panel in any workspace now.
 */
export function shownTools(view: BeginnerView | undefined, inWorkspaces: Iterable<string> = []): ReadonlySet<string> | undefined {
  if (!view?.on) return undefined;
  return new Set([...BEGINNER_TOOLS, ...(view.used ?? []), ...inWorkspaces]);
}

/** The panel types new to the shorter lists among those in the workspaces now: what is noted as used. */
export function newlyUsed(view: BeginnerView | undefined, inWorkspaces: Iterable<string>): string[] {
  if (!view?.on) return [];
  const known = new Set([...BEGINNER_TOOLS, ...(view.used ?? [])]);
  return [...new Set([...inWorkspaces].filter((t) => PANEL_TYPE_RE.test(t) && !known.has(t)))];
}

/** Whether a navigation place shows: always in the full view; in the shorter one when it is a first place or a tool it
 * opens is among the tools shown (Voice once a Voice panel was opened, Runs & activity once Live Activity was). */
export function placeShown(shown: ReadonlySet<string> | undefined, place: { id: string; match: (type: string) => boolean }): boolean {
  if (!shown || BEGINNER_PLACES.includes(place.id)) return true;
  for (const t of shown) if (place.match(t)) return true;
  return false;
}
