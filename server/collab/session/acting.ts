import { AsyncLocalStorage } from 'node:async_hooks';
import type { AgentRef, PersonId } from '../../../shared/collab/ids.js';

/**
 * Who a command made on this device acts for, when it is a shared run's project action (package 5B): the agent, and for
 * a collaborator's run the owner's grant and the member whose request it is. The agents service sets it around one project
 * action (server/collab/agents/act.ts); buildCommand (local.ts) reads it, so the room's, knowledge's and documents' own ops
 * make the command exactly as they always do, with the agent in its actor. The host then checks it as it checks every
 * agent's command: the agent offered from this device, the requester's capability in the scope, the owner's grant
 * (core/log.ts accessRequest).
 *
 * It is narrow on purpose. It names the one command type the action makes, and is used up by the first command of that
 * type: a timer or a follow-up the op starts on its way (a checkpoint, a resend) is never made in the agent's name. And it
 * names only an agent of this device's own person, which buildCommand checks again.
 */
export interface ActingAgent {
  agent: AgentRef;
  /** The owner's execution grant the run uses, for a collaborator's run. */
  grantId?: string;
  /** The member whose request the run is, when it is not the agent's owner. */
  onBehalfOf?: PersonId;
  /** The one command type this action makes. */
  type: string;
  /** Set once a command was made under it. */
  used: boolean;
}

const acting = new AsyncLocalStorage<ActingAgent>();

/** Runs `fn` with commands of `as.type` made in the agent's name (the first one only). */
export function actAs<T>(as: Omit<ActingAgent, 'used'>, fn: () => Promise<T>): Promise<T> {
  return acting.run({ ...as, used: false }, fn);
}

/** For buildCommand: the acting agent for a command of this type by this person on this device, used up as it is taken. */
export function takeActingAgent(type: string, personId: string, deviceId: string): ActingAgent | null {
  const a = acting.getStore();
  if (!a || a.used || a.type !== type || a.agent.personId !== personId || a.agent.deviceId !== deviceId) return null;
  a.used = true;
  return a;
}
