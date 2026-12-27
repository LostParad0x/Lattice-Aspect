import type { TeamParticipantView, TeamSnapshot } from '@shared/teams';
import { useWorkspaces } from '../workspaces/store';
import { useHostWorkspace } from '../workspaces/host';
import { useTeam } from './teams-api';

const BUSY = ['waiting-approval', 'running-tools', 'working', 'preparing'] as const;

/**
 * The teammate a follow-mode agent panel shows, in the team this workspace is bound to: the one the user selected,
 * else whoever needs attention or is working now, else the one it showed last. Selecting sends and changes nothing.
 */
export function useFollowedTeammate(enabled: boolean, visible: boolean, last?: string): { teamId?: string; team?: TeamSnapshot; participant?: TeamParticipantView; selected: boolean } {
  const teamId = useHostWorkspace((w) => w?.teamId);
  const focus = useWorkspaces((s) => (teamId ? s.teamFocus[teamId]?.participantId : undefined));
  const { data } = useTeam(enabled ? teamId : undefined, visible);
  if (!enabled || !teamId || !data) return { teamId, selected: false };
  const members = data.participants.filter((p) => p.state !== 'removed');
  const chosen = focus ? members.find((p) => p.id === focus) : undefined;
  if (chosen) return { teamId, team: data, participant: chosen, selected: true };
  const busy = BUSY.map((st) => members.find((p) => p.state === st)).find(Boolean);
  return { teamId, team: data, participant: busy ?? members.find((p) => p.sessionId === last) ?? members[0], selected: false };
}
