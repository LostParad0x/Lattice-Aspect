import { ROLE_LABEL } from '../../../shared/collab/access.js';
import type { CollabInviteRole } from '../../../shared/collab/api.js';
import type { NoticeRecord } from '../../../shared/notifications.js';

/**
 * The notifications Shared projects asks the app's notification center for (package 2E), each said once by its key and
 * opening the project. Plain words, no id a person cannot read, nothing secret: the center redacts and clips them again,
 * since a toast can show on the lock screen.
 *
 * `open` (integration pass): the record a click opens, the shared project in its panel, with the invitation the notice is
 * about where there is one, so the page can point at it. Carried under the 'app' target (shared/notifications.ts), so a
 * desktop app from before it still shows the notification and only brings the window forward.
 */
export interface CollabNotice { key: string; title: string; body: string; projectId: string; open: Extract<NoticeRecord, { kind: 'shared-project' }> }

const quoted = (name: string) => `“${name}”`;
const open = (projectId: string, invitationId?: string): CollabNotice['open'] => ({ kind: 'shared-project', projectId, ...(invitationId ? { invitationId } : {}) });

export const notices = {
  joined: (projectId: string, name: string, invitationId: string, role: CollabInviteRole | null): CollabNotice => ({
    key: `collab:${projectId}:invitation:${invitationId}:used`,
    title: `Someone joined ${quoted(name)}`,
    body: `Your invitation${role ? ` for a ${ROLE_LABEL[role]}` : ''} was used. Open the project to see who is connected.`,
    projectId, open: open(projectId, invitationId),
  }),
  expired: (projectId: string, name: string, invitationId: string): CollabNotice => ({
    key: `collab:${projectId}:invitation:${invitationId}:expired`,
    title: `Your invitation to ${quoted(name)} expired`,
    body: 'Nobody used it. Make a new one if you still want to invite someone.',
    projectId, open: open(projectId, invitationId),
  }),
  floor: (projectId: string, name: string, floor: number): CollabNotice => ({
    key: `collab:${projectId}:floor:${floor}`,
    title: `${quoted(name)} needs you`,
    body: 'The host requires a newer authorisation for this device than it holds, after a restore of your identity. Open the project to confirm a new one.',
    projectId, open: open(projectId),
  }),
  removed: (projectId: string, name: string): CollabNotice => ({
    key: `collab:${projectId}:access-removed`,
    title: `Your access to ${quoted(name)} was removed`,
    body: 'The project\'s host removed this device. Its copy stays on this PC until you forget it.',
    projectId, open: open(projectId),
  }),
  refused: (projectId: string, name: string): CollabNotice => ({
    key: `collab:${projectId}:delegation-refused`,
    title: `${quoted(name)} needs you`,
    body: 'The host did not accept this device\'s authorisation. Open the project to see what it needs.',
    projectId, open: open(projectId),
  }),
};
