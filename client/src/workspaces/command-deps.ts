import type { CommandDeps } from '../voice/commands';
import { useApp } from '../store';
import { dock } from './dock';
import { useWorkspaces } from './store';

export const workspaceCommandDeps: CommandDeps = {
  hasWorkspace: () => !!useWorkspaces.getState().active() && !!dock.api,
  open: (type, params) => dock.open(type, params ?? {}),
  switchTo: (id) => dock.switchTo(id),
  workspaceExists: (id) => useWorkspaces.getState().workspaces.some((w) => w.id === id),
  selectTask: (teamId, taskId) => useWorkspaces.getState().setTeamTask(teamId, taskId),
  openConversation: (key) => useApp.getState().openAgents(null, key),
  async openProject(id) {
    // The live overview and the service can know a project before this window
    // has it. The detail page uses the workspace copy, not the overview.
    const workspace = useWorkspaces.getState().active()?.id, api = dock.api;
    if (!workspace || !api) return false;
    const present = () => useApp.getState().ws?.projects.some(p => p.id === id && !p.archived);
    if (!present()) await useApp.getState().refresh();
    const current = useWorkspaces.getState();
    if (!present() || current.active()?.id !== workspace || dock.api !== api) return false;
    if (!dock.open('projects', { projectId: id }, { from: current.activePanelId ?? undefined })) return false;
    useApp.getState().selectProject(id);
    return true;
  },
  newWorkspace: async (templateId, name) => !!(await dock.createFromTemplate(templateId, name)),
};
