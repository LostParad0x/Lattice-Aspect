import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { call, NO_PAGE_KEY, ownerAct, waitFor } from './helpers.js';
import { QUESTION_ASK, componentsApp as app, fingerprint, questionRecord } from './components-fixture.js';
import { ManagedSessions } from '../agents/managed/service.js';
import { OrchestrationStore } from '../orchestration/store.js';
import { coded } from '../lib/http.js';
import { PAGE_ONLY } from '../app.js';
import type { ComponentView } from '../../shared/components.js';
import type { ManagedAction } from '../../shared/unified.js';

// The reply path (2026-11-25, docs/COMPONENTS.md): a person answers a question through the guarded route, the answer is
// recorded once and goes as the person's own message through send(), exactly once; restart and crash boundaries are held
// by a test seam the service exposes only to tests. Stand-in runtime only; every folder the test's own.
const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const c of cleanup.splice(0).reverse()) { try { await c(); } catch { /* the next one still runs */ } } });
type App = ReturnType<typeof app>;
const componentsApp = () => app(cleanup);
/** A reply's message key: one per press (review M1). */
const KEY = (id: string, press: string) => `component:${id}:${press}`;
const ofComponent = (id: string) => (a: ManagedAction) => a.key.startsWith(`component:${id}:`);

/** An agent asked a question in a turn that has ended (the agent does not wait): the conversation is idle. */
async function asked(f: App, ask: unknown = QUESTION_ASK) {
  const s = f.agent(), turn = await f.start(s.id), shown = await f.ask(turn, ask);
  expect(shown.success, shown.text).toBe(true);
  await f.finish(s.id, turn);
  return { s, c: f.managed.snapshot(s.id).components![0]! };
}
const actions = (f: App, id: string, managed: Pick<ManagedSessions, 'snapshot'> = f.managed, sessionId?: string): ManagedAction[] => (sessionId ? managed.snapshot(sessionId).actions : f.ctx.orchestration.store.state.managed.actions).filter(ofComponent(id));
const answer = (c: ComponentView, value: unknown, interactionId = `press-${randomUUID().slice(0, 8)}`, rev = c.rev) => ({ rev, interactionId, reply: 'answer', value });
/** A crash: this service writes nothing more; a second one starts over the same data folder, with no test seam. */
function restart(f: App): ManagedSessions {
  f.managed.detachForQuit(false);
  const again = new ManagedSessions({ ...(f.deps as unknown as ConstructorParameters<typeof ManagedSessions>[0]), componentSeam: undefined, operations: new OrchestrationStore(f.config.dataDir) });
  cleanup.push(() => again.shutdown());
  return again;
}
const fileOf = (f: App, sessionId: string, id: string) => path.join(f.config.dataDir, 'managed-components', sessionId, `${id}.json`);

describe('the answer reaches the conversation', () => {
  it('(11) as one send under its key, the person\'s own message, with the reply on the action and on its user event', async () => {
    const f = componentsApp(), { s, c } = await asked(f), before = f.turns.calls.length;
    const view = await f.managed.replyComponent(s.id, c.id, answer(c, { choices: [1] }, 'press-0001'));
    expect(view).toMatchObject({ drawable: true, state: 'answered', rev: 3, interactions: [{ id: 'press-0001', kind: 'reply', reply: 'answer', by: 'person', value: { choices: [1] }, status: 'sent', actionKey: KEY(c.id, 'press-0001') }] });
    const text = `Answer to your question "Which database should the service use?": SQLite\n[question ${c.id.replace(/-/g, '').slice(0, 8)} answered: options 2]`;
    expect(view.drawable && view.interactions[0]!.text).toBe(text);
    const [action] = actions(f, c.id);
    expect(actions(f, c.id)).toHaveLength(1);
    expect(action).toMatchObject({ kind: 'send', sessionId: s.id, text, messageOrigin: 'user', reply: { componentId: c.id, interactionId: 'press-0001', reply: 'answer', value: { choices: [1] }, labels: ['SQLite'] } });
    expect(view.drawable && view.interactions[0]!.actionId).toBe(action!.id);
    // the turn it starts is handed exactly that message, and the journal has the person's message with its reply
    await waitFor(() => (f.turns.calls.length === before + 1 ? true : undefined));
    expect(f.turns.calls[before]!.spec.text).toContain(text);
    await waitFor(() => f.events(s.id).find((e) => e.kind === 'user' && e.actionId === action!.id) || undefined);
    const user = f.events(s.id).find((e) => e.kind === 'user' && e.actionId === action!.id)!;
    expect(user.text).toBe(text);
    expect(user.detail).toEqual({ provenance: 'user', reply: { componentId: c.id, interactionId: 'press-0001', reply: 'answer', value: { choices: [1] }, labels: ['SQLite'] } });
    await waitFor(() => (f.managed.component(s.id, c.id).delivery?.state === 'acknowledged' ? true : undefined));
    // its record went through three revisions, each placed by a pointer
    await f.flushed();
    expect(f.pointers(s.id).map((e) => e.sourceId)).toEqual([1, 2, 3].map((rev) => `aos-component:${c.id}:${rev}`));
    await f.finish(s.id, f.turns.calls[before]!);
  }, 60_000);

  it('(12) the same interaction posted twice, one after the other or at once, is one message', async () => {
    const f = componentsApp(), { s, c } = await asked(f), before = f.turns.calls.length;
    const first = await f.managed.replyComponent(s.id, c.id, answer(c, { choices: [0] }, 'press-twice'));
    const again = await f.managed.replyComponent(s.id, c.id, answer(c, { choices: [0] }, 'press-twice'));
    expect(again.rev).toBe(first.rev);
    expect(actions(f, c.id)).toHaveLength(1);
    // its turn ends before the next conversation's starts (the stand-in's turns share the app's runtime slots)
    await waitFor(() => (f.turns.calls.length === before + 1 ? true : undefined));
    await f.finish(s.id, f.turns.calls[before]!);
    expect(f.turns.calls.length).toBe(before + 1);
    const other = await asked(f);
    const both = await Promise.all([1, 2].map(() => f.managed.replyComponent(other.s.id, other.c.id, answer(other.c, { choices: [2] }, 'press-at-once'))));
    expect(both.map((v) => v.state)).toEqual(['answered', 'answered']);
    expect(actions(f, other.c.id)).toHaveLength(1);
  }, 60_000);

  it('(13) two windows answering at once with different presses: exactly one answer; the other is told ANSWERED', async () => {
    const f = componentsApp(), { s, c } = await asked(f);
    const results = await Promise.allSettled([f.managed.replyComponent(s.id, c.id, answer(c, { choices: [0] }, 'window-a')), f.managed.replyComponent(s.id, c.id, answer(c, { choices: [2] }, 'window-b'))]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const lost = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(lost.reason).toMatchObject({ code: 'ANSWERED', message: 'This question was already answered.', current: { state: 'answered' } });
    const view = f.managed.component(s.id, c.id);
    expect(view.drawable && view.interactions.map((i) => i.id)).toEqual(['window-a']);
    expect(actions(f, c.id)).toHaveLength(1);
  }, 60_000);

  it('(14) the same press with another value is a CONFLICT; (15) a revision the page did not see is STALE', async () => {
    const f = componentsApp(), { s, c } = await asked(f), open = await asked(f);
    await expect(f.managed.replyComponent(open.s.id, open.c.id, answer(open.c, { choices: [0] }, 'press-x1', 7))).rejects.toMatchObject({ code: 'STALE', current: { rev: 1, state: 'open' } });
    expect(f.managed.component(open.s.id, open.c.id)).toMatchObject({ rev: 1, state: 'open', interactions: [] });
    await f.managed.replyComponent(s.id, c.id, answer(c, { choices: [0] }, 'press-y1'));
    await expect(f.managed.replyComponent(s.id, c.id, answer(c, { choices: [1] }, 'press-y1'))).rejects.toMatchObject({ code: 'CONFLICT', message: 'This answer was already given with a different value.' });
    await expect(f.managed.replyComponent(s.id, c.id, { ...answer(c, { choices: [0] }, 'press-y1'), reply: 'other' })).rejects.toMatchObject({ code: 'CONFLICT' });
    // an interaction id not of its form is refused before anything is read or recorded (the route checks it too)
    await expect(f.managed.replyComponent(open.s.id, open.c.id, answer(open.c, { choices: [0] }, 'short'))).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    // a value the rules refuse, and a reply the type does not take, on an open one: BAD_REQUEST, nothing recorded
    await expect(f.managed.replyComponent(open.s.id, open.c.id, answer(open.c, { choices: [0, 1] }))).rejects.toMatchObject({ code: 'BAD_REQUEST', message: 'Pick one option.' });
    await expect(f.managed.replyComponent(open.s.id, open.c.id, answer(open.c, { choices: [9], extra: 1 }))).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(f.managed.replyComponent(open.s.id, open.c.id, { ...answer(open.c, { choices: [0] }), reply: 'constructor' })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(f.managed.component(open.s.id, open.c.id).rev).toBe(1);
    expect(actions(f, c.id)).toHaveLength(1);
  }, 60_000);

  it('a send refused after the answer was saved leaves it saved and not sent, with the reason; Send again sends it once', async () => {
    const f = componentsApp(), { s, c } = await asked(f);
    const send = f.managed.send.bind(f.managed);
    (f.managed as { send: typeof send }).send = async () => { throw coded('Retained history has insufficient reserved space for another turn.', 'UNAVAILABLE'); };
    const saved = await f.managed.replyComponent(s.id, c.id, answer(c, { choices: [1] }, 'press-again'));
    expect(saved).toMatchObject({ state: 'answered', rev: 3, delivery: { state: 'unsent', note: 'Retained history has insufficient reserved space for another turn.' }, interactions: [{ status: 'unsent', reason: 'Retained history has insufficient reserved space for another turn.' }] });
    expect(actions(f, c.id)).toEqual([]);
    (f.managed as { send: typeof send }).send = send;
    const sent = await f.managed.replyComponent(s.id, c.id, answer(c, { choices: [1] }, 'press-again'));
    expect(sent.drawable && sent.interactions[0]).toMatchObject({ status: 'sent', actionId: actions(f, c.id)[0]!.id });
    expect(sent.drawable && 'reason' in sent.interactions[0]!).toBe(false);
    expect(actions(f, c.id)).toHaveLength(1);
    // (7) answered, it stays in the list
    expect(f.managed.components(s.id).components.map((v) => [v.id, v.state])).toEqual([[c.id, 'answered']]);
  }, 60_000);
});

describe('(16) paused, archived, runtime unavailable', () => {
  it('paused: the answer is recorded and its message kept, then sent on release', async () => {
    const f = componentsApp(), { s, c } = await asked(f), before = f.turns.calls.length;
    let held: string | undefined = 'Everything is paused for the test.';
    f.deps.pause = { holding: () => held };
    const view = await f.managed.replyComponent(s.id, c.id, answer(c, { choices: [2] }));
    await waitFor(() => (f.managed.component(s.id, c.id).delivery?.note ? true : undefined));
    expect(f.managed.component(s.id, c.id)).toMatchObject({ state: 'answered', delivery: { state: 'queued', note: expect.stringMatching(/^Everything is paused for the test\. This message is kept and is sent when the pause is released\.$/) } });
    expect(view.drawable && view.interactions[0]!.status).toBe('sent');
    expect(f.turns.calls.length).toBe(before);
    held = undefined;
    expect(f.managed.resumeHeld()).toBe(1);
    await waitFor(() => (f.managed.component(s.id, c.id).delivery?.state === 'acknowledged' ? true : undefined));
    expect(f.turns.calls.length).toBe(before + 1);
    await f.finish(s.id, f.turns.calls[before]!);
  }, 60_000);

  it('archived, or its runtime unavailable: refused with send()\'s own error; the component stays open and nothing is recorded', async () => {
    const f = componentsApp(), { s, c } = await asked(f), file = fileOf(f, s.id, c.id), was = fingerprint(file);
    f.deps.runtimeOff = () => 'This runtime is switched off for the test.';
    await expect(f.managed.replyComponent(s.id, c.id, answer(c, { choices: [0] }))).rejects.toMatchObject({ code: 'UNAVAILABLE', message: 'This runtime is switched off for the test.' });
    delete f.deps.runtimeOff;
    f.managed.archive(s.id);
    await expect(f.managed.replyComponent(s.id, c.id, answer(c, { choices: [0] }))).rejects.toMatchObject({ code: 'CONFLICT', message: 'This record is archived. No new turn was sent.' });
    expect(f.managed.component(s.id, c.id)).toMatchObject({ state: 'open', rev: 1, interactions: [] });
    expect(fingerprint(file)).toBe(was);
    expect(actions(f, c.id)).toEqual([]);
  }, 60_000);
});

describe('(17) crash boundaries, through the test seam', () => {
  const dies = (f: App, at: 'validated' | 'reserved' | 'admitted') => { f.deps.componentSeam = (point: string) => { if (point === at) throw new Error(`process died here: ${at}`); }; };

  it('after validation: still open, nothing saved', async () => {
    const f = componentsApp(), { s, c } = await asked(f), was = fingerprint(fileOf(f, s.id, c.id));
    dies(f, 'validated');
    await expect(f.managed.replyComponent(s.id, c.id, answer(c, { choices: [0] }))).rejects.toThrow('process died here: validated');
    expect(f.managed.component(s.id, c.id)).toMatchObject({ state: 'open', rev: 1, interactions: [] });
    expect(fingerprint(fileOf(f, s.id, c.id))).toBe(was);
    expect(actions(f, c.id)).toEqual([]);
  }, 60_000);

  it('after the reservation: on restart it reads saved and not sent, nothing goes by itself, and one explicit retry sends exactly once', async () => {
    const f = componentsApp(), { s, c } = await asked(f), before = f.turns.calls.length;
    dies(f, 'reserved');
    await expect(f.managed.replyComponent(s.id, c.id, answer(c, { choices: [1] }, 'press-crash'))).rejects.toThrow('process died here: reserved');
    const again = restart(f);
    const after = again.component(s.id, c.id);
    expect(after).toMatchObject({ state: 'answered', rev: 2, delivery: { state: 'recorded' }, interactions: [{ id: 'press-crash', status: 'recorded' }] });
    expect(again.snapshot(s.id).actions.filter(ofComponent(c.id))).toEqual([]);
    await new Promise((r) => setTimeout(r, 300));
    expect(f.turns.calls.length).toBe(before);
    // a different press is ANSWERED; the same one sends, once
    await expect(again.replyComponent(s.id, c.id, answer(after, { choices: [0] }, 'press-other'))).rejects.toMatchObject({ code: 'ANSWERED' });
    const sent = await again.replyComponent(s.id, c.id, answer(after, { choices: [1] }, 'press-crash'));
    const repeat = await again.replyComponent(s.id, c.id, answer(after, { choices: [1] }, 'press-crash'));
    expect(again.snapshot(s.id).actions.filter(ofComponent(c.id))).toHaveLength(1);
    expect(sent.drawable && sent.interactions[0]!.status).toBe('sent');
    expect(repeat.rev).toBe(sent.rev);
    await waitFor(() => (f.turns.calls.length === before + 1 ? true : undefined));
    expect(f.turns.calls.length).toBe(before + 1);
    f.turns.calls[before]!.finish({ state: 'finished' });
  }, 60_000);

  it('after the send was admitted, before it was linked: on restart the view reads that action\'s delivery, and a retry makes no second one', async () => {
    const f = componentsApp(), { s, c } = await asked(f), before = f.turns.calls.length;
    dies(f, 'admitted');
    await expect(f.managed.replyComponent(s.id, c.id, answer(c, { choices: [2] }, 'press-admitted'))).rejects.toThrow('process died here: admitted');
    await waitFor(() => (actions(f, c.id)[0]?.delivery === 'acknowledged' ? true : undefined));
    const again = restart(f);
    expect(again.component(s.id, c.id)).toMatchObject({ state: 'answered', rev: 2, delivery: { state: 'acknowledged' }, interactions: [{ id: 'press-admitted', status: 'recorded' }] });
    const retried = await again.replyComponent(s.id, c.id, answer(c, { choices: [2] }, 'press-admitted'));
    expect(retried).toMatchObject({ rev: 2, delivery: { state: 'acknowledged' } });
    expect(again.snapshot(s.id).actions.filter(ofComponent(c.id))).toHaveLength(1);
    expect(f.turns.calls.length).toBe(before + 1);
  }, 60_000);

  it('a linked action whose delivery is unknown reads as unknown, and a retry sends nothing', async () => {
    const f = componentsApp(), { s, c } = await asked(f), before = f.turns.calls.length;
    await f.managed.replyComponent(s.id, c.id, answer(c, { choices: [0] }, 'press-unknown'));
    await waitFor(() => (f.turns.calls.length === before + 1 ? true : undefined));
    await f.finish(s.id, f.turns.calls[before]!);
    // as a lost acknowledgement leaves it (a restart while it was transmitting)
    f.ctx.orchestration.store.mutate((st) => { st.managed.actions.find(ofComponent(c.id))!.delivery = 'unknown'; });
    expect(f.managed.component(s.id, c.id).delivery).toMatchObject({ state: 'unknown' });
    const retried = await f.managed.replyComponent(s.id, c.id, answer(c, { choices: [0] }, 'press-unknown'));
    expect(retried.delivery).toMatchObject({ state: 'unknown' });
    await new Promise((r) => setTimeout(r, 300));
    expect(actions(f, c.id)).toHaveLength(1);
    expect(f.turns.calls.length).toBe(before + 1);
  }, 60_000);
});

describe('(review M1) each answer is its own message, whatever revision the record\'s file was left at', () => {
  /** An answered question whose file is then put back to its open revision (a partial restore), read by a new start. */
  async function putBack(f: App, press: string, choice: number) {
    const { s, c } = await asked(f), file = fileOf(f, s.id, c.id), open = fs.readFileSync(file), before = f.turns.calls.length;
    await f.managed.replyComponent(s.id, c.id, answer(c, { choices: [choice] }, press));
    await waitFor(() => (f.turns.calls.length === before + 1 ? true : undefined));
    await f.finish(s.id, f.turns.calls[before]!);
    expect(actions(f, c.id)[0]?.delivery).toBe('acknowledged');
    fs.writeFileSync(file, open);
    const again = restart(f);
    expect(again.component(s.id, c.id)).toMatchObject({ state: 'open', rev: 1, interactions: [] });
    return { s, c, again };
  }

  it('a different press is its own message under its own key, never the earlier answer\'s', async () => {
    const f = componentsApp(), { s, c, again } = await putBack(f, 'press-first', 0);
    const second = await again.replyComponent(s.id, c.id, answer(c, { choices: [1] }, 'press-second'));
    const messages = again.snapshot(s.id).actions.filter(ofComponent(c.id));
    expect(messages.map((a) => a.key).sort()).toEqual([KEY(c.id, 'press-first'), KEY(c.id, 'press-second')]);
    const mine = messages.find((a) => a.reply?.interactionId === 'press-second')!;
    expect(mine.text).toContain(': SQLite\n');
    expect(second.drawable && second.interactions[0]).toMatchObject({ id: 'press-second', status: 'sent', actionId: mine.id });
  }, 60_000);

  it('the same press with another value finds the earlier message under its key: that is not taken for it, and it stays saved and unsent, said plainly', async () => {
    const f = componentsApp(), { s, c, again } = await putBack(f, 'press-same', 0);
    const view = await again.replyComponent(s.id, c.id, answer(c, { choices: [2] }, 'press-same'));
    const plain = 'A different message is already recorded under this answer\'s key, so this answer was not sent. Its text is kept here.';
    expect(view).toMatchObject({ state: 'answered', delivery: { state: 'unsent', note: plain }, interactions: [{ id: 'press-same', status: 'unsent', reason: plain }] });
    expect(view.drawable && view.interactions[0]!.actionId).toBeUndefined();
    expect(again.snapshot(s.id).actions.filter(ofComponent(c.id))).toHaveLength(1);
    // a retry of it says the same and sends nothing
    expect((await again.replyComponent(s.id, c.id, answer(c, { choices: [2] }, 'press-same'))).delivery).toEqual({ state: 'unsent', note: plain });
    expect(again.snapshot(s.id).actions.filter(ofComponent(c.id))).toHaveLength(1);
  }, 60_000);
});

describe('(review L1) the answer\'s turn is part of the asking turn\'s work', () => {
  it('the asking turn\'s team, task and Team Run go with the answer\'s message', async () => {
    const f = componentsApp(), s = f.agent(), n = f.turns.calls.length, scope = { teamId: 'd'.repeat(32), taskId: 't0a1b2c3d', runId: 'r0a1b2c3d' };
    await f.managed.send(s.id, { idempotencyKey: randomUUID(), text: 'Plan the storage.' }, { scope });
    await waitFor(() => (f.turns.calls.length === n + 1 ? true : undefined));
    const turn = f.turns.calls[n]!; await turn.submitted;
    expect((await f.ask(turn, QUESTION_ASK)).success).toBe(true);
    await f.finish(s.id, turn);
    const c = f.managed.snapshot(s.id).components![0]!;
    expect(c.scope).toEqual(scope);
    await f.managed.replyComponent(s.id, c.id, answer(c, { choices: [0] }, 'press-scope'));
    expect(actions(f, c.id)[0]!.scope).toEqual(scope);
  }, 60_000);
});

describe('the reply on the action is kept, and a key cannot be reused for another intent', () => {
  it('ManagedAction.reply survives state.json, the archive of settled actions, and a restart; the same key without it, or with another component, is a CONFLICT', async () => {
    const f = componentsApp(), { s, c } = await asked(f), before = f.turns.calls.length;
    await f.managed.replyComponent(s.id, c.id, answer(c, { choices: [1] }, 'press-kept'));
    await waitFor(() => (f.turns.calls.length === before + 1 ? true : undefined));
    await f.finish(s.id, f.turns.calls[before]!);
    const action = actions(f, c.id)[0]!, reply = { componentId: c.id, interactionId: 'press-kept', reply: 'answer', value: { choices: [1] }, labels: ['SQLite'] };
    expect(new OrchestrationStore(f.config.dataDir).state.managed.actions.find(ofComponent(c.id))!.reply).toEqual(reply);
    const history = f.ctx.orchestration.store.managedHistory;
    history.archive(action);
    expect(history.action(KEY(c.id, 'press-kept'))!.reply).toEqual(reply);
    expect(history.actionById(action.id)!.reply).toEqual(reply);
    await expect(f.managed.send(s.id, { idempotencyKey: KEY(c.id, 'press-kept'), text: action.text! })).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(f.managed.send(s.id, { idempotencyKey: KEY(c.id, 'press-kept'), text: action.text! }, { reply: { ...reply, componentId: randomUUID() } })).rejects.toMatchObject({ code: 'CONFLICT' });
    // the same component under another press is another intent too (review M1)
    await expect(f.managed.send(s.id, { idempotencyKey: KEY(c.id, 'press-kept'), text: action.text! }, { reply: { ...reply, interactionId: 'press-other' } })).rejects.toMatchObject({ code: 'CONFLICT' });
    expect((await f.managed.send(s.id, { idempotencyKey: KEY(c.id, 'press-kept'), text: action.text! }, { reply })).id).toBe(action.id);
  }, 60_000);
});

describe('the routes, at the app with its guards', () => {
  it('(1) five routes (Phase 2 added the act and evidence routes) and none that makes a component; (18) the reply takes only the page\'s own act: not the tool bridge\'s secret, not without the page key, not without the approval token', async () => {
    const f = componentsApp(), { s, c } = await asked(f), url = `/api/managed/sessions/${s.id}/components/${c.id}/reply`;
    expect([...new Set(f.app.routes.filter((r) => r.path.includes('component')).map((r) => `${r.method} ${r.path}`))].sort()).toEqual(['GET /api/managed/sessions/:id/components', 'GET /api/managed/sessions/:id/components/:component', 'GET /api/managed/sessions/:id/components/:component/evidence/:n', 'POST /api/managed/sessions/:id/components/:component/act', 'POST /api/managed/sessions/:id/components/:component/reply']);
    const body = answer(c, { choices: [1] }), secret = f.ctx.turnTools.open(s.id), act = ownerAct(f.ctx);
    // an agent's tool credentials, alone or with what a script can claim
    expect(await call(f.app, 'POST', url, body, { ...NO_PAGE_KEY, 'x-agentic-os-turn-tools': secret })).toEqual({ status: 403, json: { error: PAGE_ONLY, code: 'FORBIDDEN' } });
    expect(await call(f.app, 'POST', url, body, { ...NO_PAGE_KEY, ...act, 'x-agentic-os-turn-tools': secret })).toEqual({ status: 403, json: { error: PAGE_ONLY, code: 'FORBIDDEN' } });
    // the page key without this start's approval token, or from another origin
    expect((await call(f.app, 'POST', url, body, { origin: act.origin!, 'x-agentic-os-turn-tools': secret })).status).toBe(403);
    expect((await call(f.app, 'POST', url, body, { ...act, origin: 'http://evil.example' })).status).toBe(403);
    expect((await call(f.app, 'POST', url, body, { ...act, 'x-agentic-os-approval': 'not-the-token' })).status).toBe(403);
    expect(f.managed.component(s.id, c.id)).toMatchObject({ state: 'open', rev: 1 });
    expect(actions(f, c.id)).toEqual([]);
    // the page's act
    const got = await call(f.app, 'POST', url, body, act);
    expect(got.status).toBe(200);
    expect(got.json).toMatchObject({ id: c.id, state: 'answered', drawable: true, interactions: [{ status: 'sent' }] });
    // reads need the page key too
    expect((await call(f.app, 'GET', `/api/managed/sessions/${s.id}/components`, undefined, NO_PAGE_KEY)).status).toBe(403);
    expect((await call(f.app, 'GET', `/api/managed/sessions/${s.id}/components/${c.id}`, undefined, { ...NO_PAGE_KEY, 'x-agentic-os-turn-tools': secret })).status).toBe(403);
  }, 60_000);

  it('(19) another conversation\'s id reads and answers nothing; each refusal has its status and code', async () => {
    const f = componentsApp(), { s, c } = await asked(f), other = f.agent(), act = ownerAct(f.ctx);
    const reply = (sid: string, cid: string, b: unknown) => call(f.app, 'POST', `/api/managed/sessions/${sid}/components/${cid}/reply`, b, act);
    expect(await call(f.app, 'GET', `/api/managed/sessions/${other.id}/components/${c.id}`)).toMatchObject({ status: 404, json: { code: 'NOT_FOUND' } });
    expect(await reply(other.id, c.id, answer(c, { choices: [0] }))).toMatchObject({ status: 404, json: { code: 'NOT_FOUND', error: 'Component not found.' } });
    expect((await call(f.app, 'GET', `/api/managed/sessions/${other.id}/components`)).json).toEqual({ components: [], total: 0 });
    await expect(f.managed.replyComponent(other.id, c.id, answer(c, { choices: [0] }))).rejects.toMatchObject({ code: 'NOT_FOUND' });
    // the statuses the page reads
    expect(await reply(s.id, randomUUID(), answer(c, { choices: [0] }))).toMatchObject({ status: 404, json: { code: 'NOT_FOUND' } });
    expect(await reply(s.id, 'not-a-uuid', answer(c, { choices: [0] }))).toMatchObject({ status: 400, json: { code: 'BAD_REQUEST' } });
    expect(await reply(s.id, c.id, { ...answer(c, { choices: [0] }), interactionId: 'x' })).toMatchObject({ status: 400, json: { code: 'BAD_REQUEST' } });
    expect(await reply(s.id, c.id, { ...answer(c, { choices: [0] }), extra: true })).toMatchObject({ status: 400, json: { code: 'BAD_REQUEST' } });
    expect(await reply(s.id, c.id, answer(c, { choices: [0], other: 'x'.repeat(4_100) }))).toMatchObject({ status: 413, json: { code: 'TOO_LARGE' } });
    expect(await reply(s.id, c.id, answer(c, { choices: [0, 1] }))).toMatchObject({ status: 400, json: { code: 'BAD_REQUEST', error: 'Pick one option.' } });
    expect(await reply(s.id, c.id, answer(c, { choices: [0] }, 'press-route', 5))).toMatchObject({ status: 409, json: { code: 'STALE', current: { rev: 1 } } });
    expect(await reply(s.id, c.id, answer(c, { choices: [0] }, 'press-route'))).toMatchObject({ status: 200, json: { state: 'answered' } });
    expect(await reply(s.id, c.id, answer(c, { choices: [1] }, 'press-route'))).toMatchObject({ status: 409, json: { code: 'CONFLICT' } });
    expect(await reply(s.id, c.id, answer(c, { choices: [1] }, 'press-late'))).toMatchObject({ status: 409, json: { code: 'ANSWERED', error: 'This question was already answered.', current: { state: 'answered' } } });
    const listed = await call(f.app, 'GET', `/api/managed/sessions/${s.id}/components`);
    expect(listed).toMatchObject({ status: 200, json: { total: 1, components: [{ id: c.id, state: 'answered' }] } });
    expect(fs.existsSync(fileOf(f, other.id, c.id))).toBe(false);
  }, 60_000);

  it('(review L8) a stored reply its type cannot read is shown as text and refused as UNSUPPORTED, never a 500', async () => {
    const f = componentsApp(), s = f.agent(), act = ownerAct(f.ctx), folder = path.join(f.config.dataDir, 'managed-components', s.id);
    const r = questionRecord(s.id, { state: 'answered' });
    const bad = { ...r, rev: 2, interactions: [{ id: 'press-bad1', kind: 'reply', reply: 'answer', by: 'person', at: r.createdAt, value: { choices: 'all of them' }, text: 'x', status: 'sent', actionKey: KEY(r.id, 'press-bad1') }] };
    fs.mkdirSync(folder, { recursive: true }); fs.writeFileSync(path.join(folder, `${r.id}.json`), JSON.stringify(bad));
    const got = await call(f.app, 'GET', `/api/managed/sessions/${s.id}/components/${r.id}`);
    expect(got).toMatchObject({ status: 200, json: { id: r.id, drawable: false, text: r.text, interactions: [] } });
    expect((await call(f.app, 'GET', `/api/managed/sessions/${s.id}`)).status).toBe(200);
    expect(await call(f.app, 'POST', `/api/managed/sessions/${s.id}/components/${r.id}/reply`, answer(f.managed.component(s.id, r.id), { choices: [0] }, 'press-bad1'), act)).toMatchObject({ status: 501, json: { code: 'UNSUPPORTED' } });
  }, 60_000);
});
