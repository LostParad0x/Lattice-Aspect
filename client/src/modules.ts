import { useSyncExternalStore } from 'react';
import { moduleOffText, type ModuleId, type ModuleState } from '@shared/modules';

/**
 * The page's side of the optional modules (upgrade plans 1.10 and 5.2; docs/MODULES.md). The service says which modules
 * are on in GET /api/health; this keeps that answer and everything that lists tools asks it: the Panel Library, the
 * palette's tool commands, the "+" menus, the navigation's places, Home's regions, Settings' sections and the runtimes a
 * form offers. What belongs to a module that is off is not offered, and a panel of it already in a saved workspace says
 * the module is off, with a way to turn it on, instead of calling routes that no longer answer.
 *
 * Set once when the page loads (store.ts load), the way the crew's names are. What renders after that (Home, the
 * workspace, its panels, Settings) asks moduleOn. The frame renders before it (the top bar, the navigation), so what it
 * starts for a module (the microphone and its call, the door's status poll, the Voice place) asks useModuleOn, which says
 * off until the answer has come and re-renders when it does (upgrade plan 5.2: nothing of an off module is asked, not even
 * in the first second). A service too old to report modules has them all on.
 */
let off: ReadonlySet<string> = new Set();
let reasons: ReadonlyMap<string, ModuleState['why']> = new Map();
let known = false;
let version = 0;
const listeners = new Set<() => void>();

export function setModules(states: readonly ModuleState[] | undefined): void {
  off = new Set((states ?? []).filter((m) => !m.on).map((m) => m.id));
  reasons = new Map((states ?? []).filter((m) => m.why).map((m) => [m.id, m.why]));
  known = true;
  version++;
  for (const l of listeners) l();
}

const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };
const snapshot = () => version;

/** Whether a module is on; something that belongs to no module always is. */
export function moduleOn(id: ModuleId | undefined): boolean {
  return id === undefined || !off.has(id);
}

/** moduleOn for what renders before the service has answered: false until it has, then re-rendered with the answer. */
export function useModuleOn(id: ModuleId): boolean {
  useSyncExternalStore(subscribe, snapshot, snapshot);
  return known && moduleOn(id);
}

/** Re-renders a component that lists by module (the navigation's places) once the service's answer has come. */
export function useModules(): number {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

/** The things of a list whose module is on. */
export function whereModuleOn<T extends { module?: ModuleId }>(items: readonly T[]): T[] {
  return items.filter((item) => moduleOn(item.module));
}

/** What a panel of a switched-off module shows in place of its tool. */
export const moduleOffNote = (id: ModuleId): string => moduleOffText(id, reasons.get(id));

/**
 * The runtimes a form may offer (upgrade plan 5.2): every one but Local while the Local models module is off. Works on the
 * managed runtimes ('local') and on detection's keys ('local-strata', 'local-hermes') alike.
 */
export function offeredRuntimes<T extends string>(list: readonly T[]): T[] {
  return list.filter(r => r !== 'cursor' && (moduleOn('local-models') || r !== 'local' && !r.startsWith('local-')));
}

/** The runtime choices detection found that a starting point may offer: none of Local's while Local models is off. */
export function offeredChoices<T extends { key: string }>(choices: readonly T[]): T[] {
  return choices.filter((c) => offeredRuntimes([c.key]).length > 0);
}
