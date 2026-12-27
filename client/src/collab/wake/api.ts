import type { WakeEntry, WakeView } from '@shared/collab/wake';
import { WAKE_OUTCOME_LABEL, WAKE_REASON_LABEL } from '@shared/collab/wake';
import type { Tone } from '../words';
import { change, projectBase, read } from '../tabkit/client';
import { projectRead } from '../tabkit/reads';

/**
 * The Wake-ups tab's client over the three routes of room wake-ups (list 2, server/collab/wake/routes.ts): what may wake
 * this PC's agents in one shared project, who can now, the limits and the record; one agent's switches; the pause.
 */

const base = (id: string) => `${projectBase(id)}/wake`;

export const wakeApi = {
  view: (projectId: string) => read<WakeView>(base(projectId)),
  agent: (projectId: string, localAgentId: string, set: { members?: boolean; studio?: boolean }) => change<WakeView>(`${base(projectId)}/agents`, { localAgentId, ...set }),
  pause: (projectId: string, paused: boolean) => change<WakeView>(`${base(projectId)}/pause`, { paused }),
};
export type WakeApi = typeof wakeApi;

export const wakeRead = projectRead((id) => wakeApi.view(id), 5_000, 30_000);

/** One decision of the record, in words: what happened, why (when it did not start), and its tone (always beside the word). */
export function entryWords(e: WakeEntry): { tone: Tone; label: string; reason: string; why: string } {
  const tone: Tone = e.outcome === 'started' ? 'ok' : e.outcome === 'coalesced' ? 'idle' : e.outcome === 'capped' ? 'warn' : 'bad';
  const why = e.words ? e.words.replace(/^Not woken(?: this time)?: [^,]*, because /, '') : e.outcome === 'coalesced' ? 'a run of it woken in that conversation was already waiting or running. It reads the newest messages.' : '';
  return { tone, label: WAKE_OUTCOME_LABEL[e.outcome], reason: WAKE_REASON_LABEL[e.reason], why: why ? `${why.charAt(0).toUpperCase()}${why.slice(1)}` : '' };
}
