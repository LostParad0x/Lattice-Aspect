import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { call, NO_PAGE_KEY, ownerAct, waitFor } from './helpers.js';
import { QUESTION_ASK, StandInPort, componentsApp as app, fingerprint, questionRecord, studioBody, studioRecord } from './components-fixture.js';
import { ManagedSessions } from '../agents/managed/service.js';
import { OrchestrationStore } from '../orchestration/store.js';
import { coded } from '../lib/http.js';
import { PAGE_ONLY } from '../app.js';
import { COMPONENT_KEY, COMPONENT_LIMITS, type ComponentView } from '../../shared/components.js';

// Phase 2 (2026-11-25, docs/COMPONENTS.md "Phase 2"): components the service places (the Creative Studio result), their
// revisions and evidence, and the person's presses of their actions through the guarded act route. The action port is a
// stand-in: nothing here reaches Creative Studio, ComfyUI or a GPU. Every folder is the test's own.
const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const c of cleanup.splice(0).reverse()) { try { await c(); } catch { /* the next one still runs */ } } });
type App = ReturnType<typeof app>;
function studioApp() {
  const f = app(cleanup), port = new StandInPort();
  f.deps.componentActions = (type: string) => (type === 'studio-result' ? port : undefined);
  return { ...f, port };
}
const fileOf = (f: App, sessionId: string, id: string) => path.join(f.config.dataDir, 'managed-components', sessionId, `${id}.json`);
const evidenceOf = (f: App, sessionId: string, id: string, n: number) => path.join(f.config.dataDir, 'managed-components', sessionId, 'evidence', `${id}.${n}.json`);
/** A card placed by the service in a new conversation: done unless told. */
function placed(f: App, body = studioBody()) {
  const s = f.agent();
  return { s, c: f.managed.placeComponent({ sessionId: s.id, type: 'studio-result', body }) };
}
const press = (c: ComponentView, action: string, interactionId = `press-${randomUUID().slice(0, 8)}`, rev = c.rev) => ({ rev, interactionId, action });
/** A crash: this service writes nothing more; a second one starts over the same data folder, with no test seam. */
function restart(f: App): ManagedSessions {
  f.managed.detachForQuit(false);
  const again = new ManagedSessions({ ...(f.deps as unknown as ConstructorParameters<typeof ManagedSessions>[0]), componentSeam: undefined, operations: new OrchestrationStore(f.config.dataDir) });
  cleanup.push(() => again.shutdown());
  return again;
}
const actions = (v: ComponentView) => (v.drawable ? v.interactions.filter((i) => i.kind === 'action') : []);

describe('a component the service places', () => {
  it('is the service\'s or a turn\'s, its sources, refs, state and text the type\'s, and no agent\'s tool can make one', async () => {
    const f = studioApp(), { s, c } = placed(f);
    expect(c).toMatchObject({ type: 'studio-result', v: 1, rev: 1, state: 'open', drawable: true, origin: { kind: 'service', source: 'lattice' }, refs: [{ kind: 'studio-run', id: '3fa2c1d0' }], sources: { result: 'lattice', variations: 'person', actions: 'person' }, interactions: [] });
    expect(c.text.split('\n')[0]).toBe('Picture made with Stand-in H3 (Creative Studio run 3fa2c1d0)');
    // a pointer places it, as a question's does
    await f.flushed();
    expect(f.pointers(s.id).map((e) => e.detail?.[COMPONENT_KEY])).toEqual([{ id: c.id, rev: 1, type: 'studio-result', state: 'open' }]);
    // the person's own Make again: origin service, source person
    expect(f.managed.placeComponent({ sessionId: s.id, type: 'studio-result', body: studioBody({ madeBy: { by: 'again', from: c.id } }), source: 'person' }).origin).toEqual({ kind: 'service', source: 'person' });
    // from an agent's turn (media_create): the turn's origin, its tool named
    const turn = await f.start(s.id), fromTurn = f.managed.placeComponent({ sessionId: s.id, type: 'studio-result', body: studioBody(), turn: { actionId: turn.spec.actionId, callId: 'call-1', tool: 'media_create' } });
    expect(fromTurn.origin).toEqual({ kind: 'agent', sessionId: s.id, actionId: turn.spec.actionId, callId: 'call-1', tool: 'media_create', provider: 'claude' });
    // another conversation's turn is no turn of this one
    const other = f.agent();
    expect(() => f.managed.placeComponent({ sessionId: other.id, type: 'studio-result', body: studioBody(), turn: { actionId: turn.spec.actionId, callId: 'x', tool: 'media_create' } })).toThrow(expect.objectContaining({ code: 'NOT_FOUND' }));
    // an agent's show_question cannot make one, and the service does not place a question
    expect(() => f.managed.createComponent({ sessionId: s.id, actionId: turn.spec.actionId, callId: 'c', tool: 'show_question', type: 'studio-result', request: {} })).toThrow(expect.objectContaining({ code: 'UNSUPPORTED' }));
    await f.finish(s.id, turn);
  }, 60_000);

  it('refuses a body with a field it does not know, or the service\'s own fields, with nothing stored; cleans every string', () => {
    const f = studioApp(), s = f.agent();
    for (const extra of [{ state: 'acted' }, { sources: { prompt: 'agent' } }, { interactions: [] }, { caption: 'agent words' }]) {
      expect(() => f.managed.placeComponent({ sessionId: s.id, type: 'studio-result', body: { ...studioBody(), ...extra } }), JSON.stringify(extra)).toThrow(expect.objectContaining({ code: 'BAD_REQUEST' }));
    }
    expect(() => f.managed.placeComponent({ sessionId: s.id, type: 'question', body: { question: 'q', options: [{ label: 'a' }, { label: 'b' }], multiple: false, allowOther: false } })).toThrow(expect.objectContaining({ code: 'UNSUPPORTED' }));
    expect(() => f.managed.placeComponent({ sessionId: s.id, type: 'poll', body: {} })).toThrow(expect.objectContaining({ code: 'UNSUPPORTED' }));
    expect(fs.existsSync(path.join(f.config.dataDir, 'managed-components', s.id))).toBe(false);
    // a secret in the run's own words (the agent wrote the prompt) is redacted, and cut back to the body's length after
    const secret = 'sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789', c = f.managed.placeComponent({ sessionId: s.id, type: 'studio-result', body: studioBody({ prompt: `Use ${secret} \u0007now`.padEnd(600, '.') }) });
    const prompt = (c.body as { prompt: string }).prompt;
    expect(prompt.startsWith('Use [redacted api key] now')).toBe(true);
    expect(prompt.length).toBeLessThanOrEqual(600);
  });

  it('does not wait for the person: open results count against no open cap, and the snapshot keeps every waiting one and the newest 20 others', async () => {
    const f = studioApp(), s = f.agent();
    for (let i = 0; i < COMPONENT_LIMITS.openPerConversation; i++) f.managed.componentStore.save(studioRecord(s.id, { createdAt: new Date(Date.now() - 100_000 + i).toISOString() }));
    // fifty open results, and the agent can still ask a question
    const turn = await f.start(s.id), shown = await f.ask(turn, QUESTION_ASK);
    expect(shown.success, shown.text).toBe(true);
    // and the service can still place more
    f.managed.placeComponent({ sessionId: s.id, type: 'studio-result', body: studioBody() });
    const snap = f.managed.snapshot(s.id);
    expect(snap.componentsTotal).toBe(52);
    expect(snap.components!.filter((c) => c.type === 'question')).toHaveLength(1);
    expect(snap.components!.filter((c) => c.type === 'studio-result')).toHaveLength(20);
    // fifty open questions still close the door to a fifty-first, whatever the results
    for (let i = 0; i < COMPONENT_LIMITS.openPerConversation - 1; i++) f.managed.componentStore.save(questionRecord(s.id));
    const refused = await f.ask(turn, QUESTION_ASK);
    expect(refused.success).toBe(false);
    expect(refused.text).toContain('already has 50 unanswered');
    await f.finish(s.id, turn);
  }, 60_000);
});

describe('revisions and evidence', () => {
  it('a revision writes its snapshot first, keeps two at most, and the page reads each only through its route, never a hash', async () => {
    const f = studioApp(), { s, c } = placed(f, studioBody({ ended: undefined }));
    const ended = studioBody(), snap1 = { runId: '3fa2c1d0', prompt: 'A lighthouse at dusk, long exposure.', values: { steps: 30, seed: 1234 }, files: [{ index: 0, kind: 'image', filename: '3fa2c1d0_00001_.png' }] };
    const v2 = f.managed.reviseComponent({ sessionId: s.id, componentId: c.id, rev: 1, body: ended, evidence: { kind: 'studio-run', value: snap1 } });
    expect(v2).toMatchObject({ rev: 2, state: 'open', evidence: [{ id: 'e1', kind: 'studio-run', bytes: Buffer.byteLength(JSON.stringify(snap1)) }] });
    expect(JSON.stringify(v2)).not.toMatch(/sha256|[a-f0-9]{64}/);
    expect(JSON.stringify(f.managed.snapshot(s.id).components)).not.toMatch(/sha256|[a-f0-9]{64}/);
    expect(v2.text).toContain('Made in 42 s');
    const url = (n: number, sid = s.id) => `/api/managed/sessions/${sid}/components/${c.id}/evidence/${n}`;
    expect(await call(f.app, 'GET', url(1))).toMatchObject({ status: 200, json: { id: 'e1', kind: 'studio-run', value: snap1 } });
    expect((await call(f.app, 'GET', url(1), undefined, NO_PAGE_KEY)).status).toBe(403);
    expect(await call(f.app, 'GET', url(2))).toMatchObject({ status: 404, json: { code: 'NOT_FOUND' } });
    expect(await call(f.app, 'GET', url(3))).toMatchObject({ status: 400 });
    expect(await call(f.app, 'GET', url(1, f.agent().id))).toMatchObject({ status: 404 });
    // stale, the third snapshot, a question: refused, nothing written
    expect(() => f.managed.reviseComponent({ sessionId: s.id, componentId: c.id, rev: 1, body: ended })).toThrow(expect.objectContaining({ code: 'STALE' }));
    f.managed.reviseComponent({ sessionId: s.id, componentId: c.id, evidence: { kind: 'studio-run', value: { ...snap1, changed: true } } });
    const was = fingerprint(fileOf(f, s.id, c.id));
    expect(() => f.managed.reviseComponent({ sessionId: s.id, componentId: c.id, evidence: { kind: 'studio-run', value: snap1 } })).toThrow(expect.objectContaining({ code: 'CONFLICT' }));
    expect(fs.existsSync(evidenceOf(f, s.id, c.id, 3))).toBe(false);
    expect(fingerprint(fileOf(f, s.id, c.id))).toBe(was);
    const q = questionRecord(s.id); f.managed.componentStore.save(q);
    expect(() => f.managed.reviseComponent({ sessionId: s.id, componentId: q.id, body: q.body })).toThrow(expect.objectContaining({ code: 'UNSUPPORTED' }));
  });

  it('over the type\'s 32,000 bytes nothing is kept; a changed or missing file reads as unavailable; both go with the conversation', () => {
    const f = studioApp(), { s, c } = placed(f);
    // (each string is held to the service's 8,000 characters for a record's text, so the snapshot is over by its many fields)
    expect(() => f.managed.reviseComponent({ sessionId: s.id, componentId: c.id, evidence: { kind: 'studio-run', value: Array.from({ length: 5 }, () => 'x'.repeat(7_000)) } })).toThrow(expect.objectContaining({ code: 'TOO_LARGE' }));
    expect(fs.existsSync(evidenceOf(f, s.id, c.id, 1))).toBe(false);
    expect(f.managed.component(s.id, c.id).rev).toBe(1);
    f.managed.reviseComponent({ sessionId: s.id, componentId: c.id, evidence: { kind: 'studio-run', value: { runId: '3fa2c1d0' } } });
    expect(f.managed.componentEvidence(s.id, c.id, 1).value).toEqual({ runId: '3fa2c1d0' });
    fs.writeFileSync(evidenceOf(f, s.id, c.id, 1), '{"runId":"ffffffff"}');
    expect(() => f.managed.componentEvidence(s.id, c.id, 1)).toThrow(expect.objectContaining({ code: 'EVIDENCE_UNAVAILABLE', message: 'The kept record of this result could not be read.' }));
    fs.rmSync(evidenceOf(f, s.id, c.id, 1));
    expect(() => f.managed.componentEvidence(s.id, c.id, 1)).toThrow(expect.objectContaining({ code: 'EVIDENCE_UNAVAILABLE' }));
    // removed with the conversation (a conversation never used can be withdrawn)
    f.managed.reviseComponent({ sessionId: s.id, componentId: c.id, evidence: { kind: 'studio-run', value: { again: true } } });
    expect(f.managed.withdraw(s.id, new Set())).toBe(true);
    expect(fs.existsSync(path.join(f.config.dataDir, 'managed-components', s.id))).toBe(false);
  });

  it('a placed card may carry its first snapshot, written before the record names it', () => {
    const f = studioApp(), s = f.agent();
    const c = f.managed.placeComponent({ sessionId: s.id, type: 'studio-result', body: studioBody(), evidence: { kind: 'studio-run', value: { runId: '3fa2c1d0' } } });
    expect(c.evidence).toEqual([{ id: 'e1', kind: 'studio-run', at: expect.any(String), bytes: 20 }]);
    expect(f.managed.componentEvidence(s.id, c.id, 1).value).toEqual({ runId: '3fa2c1d0' });
  });
});

describe('a press, recorded first, then done, then its outcome', () => {
  it('Make again: the press recorded, the port run with the record as stored, the outcome a revision; nothing from the page', async () => {
    const f = studioApp(), { s, c } = placed(f);
    let atRun: ComponentView | undefined;
    f.port.result = async () => { atRun = f.managed.component(s.id, c.id); return { status: 'done', outcome: { runId: 'abcdef12', componentId: randomUUID() } }; };
    const view = await f.managed.actComponent(s.id, c.id, press(c, 'make-again', 'press-make1'));
    expect(atRun).toMatchObject({ rev: 2, acting: 'press-make1', interactions: [{ id: 'press-make1', kind: 'action', action: 'make-again', by: 'person', status: 'recorded', text: 'Make again pressed.' }] });
    expect(view).toMatchObject({ rev: 3, state: 'open', interactions: [{ id: 'press-make1', status: 'done', outcome: { runId: 'abcdef12' } }] });
    expect(view.acting).toBeUndefined();
    expect(view.text.split('\n').at(-1)).toBe('Last press: Make again, done.');
    expect(f.port.calls.map((x) => [x.phase, x.action, x.door])).toEqual([['precheck', 'make-again', false], ['run', 'make-again', false]]);
    expect(f.port.runs()[0]!.record.body).toEqual(studioBody());
    // pointers for each revision
    await f.flushed();
    expect(f.pointers(s.id).map((e) => e.sourceId)).toEqual([1, 2, 3].map((rev) => `aos-component:${c.id}:${rev}`));
    // the place comes from the caller (the route reads the listener), never the body
    await f.managed.actComponent(s.id, c.id, press(view, 'share', 'press-share1'), { door: true });
    expect(f.port.runs('share')[0]!.door).toBe(true);
  });

  it('a refused run is recorded refused with its reason; a run that throws is refused with its message', async () => {
    const f = studioApp(), { s, c } = placed(f);
    f.port.result = async () => ({ status: 'refused', reason: 'Creative Studio is already making something with this ComfyUI.' });
    const refused = await f.managed.actComponent(s.id, c.id, press(c, 'make-again'));
    expect(actions(refused).at(-1)).toMatchObject({ status: 'refused', reason: 'Creative Studio is already making something with this ComfyUI.' });
    f.port.result = async () => { throw new Error('The run store could not be written.'); };
    const thrown = await f.managed.actComponent(s.id, c.id, press(refused, 'make-again'));
    expect(actions(thrown).at(-1)).toMatchObject({ status: 'refused', reason: 'The run store could not be written.' });
    // an outcome not of its shape is not kept; the press is still done
    f.port.result = async () => ({ status: 'done', outcome: { nested: { no: true } } as never });
    const odd = await f.managed.actComponent(s.id, c.id, press(thrown, 'make-again'));
    expect(actions(odd).at(-1)).toEqual(expect.not.objectContaining({ outcome: expect.anything() }));
    expect(actions(odd).at(-1)!.status).toBe('done');
  });

  it('precheck refuses with nothing recorded; with a body, it writes what changed first', async () => {
    const f = studioApp(), { s, c } = placed(f), was = fingerprint(fileOf(f, s.id, c.id));
    f.port.pre = () => ({ ok: false, error: coded('Image and video is off. Turn it on in Settings to use this.', 'MODULE_OFF') });
    await expect(f.managed.actComponent(s.id, c.id, press(c, 'make-again'))).rejects.toMatchObject({ code: 'MODULE_OFF' });
    expect(fingerprint(fileOf(f, s.id, c.id))).toBe(was);
    expect(f.port.runs()).toEqual([]);
    f.port.pre = () => ({ ok: false, error: coded('The recipe Stand-in H3 is not in Creative Studio any more.', 'CONFLICT'), body: studioBody({ notice: 'The recipe Stand-in H3 is not in Creative Studio any more.' }) });
    await expect(f.managed.actComponent(s.id, c.id, press(c, 'make-again'))).rejects.toMatchObject({ code: 'CONFLICT' });
    const after = f.managed.component(s.id, c.id);
    expect(after).toMatchObject({ rev: 2, interactions: [] });
    expect(after.text).toContain('The recipe Stand-in H3 is not in Creative Studio any more.');
    expect(f.port.runs()).toEqual([]);
  });

  it('no port for the type (its module off), or an action not offered now, or not the type\'s: refused, nothing recorded', async () => {
    const f = studioApp(), { s, c } = placed(f);
    await expect(f.managed.actComponent(s.id, c.id, press(c, 'cancel'))).rejects.toMatchObject({ code: 'BAD_REQUEST', message: 'Cancel is not offered on this studio-result now.' });
    await expect(f.managed.actComponent(s.id, c.id, press(c, 'delete'))).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(f.managed.actComponent(s.id, c.id, press(c, 'constructor'))).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    f.deps.componentActions = () => undefined;
    await expect(f.managed.actComponent(s.id, c.id, press(c, 'make-again'))).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    delete f.deps.componentActions;
    await expect(f.managed.actComponent(s.id, c.id, press(c, 'make-again'))).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    expect(f.managed.component(s.id, c.id)).toMatchObject({ rev: 1, interactions: [] });
    // a question has no actions
    const q = questionRecord(s.id); f.managed.componentStore.save(q);
    await expect(f.managed.actComponent(s.id, q.id, { rev: 1, interactionId: 'press-q0001', action: 'make-again' })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('a conversation the Claude app holds, or an archived one, refuses a press as it refuses a reply: same code, nothing recorded or run (review F1)', async () => {
    const f = studioApp(), { s, c } = placed(f), q = questionRecord(s.id); f.managed.componentStore.save(q);
    const reply = (id: string) => f.managed.replyComponent(s.id, q.id, { rev: q.rev, interactionId: id, reply: 'answer', value: { choices: [0] } });
    // held by the Claude app: the bridge's own words, CONFLICT, for the press and the reply alike
    const held = 'The Claude app holds this conversation (fixture).';
    f.deps.bridge = { assertWritable: () => { throw coded(held, 'CONFLICT'); } };
    await expect(f.managed.actComponent(s.id, c.id, press(c, 'make-again'))).rejects.toMatchObject({ code: 'CONFLICT', message: held });
    await expect(reply('press-held01')).rejects.toMatchObject({ code: 'CONFLICT', message: held });
    delete f.deps.bridge;
    // archived: CONFLICT, the same sentence, each saying what it did not do
    f.managed.archive(s.id);
    await expect(f.managed.actComponent(s.id, c.id, press(c, 'make-again'))).rejects.toMatchObject({ code: 'CONFLICT', message: 'This record is archived. Nothing was done.' });
    await expect(reply('press-arch01')).rejects.toMatchObject({ code: 'CONFLICT', message: 'This record is archived. No new turn was sent.' });
    expect(f.port.calls).toEqual([]);
    expect(f.managed.component(s.id, c.id)).toMatchObject({ rev: 1, interactions: [] });
    expect(f.managed.component(s.id, q.id)).toMatchObject({ state: 'open', interactions: [] });
  });

  it('the second snapshot is taken with the press only when the live run differs from the newest kept, two at most', async () => {
    const f = studioApp(), s = f.agent(), first = { runId: '3fa2c1d0', state: 'done' };
    const c = f.managed.placeComponent({ sessionId: s.id, type: 'studio-result', body: studioBody(), evidence: { kind: 'studio-run', value: first } });
    f.port.liveValue = { kind: 'studio-run', value: first };
    const same = await f.managed.actComponent(s.id, c.id, press(c, 'make-again'));
    expect(same.evidence).toHaveLength(1);
    f.port.liveValue = { kind: 'studio-run', value: { ...first, files: [] } };
    const differs = await f.managed.actComponent(s.id, c.id, press(same, 'make-again'));
    expect(differs.evidence!.map((e) => e.id)).toEqual(['e1', 'e2']);
    expect(f.managed.componentEvidence(s.id, c.id, 2).value).toEqual({ ...first, files: [] });
    // the press that made it saw it kept
    expect(f.port.runs().at(-1)!.kept).toMatchObject({ id: 'e2', value: { ...first, files: [] } });
    f.port.liveValue = { kind: 'studio-run', value: { third: true } };
    const third = await f.managed.actComponent(s.id, c.id, press(differs, 'make-again'));
    expect(third.evidence).toHaveLength(2);
    expect(fs.existsSync(evidenceOf(f, s.id, c.id, 3))).toBe(false);
  });
});

describe('double presses, two windows, a stale page', () => {
  it('the same press twice, at once or after, is one run; another press while one runs is CONFLICT; a stale revision is STALE', async () => {
    const f = studioApp(), { s, c } = placed(f), release = f.port.hold();
    const a = f.managed.actComponent(s.id, c.id, press(c, 'make-again', 'press-dbl1'));
    const b = f.managed.actComponent(s.id, c.id, press(c, 'make-again', 'press-dbl1'));
    await waitFor(() => (f.port.runs().length === 1 ? true : undefined));
    // a second window's own press meets the card's lock (once it has the revision the press made); one on the revision
    // before is STALE first
    await expect(f.managed.actComponent(s.id, c.id, press(f.managed.component(s.id, c.id), 'make-again', 'press-win2'))).rejects.toMatchObject({ code: 'CONFLICT' });
    // one on the revision before, under a new press id, is answered with the press already made on it (review M1), never run
    expect((await f.managed.actComponent(s.id, c.id, press(c, 'make-again', 'press-win3'))).acting).toBe('press-dbl1');
    // the same press under another action
    await expect(f.managed.actComponent(s.id, c.id, press(c, 'share', 'press-dbl1'))).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(f.managed.component(s.id, c.id).acting).toBe('press-dbl1');
    release();
    const [va, vb] = await Promise.all([a, b]);
    expect(va.rev).toBe(vb.rev);
    expect(f.port.runs()).toHaveLength(1);
    // again after it is done: its outcome as it stands, no run
    const again = await f.managed.actComponent(s.id, c.id, press(c, 'make-again', 'press-dbl1'));
    expect(again.rev).toBe(va.rev);
    expect(f.port.runs()).toHaveLength(1);
    // a revision the page did not see
    // a revision the page did not see: Make again is answered with the press made on it (review M1); another action is STALE
    expect((await f.managed.actComponent(s.id, c.id, press(c, 'make-again', 'press-old1', 1))).rev).toBe(va.rev);
    await expect(f.managed.actComponent(s.id, c.id, press(c, 'share', 'press-old2', 1))).rejects.toMatchObject({ code: 'STALE', current: { rev: va.rev } });
    expect(actions(f.managed.component(s.id, c.id)).map((i) => i.id)).toEqual(['press-dbl1']);
  });

  it('two windows pressing at once with different presses: exactly one runs', async () => {
    const f = studioApp(), { s, c } = placed(f);
    const results = await Promise.allSettled([f.managed.actComponent(s.id, c.id, press(c, 'make-again', 'window-a1')), f.managed.actComponent(s.id, c.id, press(c, 'make-again', 'window-b1'))]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect((results.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason).toMatchObject({ code: 'CONFLICT' });
    expect(f.port.runs()).toHaveLength(1);
  });

  it('the type\'s 32 interactions: the 33rd press is refused', async () => {
    const f = studioApp(), s = f.agent(), r = studioRecord(s.id, { interactions: Array.from({ length: 32 }, (_, i) => ({ id: `press-${String(i).padStart(4, '0')}`, kind: 'action' as const, action: 'make-again', by: 'person' as const, at: new Date().toISOString(), text: 'Make again pressed.', status: 'done' as const })) });
    f.managed.componentStore.save(r);
    await expect(f.managed.actComponent(s.id, r.id, { rev: 1, interactionId: 'press-last', action: 'make-again' })).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(f.port.calls).toEqual([]);
  });
});

describe('crash boundaries, through the test seam: a press is never repeated by the app', () => {
  const dies = (f: App, at: 'checked' | 'pressed' | 'ran') => { f.deps.componentSeam = (point: string) => { if (point === at) throw new Error(`process died here: ${at}`); }; };

  it('after precheck, before the press is written: nothing recorded, nothing run', async () => {
    const f = studioApp(), { s, c } = placed(f), was = fingerprint(fileOf(f, s.id, c.id));
    dies(f, 'checked');
    await expect(f.managed.actComponent(s.id, c.id, press(c, 'make-again'))).rejects.toThrow('process died here: checked');
    expect(fingerprint(fileOf(f, s.id, c.id))).toBe(was);
    expect(f.port.runs()).toEqual([]);
  });

  it('after the press was written, before it ran: on restart it reads recorded, not running, and the same press runs nothing', async () => {
    const f = studioApp(), { s, c } = placed(f);
    dies(f, 'pressed');
    await expect(f.managed.actComponent(s.id, c.id, press(c, 'make-again', 'press-crash1'))).rejects.toThrow('process died here: pressed');
    expect(f.port.runs()).toEqual([]);
    const again = restart(f), after = again.component(s.id, c.id);
    expect(after).toMatchObject({ rev: 2, interactions: [{ id: 'press-crash1', status: 'recorded' }] });
    expect(after.acting).toBeUndefined();
    await new Promise((r) => setTimeout(r, 200));
    expect(f.port.runs()).toEqual([]);
    expect(await again.actComponent(s.id, c.id, press(after, 'make-again', 'press-crash1'))).toMatchObject({ rev: 2, interactions: [{ status: 'recorded' }] });
    expect(f.port.calls).toHaveLength(1); // the precheck before the crash, nothing since
    // a new press of the person's own is theirs to make
    await again.actComponent(s.id, c.id, press(after, 'make-again', 'press-new01'));
    expect(f.port.runs()).toHaveLength(1);
  });

  it('after it ran, before its outcome was written: on restart the press reads recorded, and nothing runs it again', async () => {
    const f = studioApp(), { s, c } = placed(f);
    dies(f, 'ran');
    await expect(f.managed.actComponent(s.id, c.id, press(c, 'make-again', 'press-ran01'))).rejects.toThrow('process died here: ran');
    expect(f.port.runs()).toHaveLength(1);
    const again = restart(f);
    expect(again.component(s.id, c.id)).toMatchObject({ rev: 2, interactions: [{ id: 'press-ran01', status: 'recorded' }] });
    await again.actComponent(s.id, c.id, press(again.component(s.id, c.id), 'make-again', 'press-ran01'));
    expect(f.port.runs()).toHaveLength(1);
  });
});

describe('the act and evidence routes, at the app with its guards', () => {
  it('five component routes; the act takes only the page\'s own press: not the bridge\'s secret, not without the page key or the approval token', async () => {
    const f = studioApp(), { s, c } = placed(f), url = `/api/managed/sessions/${s.id}/components/${c.id}/act`;
    expect([...new Set(f.app.routes.filter((r) => r.path.includes('component')).map((r) => `${r.method} ${r.path}`))].sort()).toEqual(['GET /api/managed/sessions/:id/components', 'GET /api/managed/sessions/:id/components/:component', 'GET /api/managed/sessions/:id/components/:component/evidence/:n', 'POST /api/managed/sessions/:id/components/:component/act', 'POST /api/managed/sessions/:id/components/:component/reply']);
    const body = press(c, 'make-again', 'press-route1'), secret = f.ctx.turnTools.open(s.id), act = ownerAct(f.ctx);
    expect(await call(f.app, 'POST', url, body, { ...NO_PAGE_KEY, 'x-agentic-os-turn-tools': secret })).toEqual({ status: 403, json: { error: PAGE_ONLY, code: 'FORBIDDEN' } });
    expect(await call(f.app, 'POST', url, body, { ...NO_PAGE_KEY, ...act, 'x-agentic-os-turn-tools': secret })).toEqual({ status: 403, json: { error: PAGE_ONLY, code: 'FORBIDDEN' } });
    expect((await call(f.app, 'POST', url, body, { origin: act.origin!, 'x-agentic-os-turn-tools': secret })).status).toBe(403);
    expect((await call(f.app, 'POST', url, body, { ...act, origin: 'http://evil.example' })).status).toBe(403);
    expect((await call(f.app, 'POST', url, body, { ...act, 'x-agentic-os-approval': 'not-the-token' })).status).toBe(403);
    expect(f.port.calls).toEqual([]);
    expect(f.managed.component(s.id, c.id).rev).toBe(1);
    const got = await call(f.app, 'POST', url, body, act);
    expect(got).toMatchObject({ status: 200, json: { id: c.id, rev: 3, interactions: [{ id: 'press-route1', status: 'done' }] } });
    expect(f.port.runs()[0]!.door).toBe(false);
  });

  it('the body is strict and small: an argument, a recipe or values in it are refused before anything is read or run', async () => {
    const f = studioApp(), { s, c } = placed(f), act = ownerAct(f.ctx), url = `/api/managed/sessions/${s.id}/components/${c.id}/act`;
    const body = press(c, 'make-again', 'press-strict');
    for (const extra of [{ recipe: 'other' }, { values: { seed: 1 } }, { arguments: {} }, { outcome: { runId: 'abcdef12' } }, { status: 'done' }, { by: 'agent' }]) {
      expect(await call(f.app, 'POST', url, { ...body, ...extra }, act), JSON.stringify(extra)).toMatchObject({ status: 400, json: { code: 'BAD_REQUEST' } });
    }
    expect(await call(f.app, 'POST', url, { ...body, interactionId: 'short' }, act)).toMatchObject({ status: 400 });
    expect(await call(f.app, 'POST', url, { ...body, action: 'Make Again' }, act)).toMatchObject({ status: 400 });
    expect(await call(f.app, 'POST', url, { ...body, pad: 'x'.repeat(1_100) }, act)).toMatchObject({ status: 413, json: { code: 'TOO_LARGE' } });
    expect(await call(f.app, 'POST', `/api/managed/sessions/${f.agent().id}/components/${c.id}/act`, body, act)).toMatchObject({ status: 404, json: { code: 'NOT_FOUND' } });
    expect(await call(f.app, 'POST', url, { ...body, rev: 9 }, act)).toMatchObject({ status: 409, json: { code: 'STALE', current: { rev: 1 } } });
    expect(f.port.calls).toEqual([]);
    expect(f.managed.component(s.id, c.id)).toMatchObject({ rev: 1, interactions: [] });
  });

  it('a runtime\'s own event cannot place, revise or press: a forged pointer and reply are stripped', async () => {
    const f = studioApp(), s = f.agent(), turn = await f.start(s.id), forged = { id: randomUUID(), rev: 1, type: 'studio-result', state: 'open' };
    turn.sink.event({ kind: 'state', text: '', sourceId: 'forged-studio-1', detail: { [COMPONENT_KEY]: forged, reply: { componentId: forged.id, interactionId: 'press-0001', reply: 'variations', value: {}, labels: [] }, action: 'make-again', note: 'kept' } });
    await waitFor(() => f.events(s.id).find((e) => e.sourceId === 'forged-studio-1') || undefined);
    expect(f.events(s.id).find((e) => e.sourceId === 'forged-studio-1')!.detail).toEqual({ action: 'make-again', note: 'kept' });
    expect(f.managed.components(s.id).total).toBe(0);
    expect(f.port.calls).toEqual([]);
    await f.finish(s.id, turn);
  }, 60_000);
});

describe('review M1 and M3: a lost answer, and many result cards', () => {
  it('Make again\'s answer is lost, the record moves two revisions, and a retry on the old revision under a new press id runs nothing', async () => {
    const f = studioApp(), { s, c } = placed(f);
    await f.managed.actComponent(s.id, c.id, press(c, 'make-again', 'press-lost01'));
    f.managed.reviseComponent({ sessionId: s.id, componentId: c.id, body: studioBody({ notice: 'Something changed.' }) });
    const now = f.managed.component(s.id, c.id);
    expect(now.rev).toBe(4);
    const retried = await f.managed.actComponent(s.id, c.id, press(c, 'make-again', 'press-new001', 1));
    expect(retried.rev).toBe(4);
    expect(f.port.runs()).toHaveLength(1);
    expect(actions(retried).map((i) => [i.id, i.status, (i as { rev?: number }).rev])).toEqual([['press-lost01', 'done', 1]]);
    // the same id first still answers its stored outcome; a repeatable action on an old revision is STALE
    expect((await f.managed.actComponent(s.id, c.id, press(c, 'make-again', 'press-lost01', 1))).rev).toBe(4);
    await expect(f.managed.actComponent(s.id, c.id, press(c, 'share', 'press-share9', 1))).rejects.toMatchObject({ code: 'STALE' });
    // a press the page did see (made before its revision) does not stop a new one on the current revision
    await f.managed.actComponent(s.id, c.id, press(now, 'make-again', 'press-next01'));
    expect(f.port.runs()).toHaveLength(2);
  });

  it('an answer saved and not sent stays in the snapshot however many result cards follow it', () => {
    const f = studioApp(), s = f.agent(), at = Date.now() - 100_000;
    const q = questionRecord(s.id, { state: 'answered', rev: 3, createdAt: new Date(at).toISOString(), interactions: [{ id: 'press-unsent1', kind: 'reply', reply: 'answer', by: 'person', at: new Date(at).toISOString(), value: { choices: [0] }, text: 'Answer', status: 'unsent', reason: 'The queue was full.', actionKey: 'component:x:press-unsent1' }] });
    f.managed.componentStore.save(q);
    for (let i = 0; i < 25; i++) f.managed.componentStore.save(studioRecord(s.id, { createdAt: new Date(at + 1_000 + i).toISOString() }));
    const snap = f.managed.snapshot(s.id);
    expect(snap.components!.find((c) => c.id === q.id)).toMatchObject({ delivery: { state: 'unsent' } });
    expect(snap.components!.filter((c) => c.type === 'studio-result')).toHaveLength(20);
    expect(snap.componentsTotal).toBe(26);
  });

  it('the 500 a conversation holds are counted by kind: results never block a question, nor questions a result', async () => {
    const f = studioApp(), s = f.agent();
    for (let i = 0; i < COMPONENT_LIMITS.perConversation; i++) f.managed.componentStore.save(studioRecord(s.id));
    expect(() => f.managed.placeComponent({ sessionId: s.id, type: 'studio-result', body: studioBody() })).toThrow(expect.objectContaining({ code: 'CONFLICT', message: expect.stringContaining('500 of this kind') }));
    const turn = await f.start(s.id), shown = await f.ask(turn, QUESTION_ASK);
    expect(shown.success, shown.text).toBe(true);
    await f.finish(s.id, turn);
    const other = f.agent();
    for (let i = 0; i < COMPONENT_LIMITS.perConversation; i++) f.managed.componentStore.save(questionRecord(other.id, { state: 'answered' }));
    expect(f.managed.placeComponent({ sessionId: other.id, type: 'studio-result', body: studioBody() }).type).toBe('studio-result');
  }, 120_000);
});

describe('Ask for variations, the card\'s reply', () => {
  it('goes as the person\'s own message and leaves the card open, so it can be asked again', async () => {
    const f = studioApp(), { s, c } = placed(f), before = f.turns.calls.length;
    const view = await f.managed.replyComponent(s.id, c.id, { rev: 1, interactionId: 'press-vary1', reply: 'variations', value: { note: 'warmer light' } });
    expect(view).toMatchObject({ state: 'open', rev: 3, interactions: [{ kind: 'reply', reply: 'variations', status: 'sent' }] });
    await waitFor(() => (f.turns.calls.length === before + 1 ? true : undefined));
    expect(f.turns.calls[before]!.spec.text).toContain('Make variations of run 3fa2c1d0 (Stand-in H3, "A lighthouse at dusk, long exposure."): warmer light');
    await f.finish(s.id, f.turns.calls[before]!);
    const again = await f.managed.replyComponent(s.id, c.id, { rev: view.rev, interactionId: 'press-vary2', reply: 'variations', value: {} });
    expect(again.state).toBe('open');
    await waitFor(() => (f.turns.calls.length === before + 2 ? true : undefined));
    await f.finish(s.id, f.turns.calls[before + 1]!);
  }, 60_000);
});
