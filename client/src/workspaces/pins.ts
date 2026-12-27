import { PINNED_LIMIT, type PinnedItem } from '@shared/workspaces';
import { useApp } from '../store';
import { wsApi } from './api';
import { dock } from './dock';
import { useWorkspaces } from './store';

/**
 * Pinned (2026-10-30, the workspace frame): workspaces, projects and conversations kept in the navigation, saved with the
 * shell preferences (data/workspaces/state.json) so they follow the owner to every window and the remote door. A pin
 * holds only what it opens and its label; opening one switches the workspace or opens a panel, and sends, starts or
 * grants nothing.
 */
const NONE: PinnedItem[] = [];

export function usePins(): PinnedItem[] {
  return useWorkspaces((s) => s.prefs.pinned) ?? NONE;
}

export const isPinned = (pins: PinnedItem[], kind: PinnedItem['kind'], ref: string) => pins.some((p) => p.kind === kind && p.ref === ref);

function save(next: PinnedItem[]): void {
  useWorkspaces.getState().setPrefs({ pinned: next });
  void wsApi.prefs({ pinned: next }).catch((e: Error) => useApp.getState().toast(`The pinned list was not saved: ${e.message}`, 'warn'));
}

/** Pins it at the end of the list, or unpins it when it is already there. */
export function togglePin(item: PinnedItem): void {
  const pins = useWorkspaces.getState().prefs.pinned ?? NONE;
  if (isPinned(pins, item.kind, item.ref)) return save(pins.filter((p) => !(p.kind === item.kind && p.ref === item.ref)));
  if (pins.length >= PINNED_LIMIT) return useApp.getState().toast(`At most ${PINNED_LIMIT} things can be pinned. Unpin one first.`, 'warn');
  save([...pins, { kind: item.kind, ref: item.ref, label: item.label.trim().slice(0, 120) || item.ref }]);
}

export function unpin(item: PinnedItem): void {
  const pins = useWorkspaces.getState().prefs.pinned ?? NONE;
  save(pins.filter((p) => !(p.kind === item.kind && p.ref === item.ref)));
}

/** Opens what a pin points at: its workspace, its project's overview, or its conversation. */
export function openPin(item: PinnedItem): void {
  if (item.kind === 'workspace') {
    if (useWorkspaces.getState().workspaces.some((w) => w.id === item.ref)) void dock.switchTo(item.ref);
    else useApp.getState().toast(`“${item.label}” is no longer one of your workspaces. Unpin it from its menu.`, 'warn');
  } else if (item.kind === 'project') dock.open('projects', {}, { context: { mode: 'pinned', projectId: item.ref } });
  else dock.open('conversation', { sessionKey: item.ref, title: item.label });
}
