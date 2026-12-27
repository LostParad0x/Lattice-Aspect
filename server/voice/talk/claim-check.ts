/**
 * The claim check (2026-11-23, first in the local brain; since list 2 the same day, for every talk brain: docs/voice/README.md,
 * "A reply that claims what did not happen"). A brain's reply is said aloud, so a reply that says something was done when
 * it was not misleads the owner in his own voice. Two small heuristics over one turn, judged in one place, the planner
 * (brain-planner.ts), which every brain's turn passes through: each tool call a brain makes is answered there (its result
 * string), and the reply streams through it.
 *
 * - **No tool called**: a reply that claims an action (claimsAction) in a turn whose brain ran no tool.
 * - **Contradicted by the last result**: a reply that claims an action, done or under way (claimsStarted), when the turn's
 *   last tool result said it did not happen: a refusal, a failure, a question back, a duplicate, "nothing was done" (a dry
 *   run), or a change that still waits for the owner's yes (undoneResult). A reply that itself says the change waits for
 *   him is left alone.
 *
 * Either adds one short spoken sentence after the reply and one line in the call's activity. It never blocks, holds or
 * rewrites the reply, which has already been said by then. Only the reply after the turn's last tool call is judged: what
 * a brain said before a call is about that call, and the result after it is what the owner hears next.
 */

/**
 * A reply that says something was done (sent, opened, started, set up …). With no tool called in that turn it cannot be
 * true, so the voice says so (a heuristic: plain past-tense claims in the first person or about "it").
 */
export function claimsAction(text: string): boolean {
  const verbs = '(?:sent|opened|created|started|stopped|cancell?ed|messaged|set up|downloaded|made|added|moved|switched|confirmed|queued|assigned|launched|scheduled|told|passed it on|handed it|kicked (?:it )?off)';
  const t = text.replace(/[’‘]/g, '\'');
  return new RegExp(`\\b(?:I(?:'ve| have| just)?|it(?:'s been|'s| has been| was)|that(?:'s been|'s| has been| was)|they(?:'ve been|'ve| have been| were)|has been|have been)\\s+(?:now\\s+|already\\s+|just\\s+)?${verbs}\\b`, 'i').test(t)
    || /^\s*(?:\[[^\]]*\]\s*)?(?:done|all done|sent|opened)\b[.!]/i.test(t)
    || promisesNavigation(t);
}

// Short acknowledgements can promise an immediate switch without using the
// past tense. Keep questions, instructions and generic progress out of this.
function promisesNavigation(text: string): boolean {
  const words = text.replace(/^\s*(?:\[[^\]]*\]\s*)?(?:(?:ok(?:ay)?|sure)[,.!]\s+)?/i, '').trim();
  if (words.length > 200 || /[?\n]|\b(?:if|when|after|once|unless)\b/i.test(words)) return false;
  if (/^(?:I(?:'m| am) )?switching you to [^.!?]+[.!]?$/i.test(words)) return true;
  const target = /^(?:(?:I(?:'m| am) )?(?:now )?(?:switching to|opening)|I(?:'ll| will) (?:switch(?: to)?|open)) (.+)$/i.exec(words)?.[1];
  if (!target || /\b(?:in|inside|from|within)\b/i.test(target)) return false;
  return /\b(?:project|workspace|panel)(?: to [^.!?]+)?(?: (?:for you|right now|now)){0,2}[.!]?$/i.test(target);
}

/**
 * A reply that says something is under way (2026-11-23, after a 9B model said it had started a picture its dry run had not
 * made): "I'm starting the picture", "I'm generating it now", "it's being made", "it's on its way", "it's underway". Used
 * only against a turn's tool result (contradictedClaim): a reply with no tool call may truthfully say a download is in
 * progress from the app state it was given, so the no-tool check keeps to claimsAction.
 */
export function claimsStarted(text: string): boolean {
  const t = text.replace(/[’‘]/g, '\'');
  return /\bI(?:'m| am)\s+(?:now\s+)?(?:starting|making|creating|generating|setting (?:it |that |this )?up|downloading|sending|opening|launching|rendering)\b/i.test(t)
    || /\b(?:it|that|this|the (?:picture|image|video|download|setup|model|message))(?:'s| is| has)\s+(?:now\s+|already\s+)?(?:being (?:made|created|generated|set up|downloaded|sent)|on (?:its|the) way|underway|under way|in progress|generating|downloading|rendering)\b/i.test(t);
}

/** What one tool result says happened, for the claim check: `waiting` for a change that waits for the owner's yes, `undone`
 * for a refusal, a failure, a question back, a duplicate or a result whose words say nothing was done (a dry run among
 * them), and undefined for anything else (done, an answer, or a result it cannot read). */
export function undoneResult(result: string): 'waiting' | 'undone' | undefined {
  let o: { status?: unknown; say?: unknown; error?: unknown };
  try { o = JSON.parse(result) as typeof o; } catch { return undefined; }
  if (!o || typeof o !== 'object') return undefined;
  if (o.status === 'needs-confirmation') return 'waiting';
  if (['refused', 'failed', 'clarify', 'duplicate', 'cancelled', 'error'].includes(String(o.status))) return 'undone';
  const words = `${typeof o.say === 'string' ? o.say : ''} ${typeof o.error === 'string' ? o.error : ''}`;
  return /\bnothing (?:was|has been|is) (?:done|changed|run|started|sent|made)\b|\bdry run\b|\bwas not (?:run|started|done|sent)\b/i.test(words) ? 'undone' : undefined;
}

/** A reply that itself says the change waits for the owner (so a claim beside it is not taken as one that it happened). */
const ASKS_YES = /\b(?:your (?:yes|ok|okay|go-ahead|confirmation|approval)|confirm|say yes|approve|waits? for you)\b/i;

/**
 * Whether a reply claims an action the turn's last tool result said did not happen, and what kind (2026-11-23). A small
 * heuristic, never a block: `last` is the kind of the last tool result of the turn (undoneResult). A change waiting for the
 * owner is not contradicted by a reply that also says it waits for him.
 */
export function contradictedClaim(reply: string, last: 'waiting' | 'undone' | undefined): 'waiting' | 'undone' | undefined {
  if (!last || !(claimsAction(reply) || claimsStarted(reply))) return undefined;
  if (last === 'waiting' && ASKS_YES.test(reply)) return undefined;
  return last;
}

/** Said after a reply that claims an action in a turn that called no tool. */
export const NOTHING_DONE = 'Nothing was actually done in the app, though: the model answered without using its tools.';
/** Said after a reply that claims an action the turn's last tool result said was not done (refused, failed, a dry run). */
export const NOT_DONE = 'To be clear, that did not happen: the app said nothing was done.';
/** Said after a reply that claims an action that still waits for the owner's yes. */
export const NOT_YET = 'To be clear, nothing has happened yet: it waits for your yes.';

/** What the check adds after a reply: the sentence the voice says, and the line for the call's activity. */
export interface ClaimVerdict { say: string; note: string }

/**
 * One turn as the claim check sees it: the tools its brain ran (answered through the planner's call()), the ones the brain
 * answered itself without running them (not one of its tools, arguments that were not an object), and the reply streamed
 * after the last of them.
 */
export class TurnClaims {
  private called = 0;
  private last: 'waiting' | 'undone' | undefined;
  private tool = '';
  private after = '';
  /** Every piece of the reply streamed in the turn (where the spoken sentence joins it). */
  heard = '';

  text(delta: string): void { this.after += delta; this.heard += delta; }
  /** A tool call began: what is said from now on is the reply after it. */
  began(): void { this.after = ''; }
  /** The app answered a tool call the brain made: its result as the brain was given it. */
  answered(name: string, result: string): void { this.called++; this.last = undoneResult(result); this.tool = name.slice(0, 60); this.after = ''; }
  /** The brain answered a tool call itself, without running it: nothing was done. */
  declined(name: string): void { this.last = 'undone'; this.tool = name.slice(0, 60); this.after = ''; }

  /**
   * The verdict once the turn has ended: the spoken correction and the activity line, or undefined. `reply` is the turn's
   * last reply when the brain keeps its steps apart itself (the local brain); otherwise what was streamed after the last
   * tool call.
   */
  verdict(reply = this.after): ClaimVerdict | undefined {
    if (!this.called && claimsAction(reply)) return { say: NOTHING_DONE, note: 'The model answered as if it had done something, but it called no tool, so nothing was done in the app.' };
    const wrong = contradictedClaim(reply, this.last);
    if (!wrong) return undefined;
    return wrong === 'waiting'
      ? { say: NOT_YET, note: `The model said it had done something, but ${this.tool} waits for your yes, so nothing has happened yet; the voice said so.` }
      : { say: NOT_DONE, note: `The model said it had done something, but the app's answer to ${this.tool} was that nothing was done, so the voice said so.` };
  }
}
