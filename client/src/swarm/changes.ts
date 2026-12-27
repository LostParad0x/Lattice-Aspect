import type { ManagedSession } from '@shared/unified';
import { dock } from '../workspaces/dock';
import type { TeamMember } from './model';

/**
 * "See changes" on the review screen (2026-12-23; it opened the agent's raw change records before): the agent's own
 * conversation with its Changes view open, which lists each changed file with its diff. The Changes panel shows a team
 * task's files, and a swarm's agents are in no team. It opens as a tab beside the swarm, so it is as wide as the swarm
 * was. False when the conversation isn't on this PC's list.
 */
export function openMemberChanges(m: Pick<TeamMember, 'sessionId'>, sessions: readonly Pick<ManagedSession, 'id' | 'key' | 'title'>[], panelId: string): boolean {
  const s = m.sessionId ? sessions.find((x) => x.id === m.sessionId) : undefined;
  if (!s) return false;
  dock.open('conversation', { sessionKey: s.key, title: s.title, work: 'open' }, { position: { referencePanel: panelId, direction: 'within' } });
  return true;
}
