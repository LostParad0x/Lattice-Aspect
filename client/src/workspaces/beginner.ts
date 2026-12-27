import { useEffect, useMemo } from 'react';
import { mergeBeginner, newlyUsed, placeShown, shownTools, type BeginnerView } from '@shared/beginner';
import type { WorkspaceRecord } from '@shared/workspaces';
import { RUNTIME_SHORT, type RuntimeChoice } from '@shared/starters';
import { useApp } from '../store';
import { useWorkspaces } from './store';
import { wsApi } from './api';

/**
 * The beginner's view on the page (upgrade plan 5.4, shared/beginner.ts): whether it is on, the tools the shorter lists
 * show, and turning it on or off. Only what the navigation, the Panel Library and the "+" menus list changes: every tool
 * stays registered, the palette searches them all, and a panel already in a workspace opens as before. Turning it on or
 * off is a layout preference; it sends, starts, grants and retargets nothing.
 */

/** The panel types in every workspace now: tools the person has, so the shorter lists keep them. */
export function typesIn(workspaces: readonly Pick<WorkspaceRecord, 'panels'>[]): string[] {
  const out = new Set<string>();
  for (const w of workspaces) for (const p of Object.values(w.panels)) out.add(p.type);
  return [...out];
}

export const useBeginner = (): BeginnerView | undefined => useWorkspaces((s) => s.prefs.beginner);
export const beginnerOn = (): boolean => !!useWorkspaces.getState().prefs.beginner?.on;

/** The tools the shorter lists show, or undefined while every tool is shown. */
export function useShownTools(): ReadonlySet<string> | undefined {
  const view = useWorkspaces((s) => s.prefs.beginner);
  const workspaces = useWorkspaces((s) => s.workspaces);
  return useMemo(() => shownTools(view, typesIn(workspaces)), [view, workspaces]);
}
/** The same, read once (menus built on a click). */
export function shownToolsNow(): ReadonlySet<string> | undefined {
  const st = useWorkspaces.getState();
  return shownTools(st.prefs.beginner, typesIn(st.workspaces));
}

/**
 * What a tool list shows (the Panel Library and the "+" menus): in the shorter view the tools shown and how many others
 * there are; while searching (`needle`), every tool that matches, since a search is how a tool not listed is found.
 */
export function listedTools<T extends { type: string; title: string; description?: string; category?: string }>(offered: readonly T[], shown: ReadonlySet<string> | undefined, needle = ''): { listed: T[]; hidden: number } {
  const q = needle.trim().toLowerCase();
  if (q) return { listed: offered.filter((t) => t.title.toLowerCase().includes(q) || (!!shown && (BEGINNER_TITLE[t.type] ?? '').toLowerCase().includes(q)) || (t.description ?? '').toLowerCase().includes(q) || (t.category ?? '').toLowerCase().includes(q) || t.type.includes(q)), hidden: 0 };
  if (!shown) return { listed: [...offered], hidden: 0 };
  const listed = offered.filter((t) => shown.has(t.type));
  return { listed, hidden: offered.length - listed.length };
}

/**
 * One name for notes in the beginner's view: the notes folder (the vault, the Memory tool) reads "Your notes" in the
 * navigation, the first screen, the tool lists and its tab, as the setup calls it. The full view keeps every tool's own name.
 */
export const BEGINNER_TITLE: Readonly<Record<string, string>> = { memory: 'Your notes' };
export const toolTitle = (type: string, title: string, on: boolean = beginnerOn()): string => (on ? BEGINNER_TITLE[type] ?? title : title);

/** The navigation's places the shorter view shows (all of them in the full view). */
export function shownPlaces<P extends { id: string; match: (type: string) => boolean }>(places: P[], shown: ReadonlySet<string> | undefined): P[] {
  return shown ? places.filter((p) => placeShown(shown, p)) : places;
}

/** Turns the beginner's view on or off for this setup (kept in the shell's preferences, on the PC). */
export function setBeginner(on: boolean): void {
  const st = useWorkspaces.getState(), before = st.prefs.beginner;
  const next = mergeBeginner(before, { on }, new Date().toISOString());
  if (next) st.setPrefs({ beginner: next });
  void wsApi.prefs({ beginner: { on } }).then((p) => p.beginner && useWorkspaces.getState().setPrefs({ beginner: p.beginner }), (e: Error) => {
    // not saved: the view goes back to what it was, so the page never shows a choice the service does not hold
    useWorkspaces.getState().setPrefs({ beginner: before });
    useApp.getState().toast(`Not saved: ${e.message}`, 'warn');
  });
}

/**
 * While the view is on, a tool that gets a panel in any workspace is noted as used, so it stays in the shorter lists after
 * its panel closes. Mounted once, by the shell.
 */
export function useNoteUsedTools(): void {
  const view = useWorkspaces((s) => s.prefs.beginner);
  const workspaces = useWorkspaces((s) => s.workspaces);
  const fresh = useMemo(() => newlyUsed(view, typesIn(workspaces)), [view, workspaces]);
  const key = fresh.join(',');
  useEffect(() => {
    if (!fresh.length) return;
    const st = useWorkspaces.getState();
    const next = mergeBeginner(st.prefs.beginner, { used: fresh }, new Date().toISOString());
    if (next) st.setPrefs({ beginner: next });
    void wsApi.prefs({ beginner: { used: fresh } }).catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed by the new types themselves
  }, [key]);
}

/** What "Talk to …" says before anything happens. */
export function talkSays(choice: Pick<RuntimeChoice, 'key'> | undefined): string {
  if (!choice) return 'Install one with its maker’s installer, then click Check again. The app uses the AI tools already on this PC and never signs in for you.';
  if (choice.key === 'claude') return 'Opens New agent for Claude. You’ll see which Claude account your agents use before you start.';
  if (choice.key === 'codex') return 'Opens New agent for Codex. The first time, choose Use my ChatGPT sign-in so your agents’ replies count toward your ChatGPT plan.';
  return `Opens New agent for ${RUNTIME_SHORT[choice.key]}. Nothing is sent until you write your first message and click Start.`;
}

/** Columns for the tool chips: all in one row up to four, else two even rows (five: three and two), so none sits alone. */
export const chipColumns = (n: number): number => (n <= 4 ? n : Math.ceil(n / 2));

