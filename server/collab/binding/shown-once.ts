/**
 * An invitation's text is given out once (Shared projects package 2D, third fix pass, item 7). The text carries the
 * invitation's secret, and its comparison code is read out to the guest; the first caller of project.invite receives both,
 * and nothing keeps them: the binding's record of a request key for an invite holds only the invitation's id, in memory
 * and in keys.json alike, and a repeat with the same key is answered `already-shown` with that id.
 *
 * The other keyed ops hold no secret in their answers: create answers a project id, join a project id and a state (the
 * invitation text it was given goes into the body's hash only, a SHA-256 that keys.json keeps, never the text), submit a
 * command key and its state.
 */

/** The invitation id of a successful invite's answer; null for anything else (a refusal passes through as it is). */
export function invitationIdOf(r: unknown): string | null {
  if (!r || typeof r !== 'object') return null;
  const o = r as { ok?: unknown; invitationId?: unknown };
  return o.ok === true && typeof o.invitationId === 'string' ? o.invitationId : null;
}

/** What is kept of a first run's answer for repeats: its id and that it succeeded, or the refusal as it was. */
export function invitationIdOnly(r: unknown): unknown {
  const id = invitationIdOf(r);
  return id === null ? r : { ok: true, invitationId: id };
}
