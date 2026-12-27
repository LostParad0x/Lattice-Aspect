import type { ProjectState } from '../../../shared/collab/records.js';
import { CALL_CHOICES, CALL_CHOICE_AVAILABLE, DEFAULT_CALL_CHOICES, callChoicesPayload, type CallChoice, type CallChoices, type CallChoicesBy } from '../../../shared/collab/call.js';
import type { PersonId } from '../../../shared/collab/ids.js';
import { activeMember } from './access.js';
import { own } from './maps.js';
import { defineCommand, type CommandSpec } from './registry.js';

/**
 * Shared projects package 6A: the shared call's one command type (docs/collab/progress/6A.md). The room's choices about
 * captions, transcript persistence, recording and sending media to an agent or provider are a signed command in the
 * project log, so every member sees the same policy, who set it, and since when; the host applies it to everyone in the
 * call (a capture that records while recording is not allowed is refused, and a recording in progress is stopped when the
 * choice goes off). Who is in the call and what each captures is presence-like and never in the log
 * (server/collab/call/core.ts).
 *
 * Owners and maintainers set the choices (a person's decision, never an agent's). A choice this build cannot carry out
 * (captions, transcript, media to an agent: each needs a speech recogniser or an agent receiving audio, which Lattice
 * Aspect does not start in a call) cannot be turned on, by the page or by a crafted command: the host refuses it.
 */

export interface CallExt { choices: CallChoices; by: CallChoicesBy }

const EMPTY_BY: CallChoicesBy = { captions: null, transcript: null, recording: null, mediaToAgents: null };
const EMPTY: CallExt = { choices: DEFAULT_CALL_CHOICES, by: EMPTY_BY };

/** The call's part of a state (the defaults when no choice was ever set). */
export function callExt(state: Readonly<ProjectState>): Readonly<CallExt> {
  return (own(state.ext, 'call') as CallExt | undefined) ?? EMPTY;
}

const callChoicesSet = defineCommand({
  type: 'call.choices.set', payload: callChoicesPayload, personOnly: true,
  target: () => ({ type: 'call-choices', id: 'project' }),
  decide({ state, payload, actor }) {
    const role = activeMember(state, actor.personId)?.role;
    if (role !== 'owner' && role !== 'maintainer') return { ok: false, code: 'not-allowed', detail: 'Only an owner or a maintainer sets the call\'s choices.' };
    const current = callExt(state).choices;
    const changes: Partial<CallChoices> = {};
    for (const choice of CALL_CHOICES) {
      const want = payload[choice];
      if (want === undefined || want === current[choice]) continue;
      if (want && !CALL_CHOICE_AVAILABLE[choice].available) return { ok: false, code: 'not-allowed', detail: CALL_CHOICE_AVAILABLE[choice].unavailable ?? 'This choice is not available.' };
      changes[choice] = want;
    }
    if (Object.keys(changes).length === 0) return { ok: false, code: 'no-change', detail: 'The call is already set that way.' };
    return { ok: true, event: { payload: changes } };
  },
  reduce(state, event) {
    const prev = callExt(state);
    const changes = event.payload as Partial<CallChoices>;
    const by: CallChoicesBy = { ...prev.by };
    for (const choice of Object.keys(changes) as CallChoice[]) by[choice] = event.actor.personId as PersonId;
    state.ext.call = { choices: { ...prev.choices, ...changes }, by } satisfies CallExt;
  },
});

export const CALL_COMMANDS: CommandSpec[] = [callChoicesSet] as CommandSpec[];
export const CALL_COMMAND_TYPES = CALL_COMMANDS.map((s) => s.type);
