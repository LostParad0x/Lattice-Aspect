import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { call, ownerAct, waitFor } from './helpers.js';
import { QUESTION_ASK, componentsApp as app, questionRecord } from './components-fixture.js';
import { ManagedSessions } from '../agents/managed/service.js';
import { OrchestrationStore } from '../orchestration/store.js';
import { askQuestionShown, planReviewShown } from '../agents/managed/components.js';
import { COMPONENT_KEY, COMPONENT_LIMITS, type ComponentRecord, type ComponentView } from '../../shared/components.js';
import { PLAN_REVIEW, planRequest } from '../../shared/components-plan.js';
import type { ManagedAction } from '../../shared/unified.js';

// Plan review, the server (Phase 2, component 3, 2026-11-25; docs/COMPONENTS.md "Plan review"): show_question with plan true
// makes a plan-review record; the person's review goes as their own message through the reply route and send(), exactly as a
// question's answer does. Stand-in runtimes only; every folder the test's own.
const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const c of cleanup.splice(0).reverse()) { try { await c(); } catch { /* the next one still runs */ } } });
type App = ReturnType<typeof app>;
const PLAN = { question: 'Ship the storage change', options: [{ label: 'Add the migration', detail: 'One new column' }, { label: 'Backfill old rows' }, { label: 'Drop the old column' }], plan: true };
const ALL = { steps: [{ decision: 'approve' }, { decision: 'approve' }, { decision: 'approve' }] };
const MIXED = { steps: [{ decision: 'approve' }, { decision: 'hold', note: 'After the backup.' }, { decision: 'note', note: 'Ask Dana first.' }], note: 'Looks right.' };
const review = (c: ComponentView, v: unknown, interactionId = `press-${randomUUID().slice(0, 8)}`, rev = c.rev) => ({ rev, interactionId, reply: 'review', value: v });
const ofComponent = (id: string) => (a: ManagedAction) => a.key.startsWith(`component:${id}:`);
const sent = (f: App, id: string) => f.ctx.orchestration.store.state.managed.actions.filter(ofComponent(id));
/** An agent showed a plan in a turn that has ended: the conversation is idle. */
async function planned(f: App, ask: unknown = PLAN, s = f.agent()) {
  const turn = await f.start(s.id), shown = await f.ask(turn, ask);
  expect(shown.success, shown.text).toBe(true);
  await f.finish(s.id, turn);
  const c = f.managed.components(s.id).components.find((x) => x.type === 'plan-review' && x.state === 'open')!;
  return { s, c, shown };
}
const strip = (r: ComponentRecord | ComponentView) => { const { id: _i, createdAt: _c, updatedAt: _u, origin: _o, ...rest } = r as ComponentRecord; return rest; };

describe('show_question with plan true', () => {
  it('makes a plan review in the calling turn; its line says so and reads as no permission', async () => {
    const f = app(cleanup), { s, c, shown } = await planned(f);
    expect(shown.text).toBe(planReviewShown(c.id));
    expect(shown.text).toBe(`Shown to the person as plan review ${c.id.replace(/-/g, '').slice(0, 8)}. Their review will arrive later as a message from them; do not wait for it, and do not start held work.`);
    expect(Buffer.byteLength(shown.text)).toBe(147);
    expect(c).toMatchObject({ type: 'plan-review', v: 1, state: 'open', origin: { kind: 'agent', tool: 'show_question' }, sources: PLAN_REVIEW.sources, body: { question: 'Ship the storage change', steps: [{ label: 'Add the migration', detail: 'One new column' }, { label: 'Backfill old rows' }, { label: 'Drop the old column' }] } });
    expect((c.body as { earlier?: unknown }).earlier).toBeUndefined();
    await f.flushed();
    expect(f.pointers(s.id).map((e) => e.detail?.[COMPONENT_KEY])).toEqual([{ id: c.id, rev: 1, type: 'plan-review', state: 'open' }]);
  }, 60_000);

  it('without plan, or with plan false, the question\'s record and the tool\'s answer are exactly as before', async () => {
    const f = app(cleanup), s = f.agent(), turn = await f.start(s.id);
    const a = await f.ask(turn, QUESTION_ASK), b = await f.ask(turn, { ...QUESTION_ASK, plan: false });
    expect([a.success, b.success]).toEqual([true, true]);
    const [ra, rb] = f.managed.components(s.id).components.reverse().map((c) => f.managed.componentStore.get(s.id, c.id)!.record as ComponentRecord);
    expect(a.text).toBe(askQuestionShown(ra!.id));
    expect(b.text).toBe(askQuestionShown(rb!.id));
    expect(JSON.stringify(strip(rb!))).toBe(JSON.stringify(strip(ra!)));
    expect(ra!.type).toBe('question');
    await f.finish(s.id, turn);
  }, 60_000);

  it('refuses what is not a plan: multiple or allow_other with plan, or a field of the service\'s, with nothing stored', async () => {
    const f = app(cleanup), s = f.agent(), turn = await f.start(s.id);
    const multiple = await f.ask(turn, { ...PLAN, multiple: true });
    expect(multiple).toMatchObject({ success: false, text: expect.stringContaining('A plan\'s steps take neither multiple nor allow_other.') });
    for (const extra of [{ sources: { steps: 'lattice' } }, { state: 'answered' }, { origin: { kind: 'service', source: 'lattice' } }, { earlier: { review: randomUUID(), steps: [0] } }]) {
      expect((await f.ask(turn, { ...PLAN, ...extra })).success, JSON.stringify(extra)).toBe(false);
    }
    expect(f.managed.components(s.id).total).toBe(0);
    // a runtime's own event carrying a pointer or a review is stripped of it
    const forged = { id: randomUUID(), rev: 1, type: 'plan-review', state: 'open' };
    turn.sink.event({ kind: 'state', text: '', sourceId: 'forged-plan-1', detail: { [COMPONENT_KEY]: forged, reply: { componentId: forged.id, interactionId: 'press-0001', reply: 'review', value: ALL, labels: [] }, note: 'kept' } });
    await waitFor(() => f.events(s.id).find((e) => e.sourceId === 'forged-plan-1') || undefined);
    expect(f.events(s.id).find((e) => e.sourceId === 'forged-plan-1')!.detail).toEqual({ note: 'kept' });
    await f.finish(s.id, turn);
  }, 60_000);
});

describe('caps', () => {
  it('3 a turn and 50 open with questions; a Studio result counts in neither; 500 of each type apart', async () => {
    const f = app(cleanup), s = f.agent(), turn = await f.start(s.id);
    expect((await f.ask(turn, QUESTION_ASK)).success).toBe(true);
    expect((await f.ask(turn, QUESTION_ASK)).success).toBe(true);
    // a Studio result from this turn (media_create's card) does not use up the turn's three
    f.managed.placeComponent({ sessionId: s.id, type: 'studio-result', body: { runId: '3fa2c1d0', recipe: 'r', recipeName: 'R', kind: 'image', requestedAt: new Date().toISOString(), prompt: '', settings: [], madeBy: { by: 'agent' } }, turn: { actionId: turn.spec.actionId, callId: 'c', tool: 'media_create' } });
    expect((await f.ask(turn, PLAN)).success).toBe(true);
    expect(await f.ask(turn, PLAN)).toMatchObject({ success: false, text: expect.stringContaining('one turn may show at most 3') });
    await f.finish(s.id, turn);
    // 50 open: 49 open questions and the open plan review
    const t = f.agent();
    for (let i = 0; i < 49; i++) f.managed.componentStore.save(questionRecord(t.id));
    const { c } = await planned(f, PLAN, t);
    expect(c).toBeDefined();
    const t2 = await f.start(t.id);
    expect(await f.ask(t2, QUESTION_ASK)).toMatchObject({ success: false, text: expect.stringContaining('already has 50 unanswered') });
    await f.finish(t.id, t2);
    // 500 questions do not stop a plan review
    const u = f.agent();
    for (let i = 0; i < COMPONENT_LIMITS.perConversation; i++) f.managed.componentStore.save(questionRecord(u.id, { state: 'answered' }));
    expect((await planned(f, PLAN, u)).c.type).toBe('plan-review');
  }, 120_000);
});

describe('a newer plan', () => {
  it('supersedes the open plan review (a review of it refused, nothing sent); an answered one is never touched; nothing is preselected', async () => {
    const f = app(cleanup), first = await planned(f), s = first.s;
    // answered: never touched by a later plan
    await f.managed.replyComponent(s.id, first.c.id, review(first.c, ALL, 'press-first'));
    const answered = f.managed.componentStore.get(s.id, first.c.id)!.record;
    await waitFor(() => (f.turns.calls.at(-1)?.spec.text.includes('Review of your plan') ? true : undefined));
    await f.finish(s.id, f.turns.calls.at(-1)!);
    const second = await planned(f, PLAN, s);
    expect(f.managed.componentStore.get(s.id, first.c.id)!.record).toEqual(answered);
    // the identical steps approved before are noted, never preselected
    expect(second.c.body).toMatchObject({ earlier: { review: first.c.id, steps: [0, 1, 2] } });
    expect(second.c.drawable && second.c.interactions).toEqual([]);
    const third = await planned(f, { ...PLAN, question: 'Ship it, revised' }, s);
    const replaced = f.managed.component(s.id, second.c.id);
    expect(replaced).toMatchObject({ state: 'superseded', supersededBy: third.c.id, rev: 2 });
    expect(replaced.text.split('\n').at(-1)).toBe('Replaced by a newer plan.');
    const before = sent(f, second.c.id).length;
    await expect(f.managed.replyComponent(s.id, second.c.id, review(replaced, ALL, 'press-late', replaced.rev))).rejects.toMatchObject({ code: 'ANSWERED', message: `This plan was replaced by a newer plan, review ${third.c.id.replace(/-/g, '').slice(0, 8)}. Review that one.` });
    expect(sent(f, second.c.id)).toHaveLength(before);
  }, 60_000);

  it('(review L8) a crash between saving the new plan and marking the old one replaced: said in the log, and healed when the conversation is read', async () => {
    const f = app(cleanup), first = await planned(f), s = first.s;
    const write = f.managed.componentStore as unknown as { write: (file: string, text: string) => void }, real = write.write;
    // the write that marks the first one replaced fails (as a crash right after the new one is saved would leave it)
    write.write = (file, text) => { if (file.includes(first.c.id)) throw new Error('disk full'); real(file, text); };
    const warned: string[] = [], warn = console.warn;
    console.warn = (m: string) => { warned.push(String(m)); };
    let second: Awaited<ReturnType<typeof planned>>;
    try { second = await planned(f, { ...PLAN, question: 'Ship it, revised' }, s); } finally { console.warn = warn; write.write = real; }
    expect(warned.some((m) => m.includes(`plan review ${first.c.id} could not be marked replaced`))).toBe(true);
    expect(f.managed.componentStore.get(s.id, first.c.id)!.record.state).toBe('open');
    // read again: the newest stays open, the other is marked replaced by it
    const snap = f.managed.snapshot(s.id);
    expect(snap.components!.filter((c) => c.type === 'plan-review' && c.state === 'open').map((c) => c.id)).toEqual([second!.c.id]);
    expect(f.managed.component(s.id, first.c.id)).toMatchObject({ state: 'superseded', supersededBy: second!.c.id });
    await expect(f.managed.replyComponent(s.id, first.c.id, review(first.c, ALL, 'press-old', 2))).rejects.toMatchObject({ code: 'ANSWERED' });
  }, 60_000);

  it('a review recorded first, then a new plan made: the answered review is untouched and its message still sent', async () => {
    const f = app(cleanup), first = await planned(f), s = first.s, before = f.turns.calls.length;
    // the agent is busy in a turn of its own when the person sends the review: the message waits its turn
    const turn = await f.start(s.id, 'Keep going.');
    const view = await f.managed.replyComponent(s.id, first.c.id, review(first.c, ALL, 'press-race'));
    expect(view).toMatchObject({ state: 'answered', delivery: { state: 'queued' } });
    const recorded = f.managed.componentStore.get(s.id, first.c.id)!.record;
    expect((await f.ask(turn, { ...PLAN, question: 'Ship it, revised' })).success).toBe(true);
    expect(f.managed.componentStore.get(s.id, first.c.id)!.record).toEqual(recorded);
    // the turn ends; the queued review starts the next one at once
    turn.finish({ state: 'finished' });
    await waitFor(() => (f.turns.calls.length === before + 2 ? true : undefined));
    expect(f.turns.calls.at(-1)!.spec.text).toContain(`Review of your plan ${first.c.id.replace(/-/g, '').slice(0, 8)}: approved 1, 2, 3.`);
    await f.finish(s.id, f.turns.calls.at(-1)!);
    expect(f.managed.component(s.id, first.c.id).delivery?.state).toBe('acknowledged');
  }, 60_000);

  it('(review L9) a plan with two steps of one label is refused with a plain tool error', async () => {
    const f = app(cleanup), s = f.agent(), turn = await f.start(s.id);
    expect(await f.ask(turn, { ...PLAN, options: [{ label: 'Deploy' }, { label: 'Test' }, { label: 'Deploy' }] })).toMatchObject({ success: false, text: expect.stringContaining('Each step needs its own label: two steps are both called "Deploy".') });
    expect(f.managed.components(s.id).total).toBe(0);
    await f.finish(s.id, turn);
  }, 60_000);

  it('two plans in one turn: the later supersedes the earlier, exactly one open', async () => {
    const f = app(cleanup), s = f.agent(), turn = await f.start(s.id);
    const both = await Promise.all([f.ask(turn, PLAN), f.ask(turn, { ...PLAN, question: 'Another way' })]);
    expect(both.map((r) => r.success)).toEqual([true, true]);
    const plans = f.managed.components(s.id).components.filter((c) => c.type === 'plan-review');
    expect(plans.map((c) => c.state).sort()).toEqual(['open', 'superseded']);
    const open = plans.find((c) => c.state === 'open')!, old = plans.find((c) => c.state === 'superseded')!;
    expect(old.supersededBy).toBe(open.id);
    await f.finish(s.id, turn);
  }, 60_000);
});

describe('the review reaches the agent', () => {
  it('as the person\'s own message under its key, the exact text, the labels; a partial review carried step by step', async () => {
    const f = app(cleanup), { s, c } = await planned(f), before = f.turns.calls.length;
    const view = await f.managed.replyComponent(s.id, c.id, review(c, MIXED, 'press-mixed'));
    const short = c.id.replace(/-/g, '').slice(0, 8);
    const text = [`Review of your plan ${short}: approved 1; held 2; neither approved nor held 3.`, 'Your plan: "Ship the storage change"', '1. Approved: "Add the migration"', '2. Held: "Backfill old rows" (note: After the backup.)', '3. Neither approved nor held: "Drop the old column" (note: Ask Dana first.)', 'General note: Looks right.', 'This approves the plan only, not any action: ask for each approval as usual, and do not start held steps.', `[plan-review ${short}: approved 1; held 2; neither 3; notes on 2,3]`].join('\n');
    expect(view).toMatchObject({ state: 'answered', interactions: [{ kind: 'reply', reply: 'review', status: 'sent', text }] });
    const [action] = sent(f, c.id);
    expect(action).toMatchObject({ key: `component:${c.id}:press-mixed`, text, messageOrigin: 'user', reply: { componentId: c.id, interactionId: 'press-mixed', reply: 'review', labels: ['Approved step 1', 'Held step 2', 'Neither approved nor held: step 3'] } });
    await waitFor(() => (f.turns.calls.length === before + 1 ? true : undefined));
    expect(f.turns.calls[before]!.spec.text).toContain(text);
    await f.finish(s.id, f.turns.calls[before]!);
    // an undecided step, or a note only step with no note: refused, nothing recorded
    const next = await planned(f, PLAN, s);
    await expect(f.managed.replyComponent(s.id, next.c.id, review(next.c, { steps: [{ decision: 'approve' }, { decision: 'approve' }] }))).rejects.toMatchObject({ code: 'BAD_REQUEST', message: 'Decide every step: approve, hold, or a note.' });
    await expect(f.managed.replyComponent(s.id, next.c.id, review(next.c, { steps: [{ decision: 'approve' }, { decision: 'approve' }, { decision: 'note' }] }))).rejects.toMatchObject({ code: 'BAD_REQUEST', message: 'A step neither approved nor held needs its note.' });
    expect(f.managed.component(s.id, next.c.id)).toMatchObject({ rev: 1, interactions: [] });
  }, 60_000);

  it('the same press twice is one message; two windows: one review, the other told it was already reviewed; a stale page is STALE', async () => {
    const f = app(cleanup), { s, c } = await planned(f);
    const results = await Promise.allSettled([f.managed.replyComponent(s.id, c.id, review(c, ALL, 'window-a')), f.managed.replyComponent(s.id, c.id, review(c, MIXED, 'window-b'))]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect((results.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason).toMatchObject({ code: 'ANSWERED', message: 'This plan was already reviewed.' });
    expect(sent(f, c.id)).toHaveLength(1);
    const winner = (results.find((r) => r.status === 'fulfilled') as PromiseFulfilledResult<ComponentView>).value, press = winner.drawable ? winner.interactions[0]!.id : '';
    await f.managed.replyComponent(s.id, c.id, review(c, press === 'window-a' ? ALL : MIXED, press));
    expect(sent(f, c.id)).toHaveLength(1);
    await waitFor(() => (f.turns.calls.at(-1)?.spec.text.includes('Review of your plan') ? true : undefined));
    await f.finish(s.id, f.turns.calls.at(-1)!);
    const other = await planned(f, PLAN, f.agent());
    await expect(f.managed.replyComponent(other.s.id, other.c.id, review(other.c, ALL, 'press-stale', 9))).rejects.toMatchObject({ code: 'STALE' });
  }, 60_000);

  it('crash after the review is recorded: on restart it reads saved and not sent, nothing goes by itself, the same press sends it once', async () => {
    const f = app(cleanup), { s, c } = await planned(f), before = f.turns.calls.length;
    f.deps.componentSeam = (point: string) => { if (point === 'reserved') throw new Error('process died here'); };
    await expect(f.managed.replyComponent(s.id, c.id, review(c, MIXED, 'press-crash'))).rejects.toThrow('process died here');
    f.managed.detachForQuit(false);
    const again = new ManagedSessions({ ...(f.deps as unknown as ConstructorParameters<typeof ManagedSessions>[0]), componentSeam: undefined, operations: new OrchestrationStore(f.config.dataDir) });
    cleanup.push(() => again.shutdown());
    expect(again.component(s.id, c.id)).toMatchObject({ state: 'answered', delivery: { state: 'recorded' } });
    await new Promise((r) => setTimeout(r, 300));
    expect(f.turns.calls.length).toBe(before);
    await again.replyComponent(s.id, c.id, review(c, MIXED, 'press-crash'));
    await again.replyComponent(s.id, c.id, review(c, MIXED, 'press-crash'));
    expect(again.snapshot(s.id).actions.filter(ofComponent(c.id))).toHaveLength(1);
    await waitFor(() => (f.turns.calls.length === before + 1 ? true : undefined));
    f.turns.calls[before]!.finish({ state: 'finished' });
  }, 60_000);

  it('through the route: the review\'s UTF-8 bytes are what the 4,000-byte cap counts', async () => {
    const twelve = { ...PLAN, options: Array.from({ length: 12 }, (_, i) => ({ label: `Step ${i + 1}` })) };
    const f = app(cleanup), { s, c } = await planned(f, twelve), act = ownerAct(f.ctx), url = `/api/managed/sessions/${s.id}/components/${c.id}/reply`;
    const wide = { steps: Array.from({ length: 12 }, () => ({ decision: 'note', note: '日'.repeat(200) })), note: '日'.repeat(600) };
    expect(planRequest.safeParse(PLAN).success).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(wide))).toBeGreaterThan(4_000);
    expect(await call(f.app, 'POST', url, review(c, wide), act)).toMatchObject({ status: 413, json: { code: 'TOO_LARGE' } });
    expect(f.managed.component(s.id, c.id)).toMatchObject({ rev: 1, interactions: [] });
    expect(await call(f.app, 'POST', url, review(c, { steps: Array(12).fill({ decision: 'approve' }) }, 'press-route'), act)).toMatchObject({ status: 200, json: { state: 'answered' } });
  }, 60_000);
});
