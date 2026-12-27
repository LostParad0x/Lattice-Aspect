import { z } from 'zod';
import type { AgentComponentTypeDef, ComponentRecord, ComponentReplyDef, ComponentReplyInteraction, ComponentState } from './components.js';

/**
 * Plan review (Phase 2, component 3, 2026-11-25; docs/COMPONENTS.md "Plan review"): an agent's plan, shown to the person step
 * by step for them to approve, hold or annotate. It is asked through show_question with plan true (the options are the steps;
 * the owner's decision, 2026-11-25, no new tool), and the service makes this type in place of a question. Its review reaches
 * the agent as the person's own message, every step spelled out by number and label, ending in Lattice's fixed line that it
 * approves the plan only, not any action. Approving grants nothing: the agent still asks for each approval its runtime needs.
 *
 * A new plan review supersedes the conversation's still-open earlier one (the service, ManagedSessions.createComponent); an
 * answered one is never touched. A step identical (label and detail) to one approved in the newest answered review is noted
 * in the body as Lattice's fact (`earlier`), never preselected.
 *
 * This file imports only types from components.ts, which registers this type: no cycle when either is loaded first.
 */

export const PLAN_REVIEW_TYPE = 'plan-review';
const L = { question: 600, steps: 12, label: 80, detail: 200, stepNote: 200, note: 600, quote: 160 } as const;
export const PLAN_REVIEW_LIMITS = L;

const option = z.object({ label: z.string().trim().min(1).max(L.label), detail: z.string().trim().max(L.detail).optional() }).strict();
/** show_question's input with plan true: the options are the steps, in order; neither multiple nor allow_other. */
export const planRequest = z.object({ question: z.string().trim().min(1).max(L.question), options: z.array(option).min(2).max(L.steps), multiple: z.boolean().optional(), allow_other: z.boolean().optional(), plan: z.literal(true) }).strict()
  .superRefine((v, ctx) => {
    if (v.multiple || v.allow_other) ctx.addIssue({ code: 'custom', message: 'A plan\'s steps take neither multiple nor allow_other.' });
    // the message the agent gets names each step by its number and label only (review L9): two steps of one label are refused
    const seen = new Set<string>();
    for (const o of v.options) { const k = oneLine(o.label).toLowerCase(); if (seen.has(k)) { ctx.addIssue({ code: 'custom', message: `Each step needs its own label: two steps are both called "${oneLine(o.label).slice(0, 80)}".` }); break; } seen.add(k); }
  });
export type PlanRequest = z.infer<typeof planRequest>;
export interface PlanReviewBody {
  question: string;
  steps: Array<{ label: string; detail?: string }>;
  /** Lattice's fact: the steps of this plan with the same words (label and detail) as a step the person approved in the newest
   * answered review of an earlier plan with the same title in this conversation (`review`: its component id; `steps`: this
   * plan's step indexes, 0-based). Shown beside them, never preselected (review L4). */
  earlier?: { review: string; steps: number[] };
}
const planBody = z.object({
  question: z.string().min(1).max(L.question), steps: z.array(z.object({ label: z.string().min(1).max(L.label), detail: z.string().max(L.detail).optional() }).strict()).min(2).max(L.steps),
  earlier: z.object({ review: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/), steps: z.array(z.number().int().min(0).max(L.steps - 1)).min(1).max(L.steps) }).strict().optional(),
}).strict();

export type PlanDecision = 'approve' | 'hold' | 'note';
/** The person's review: one decision per step, in order, each with an optional note, and an optional general note. */
export const planReview = z.object({ steps: z.array(z.object({ decision: z.enum(['approve', 'hold', 'note']), note: z.string().max(L.stepNote).optional() }).strict()).min(1).max(L.steps), note: z.string().max(L.note).optional() }).strict();
export type PlanReview = z.infer<typeof planReview>;

function oneLine(text: string): string { return text.replace(/\s+/g, ' ').trim(); }
/** Agent-written words as a message recorded as the person's echoes them (review M1; every component message since review F2,
 * 2026-11-26: the question's answer and the Studio's variations use this one too): one line, double quotes made single and
 * square brackets made round, so they can neither close the quotes they sit in nor imitate the bracketed tail. The person's
 * own words are never put through it. Text with none of those characters comes out as oneLine and cut would make it. */
export const echo = (text: string, max: number) => cut(oneLine(text).replace(/"/g, '\'').replace(/\[/g, '(').replace(/\]/g, ')'), max);
const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
/** Control characters other than a line break and a tab dropped, and the ends trimmed: the person's words otherwise as typed. */
const plain = (text: string) => [...text].filter((ch) => ch.charCodeAt(0) >= 32 || ch === '\n' || ch === '\t').join('').trim();
const shortId = (id: string) => id.replace(/-/g, '').slice(0, 8);
const nums = (r: PlanReview, d: PlanDecision) => r.steps.flatMap((s, i) => (s.decision === d ? [i + 1] : []));
const reviewOf = (record: ComponentRecord) => [...record.interactions].reverse().find((i): i is ComponentReplyInteraction => i.kind === 'reply' && i.reply === 'review');
const STATE_WORDS: Readonly<Record<ComponentState, string>> = { open: 'Open.', answered: 'Reviewed.', acted: 'Done.', superseded: 'Replaced by a newer plan.', expired: 'Expired.', withdrawn: 'Withdrawn.' };

/** "approved 1, 2, 4; held 3; neither approved nor held 5": the decisions in one line (its groups that have steps). A step's
 * note is not a decision and is never named here (review L5). */
export function planSummary(r: PlanReview): string {
  const a = nums(r, 'approve'), h = nums(r, 'hold'), n = nums(r, 'note');
  return [...(a.length ? [`approved ${a.join(', ')}`] : []), ...(h.length ? [`held ${h.join(', ')}`] : []), ...(n.length ? [`neither approved nor held ${n.join(', ')}`] : [])].join('; ');
}
/** "1, 2 and 4" */
const list = (n: number[]) => (n.length > 1 ? `${n.slice(0, -1).join(', ')} and ${n.at(-1)}` : `${n[0]}`);

/** The review's one reply: the person's decisions, which close it. */
const REVIEW: ComponentReplyDef<PlanReviewBody, PlanReview> = {
  value: planReview, closes: true,
  normal: (v) => {
    const note = v.note === undefined ? '' : plain(v.note);
    return { steps: v.steps.map((s) => { const n = s.note === undefined ? '' : plain(s.note); return { decision: s.decision, ...(n ? { note: n } : {}) }; }), ...(note ? { note } : {}) };
  },
  problem: (b, v) => {
    if (v.steps.length !== b.steps.length) return 'Decide every step: approve, hold, or a note.';
    if (v.steps.some((s) => s.decision === 'note' && !s.note)) return 'A step neither approved nor held needs its note.';
    return undefined;
  },
  // each label a whole group with its own words, so labels joined with ", " still read plainly (review L5)
  labels: (_b, v) => {
    const a = nums(v, 'approve'), h = nums(v, 'hold'), n = nums(v, 'note'), step = (x: number[]) => (x.length > 1 ? 'steps' : 'step');
    return [...(a.length ? [`Approved ${step(a)} ${list(a)}`] : []), ...(h.length ? [`Held ${step(h)} ${list(h)}`] : []), ...(n.length ? [`Neither approved nor held: ${step(n)} ${list(n)}`] : [])];
  },
  /*
   * The decisions first, on their own line, in Lattice's words before any of the agent's (review M1); then the plan's title
   * and each step's label, echoed in quotes that they cannot close (echo); the person's notes as typed on one line; Lattice's
   * fixed line; and the tail. Labels are unique in a plan, so number and label name each step.
   */
  message: (record, v) => {
    const b = record.body as PlanReviewBody, id = shortId(record.id);
    const words: Record<PlanDecision, string> = { approve: 'Approved', hold: 'Held', note: 'Neither approved nor held' };
    const lines = v.steps.map((s, i) => `${i + 1}. ${words[s.decision]}: "${echo(b.steps[i]?.label ?? `step ${i + 1}`, L.label)}"${s.note ? ` (note: ${oneLine(s.note)})` : ''}`);
    const a = nums(v, 'approve'), h = nums(v, 'hold'), n = nums(v, 'note'), noted = v.steps.flatMap((s, i) => (s.note ? [i + 1] : []));
    const tail = `[plan-review ${id}: ${[...(a.length ? [`approved ${a.join(',')}`] : []), ...(h.length ? [`held ${h.join(',')}`] : []), ...(n.length ? [`neither ${n.join(',')}`] : []), ...(noted.length ? [`notes on ${noted.join(',')}`] : [])].join('; ')}]`;
    return [`Review of your plan ${id}: ${planSummary(v)}.`, `Your plan: "${echo(b.question, L.quote)}"`, ...lines, ...(v.note ? [`General note: ${oneLine(v.note)}`] : []),
      'This approves the plan only, not any action: ask for each approval as usual, and do not start held steps.', tail].join('\n');
  },
};

export const PLAN_REVIEW: AgentComponentTypeDef<PlanRequest, PlanReviewBody> = {
  type: PLAN_REVIEW_TYPE, v: 1, request: planRequest as unknown as z.ZodObject, body: planBody,
  sources: { question: 'agent', steps: 'agent', earlier: 'lattice', review: 'person' },
  limits: { requestBytes: 8_000, recordBytes: 16_000 },
  waits: true, interactions: 8,
  // as the question's: an option's label and detail are one line each; the question keeps its line breaks
  clean: (r, fit) => ({ ...r, question: fit(r.question, L.question).trim(), options: r.options.map((o) => ({ label: oneLine(fit(o.label, L.label)), ...(o.detail !== undefined ? { detail: oneLine(fit(o.detail, L.detail)) } : {}) })) }),
  build: (r) => ({ question: r.question, steps: r.options.map((o) => ({ label: o.label, ...(o.detail ? { detail: o.detail } : {}) })) }),
  atCreate: (body, held) => {
    // only a review of an earlier plan with the same title (review L4): the same words under another plan are no sign of approval
    const last = [...held].filter((r) => r.type === PLAN_REVIEW_TYPE && r.state === 'answered' && (r.body as PlanReviewBody).question === body.question).sort((x, y) => x.updatedAt.localeCompare(y.updatedAt)).at(-1);
    const review = last ? reviewOf(last) : undefined, value = review ? planReview.safeParse(review.value) : undefined;
    if (!last || !value?.success) return body;
    const before = last.body as PlanReviewBody, same = (x: { label: string; detail?: string }, y: { label: string; detail?: string }) => x.label === y.label && (x.detail ?? '') === (y.detail ?? '');
    const steps = body.steps.flatMap((s, i) => (before.steps.some((p, j) => value.data.steps[j]?.decision === 'approve' && same(p, s)) ? [i] : []));
    return steps.length ? { ...body, earlier: { review: last.id, steps } } : body;
  },
  text: (record) => {
    const b = record.body as PlanReviewBody, r = reviewOf(record), v = r ? planReview.safeParse(r.value) : undefined;
    return [`Plan review: ${b.question}`, ...b.steps.map((s, i) => `${i + 1}. ${s.label}${s.detail ? ` (${s.detail})` : ''}`), 'Approve, hold or add a note to each step.',
      v?.success ? `Reviewed: ${planSummary(v.data)}.` : STATE_WORDS[record.state]].join('\n');
  },
  speech: (record) => {
    const b = record.body as PlanReviewBody, r = reviewOf(record), v = r ? planReview.safeParse(r.value) : undefined;
    if (v?.success) return `${oneLine(b.question)} Reviewed: ${planSummary(v.data)}.`;
    if (record.state === 'superseded') return `${oneLine(b.question)} This plan was replaced by a newer one.`;
    return `The agent's plan: ${oneLine(b.question)} ${b.steps.map((s, i) => `Step ${i + 1}: ${s.label}.`).join(' ')} You can approve, hold or add a note to each step.`;
  },
  replies: { review: REVIEW },
};
