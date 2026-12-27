import { PLAN_REVIEW_LIMITS, planReview, type PlanDecision, type PlanReview, type PlanReviewBody } from '@shared/components-plan';
import type { ComponentReplyInteraction, ComponentView } from '@shared/components';
import type { ComponentReplyInput } from '../managed-api';

/**
 * The plan review card's pure parts (Phase 2, component 3, WP3, 2026-11-25; docs/COMPONENTS.md "Plan review"): what the
 * person has decided so far, the review that makes, whether Send review can be pressed and why not, its UTF-8 size against
 * the reply route's cap, what a refusal means, and the answered review read back. Nothing here fetches or renders.
 */

export type PlanView = Extract<ComponentView, { drawable: true }> & { body: PlanReviewBody };
/** The reply route counts the value's JSON in UTF-8 bytes (server/agents/managed/routes.ts REPLY_VALUE_BYTES). */
export const PLAN_VALUE_BYTES = 4_000;

/** One step as the person has left it: a decision or none, a note, and whether its note box is open. */
export interface StepPick { decision?: PlanDecision; note: string; noteOpen: boolean }
/** The card's picks: one per step, in order, and the general note. */
export interface PlanPick { steps: StepPick[]; note: string }
export const freshPick = (body: Pick<PlanReviewBody, 'steps'>): PlanPick => ({ steps: body.steps.map(() => ({ note: '', noteOpen: false })), note: '' });

/** A pick after one change on step `i`. */
export function pickStep(p: PlanPick, i: number, change: { decision: PlanDecision } | { note: string } | { noteOpen: boolean }): PlanPick {
  return { ...p, steps: p.steps.map((s, j) => (j !== i ? s : { ...s, ...change, ...('decision' in change && change.decision === 'note' ? { noteOpen: true } : {}) })) };
}
/** Approve the rest: every step with no decision set to Approve; nothing is sent. */
export const approveRest = (p: PlanPick): PlanPick => ({ ...p, steps: p.steps.map((s) => (s.decision ? s : { ...s, decision: 'approve' as const })) });

/**
 * The review the picks make: only the decisions the person made (review M2: the page never invents one), a note with a step
 * only when written. Throws while any step is undecided, so no caller can turn an undecided step into an approval.
 */
export function reviewOf(p: PlanPick): PlanReview {
  const missing = p.steps.flatMap((s, i) => (s.decision ? [] : [i + 1]));
  if (missing.length) throw new Error(`Step ${missing.join(', ')} has no decision yet.`);
  const note = p.note.trim();
  return { steps: p.steps.map((s) => ({ decision: s.decision!, ...(s.note.trim() ? { note: s.note.trim() } : {}) })), ...(note ? { note } : {}) };
}
/** The review's size as the reply route counts it: its JSON in UTF-8 bytes. */
export const reviewBytes = (r: PlanReview): number => new TextEncoder().encode(JSON.stringify(r)).length;
/** The size the picks would make, for the room left only (an undecided step counted at its longest decision); never sent. */
const pickBytes = (p: PlanPick): number => reviewBytes({ steps: p.steps.map((s) => ({ decision: s.decision ?? 'approve', ...(s.note.trim() ? { note: s.note.trim() } : {}) })), ...(p.note.trim() ? { note: p.note.trim() } : {}) });

/** Whether Send review can be pressed, and when not why, in words: every step decided, every Neither step with its note,
 * within the size the route takes. */
export function readiness(p: PlanPick): { ready: boolean; why?: string; bytesLeft: number } {
  const bytesLeft = PLAN_VALUE_BYTES - pickBytes(p);
  // too long is said first: it is the one thing more deciding cannot fix (review L7: nothing about bytes before then)
  if (bytesLeft < 0) return { ready: false, why: tooLongWords(-bytesLeft), bytesLeft };
  const undecided = p.steps.filter((s) => !s.decision).length;
  if (undecided) return { ready: false, why: undecided === p.steps.length ? `Decide each of the ${p.steps.length} steps.` : `Decide ${undecided} more ${undecided === 1 ? 'step' : 'steps'}.`, bytesLeft };
  const missing = p.steps.flatMap((s, i) => (s.decision === 'note' && !s.note.trim() ? [i + 1] : []));
  if (missing.length) return { ready: false, why: `Step ${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} neither approved nor held: say why in ${missing.length === 1 ? 'its note' : 'their notes'}.`, bytesLeft };
  return { ready: true, bytesLeft };
}
/** Over the reply's size, in plain words: about how many characters to cut (the bytes over, divided by 3 and rounded up: only
 * notes of multibyte characters can pass the cap, since a review in plain letters at full length is about 3,500 bytes). */
export const tooLongWords = (over: number): string => `Your notes are a little too long to send. Shorten them by about ${Math.ceil(over / 3)} ${Math.ceil(over / 3) === 1 ? 'character' : 'characters'}.`;

/** The reply route's body: the revision it answers, the press's id, the reply's name and the review. */
export const reviewCall = (view: Pick<PlanView, 'rev'>, value: PlanReview, interactionId: string): ComponentReplyInput => ({ rev: view.rev, interactionId, reply: 'review', value });

/** The decision's one name, as the server's message, summary and labels say it (shared/components-plan.ts). */
export const DECISION_WORD: Readonly<Record<PlanDecision, string>> = { approve: 'Approved', hold: 'Held', note: 'Neither approved nor held' };
/** The radio's short form of the same names: Neither is the first word of "Neither approved nor held". */
export const CHOICE_WORD: Readonly<Record<PlanDecision, string>> = { approve: 'Approve', hold: 'Hold', note: 'Neither' };
export const GRANTS_NOTHING = 'Approving agrees with the plan. It doesn’t give any permission. The agent still asks for each approval its AI tool needs.';

/** The newest review a record holds, read back, with its press id and the message text, or undefined. */
export function lastReview(view: Pick<ComponentView, 'interactions'>): { id: string; value: PlanReview; text: string } | undefined {
  const it = [...view.interactions].reverse().find((i): i is ComponentReplyInteraction => i.kind === 'reply' && i.reply === 'review');
  const v = it ? planReview.safeParse(it.value) : undefined;
  return it && v?.success ? { id: it.id, value: v.data, text: it.text } : undefined;
}
/** "The same words as a step you approved in review 1a2b3c4d" for the steps `earlier` names (an earlier plan with the same
 * title: nothing more is claimed, and nothing is chosen). */
export function earlierWords(body: Pick<PlanReviewBody, 'earlier'>, i: number): string | undefined {
  return body.earlier?.steps.includes(i) ? `The same words as a step you approved in review ${body.earlier.review.replace(/-/g, '').slice(0, 8)}.` : undefined;
}
/** A replaced review's line. */
export const replacedWords = (by?: string): string => `Replaced by a newer plan${by ? `, review ${by.replace(/-/g, '').slice(0, 8)}` : ''}.`;

/**
 * What a refusal of the reply route means for the card: adopt the record it carries (replaced, already reviewed, changed),
 * or keep the card with the sentence. keepPress: the same press may be sent again under its id (no answer came back).
 */
export function reviewOutcome(error: unknown): { view?: ComponentView; message: string; keepPress: boolean } {
  const e = (error ?? {}) as { message?: string; status?: number; code?: string; payload?: { current?: unknown } };
  const current = e.payload?.current && typeof e.payload.current === 'object' && typeof (e.payload.current as ComponentView).id === 'string' ? (e.payload.current as ComponentView) : undefined;
  if (e.code === 'ANSWERED' && current) return { view: current, message: current.state === 'superseded' ? (e.message ?? replacedWords(current.supersededBy)) : 'This plan was already reviewed, in another window or tab. This is the review it holds.', keepPress: false };
  if (e.code === 'STALE' && current) return { view: current, message: 'This plan changed since it was shown. Check it, then click Send review again.', keepPress: false };
  if (e.code === 'CONFLICT' && current) return { view: current, message: e.message ?? 'This review was already sent with a different value.', keepPress: false };
  if (!e.status) return { message: `No answer came back${e.message ? ` (${e.message})` : ''}. Press Send review again to send the same review; it is not sent twice.`, keepPress: true };
  return { message: e.message || 'The review was not taken.', keepPress: false };
}
export { PLAN_REVIEW_LIMITS };
