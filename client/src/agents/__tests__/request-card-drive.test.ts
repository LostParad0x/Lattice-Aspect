import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PendingRequest, RuntimeAnswer, RuntimeQuestion } from '@shared/unified';
import { managedApi } from '../managed-api';
import { RequestFace } from '../components/RequestFace';
import { announcement, changed, picksOf, stepOf, submitAnswer, type CardPicks, type CardStep } from '../components/request-model';

vi.mock('../managed-api', () => ({ managedApi: { answer: vi.fn(async () => ({})) }, sessionQuery: () => ({ refresh: () => undefined }) }));

/**
 * The request card driven as a person drives it (review M2, 2026-11-25). The client tests run in Node with no DOM (the
 * repository has no jsdom or test renderer), so the card is driven through its smallest seam: RequestFace, which holds no
 * hook, expanded to its elements; its inputs' and buttons' own handlers called as a click or keystroke calls them; and
 * the card's own state step (changed, picksOf) and send (submitAnswer with managedApi.answer), exactly as RequestCard
 * wires them. What is asserted is the call managedApi.answer receives.
 */
type Host = { type: string; props: Record<string, unknown> };
/** Every host element a tree draws, expanding function components (RequestFace and the shared rows hold no hook). */
function hosts(node: ReactNode, out: Host[] = []): Host[] {
  if (Array.isArray(node)) { for (const n of node) hosts(n as ReactNode, out); return out; }
  if (!isValidElement(node)) return out;
  const el = node as ReactElement<Record<string, unknown> & { children?: ReactNode }>;
  if (typeof el.type === 'function') return hosts((el.type as (p: unknown) => ReactNode)(el.props), out);
  if (typeof el.type === 'string') out.push({ type: el.type, props: el.props });
  // a fragment, or an icon (an object component: nothing of it is driven)
  if (typeof el.type !== 'object') hosts(el.props.children, out);
  return out;
}
const text = (node: unknown): string => (typeof node === 'string' || typeof node === 'number' ? String(node) : Array.isArray(node) ? node.map(text).join('') : isValidElement(node) ? text((node.props as { children?: unknown }).children) : '');

/**
 * One card on one request: what RequestCard holds (its picks with their request, and since slice 2 the question shown) and
 * what it sends. `at` is the question shown at the start; the decision tests start on the last question, where Send
 * answer is always drawn and behaves exactly as the card before slice 2 drew it (every question stays in the page, so
 * any question can be picked from there); the stepping test starts on the first, as RequestCard does.
 */
function drive(first: PendingRequest, at = Math.max(first.questions.length - 1, 0)) {
  let r = first, held: CardPicks = { id: r.id, picks: {} }, step: CardStep = { id: r.id, step: at, dir: 'up' };
  const draw = () => hosts(RequestFace({ request: r, name: 'rq', picks: picksOf(held, r.id), onChange: (q, c) => { held = changed(held, r, q, c); }, onDecide: (d) => void submitAnswer(managedApi.answer, r, picksOf(held, r.id), d), step: stepOf(step, r.id), onStep: (n) => { step = { id: r.id, step: n, dir: 'up' }; } }));
  const button = (label: string) => { const h = draw().find((x) => x.type === 'button' && text(x.props.children) === label); if (!h) throw Error(`no button ${label}`); return h; };
  return {
    /** Ticks or clears option `i` of question `q` (its radio or checkbox). */
    pick: (q: number, i: number, on = true) => { const rows = draw().filter((h) => h.type === 'input' && h.props.name === `rq-q${q}` && h.props.id !== `rq-q${q}-own`); (rows[i]!.props.onChange as (e: unknown) => void)({ currentTarget: { checked: on } }); },
    /** Types into question `q`'s text field when it has no options, or its own-answer box. */
    type: (q: number, value: string) => {
      const all = draw(), field = all.find((h) => h.type === 'input' && h.props.id === `rq-q${q}`);
      const target = field ?? all.slice(all.findIndex((h) => h.props.id === `rq-q${q}-own`)).find((h) => h.type === 'textarea');
      (target!.props.onChange as (e: unknown) => void)({ currentTarget: { value } });
    },
    enabled: (label: string) => !button(label).props.disabled,
    press: (label: string) => (button(label).props.onClick as () => void)(),
    buttons: () => draw().filter((h) => h.type === 'button').map((h) => text(h.props.children)),
    replace: (next: PendingRequest) => { r = next; },
    picks: () => picksOf(held, r.id),
    /** The question shown, and whether a labelled stepper button can be pressed. */
    shown: () => stepOf(step, r.id),
    can: (label: string) => { const h = draw().find((x) => x.type === 'button' && x.props['aria-label'] === label); return !!h && !h.props.disabled; },
    step: (label: string) => { const h = draw().find((x) => x.type === 'button' && x.props['aria-label'] === label)!; (h.props.onClick as () => void)(); },
  };
}

const base = (over: Partial<PendingRequest>): PendingRequest => ({ id: 'r1', sessionId: 's1', actionId: 'a1', nativeId: 'n1', nativeTurnId: 't1', itemId: 'i1', generation: 'g', argsDigest: 'd'.repeat(64), policyVersion: 1, binding: 'b'.repeat(64), kind: 'input', title: 'A question', detail: '', scope: 'This action only', questions: [], decisions: ['answer', 'cancel'], state: 'pending', createdAt: new Date().toISOString(), ...over });
const single: RuntimeQuestion = { id: 'q-cache', question: 'Which cache?', options: ['Memory', 'Redis', 'None'] };
const multi: RuntimeQuestion = { id: 'q-checks', question: 'Which checks?', options: ['Typecheck', 'Lint', 'Unit tests'], multiple: true };
const free: RuntimeQuestion = { id: 'q-why', question: 'Why?', options: [] };
const optional: RuntimeQuestion = { id: 'q-note', question: 'Anything else?', options: [], optional: true };
const call = (): unknown[] => vi.mocked(managedApi.answer).mock.calls.at(-1)!;
/** The old card's rule for Send answer (ManagedConversation.tsx at 1ebdaecc), over the strings it would send. */
const oldEnabled = (qs: RuntimeQuestion[], sent: Record<string, string[]>) => !qs.some((q) => !q.optional && !sent[q.id]?.[0]?.trim());

beforeEach(() => { vi.mocked(managedApi.answer).mockClear(); });

describe('what pressing a decision sends', () => {
  it('an approval with decisions only: each decision as it is, with empty answers, in its order', () => {
    const r = base({ kind: 'approval', decisions: ['allow-once', 'deny', 'cancel'] });
    const card = drive(r);
    expect(card.buttons()).toEqual(['Allow once', 'Deny', 'Cancel request']);
    card.press('Allow once');
    expect(call()).toEqual(['r1', 'b'.repeat(64), { decision: 'allow-once', answers: {} }]);
    card.press('Deny');
    expect(call()).toEqual(['r1', 'b'.repeat(64), { decision: 'deny', answers: {} }]);
  });
  it('a single choice: the picked label, and Send answer waits for it as the old card did', () => {
    const card = drive(base({ questions: [single] }));
    expect(card.enabled('Send answer')).toBe(false);
    card.pick(0, 1);
    expect(card.enabled('Send answer')).toBe(true);
    card.press('Send answer');
    expect(call()).toEqual(['r1', 'b'.repeat(64), { decision: 'answer', answers: { 'q-cache': ['Redis'] } }]);
    expect(managedApi.answer).toHaveBeenCalledTimes(1);
  });
  it('several picks and the person\'s own words: one string, the labels in order then the words', () => {
    const card = drive(base({ questions: [multi] }));
    card.pick(0, 2); card.pick(0, 0);
    card.type(0, 'Full build');
    card.press('Send answer');
    expect(call()).toEqual(['r1', 'b'.repeat(64), { decision: 'answer', answers: { 'q-checks': ['Typecheck, Unit tests, Full build'] } }]);
  });
  it('a question touched then cleared sends an empty string and keeps Send answer off; an untouched optional one is left out', () => {
    const qs = [free, optional];
    const card = drive(base({ questions: qs }));
    card.type(0, 'because');
    expect(card.enabled('Send answer')).toBe(true);
    card.type(0, '');
    expect(card.enabled('Send answer')).toBe(false);
    card.press('Cancel request');
    expect(call()).toEqual(['r1', 'b'.repeat(64), { decision: 'cancel', answers: { 'q-why': [''] } }]);
    card.type(0, 'again');
    card.press('Send answer');
    expect(call()).toEqual(['r1', 'b'.repeat(64), { decision: 'answer', answers: { 'q-why': ['again'] } }]);
  });
  it('enables Send answer exactly when the old card did, step by step', () => {
    const qs = [single, multi, free, optional];
    const card = drive(base({ questions: qs }));
    const steps: Array<() => void> = [() => card.pick(0, 0), () => card.pick(1, 1), () => card.type(2, '  '), () => card.type(2, 'ok'), () => card.pick(1, 1, false), () => card.type(1, 'mine'), () => card.type(3, 'note')];
    for (const step of steps) {
      step();
      card.press('Cancel request');
      const sent = (call()[2] as RuntimeAnswer).answers!;
      expect(card.enabled('Send answer')).toBe(oldEnabled(qs, sent));
    }
    expect(card.enabled('Send answer')).toBe(true);
  });
  it('another request in the card\'s place starts with no picks', () => {
    const card = drive(base({ questions: [single] }));
    card.pick(0, 2);
    card.replace(base({ id: 'r2', binding: 'c'.repeat(64), questions: [single] }));
    expect(card.picks()).toEqual({});
    expect(card.enabled('Send answer')).toBe(false);
    card.press('Cancel request');
    expect(call()).toEqual(['r2', 'c'.repeat(64), { decision: 'cancel', answers: {} }]);
  });
});

describe('stepping through several questions (slice 2, 2026-12-01)', () => {
  it('starts on the first; Continue waits for an answer, moves on and sends nothing; Send answer sends what the old card sent', () => {
    const card = drive(base({ questions: [single, optional, free] }), 0);
    expect(card.shown()).toBe(0);
    expect(card.buttons().filter(Boolean)).toEqual(['Continue', 'Cancel request']);
    expect(card.enabled('Continue')).toBe(false);
    expect(card.can('Previous question')).toBe(false);
    card.pick(0, 2);
    expect(card.enabled('Continue')).toBe(true);
    card.press('Continue');
    expect(card.shown()).toBe(1);
    expect(managedApi.answer).not.toHaveBeenCalled();
    // an optional question left empty: Skip moves on, touching nothing
    expect(card.enabled('Skip')).toBe(true);
    card.press('Skip');
    expect(card.shown()).toBe(2);
    expect(Object.keys(card.picks())).toEqual(['q-cache']);
    // the last: Send answer as before, waiting for the required words
    expect(card.can('Next question')).toBe(false);
    expect(card.enabled('Send answer')).toBe(false);
    card.type(2, 'because');
    card.press('Send answer');
    expect(call()).toEqual(['r1', 'b'.repeat(64), { decision: 'answer', answers: { 'q-cache': ['None'], 'q-why': ['because'] } }]);
    // Previous goes back, and every decision but Send answer is there on every question
    card.step('Previous question');
    expect(card.shown()).toBe(1);
    card.press('Cancel request');
    expect(call()).toEqual(['r1', 'b'.repeat(64), { decision: 'cancel', answers: { 'q-cache': ['None'], 'q-why': ['because'] } }]);
  });
  it('shows Send answer on an earlier question exactly when it could be pressed there', () => {
    const card = drive(base({ questions: [single, free] }), 0);
    card.type(1, 'early words');
    expect(card.buttons()).not.toContain('Send answer');
    card.pick(0, 0);
    expect(card.enabled('Send answer')).toBe(true);
    card.press('Send answer');
    expect(call()).toEqual(['r1', 'b'.repeat(64), { decision: 'answer', answers: { 'q-why': ['early words'], 'q-cache': ['Memory'] } }]);
  });
});

describe('the live region', () => {
  it('speaks once per request and state, however many cards draw it, and never repeats the group\'s label', () => {
    const seen = new Set<string>(), r = base({ kind: 'approval', title: 'Claude wants to run Bash' });
    const first = announcement(r, 'pending', seen);
    expect(first).toBe('An agent is waiting for your decision.');
    expect(first).not.toContain('Claude wants to run Bash');
    expect(announcement(r, 'pending', seen)).toBe('');
    expect(announcement(r, 'resolved', seen)).toBe('Request done.');
    expect(announcement(r, 'resolved', seen)).toBe('');
  });
});
