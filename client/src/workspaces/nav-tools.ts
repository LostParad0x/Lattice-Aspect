import { useMemo } from 'react';
import { NAV_ITEMS_MAX, NAV_PLACES, navItemOf, navKeep, navMove, navOrder, navSaved, navToolType } from '@shared/nav-tools';
import { BEGINNER_PLACES, mergeBeginner } from '@shared/beginner';
import { useApp } from '../store';
import { wsApi } from './api';
import { beginnerOn, useShownTools } from './beginner';
import { useWorkspaces } from './store';

/**
 * Changing which tools the sidebar lists (shared/nav-tools.ts). Every way in ends here: the sidebar's editor, a row's menu,
 * the pin beside each tool in "Add a tool", and the commands. Shown at once and saved with the shell's preferences; when it
 * can't be saved the sidebar goes back to what it was and says so.
 */
/** Opens the sidebar's editor (NavRail.tsx). */
export const EDIT_NAV_TOOLS = 'aos:edit-nav-tools';

export const navNow = (): string[] => navOrder(useWorkspaces.getState().prefs.nav);

/** Whether the sidebar lists a tool now (the shorter view leaves out places whose tool was never used). */
export function useInNav(): (type: string) => boolean {
  const nav = useWorkspaces((s) => s.prefs.nav), shown = useShownTools();
  return useMemo(() => {
    const order = new Set(navOrder(nav));
    return (type) => { const id = navItemOf(type); return order.has(id) && (!shown || !!navToolType(id) || BEGINNER_PLACES.includes(id) || shown.has(type)); };
  }, [nav, shown]);
}

export function setNavOrder(order: readonly string[]): void {
  const st = useWorkspaces.getState(), before = st.prefs.nav;
  if (order.length > NAV_ITEMS_MAX) return useApp.getState().toast(`The sidebar holds at most ${NAV_ITEMS_MAX} tools. Take one out first.`, 'warn');
  const nav = navSaved(order);
  st.setPrefs({ nav });
  void wsApi.prefs({ nav: nav ?? null }).catch((e: Error) => {
    if (useWorkspaces.getState().prefs.nav === nav) useWorkspaces.getState().setPrefs({ nav: before });
    useApp.getState().toast(`The sidebar wasn’t saved: ${e.message}`, 'warn');
  });
}

export function keepNavItem(id: string, on: boolean): void {
  // the shorter view leaves out places whose tool was never used: one chosen here counts as used, so it shows
  if (on) noteChosen(NAV_PLACES.find((p) => p.id === id)?.tool);
  setNavOrder(navKeep(navNow(), id, on));
}
export const keepNavTool = (type: string, on: boolean): void => keepNavItem(navItemOf(type), on);
export const moveNavItem = (id: string, to: string): void => setNavOrder(navMove(navNow(), id, to));
export const resetNav = (): void => setNavOrder(navOrder(undefined));

function noteChosen(type: string | undefined): void {
  const st = useWorkspaces.getState();
  if (!type || !beginnerOn() || st.prefs.beginner?.used?.includes(type)) return;
  const next = mergeBeginner(st.prefs.beginner, { used: [type] }, new Date().toISOString());
  if (next) st.setPrefs({ beginner: next });
  void wsApi.prefs({ beginner: { used: [type] } }).catch(() => undefined);
}
