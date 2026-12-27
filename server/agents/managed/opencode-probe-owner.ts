import { OpenCodeProbeCleanupError } from './opencode-probe-cleanup.js';

export interface OpenCodeProbeAgent { id: string; name?: string }

export function probeAgentLabel(agent?: OpenCodeProbeAgent): string {
  return agent?.name ? `agent “${agent.name}” (${agent.id})` : agent?.id ? `agent ${agent.id}` : 'an agent the app has no name for';
}

export class OpenCodeProbeBlocked extends OpenCodeProbeCleanupError {}

export function probeOwnerRefusal(agent: OpenCodeProbeAgent | undefined, state: 'active' | 'held' | 'prior') {
  const owner = probeAgentLabel(agent);
  if (state === 'active') return new OpenCodeProbeBlocked(`OpenCode’s safety check for ${owner} is still running. Nothing was sent. Wait for it to finish, then try again.`);
  if (state === 'held') return new OpenCodeProbeBlocked(`OpenCode’s safety check for ${owner} couldn’t be confirmed stopped. Nothing was sent. Open that agent’s Unfinished programs and click Stop this program. If that doesn’t work, quit Lattice Aspect and open it again, check it yourself, confirm it has stopped in Unfinished programs, then send again. Lattice Aspect also checks it with Windows before going on.`);
  return new OpenCodeProbeBlocked(`OpenCode’s safety check for ${owner}, from an earlier run of the app or another open copy, couldn’t be confirmed stopped. Nothing was sent. If another copy is open, click Stop this program in that agent’s Unfinished programs there. If not, check it yourself, confirm it has stopped in Unfinished programs, then send again. Lattice Aspect also checks it with Windows before going on. If that still doesn’t work, restart Windows and try again.`);
}
