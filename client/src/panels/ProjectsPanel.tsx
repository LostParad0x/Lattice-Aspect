import { useEffect } from 'react';
import { ProjectsView } from '../projects/ProjectsView';
import { useApp } from '../store';
import { dock } from '../workspaces/dock';
import { useLiveProjects } from '../workspaces/hooks';
import type { PanelProps } from './types';

/**
 * The Projects panel: the project pages (where each stands, its agents, activity, the summary written on request).
 * 2026-11-03 (agent experiment): with no project pinned it opens on every project at once (the landing). Choosing a
 * project pins the panel to it, which its context chip shows, and "Back to all projects" unpins it. A linked panel
 * shows its link group's project until a choice pins it. A project asked for from elsewhere (`params.projectId`, as
 * "open project" passes it) becomes the pin.
 */
export default function ProjectsPanel({ panelId, params, setParams, context, setTitle }: PanelProps<{ projectId?: string | null }>) {
  const projects = useLiveProjects();
  const shown = context.mode === 'follow' ? undefined : context.projectId;
  const name = projects.find((p) => p.id === shown)?.name;
  useEffect(() => setTitle(name ? `Project: ${name}` : 'Projects'), [name, setTitle]);
  // A project pinned from the All projects list or a different window
  // can be newer than this window's project list. Resolve the pin once.
  useEffect(() => {
    if (shown && !name) void useApp.getState().refresh().catch(() => useApp.getState().toast('Could not refresh the project list.', 'warn'));
  }, [shown, name]);
  const asked = params.projectId;
  useEffect(() => {
    if (!asked) return;
    if (context.mode !== 'pinned' || context.projectId !== asked) dock.setContext(panelId, { mode: 'pinned', projectId: asked });
    setParams({ projectId: null });
  }, [asked, context.mode, context.projectId, panelId, setParams]);
  return (
    <div className="sw-fill pj-panel">
      <ProjectsView
        projectId={shown}
        workspaceProjectId={context.workspaceProjectId}
        onSelect={(id) => dock.setContext(panelId, { mode: 'pinned', projectId: id })}
        onBack={() => dock.setContext(panelId, { mode: 'follow' })}
        onUnassigned={() => {
          // the Agents panel pinned to no project and filtered to the sessions in none (its "No project" chip)
          const id = dock.open('agents', { view: 'all', noProject: true }, { from: panelId });
          if (id) dock.setContext(id, { mode: 'pinned' });
        }}
      />
    </div>
  );
}
