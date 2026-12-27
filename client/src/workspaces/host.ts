import { createContext, useContext } from 'react';
import type { WorkspaceRecord } from '@shared/workspaces';
import { useWorkspaces } from './store';

/**
 * Which window a component is drawn in (2026-11-03, docs/MULTI-MONITOR.md): 'main', or a workspace window's frame name.
 * A panel reads the workspace of its own window (its team, its project, its conversation focus), never only the main
 * window's. Outside any dock (a dialog, the navigation) it is the main window.
 */
export const DockWindow = createContext<string>('main');

/** The workspace shown in the window this component is drawn in. */
export function useHostWorkspaceId(): string | undefined {
  const name = useContext(DockWindow);
  return useWorkspaces((s) => (name === 'main' ? s.activeId : s.wins[name]?.workspaceId));
}

/** A value from that workspace. The selector must return something stable (a field, the record itself), not a new object. */
export function useHostWorkspace<T>(select: (ws: WorkspaceRecord | undefined) => T): T {
  const id = useHostWorkspaceId();
  return useWorkspaces((s) => select(id ? s.workspaces.find((w) => w.id === id) : undefined));
}
