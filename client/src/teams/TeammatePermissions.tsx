import { Modal } from '../components/ui';
import type { TeamParticipantView, TeamSnapshot } from '@shared/teams';
import { useManaged } from '../agents/managed-api';
import { teamQuery } from './teams-api';
import { roomQuery } from '../rooms/rooms-api';
import { PermissionsPanel } from './permissions';

/**
 * A teammate's permissions after the team exists (2026-11-07, the owner: "I also need to be able to edit the permissions of
 * created teams after their creation"): the same editor the New team and New agent forms use, pre-filled from the
 * teammate's stored configuration, applied through the managed configure route the model edits use (compare-and-swap on
 * configVersion; refused while a turn is active, queued or unresolved; a widening confirmed first with the live agent's
 * wording). Opened from the Team panel's roster card and from the shared conversation's roster, so both share one editor.
 * On apply the team and conversation read the new configuration; the team's activity records what changed.
 */
export function TeammatePermissions({ sessionId, handle, team, participant, roomId, done }: { sessionId: string; handle: string; team?: TeamSnapshot; participant?: TeamParticipantView; roomId?: string; done: () => void }) {
  const { data } = useManaged(sessionId, true);
  const task = participant && team?.tasks.find(t => t.ownerId === participant.id && ['in-progress', 'todo', 'blocked'].includes(t.status));
  const run = team?.team.run && ['running', 'paused', 'limit'].includes(team.team.run.state) ? team.team.run : undefined;
  const close = () => { if (team) teamQuery(team.team.id).refresh(); if (roomId) roomQuery(roomId).refresh(); done(); };
  return <Modal title={`@${handle} · permissions`} onClose={close} size="wide">
    <div className="team-access-panel">
      {participant?.verified ? <p className="faint">Confirmed by the AI tool: {participant.verified.detail} ({new Date(participant.verified.at).toLocaleString()})</p> : null}
      {participant?.workRoot ? <p className="faint">It keeps its worktree ({participant.workRoot.branch}). Changing its permissions never moves it.</p> : null}
      {data ? <PermissionsPanel session={data.session} events={data.events} onDone={close} allowCoordinate={!!participant?.orchestrator} {...(team ? { teamContext: { teamId: team.team.id, ...(task ? { taskId: task.id } : {}), ...(run ? { runId: run.id } : {}) } } : {})} /> : <p className="faint">Loading its configuration…</p>}
    </div>
  </Modal>;
}
