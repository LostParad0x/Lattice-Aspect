import { componentPointerOf, componentType, componentWaits, type ComponentDeliveryState, type ComponentReplyRef, type ComponentState, type ComponentView, type QuestionAnswer, type QuestionBody } from '@shared/components';
import type { ComponentReplyInput } from '../managed-api';

/**
 * Interactive conversation components on the page (2026-11-25, docs/COMPONENTS.md): the pure parts the renderers use, kept
 * here so they are tested without a browser. What a record's state and its reply's delivery read as, what a press sends,
 * which press id a press uses, and what a refusal from the reply route means for the card. Nothing here fetches or renders.
 */

/** The renderers this build has, by type (registry.ts maps each to its component). A type not here is drawn as its text. */
export const DRAWN_TYPES: readonly string[] = ['question', 'studio-result', 'plan-review', 'app-action', 'model-choice', 'model-compare'];
/** A component's kind in words, as a sentence names it ("question", "Creative Studio result"). */
export const kindWord = (type: string): string => (type === 'question' ? 'question' : type === 'studio-result' ? 'Creative Studio result' : type === 'plan-review' ? 'plan review' : type === 'model-choice' ? 'model choice' : type === 'model-compare' ? 'model comparison' : type.replace(/-/g, ' '));
/** How a view is drawn: by its type's renderer, or as its text (a record this build cannot read whole, or a type it has no
 * renderer for). */
export const drawsAs = (view: Pick<ComponentView, 'drawable' | 'type'>): 'renderer' | 'text' => (view.drawable && DRAWN_TYPES.includes(view.type) && !!componentType(view.type) ? 'renderer' : 'text');

const STATE_WORD: Readonly<Record<ComponentState, string>> = { open: 'Open', answered: 'Answered', acted: 'Done', superseded: 'Replaced', expired: 'Expired', withdrawn: 'Withdrawn' };
/** The one word a card's header says for its state. */
export const stateWord = (state: ComponentState): string => STATE_WORD[state] ?? state;

/**
 * What a reply's delivery reads as, in plain words, and the one control the card offers for it (never two for one message).
 * resend: Send again (the same press: the same interaction id and value); only a reply saved and never handed to the send
 * path. putBack: the reply cannot go again through the question (its message's key is taken and it was not delivered), so
 * its text is shown with Put back in composer. retry: a held message the conversation's own Retry takes (retryableHold:
 * held because its repository could not be looked at before its turn); the card points there and offers nothing of its own,
 * since Put back and then Retry would deliver the answer twice. explain: one sentence under the words.
 */
export interface DeliveryWords { words: string; resend: boolean; putBack: boolean; retry: boolean; tone: 'quiet' | 'ok' | 'warn'; explain?: string }
const NOT_DELIVERED = 'It was not delivered, and an answered question cannot send it again. Put it in the composer to send it yourself.';
const DELIVERY: Readonly<Record<ComponentDeliveryState, DeliveryWords>> = {
  recorded: { words: 'Saved, not sent', resend: true, putBack: false, retry: false, tone: 'warn', explain: 'Your answer is saved. It goes to the agent when you click Send.' },
  unsent: { words: 'Saved, not sent', resend: true, putBack: false, retry: false, tone: 'warn' },
  queued: { words: 'Queued', resend: false, putBack: false, retry: false, tone: 'quiet', explain: 'It goes to the agent with its next reply.' },
  submitted: { words: 'Sending', resend: false, putBack: false, retry: false, tone: 'quiet' },
  acknowledged: { words: 'Sent', resend: false, putBack: false, retry: false, tone: 'ok' },
  failed: { words: 'Failed', resend: false, putBack: true, retry: false, tone: 'warn', explain: NOT_DELIVERED },
  unknown: { words: 'Delivery unknown', resend: false, putBack: false, retry: false, tone: 'warn', explain: 'Whether the agent received it is not known, and it is not sent again automatically.' },
  held: { words: 'Held', resend: false, putBack: true, retry: false, tone: 'warn', explain: NOT_DELIVERED },
  cancelled: { words: 'Cancelled', resend: false, putBack: true, retry: false, tone: 'warn', explain: NOT_DELIVERED },
};
const HELD_RETRY: DeliveryWords = { words: 'Held', resend: false, putBack: false, retry: true, tone: 'warn', explain: 'Held because its repository couldn’t be checked before the reply. Click Retry on the held message under the conversation to send it.' };
/** retryableHold: whether the conversation's Retry takes this reply's held message (shared/unified.ts retryableHold over the
 * snapshot's actions); only then does a held answer point to that Retry instead of offering Put back. */
export const deliveryWords = (state: ComponentDeliveryState, retryableHold = false): DeliveryWords => (state === 'held' && retryableHold ? HELD_RETRY : DELIVERY[state]);

/**
 * Why an open question cannot be answered from this conversation now, in the composer's own words, or undefined: archived
 * (answerable once it is restored), or held by another front end that blocks sends (its holder said as the composer says it).
 */
export function sendBlockOf(session: { archivedAt?: string; heldBy?: { blocksSend: boolean; state: string; label: string } }): string | undefined {
  if (session.archivedAt) return 'This conversation is archived. The question can be answered after it is restored.';
  if (session.heldBy?.blocksSend) return session.heldBy.state === 'released' ? `${session.heldBy.label}. Take it back to answer from here.` : `${session.heldBy.label}: reply there, or archive it there and take it back to answer here.`;
  return undefined;
}

/** The person's choice on an open question card: the options picked by place and, when the question takes it, their own words. */
export interface QuestionPick { choices: number[]; own: boolean; other: string }
/** The answer a pick makes: options in order, and the person's own words only when chosen, allowed and not empty. */
export function answerOf(body: QuestionBody, pick: QuestionPick): QuestionAnswer {
  const choices = [...new Set(pick.choices)].filter((i) => Number.isInteger(i) && i >= 0 && i < body.options.length).sort((a, b) => a - b);
  const other = body.allowOther && pick.own ? pick.other.trim() : '';
  // one option, or one's own words: a single question takes one or the other, never both
  if (!body.multiple && other) return { choices: [], other };
  return { choices: body.multiple ? choices : choices.slice(0, 1), ...(other ? { other } : {}) };
}
/** The hint under an open question, which also says why Reply waits: one option, or at least one. */
export const pickHint = (body: QuestionBody): string => `${body.multiple ? 'Pick at least one' : 'Pick one'}${body.allowOther ? ', or write your own answer' : ''}.`;
/** Whether an answer can be sent at all (the service checks it again and says why when not). */
export const answerReady = (body: QuestionBody, a: QuestionAnswer): boolean => (a.choices.length > 0 || !!a.other) && (body.multiple || a.choices.length + (a.other ? 1 : 0) === 1);
const short = (text: string, max = 48) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
/** The reply button's words: what will be sent. */
export function replyLabel(body: QuestionBody, a: QuestionAnswer): string {
  const n = a.choices.length;
  if (!n && !a.other) return 'Reply';
  if (!n) return 'Reply with your own answer';
  const picked = n === 1 ? short(body.options[a.choices[0]!]?.label ?? 'option 1') : `${n} options`;
  return `Reply with ${picked}${a.other ? ' and your own answer' : ''}`;
}
/** The labels an answer picks, then the person's own words in quotes. */
export const answerLabels = (body: QuestionBody, a: QuestionAnswer): string[] => [...a.choices.map((i) => body.options[i]?.label ?? `option ${i + 1}`), ...(a.other ? [`“${short(a.other.replace(/\s+/g, ' '), 200)}”`] : [])];
/** The newest answer a record holds, read as a question's answer, or undefined. */
export function lastAnswer(view: ComponentView): { id: string; value: QuestionAnswer; text: string } | undefined {
  if (!view.drawable) return undefined;
  const it = [...view.interactions].reverse().find((i) => i.reply === 'answer');
  const v = it?.value as Partial<QuestionAnswer> | undefined;
  if (!it || !v || !Array.isArray(v.choices)) return undefined;
  return { id: it.id, value: { choices: v.choices.filter((i): i is number => Number.isInteger(i)), ...(typeof v.other === 'string' && v.other ? { other: v.other } : {}) }, text: it.text };
}

/** A new press's id: 32 letters and digits (INTERACTION_ID_RE takes 8 to 64 of letters, digits, - and _). */
export function newInteractionId(random: () => string = () => crypto.randomUUID()): string { return random().replace(/[^A-Za-z0-9_]/g, '').slice(0, 64); }
/** One press intent: its id and the value it sends. */
export interface Press { id: string; signature: string }
const signatureOf = (a: QuestionAnswer) => JSON.stringify([[...a.choices].sort((x, y) => x - y), a.other ?? null]);
/**
 * The press for a value: the same press again while the value is the same (a double click, a retry after a lost answer or a
 * refusal that saved nothing), so the service sees one interaction; a new id once the value changed.
 */
export function pressFor(prev: Press | undefined, a: QuestionAnswer, mint: () => string = newInteractionId): Press {
  const signature = signatureOf(a);
  return prev && prev.signature === signature ? prev : { id: mint(), signature };
}
/** The reply route's body for a press. */
export const replyRequest = (rev: number, press: Press, value: QuestionAnswer): ComponentReplyInput => ({ rev, interactionId: press.id, reply: 'answer', value });

/**
 * What a refusal of the reply route means for the card. adopt: the card shows `view` (the record as the service has it now)
 * with the sentence; keepPress: the next press of the same value may reuse the press id (nothing was recorded under it).
 * ANSWERED: another window answered first. STALE: the record changed since it was drawn; the person may press again.
 * CONFLICT with a current view: this press was recorded with another value. Anything else (BAD_REQUEST's rule, a Send
 * refusal: archived, held by another app, runtime off, queue full) leaves the card open with the sentence.
 */
export type ReplyOutcome = { kind: 'adopt'; view: ComponentView; message: string; keepPress: boolean } | { kind: 'inline'; message: string; keepPress: boolean };
export function replyOutcome(error: unknown): ReplyOutcome {
  const e = (error ?? {}) as { message?: string; status?: number; code?: string; payload?: { current?: unknown } };
  const current = e.payload?.current && typeof e.payload.current === 'object' && typeof (e.payload.current as ComponentView).id === 'string' ? (e.payload.current as ComponentView) : undefined;
  if (e.code === 'ANSWERED' && current) return { kind: 'adopt', view: current, message: 'This question was already answered, in another window or tab. This is the answer it holds.', keepPress: false };
  if (e.code === 'STALE' && current) return { kind: 'adopt', view: current, message: 'This question changed since it was shown. Check it, then click Reply again.', keepPress: true };
  if (e.code === 'CONFLICT' && current) return { kind: 'adopt', view: current, message: e.message ?? 'This answer was already given with a different value.', keepPress: false };
  // no status: the request or its answer was lost; the same press again is the same interaction
  if (!e.status) return { kind: 'inline', message: `No answer came back${e.message ? ` (${e.message})` : ''}. Press again to retry the same reply; it is not recorded twice.`, keepPress: true };
  return { kind: 'inline', message: e.message || 'The reply was not taken.', keepPress: e.code !== 'BAD_REQUEST' };
}
/** The reply a person's message carries (its `user` event's detail.reply), read field by field, or undefined. */
export function replyRefOf(detail: unknown): ComponentReplyRef | undefined {
  const r = detail && typeof detail === 'object' ? (detail as { reply?: unknown }).reply : undefined;
  if (!r || typeof r !== 'object' || Array.isArray(r)) return undefined;
  const v = r as Partial<ComponentReplyRef>;
  if (typeof v.componentId !== 'string' || typeof v.interactionId !== 'string' || typeof v.reply !== 'string') return undefined;
  return { componentId: v.componentId, interactionId: v.interactionId, reply: v.reply, value: v.value, labels: Array.isArray(v.labels) ? v.labels.filter((l): l is string => typeof l === 'string') : [] };
}
/** What a person's answer reads as in the transcript: the labels it picked, and their own words when they wrote some. */
export function replyBody(ref: ComponentReplyRef): { labels: string[]; own?: string } {
  // a question's own answer, or a plan review's note on the whole plan
  const other = ref.value && typeof ref.value === 'object' ? (ref.value as { other?: unknown; note?: unknown })[ref.reply === 'review' ? 'note' : 'other'] : undefined;
  return { labels: ref.labels, ...(typeof other === 'string' && other.trim() ? { own: other.trim() } : {}) };
}
/** The quiet line under a person's answer: only what it answers (the answer itself is the message's body). */
export const replyNote = (agentName: string, reply?: string): string => (reply === 'review' ? `Reviews ${agentName}’s plan` : reply === 'chosen' ? `Picks a model for ${agentName}` : `Answers ${agentName}’s question`);
/** The newer of two views of one record: the higher revision, and at the same revision the second (the snapshot's, whose
 * delivery is read later than a reply's answer). */
export const newerView = (a: ComponentView | undefined, b: ComponentView | undefined): ComponentView | undefined => (!a ? b : !b ? a : b.rev >= a.rev ? b : a);
/**
 * Which record a component's row draws (review, 2026-11-25). The snapshot's whenever it holds one: a copy the row fetched is
 * dropped then, and a reply's answer is kept only while it is newer than the snapshot. Without the snapshot's, the row's
 * copy, fetched again when a newer pointer revision arrived; with neither, fetched.
 */
export interface RowCopy { view: ComponentView; from: 'fetch' | 'reply' }
export function rowView(snapshot: ComponentView | undefined, copy: RowCopy | undefined, pointerRev = 0): { view?: ComponentView; fetch: boolean; dropCopy: boolean } {
  if (snapshot) { const keep = copy?.from === 'reply' && copy.view.rev > snapshot.rev; return { view: keep ? copy!.view : snapshot, fetch: false, dropCopy: !!copy && !keep }; }
  if (copy) return { view: copy.view, fetch: pointerRev > copy.view.rev, dropCopy: false };
  return { fetch: true, dropCopy: false };
}
/** The newest pointer revision of each component among some events. */
export function pointerRevs(events: ReadonlyArray<{ kind: string; detail?: unknown }>): Map<string, number> {
  const out = new Map<string, number>();
  for (const e of events) { if (e.kind !== 'state') continue; const p = componentPointerOf(e.detail); if (p && p.rev > (out.get(p.id) ?? 0)) out.set(p.id, p.rev); }
  return out;
}

/** Whether a component's type waits for the person (componentWaits' flag, whatever its state): a question does, a Creative
 * Studio result does not (it stays open, and is never a thing left to answer). */
const typeWaits = (c: Pick<ComponentView, 'type'>) => componentWaits({ type: c.type, state: 'open' });
/** What needs the person and has no row in the drawn transcript (review, 2026-11-25): an open question, or an answer saved
 * and not sent, whose row is more than the drawn rows back, or whose pointer was skipped, trimmed or lost in a crash before
 * the journal took it. The snapshot always holds every open one; these are drawn first in the Components list. Only types
 * that wait for the person (componentWaits, Phase 2): a Creative Studio result never opens the list. */
export const stranded = (components: readonly ComponentView[], drawn: ReadonlySet<string>): ComponentView[] => components.filter((c) => !drawn.has(c.id) && typeWaits(c) && (c.state === 'open' || c.delivery?.state === 'recorded' || c.delivery?.state === 'unsent'));
const NOUN: Readonly<Record<string, [string, string]>> = { question: ['question', 'questions'], 'studio-result': ['Creative Studio result', 'Creative Studio results'], 'plan-review': ['plan review', 'plan reviews'], 'model-choice': ['model choice', 'model choices'], 'model-compare': ['model comparison', 'model comparisons'] };
/** The Components list's summary: how many there are, and of the snapshot's, how many are open (of the types that wait) and
 * how many answers are not sent. Named by their kind when they are all of one kind, else "items". */
export function listSummary(total: number, components: readonly ComponentView[]): string {
  const open = components.filter((c) => componentWaits(c)).length, unsent = components.filter((c) => typeWaits(c) && (c.delivery?.state === 'recorded' || c.delivery?.state === 'unsent')).length;
  const kinds = [...new Set(components.map((c) => c.type))], noun = kinds.length <= 1 ? NOUN[kinds[0] ?? 'question'] ?? ['item', 'items'] : ['item', 'items'];
  return [`${total} ${total === 1 ? noun[0] : noun[1]} in this conversation`, ...(open ? [`${open} open`] : []), ...(unsent ? [`${unsent} ${unsent === 1 ? 'answer' : 'answers'} not sent`] : [])].join(' · ');
}
/** Whether a row must draw again: its record's revision, drawability or reply delivery changed. */
export const sameView = (a: ComponentView | undefined, b: ComponentView | undefined): boolean => a === b || !!a && !!b && a.id === b.id && a.rev === b.rev && a.drawable === b.drawable && a.state === b.state && a.delivery?.state === b.delivery?.state && a.delivery?.note === b.delivery?.note;
