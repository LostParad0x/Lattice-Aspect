import { useWorkspaces } from './store';
import { dock } from './dock';

/** Where a starting point's tool opens: the workspace in use, else the one changed last, else a new one (a layout action). */
export async function intoWorkspace(projectId: string | null = null): Promise<boolean> {
  const st = useWorkspaces.getState();
  if (st.active() && dock.api) return true;
  const latest = [...st.workspaces].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
  if (latest) await dock.switchTo(latest.id);
  else if (!(await dock.createFromTemplate('empty', 'My workspace', projectId))) return false;
  for (let i = 0; i < 40 && !dock.api; i++) await new Promise((r) => setTimeout(r, 25));
  return !!dock.api;
}
