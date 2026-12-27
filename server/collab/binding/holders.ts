import type { PersonId } from '../../../shared/collab/ids.js';
import type { ProjectState } from '../../../shared/collab/records.js';

/**
 * Who else a hosted project belongs to (Shared projects package 2D, third fix pass, item 1). A host's log is the only
 * record of the project for every member: a person who handed ownership on, or left with the project archived, still
 * hosts it on this device, so "is anyone else here" is asked of the members other than this device's own person, never
 * of the member count as a whole.
 */

/**
 * The active members other than `me`. With `me` unknown (this device is not in the project's device records, which a
 * project made here always has), everyone active counts: a project is never treated as nobody else's on a guess.
 */
export function otherActiveMembers(state: Readonly<ProjectState>, me: PersonId | null): number {
  // a deleted project (package 7B) is nobody's any more: its owner deleted it for everyone, so its copy here strands no one
  if (state.lifecycle === 'deleted') return 0;
  let n = 0;
  for (const m of Object.values(state.members)) if (m.status === 'active' && (me === null || m.personId !== me)) n++;
  return n;
}

const people = (n: number) => (n === 1 ? 'Another member holds' : `${n} other members hold`);

/** project.forget's refusal: what is at stake, and the way out (moving hosting or archiving, which later packages add). */
export function forgetRefusedText(others: number): string {
  return `${people(others)} this project, and this device is its only host: forgetting it here would delete the project for ${others === 1 ? 'them' : 'all of them'}. Move hosting to another device first, or, if the project is no longer needed, delete it for everyone (an export can be taken first).`;
}

/** The field leave and close add to their answer when the host closed a project others hold through it. */
export function othersField(others: number): { otherMembers?: number } {
  return others > 0 ? { otherMembers: others } : {};
}
