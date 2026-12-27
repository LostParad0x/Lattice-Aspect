import type { VoiceUiCommand } from '@shared/voice';

/**
 * Carrying out a navigation the service asked for (2026-10-29), with the same calls the page's own controls make: the
 * dock opens or focuses a panel, the workspace store selects a task, the dock switches workspaces. Nothing is clicked
 * for the user, and nothing here sends, starts or grants anything. The result is acknowledged to the service, which
 * reports the navigation as done only then.
 */
export interface CommandDeps {
  hasWorkspace(): boolean;
  open(type: string, params?: Record<string, string>): string | undefined;
  switchTo(workspaceId: string): Promise<void>;
  workspaceExists(workspaceId: string): boolean;
  selectTask(teamId: string, taskId: string): void;
  openConversation(sessionKey: string): void;
  openProject(projectId: string): Promise<boolean>;
  /** The page's New workspace menu: a template (or empty), named, then switched to. */
  newWorkspace(templateId: string, name?: string): Promise<boolean>;
}

const SESSION_KEY = /^(claude|codex):[A-Za-z0-9_.:-]{1,200}$/i;
const ID = /^[A-Za-z0-9_-]{1,160}$/;

export async function runCommand(cmd: VoiceUiCommand, deps: CommandDeps): Promise<{ ok: boolean; error?: string }> {
  try {
    if (cmd.type === 'switch-workspace') {
      if (!deps.workspaceExists(cmd.workspaceId)) return { ok: false, error: 'That workspace is not on this page.' };
      await deps.switchTo(cmd.workspaceId);
      return { ok: true };
    }
    if (cmd.type === 'new-workspace') {
      if (!ID.test(cmd.template)) return { ok: false, error: 'Not a workspace template.' };
      return (await deps.newWorkspace(cmd.template, cmd.name?.slice(0, 60))) ? { ok: true } : { ok: false, error: 'The workspace could not be created.' };
    }
    if (!deps.hasWorkspace()) return { ok: false, error: 'No workspace is open on this page.' };
    switch (cmd.type) {
      case 'open-panel': {
        const id = deps.open(cmd.panel, cmd.params);
        return id ? { ok: true } : { ok: false, error: `The ${cmd.panel} tool could not open.` };
      }
      case 'open-team': {
        if (!ID.test(cmd.teamId)) return { ok: false, error: 'Not a team.' };
        return deps.open('team', { teamId: cmd.teamId, view: cmd.view }) ? { ok: true } : { ok: false, error: 'The team could not open.' };
      }
      case 'open-task': {
        if (!ID.test(cmd.teamId) || !ID.test(cmd.taskId)) return { ok: false, error: 'Not a task.' };
        // the task board shows it, and selecting it makes the Changes and agent panels that follow the team show it too
        if (!deps.open('team', { teamId: cmd.teamId, view: 'tasks' })) return { ok: false, error: 'The task board could not open.' };
        deps.selectTask(cmd.teamId, cmd.taskId);
        return { ok: true };
      }
      case 'open-conversation': {
        if (cmd.sessionKey && SESSION_KEY.test(cmd.sessionKey)) {
          deps.openConversation(cmd.sessionKey);
          return { ok: true };
        }
        // a provider the Conversation panel does not show by key: the Agents tool lists it
        return deps.open('agents') ? { ok: true } : { ok: false, error: 'The conversation could not open.' };
      }
      case 'open-project': {
        if (!ID.test(cmd.projectId)) return { ok: false, error: 'Not a project.' };
        return (await deps.openProject(cmd.projectId)) ? { ok: true } : { ok: false, error: 'The project could not open on this page.' };
      }
      default:
        return { ok: false, error: 'This page does not know that navigation.' };
    }
  } catch (err) {
    return { ok: false, error: (err as Error).message || 'The page could not do that.' };
  }
}
