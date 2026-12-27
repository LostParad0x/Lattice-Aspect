import fs from 'node:fs';
import path from 'node:path';
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ComponentView, QuestionBody } from '@shared/components';
import type { PlanReview, PlanReviewBody } from '@shared/components-plan';
import { managedApi } from '../managed-api';
import { PlanReviewFace, type PlanReviewFaceProps } from '../components/PlanReviewCard';
import { approveRest, freshPick, pickStep, readiness, reviewBytes, reviewCall, reviewOf, reviewOutcome, tooLongWords, type PlanPick, type PlanView } from '../components/plan-model';
import { heldPress, pressAnswered } from '../components/studio-model';
import { listSummary, replyBody, replyNote, sameView, stranded } from '../components/model';
import { ComponentBody } from '../components/ComponentRow';
import { stepLabel, stepOf } from '../steps';

vi.mock('../managed-api', () => ({ managedApi: { replyComponent: vi.fn(async () => ({})), component: vi.fn(), components: vi.fn(), actComponent: vi.fn() }, sessionQuery: () => ({ refresh: () => undefined }) }));

/**
 * The plan review card (Phase 2, component 3, WP3, 2026-11-25): every state drawn from its face; the card driven through its
 * handlers with the exact reply call asserted; Send waiting for a complete review; the UTF-8 size before Send; a plan review
 * counted as waiting for the person; its step named plainly; and the question card byte for byte as before.
 */
const T0 = '2026-11-25T14:02:00.000Z';
const ID = '0b5e7f1c-1111-4222-8333-000000000aaa', NEWER = '5e6f7a8b-1111-4222-8333-000000000bbb', EARLIER = '1a2b3c4d-1111-4222-8333-000000000ccc';
const STEPS: PlanReviewBody['steps'] = [{ label: 'Read the session store', detail: 'src/store.ts and its tests' }, { label: 'Add a cache in front of lookups' }, { label: 'Move the cache to Redis', detail: 'One more process on this PC' }, { label: 'Update the tests' }, { label: 'Write the change log' }];
const body = (more: Partial<PlanReviewBody> = {}): PlanReviewBody => ({ question: 'Here is my plan for the session cache. Which steps should I take?', steps: STEPS, ...more });
const view = (b: PlanReviewBody = body(), more: Partial<ComponentView> = {}): PlanView => ({ schema: 1, id: ID, type: 'plan-review', v: 1, rev: 1, sessionId: 's1', origin: { kind: 'agent', sessionId: 's1', actionId: 'a', callId: 'c', tool: 'show_question', provider: 'claude' }, state: 'open', createdAt: T0, updatedAt: T0, body: b, sources: {}, refs: [], interactions: [], text: 'Plan review', speech: 'The agent\'s plan', drawable: true, ...more } as PlanView);
const mixed: PlanReview = { steps: [{ decision: 'approve' }, { decision: 'approve' }, { decision: 'hold', note: 'Not Redis yet' }, { decision: 'approve' }, { decision: 'note', note: 'Only if time allows' }], note: 'Keep it small.' };
const answered = (value: PlanReview = mixed) => view(body(), { state: 'answered', rev: 3, interactions: [{ id: 'press-plan-0001', kind: 'reply', reply: 'review', by: 'person', at: T0, value, text: 'Review of your plan …', status: 'sent', actionKey: 'component:x:press-plan-0001', actionId: 'act' }], delivery: { state: 'acknowledged' } } as Partial<ComponentView>);
const face = (over: Partial<PlanReviewFaceProps> = {}) => renderToStaticMarkup(createElement(PlanReviewFace, { view: view(), agentName: 'Claude', name: 'pr', pick: freshPick(body()), ...over }));
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, '\'').replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/\s+/g, ' ');
const buttons = (html: string) => [...html.matchAll(/<button([^>]*)>([\s\S]*?)<\/button>/g)].map((m) => `${text(m[2]!).trim()}${/ disabled=""/.test(m[1]!) ? ' (disabled)' : ''}`);
const decide = (p: PlanPick, ds: Array<'approve' | 'hold' | 'note'>) => ds.reduce((x, d, i) => pickStep(x, i, { decision: d }), p);

beforeEach(() => { vi.mocked(managedApi.replyComponent).mockClear(); });

describe('every state, drawn', () => {
  it('open: the agent\'s words marked, five numbered steps each with its own group of three radios, none chosen, Send waiting', () => {
    const html = face();
    expect(text(html)).toContain('The plan and its steps, in Claude\'s words');
    expect(text(html)).toContain('Asked by Claude');
    expect(html.match(/type="radio"/g)).toHaveLength(15);
    expect(html).not.toContain('checked=""');
    for (let i = 0; i < 5; i++) expect(html.match(new RegExp(`name="pr-s${i}"`, 'g'))).toHaveLength(3);
    expect(html).toContain('<legend class="sr-only">Step 1: Read the session store</legend>');
    // slice 2 (2026-12-01, Beautiful UI's TaskRows): the number in a small ring; a step with a detail opens to it (the
    // opener named in words), one without is its line; the words a screen reader hears are the legend's and the
    // description's, as before
    expect(html).toContain('<details class="pr-step-more"><summary class="pr-step-label"><span class="ui-step-ring s-todo pr-n" aria-hidden="true">1</span><span class="cq-label" aria-hidden="true">Read the session store</span><span class="sr-only">Detail of step 1</span>');
    expect(html).toContain('<p class="cq-detail" aria-hidden="true">src/store.ts and its tests</p></details>');
    expect(html).toContain('<p class="sr-only" id="pr-s0-detail">src/store.ts and its tests</p>');
    expect(html).toContain('<p class="pr-step-label" aria-hidden="true"><span class="ui-step-ring s-todo pr-n" aria-hidden="true">2</span><span class="cq-label">Add a cache in front of lookups</span></p>');
    // the foot: why Send review waits at the left, the actions at the right
    expect(html.indexOf('id="pr-why"')).toBeLessThan(html.indexOf('pr-actions'));
    expect(text(html)).toMatch(/Approve Hold Neither/);
    expect(text(html)).not.toMatch(/Note only|bytes/);
    expect(buttons(html)).toEqual(['Add a note', 'Add a note', 'Add a note', 'Add a note', 'Add a note', 'Approve the rest', 'Send review (disabled)']);
    expect(text(html)).toContain('Decide each of the 5 steps.');
    expect(text(html)).toContain('Approving agrees with the plan. It doesn’t give any permission. The agent still asks for each approval its AI tool needs.');
    expect(html.match(/class="btn sm primary pr-send"/g)).toHaveLength(1);
  });
  it('a step approved in an earlier review is only noted, never chosen', () => {
    const html = face({ view: view(body({ earlier: { review: EARLIER, steps: [0, 3] } })) });
    expect(html.match(/The same words as a step you approved in review 1a2b3c4d\./g)).toHaveLength(2);
    expect(html).not.toContain('checked=""');
  });
  it('partly decided, a note only step without its note, and ready to send', () => {
    const partly = face({ pick: decide(freshPick(body()), ['approve', 'hold']) });
    expect(text(partly)).toContain('Decide 3 more steps.');
    // each ring takes its step's decision (Approved ok, Held warn), beside the decision's words
    expect(partly).toContain('<span class="ui-step-ring s-ok pr-n" aria-hidden="true">1</span>');
    expect(partly).toContain('<span class="ui-step-ring s-warn pr-n" aria-hidden="true">2</span>');
    expect(partly).toContain('<span class="ui-step-ring s-todo pr-n" aria-hidden="true">3</span>');
    const noNote = face({ pick: decide(freshPick(body()), ['approve', 'approve', 'note', 'approve', 'approve']) });
    expect(text(noNote)).toContain('Step 3 is neither approved nor held: say why in its note.');
    expect(noNote).toContain('Your note (Neither needs one: say why)');
    expect(buttons(noNote)).toContain('Send review (disabled)');
    const ready = face({ pick: decide(freshPick(body()), ['approve', 'approve', 'hold', 'approve', 'approve']) });
    expect(buttons(ready)).toContain('Send review');
    expect(buttons(ready)).toContain('Approve the rest (disabled)');
    expect(text(ready)).toContain('Ready to send.');
  });
  it('sending: every control held, the button says so', () => {
    const html = face({ pick: approveRest(freshPick(body())), busy: true });
    expect(buttons(html)).toContain('Sending… (disabled)');
    expect(html).toMatch(/<fieldset class="cq-fieldset" disabled=""/);
  });
  it('answered: the review readable afterwards, each step\'s decision beside its words, the notes and what became of it', () => {
    const html = face({ view: answered() });
    expect(text(html)).toContain('You reviewed it: approved 1, 2, 4; held 3; neither approved nor held 5 .');
    expect(html).toContain('<span class="pr-chip d-hold">Held</span>');
    expect(html).toContain('<span class="pr-chip d-note">Neither approved nor held</span>');
    expect(text(html)).toContain('Your note: Not Redis yet');
    expect(text(html)).toContain('Your note on the plan: Keep it small.');
    expect(text(html)).toContain('Sent');
    expect(html).not.toContain('type="radio"');
  });
  it('replaced by a newer plan: said, with the newer plan\'s link and no controls', () => {
    const html = face({ view: view(body(), { state: 'superseded', supersededBy: NEWER, rev: 2 } as Partial<ComponentView>) });
    expect(text(html)).toContain('Replaced by a newer plan, review 5e6f7a8b.');
    expect(buttons(html)).toEqual(['Show the newer plan']);
    expect(html).not.toContain('type="radio"');
  });
  it('a refused send keeps the card open with the reason; a conversation that cannot send is read only', () => {
    expect(text(face({ pick: approveRest(freshPick(body())), problem: 'A reply\'s value may be at most 4000 bytes.' }))).toContain('A reply\'s value may be at most 4000 bytes.');
    const blocked = face({ blocked: 'This conversation is archived. The question can be answered after it is restored.' });
    expect(buttons(blocked).filter((b) => /Send|Approve/.test(b))).toEqual([]);
    expect(text(blocked)).toContain('This conversation is archived.');
  });
  it('a record this build cannot draw is shown as its text', () => {
    const html = renderToStaticMarkup(createElement(ComponentBody, { view: { ...view(), drawable: false, text: 'Plan review: …' } as unknown as ComponentView, sessionId: 's1', agentName: 'Claude', onView: () => undefined, onPutBackText: () => undefined }));
    expect(html).toContain('cmp-text-body');
  });
});

type Host = { type: string; props: Record<string, unknown> };
function hosts(node: ReactNode, out: Host[] = []): Host[] {
  if (Array.isArray(node)) { for (const n of node) hosts(n as ReactNode, out); return out; }
  if (!isValidElement(node)) return out;
  const el = node as ReactElement<Record<string, unknown> & { children?: ReactNode }>;
  if (typeof el.type === 'function') return hosts((el.type as (p: unknown) => ReactNode)(el.props), out);
  if (typeof el.type === 'string') out.push({ type: el.type, props: el.props });
  if (typeof el.type !== 'object') hosts(el.props.children, out);
  return out;
}
const label = (h: Host): string => { const t = (n: unknown): string => (typeof n === 'string' ? n : Array.isArray(n) ? n.map(t).join('') : isValidElement(n) ? t((n.props as { children?: unknown }).children) : ''); return t(h.props.children).trim(); };

describe('the card driven through its handlers', () => {
  /** What PlanReviewCard wires: its picks, one press id until answered, the reply route. */
  function drive(first: PlanView = view()) {
    let v = first, pick = freshPick(v.body), held: Record<string, string> = {}, n = 0;
    const mint = () => `press${String(++n).padStart(6, '0')}`;
    const props = (): PlanReviewFaceProps => ({ view: v, agentName: 'Claude', name: 'pr', pick,
      onDecide: (i, d) => { pick = pickStep(pick, i, { decision: d }); }, onStepNote: (i, note) => { pick = pickStep(pick, i, { note }); }, onOpenNote: (i) => { pick = pickStep(pick, i, { noteOpen: true }); },
      onNote: (note) => { pick = { ...pick, note }; }, onApproveRest: () => { pick = approveRest(pick); },
      onSend: () => { if (!readiness(pick).ready) return; const p = heldPress(held, 'review', mint); held = p.held; void managedApi.replyComponent('s1', v.id, reviewCall(v, reviewOf(pick), p.id)); } });
    const draw = () => hosts(PlanReviewFace(props()));
    const radio = (step: number, choice: number) => draw().filter((h) => h.type === 'input' && h.props.name === `pr-s${step}`)[choice]!;
    return {
      choose: (step: number, d: 'approve' | 'hold' | 'note') => (radio(step, ['approve', 'hold', 'note'].indexOf(d)).props.onChange as (e: unknown) => void)({ currentTarget: { checked: true } }),
      note: (step: number, value: string) => { if (!draw().some((h) => h.type === 'textarea' && h.props.id === `pr-s${step}-note`)) props().onOpenNote!(step); const t = draw().find((h) => h.type === 'textarea' && h.props.id === `pr-s${step}-note`)!; (t.props.onChange as (e: unknown) => void)({ currentTarget: { value } }); },
      general: (value: string) => { const t = draw().find((h) => h.type === 'textarea' && h.props.id === 'pr-note')!; (t.props.onChange as (e: unknown) => void)({ currentTarget: { value } }); },
      click: (name: string) => { const b = draw().find((h) => h.type === 'button' && label(h) === name)!; if (!b) throw Error(`no ${name}`); (b.props.onClick as () => void)(); },
      sendDisabled: () => !!draw().find((h) => h.type === 'button' && label(h) === 'Send review')!.props.disabled,
      answered: () => { held = pressAnswered(held, 'review'); },
      revise: (rev: number) => { v = { ...v, rev } as PlanView; },
    };
  }
  it('all approved, one radio at a time: the exact review through the reply route', () => {
    const card = drive();
    for (let i = 0; i < 5; i++) { expect(card.sendDisabled()).toBe(true); card.choose(i, 'approve'); }
    expect(card.sendDisabled()).toBe(false);
    card.click('Send review');
    expect(managedApi.replyComponent).toHaveBeenLastCalledWith('s1', ID, { rev: 1, interactionId: 'press000001', reply: 'review', value: { steps: Array(5).fill({ decision: 'approve' }) } });
  });
  it('a mix of approve, hold and note only with notes, and a general note', () => {
    const card = drive();
    card.choose(0, 'approve'); card.choose(1, 'approve'); card.choose(2, 'hold'); card.note(2, '  Not Redis yet '); card.choose(3, 'approve'); card.choose(4, 'note');
    expect(card.sendDisabled()).toBe(true);
    card.note(4, 'Only if time allows'); card.general('Keep it small.');
    card.click('Send review');
    expect(managedApi.replyComponent).toHaveBeenLastCalledWith('s1', ID, { rev: 1, interactionId: 'press000001', reply: 'review', value: mixed });
  });
  it('Approve the rest sets only the undecided steps and sends nothing', () => {
    const card = drive();
    card.choose(2, 'hold');
    card.click('Approve the rest');
    expect(managedApi.replyComponent).not.toHaveBeenCalled();
    card.click('Send review');
    expect(vi.mocked(managedApi.replyComponent).mock.calls[0]![2]).toMatchObject({ value: { steps: [{ decision: 'approve' }, { decision: 'approve' }, { decision: 'hold' }, { decision: 'approve' }, { decision: 'approve' }] } });
  });
  it('a send whose answer was lost is the same press when sent again, whatever the revision; a refusal is read plainly', () => {
    const card = drive();
    card.click('Approve the rest'); card.click('Send review'); card.revise(2); card.click('Send review');
    expect(vi.mocked(managedApi.replyComponent).mock.calls.map((c) => (c[2] as { interactionId: string }).interactionId)).toEqual(['press000001', 'press000001']);
    card.answered(); card.click('Send review');
    expect((vi.mocked(managedApi.replyComponent).mock.calls.at(-1)![2] as { interactionId: string }).interactionId).toBe('press000002');
    const replaced = view(body(), { state: 'superseded', supersededBy: NEWER } as Partial<ComponentView>);
    expect(reviewOutcome({ status: 409, code: 'ANSWERED', message: 'This plan was replaced by a newer plan, review 5e6f7a8b. Review that one.', payload: { current: replaced } })).toEqual({ view: replaced, message: 'This plan was replaced by a newer plan, review 5e6f7a8b. Review that one.', keepPress: false });
    expect(reviewOutcome({ message: 'Failed to fetch' })).toMatchObject({ keepPress: true });
    expect(reviewOutcome({ status: 413, code: 'TOO_LARGE', message: 'A reply\'s value may be at most 4000 bytes.' })).toEqual({ message: 'A reply\'s value may be at most 4000 bytes.', keepPress: false });
  });
});

describe('the size before Send', () => {
  it('counts the review\'s JSON in UTF-8 bytes, as the reply route does, and holds Send past 4,000', () => {
    const r: PlanReview = { steps: [{ decision: 'note', note: '日本語' }] };
    expect(reviewBytes(r)).toBe(new TextEncoder().encode(JSON.stringify(r)).length);
    expect(reviewBytes(r)).toBe(Buffer.byteLength(JSON.stringify(r)));
    // twelve steps of 200 multibyte characters fit their character limits and still pass the byte cap
    let p = freshPick({ steps: Array.from({ length: 12 }, (_, i) => ({ label: `Step ${i + 1}` })) });
    for (let i = 0; i < 12; i++) p = pickStep(pickStep(p, i, { decision: 'note' }), i, { note: '漢'.repeat(200) });
    const out = readiness(p);
    expect(out.ready).toBe(false);
    expect(out.bytesLeft).toBeLessThan(0);
    expect(out.why).toBe(tooLongWords(-out.bytesLeft));
    expect(out.why).toMatch(/^Your notes are a little too long to send\. Shorten them by about \d+ characters\.$/);
    // the figure is enough: cutting that many three-byte characters brings the review under the cap
    expect(tooLongWords(7)).toBe('Your notes are a little too long to send. Shorten them by about 3 characters.');
    expect(tooLongWords(1)).toBe('Your notes are a little too long to send. Shorten them by about 1 character.');
    expect(readiness(approveRest(freshPick(body()))).bytesLeft).toBe(4000 - reviewBytes(reviewOf(approveRest(freshPick(body())))));
  });
  it('never invents a decision: a review is made only of the decisions the person made', () => {
    expect(() => reviewOf(freshPick(body()))).toThrow('Step 1, 2, 3, 4, 5 has no decision yet.');
    expect(() => reviewOf(decide(freshPick(body()), ['hold', 'hold', 'hold', 'hold']))).toThrow('Step 5 has no decision yet.');
    expect(reviewOf(decide(freshPick(body()), ['hold', 'note', 'hold', 'hold', 'hold'])).steps.map((s) => s.decision)).toEqual(['hold', 'note', 'hold', 'hold', 'hold']);
  });
});

describe('in the conversation', () => {
  it('waits for the person: counted open and found when it has no row; named by its kind', () => {
    const v = view();
    expect(stranded([v], new Set()).map((c) => c.id)).toEqual([ID]);
    expect(listSummary(1, [v])).toBe('1 plan review in this conversation · 1 open');
    expect(stranded([answered()], new Set())).toEqual([]);
  });
  it('the person\'s review row says what it answers, with the note on the plan as their words', () => {
    expect(replyNote('Claude', 'review')).toBe('Reviews Claude’s plan');
    expect(replyNote('Claude')).toBe('Answers Claude’s question');
    expect(replyBody({ componentId: ID, interactionId: 'x', reply: 'review', value: mixed, labels: ['Approved 1, 2, 4', 'Held 3', 'Note only 5'] })).toEqual({ labels: ['Approved 1, 2, 4', 'Held 3', 'Note only 5'], own: 'Keep it small.' });
  });
  it('its step card reads plainly by the exact name, and a plain question\'s still asks a question', () => {
    const step = stepOf({ seq: 1, id: 'e1', sessionId: 's', generation: 'g', kind: 'tool', text: 'x', observedAt: T0, itemId: 't1', detail: { phase: 'proposed', name: 'mcp__agentic_os__show_question', arguments: { question: 'q', options: [], plan: true } } });
    expect(stepLabel(step.name, step.via, step.plan)).toBe('Asked for a plan review');
    expect(stepLabel('mcp__agentic_os__show_question')).toBe('Asked a question');
    expect(stepLabel('mcp__my_server__show_question', undefined, true)).toBe('mcp__my_server__show_question');
  });
  it('redraws only the row whose record changed', () => {
    const a = view(), b = { ...view(), id: NEWER } as PlanView;
    expect([sameView(a, { ...a }), sameView(b, { ...b, rev: 2 } as PlanView)]).toEqual([true, false]);
  });
});

// The pinned markup was the question card as it was before plan review was built (2026-11-25). It was written again
// deliberately on 2026-12-01 for slice 2 (Beautiful UI's ApprovalCard anatomy): the card's `dq` class, each input inside
// its drawn ring (`cq-mark`, with a tick where several may be picked), the own answer as "Something else…" (one row, its
// label kept for a screen reader), and the foot with its sentence at the left and Reply as the primary at the right. The
// inputs, names, ids, aria wiring, limits and handlers are those of before; this test now pins this face.
describe('the question card is as pinned', () => {
  it('draws byte for byte as recorded in question-card.markup.json (written again for slice 2, 2026-12-01)', () => {
    const golden = path.join(__dirname, 'question-card.markup.json');
    const q = (b: QuestionBody, more: Partial<ComponentView> = {}) => ({ schema: 1, id: '0b5e7f1c-1111-4222-8333-000000000001', type: 'question', v: 1, rev: 1, sessionId: 's1', origin: { kind: 'agent', sessionId: 's1', actionId: 'a', callId: 'c', tool: 'show_question', provider: 'claude' }, state: 'open', createdAt: T0, updatedAt: T0, body: b, sources: {}, refs: [], interactions: [], text: 'Q', speech: '', drawable: true, ...more } as ComponentView);
    const draw = (v: ComponentView, blocked?: string) => renderToStaticMarkup(createElement(ComponentBody, { view: v, sessionId: 's1', agentName: 'Claude', onView: () => undefined, onPutBackText: () => undefined, ...(blocked ? { blocked } : {}) }));
    const now = {
      single: draw(q({ question: 'Which cache?', options: [{ label: 'Memory' }, { label: 'Redis', detail: 'Survives a restart' }], multiple: false, allowOther: false })),
      multiple: draw(q({ question: 'Which checks?', options: [{ label: 'A' }, { label: 'B' }], multiple: true, allowOther: true })),
      blocked: draw(q({ question: 'One?', options: [{ label: 'A' }, { label: 'B' }], multiple: false, allowOther: true }), 'Archived.'),
    };
    if (process.env.AOS_WRITE_QUESTION_MARKUP === '1') fs.writeFileSync(golden, `${JSON.stringify(now, null, 1)}\n`);
    expect(now).toEqual(JSON.parse(fs.readFileSync(golden, 'utf8')));
  });
});
