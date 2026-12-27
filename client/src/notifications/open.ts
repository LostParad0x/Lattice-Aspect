import { parseTarget } from '@shared/notifications';
import { desktop } from '../workspaces/desktop';
import { dock } from '../workspaces/dock';
import { shellNavigator, useApp } from '../store';
import { OPEN_NEEDS_EVENT } from './events';
import { openHealth } from '../workspaces/Health';
import { openIssue, openIssues, openRelease } from '../issues/open';
import { moduleOn } from '../modules';
import { requestCollab } from '../collab/requests';

/**
 * A shared project in the Shared projects panel (focused when open, else opened); nothing while the module is off. With
 * `focus` (the invitation or member a notice is about) the panel points at it in the project's detail: asked through the
 * panel's request slot (page memory, taken once), never written into the layout. Opening only reads.
 */
export function openSharedProject(projectId: string, focus?: { invitationId: string } | { personId: string }): void {
  if (!moduleOn('collaboration')) return;
  if (focus) requestCollab({ kind: 'project', projectId, focus });
  const id = dock.open('shared-projects', { view: 'projects', projectId });
  if (id) dock.focus(id);
}

/**
 * A click on a Windows notification (2026-10-27; docs/NOTIFICATIONS.md). The desktop app has already brought the
 * window forward; this opens what the notification is about, the way Needs you, a team or Tasks would. Opening answers,
 * approves, sends or starts nothing.
 */
export function openNotice(raw: unknown): void {
  const t = parseTarget(raw);
  if (!t) return;
  const nav = shellNavigator();
  const app = useApp.getState();
  switch (t.kind) {
    case 'agent':
      if (t.key) return app.openAgents(t.projectId ? { projectId: t.projectId } : null, t.key);
      return t.projectId ? app.openProject(t.projectId) : app.openAgents();
    case 'conversation':
      return nav ? nav.openConversation(t.key) : app.openAgents(null, t.key);
    case 'remote':
      return nav?.openSettings('remote');
    case 'needs':
      window.dispatchEvent(new Event(OPEN_NEEDS_EVENT));
      return;
    case 'health':
      // the Health list at the top of the System panel (before the workspace is up, the window just comes forward)
      if (nav) openHealth();
      return;
    case 'app':
      // Issues and Releases (G1): the issue or build the notification is about, opened as from anywhere else in the page
      // (openIssue and openRelease open nothing while the module is off); before the workspace is up the window just comes forward
      if (!t.open || !nav) return;
      if (t.open.kind === 'issue') openIssue(t.open.projectId, t.open.issueId, { from: 'notification' });
      // the issues drop folder's notice (2026-11-20): the Issues panel for the project the file's issues went to
      else if (t.open.kind === 'issues') openIssues(t.open.projectId, { from: 'notification' });
      else if (t.open.kind === 'build') openRelease(t.open.projectId, { buildRef: t.open.buildRef }, { from: 'notification' });
      else if (t.open.kind === 'releases') openRelease(t.open.projectId, {}, { from: 'notification' });
      // Shared projects (package 3A): the project in its panel, a layout action that reads only; nothing while the module is off
      else if (t.open.kind === 'shared-project') openSharedProject(t.open.projectId, t.open.invitationId ? { invitationId: t.open.invitationId } : t.open.personId ? { personId: t.open.personId } : undefined);
      // a record this page does not name opens nothing beyond bringing the window forward (it never falls through to Releases)
      return;
  }
  // panels: before the workspace is up (no navigator yet), the window just comes forward
  if (!nav) return;
  if (t.kind === 'room') dock.open('shared-conversation', { roomId: t.roomId });
  else if (t.kind === 'agent-context') dock.open('managed-context', { sessionId: t.sessionId });
  else if (t.kind === 'team') dock.open('team', { teamId: t.teamId });
  else if (t.kind === 'tasks') dock.open('tasks', { listId: t.listId });
}

/** Once per page: in a desktop app that shows Windows notifications, their clicks arrive here. */
export function listenForNoticeClicks(): void {
  desktop.bridge?.notifications?.onOpen(openNotice);
}
