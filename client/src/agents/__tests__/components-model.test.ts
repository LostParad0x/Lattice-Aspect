import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { INTERACTION_ID_RE, type ComponentDeliveryState, type ComponentView, type QuestionBody } from '@shared/components';
import { ApiError } from '../../api';
import { answerLabels, answerOf, answerReady, deliveryWords, pickHint, replyBody, drawsAs, DRAWN_TYPES, lastAnswer, newInteractionId, newerView, pressFor, replyLabel, replyNote, replyOutcome, replyRefOf, replyRequest, sameView, stateWord } from '../components/model';
import { RENDERERS } from '../components/registry';
import { ComponentBody, ComponentRow } from '../components/ComponentRow';

vi.mock('../managed-api', () => ({ managedApi: { component: vi.fn(), components: vi.fn(), replyComponent: vi.fn() }, sessionQuery: () => ({ refresh: () => undefined }) }));

/**
 * The page half of interactive components (2026-11-25, docs/COMPONENTS.md): which renderer a record gets, what a question
 * card sends and with which press id, what each delivery reads as and offers, how a refusal is taken, the reply line under
 * the person's message, and the card's markup in its states (drawn on the server: this suite has no DOM).
 */
const at = '2026-11-25T10:00:00.000Z';
const body: QuestionBody = { question: 'Which cache should the router use?', options: [{ label: 'Keep the in-memory cache' }, { label: 'Move it to Redis', detail: 'Survives a restart; one more service to run' }, { label: 'No cache' }], multiple: false, allowOther: false };
const view = (over: Partial<ComponentView> = {}): ComponentView => ({ schema: 1, id: '0b5e7f1c-1111-4222-8333-444455556666', type: 'question', v: 1, rev: 1, sessionId: 'a'.repeat(32), origin: { kind: 'agent', sessionId: 'a'.repeat(32), actionId: 'act', callId: 'c', tool: 'show_question', provider: 'claude' }, state: 'open', createdAt: at, updatedAt: at, body, sources: { question: 'agent', options: 'agent', answer: 'person' }, refs: [], interactions: [], text: 'Question: Which cache should the router use?\n1. Keep the in-memory cache', speech: '', drawable: true, ...over } as ComponentView);
const answered = (state: ComponentDeliveryState, value: unknown = { choices: [1] }) => view({ state: 'answered', rev: 3, interactions: [{ id: 'press-abc-123', kind: 'reply', reply: 'answer', by: 'person', at, value, text: 'Answer to your question "Which cache should the router use?": Move it to Redis\n[question 0b5e7f1c answered: options 2]', status: 'sent', actionKey: 'component:x:answer', actionId: 'act2' }], delivery: { state } } as Partial<ComponentView>);
const draw = (v: ComponentView) => renderToStaticMarkup(createElement(ComponentBody, { view: v, sessionId: 's1', agentName: 'Claude', onView: () => undefined, onPutBackText: () => undefined }));

describe('which renderer a record gets', () => {
  it('draws a question with its card, and an unknown type or a record this build cannot read as its text', () => {
    expect(drawsAs(view())).toBe('renderer');
    expect(drawsAs({ drawable: true, type: 'chart' })).toBe('text');
    expect(drawsAs({ drawable: false, type: 'question' })).toBe('text');
    expect(Object.keys(RENDERERS)).toEqual([...DRAWN_TYPES]);
    const degraded = { ...view(), schema: 2, drawable: false, type: 'question', text: 'Question: from a newer build' } as unknown as ComponentView;
    for (const html of [draw(degraded), draw(view({ type: 'chart' }))]) {
      expect(html).toContain('can’t show this card, so you see its text instead');
      expect(html).not.toContain('<fieldset');
    }
    expect(draw(degraded)).toContain('Question: from a newer build');
  });
});

describe('what a question card sends', () => {
  it('builds the answer for one option, several, and the person’s own words', () => {
    expect(answerOf(body, { choices: [1], own: false, other: '' })).toEqual({ choices: [1] });
    // one-choice questions take one option: a stale second pick is dropped
    expect(answerOf(body, { choices: [2, 0], own: false, other: '' })).toEqual({ choices: [0] });
    const several = { ...body, multiple: true, allowOther: true };
    expect(answerOf(several, { choices: [2, 0, 2], own: true, other: '  also log misses  ' })).toEqual({ choices: [0, 2], other: 'also log misses' });
    expect(answerOf(several, { choices: [1], own: false, other: 'typed but not chosen' })).toEqual({ choices: [1] });
    const own = { ...body, allowOther: true };
    expect(answerOf(own, { choices: [1], own: true, other: 'Something else' })).toEqual({ choices: [], other: 'Something else' });
    expect(answerOf(body, { choices: [], own: true, other: 'not allowed here' })).toEqual({ choices: [] });
    expect(answerOf(body, { choices: [9], own: false, other: '' })).toEqual({ choices: [] });
    expect(answerReady(body, { choices: [] })).toBe(false);
    expect(answerReady(body, { choices: [1] })).toBe(true);
    expect(answerReady(several, { choices: [0, 2], other: 'x' })).toBe(true);
  });

  it('labels the reply button with what will be sent', () => {
    expect(replyLabel(body, { choices: [] })).toBe('Reply');
    expect(replyLabel(body, { choices: [1] })).toBe('Reply with Move it to Redis');
    expect(replyLabel(body, { choices: [0, 2] })).toBe('Reply with 2 options');
    expect(replyLabel(body, { choices: [], other: 'x' })).toBe('Reply with your own answer');
    expect(replyLabel(body, { choices: [0], other: 'x' })).toBe('Reply with Keep the in-memory cache and your own answer');
    expect(replyLabel({ ...body, options: [{ label: 'L'.repeat(80) }, { label: 'b' }] }, { choices: [0] })).toBe(`Reply with ${'L'.repeat(47)}…`);
    expect(answerLabels(body, { choices: [0, 2], other: 'and\nlog it' })).toEqual(['Keep the in-memory cache', 'No cache', '“and log it”']);
  });

  it('mints a press id the route takes, and the same press again keeps it until the value changes', () => {
    const id = newInteractionId();
    expect(id).toMatch(INTERACTION_ID_RE);
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    let n = 0;
    const mint = () => `press-${++n}-abcdef`;
    const first = pressFor(undefined, { choices: [1] }, mint);
    // a double click, or a retry after a lost answer: the same interaction
    expect(pressFor(first, { choices: [1] }, mint)).toBe(first);
    const changed = pressFor(first, { choices: [2] }, mint);
    expect(changed.id).not.toBe(first.id);
    expect(pressFor(changed, { choices: [2], other: 'x' }, mint).id).not.toBe(changed.id);
    expect(replyRequest(4, first, { choices: [1] })).toEqual({ rev: 4, interactionId: 'press-1-abcdef', reply: 'answer', value: { choices: [1] } });
  });
});

describe('what a reply’s delivery reads as', () => {
  it('maps each delivery to its words, and offers Send again only for a reply never handed on', () => {
    const table = Object.fromEntries((['recorded', 'unsent', 'queued', 'submitted', 'acknowledged', 'failed', 'unknown', 'held', 'cancelled'] as const).map((s) => [s, [deliveryWords(s).words, deliveryWords(s).resend, deliveryWords(s).putBack]]));
    expect(table).toEqual({
      recorded: ['Saved, not sent', true, false], unsent: ['Saved, not sent', true, false], queued: ['Queued', false, false], submitted: ['Sending', false, false], acknowledged: ['Sent', false, false],
      failed: ['Failed', false, true], unknown: ['Delivery unknown', false, false], held: ['Held', false, true], cancelled: ['Cancelled', false, true],
    });
    expect(deliveryWords('unknown').explain).toMatch(/not sent again automatically/);
    expect(stateWord('open')).toBe('Open');
    expect(stateWord('answered')).toBe('Answered');
    expect(stateWord('withdrawn')).toBe('Withdrawn');
  });

  it('draws the answered card with its words: Send for a saved reply, the text and Put back for one that ended', () => {
    const sent = draw(answered('acknowledged'));
    expect(sent).toContain('You answered: <strong>Move it to Redis</strong>');
    expect(sent).toContain('>Sent<');
    expect(sent).not.toContain('<fieldset');
    expect(sent).not.toContain('Put back in composer');
    const saved = draw({ ...answered('unsent'), delivery: { state: 'unsent', note: 'The conversation is archived.' } } as ComponentView);
    expect(saved).toContain('Saved, not sent');
    expect(saved).toContain('The conversation is archived.');
    expect(saved).toMatch(/<button[^>]*>.*Send<\/button>/);
    const unknown = draw(answered('unknown'));
    expect(unknown).toContain('Delivery unknown');
    expect(unknown).not.toMatch(/>Send<\/button>/);
    for (const s of ['failed', 'held', 'cancelled'] as const) {
      const html = draw(answered(s));
      expect(html).toContain('Put back in composer');
      expect(html).toContain('[question 0b5e7f1c answered: options 2]');
      expect(html).toContain('cannot send it again');
    }
    // what was offered stays with the answered question, collapsed, the chosen one said in words
    expect(sent).toContain('<details class="cq-offered"><summary>3 options offered</summary>');
    expect(sent).toContain('<li class="cq-offered-item chosen"><span class="cq-offered-mark" aria-hidden="true">');
    expect(sent).toContain('Move it to Redis<span class="cq-chosen"> · your answer</span>');
    expect(sent).toContain('<span class="cq-detail">Survives a restart; one more service to run</span>');
    expect(sent.match(/· your answer/g)).toHaveLength(1);
    expect(sent).toContain('<span class="cq-label">No cache</span>');
    const own = draw(answered('acknowledged', { choices: [0], other: 'and log misses' }));
    expect(own).toContain('Your own words<span class="cq-chosen"> · your answer</span></span><span class="cq-detail">and log misses</span>');
    expect(lastAnswer(answered('queued'))).toEqual({ id: 'press-abc-123', value: { choices: [1] }, text: expect.stringContaining('Move it to Redis') });
  });
});

describe('a refusal of the reply route', () => {
  const current = answered('acknowledged');
  it('adopts the record another window answered, or the newer revision, and keeps the press only where nothing was recorded', () => {
    expect(replyOutcome(new ApiError('This question was already answered.', 409, 'ANSWERED', undefined, { current }))).toMatchObject({ kind: 'adopt', view: current, keepPress: false, message: expect.stringContaining('already answered') });
    const newer = view({ rev: 2 });
    expect(replyOutcome(new ApiError('This question changed since it was shown. Reload it.', 409, 'STALE', undefined, { current: newer }))).toMatchObject({ kind: 'adopt', view: newer, keepPress: true });
    expect(replyOutcome(new ApiError('This answer was already given with a different value.', 409, 'CONFLICT', undefined, { current }))).toMatchObject({ kind: 'adopt', keepPress: false });
  });
  it('shows a rule’s sentence or a Send refusal inline, with the card still open', () => {
    expect(replyOutcome(new ApiError('Pick one option.', 400, 'BAD_REQUEST'))).toEqual({ kind: 'inline', message: 'Pick one option.', keepPress: false });
    expect(replyOutcome(new ApiError('Too many messages are waiting in this conversation. Let one go through or cancel one first.', 503, 'UNAVAILABLE'))).toEqual({ kind: 'inline', message: 'Too many messages are waiting in this conversation. Let one go through or cancel one first.', keepPress: true });
    expect(replyOutcome(new ApiError('Archived sessions cannot receive messages.', 409, 'CONFLICT'))).toMatchObject({ kind: 'inline', keepPress: true });
    expect(replyOutcome(new TypeError('Failed to fetch'))).toMatchObject({ kind: 'inline', keepPress: true, message: expect.stringContaining('not recorded twice') });
  });
  it('keeps the newer of two views, the snapshot’s at the same revision, and redraws only for a change it shows', () => {
    const a = view({ rev: 2 }), b = view({ rev: 2, delivery: { state: 'queued' } } as Partial<ComponentView>);
    expect(newerView(a, b)).toBe(b);
    expect(newerView(view({ rev: 3 }), b)?.rev).toBe(3);
    expect(newerView(undefined, a)).toBe(a);
    expect(sameView(view(), view())).toBe(true);
    expect(sameView(view(), view({ rev: 2 }))).toBe(false);
    expect(sameView(answered('queued'), answered('acknowledged'))).toBe(false);
    expect(sameView(answered('queued'), { ...answered('queued'), delivery: { state: 'queued', note: 'Paused' } } as ComponentView)).toBe(false);
  });
});

describe('the open card', () => {
  // slice 2 (2026-12-01, Beautiful UI's ApprovalCard): the reply is the foot's one primary action, at its right, after the
  // sentence saying what it does; it was a quiet button before. What it sends, when it can be pressed and what describes it
  // are unchanged.
  it('is a named group with a legend, native radios, details as secondary text, and the reply as the foot’s one primary button', () => {
    const html = draw(view());
    expect(html).toContain('role="group" aria-label="Question from Claude, open"');
    expect(html).toContain('<legend class="cq-question">Which cache should the router use?</legend>');
    expect(html.match(/type="radio"/g)).toHaveLength(3);
    expect(html).toContain('<span class="cq-detail">Survives a restart; one more service to run</span>');
    expect(html).toContain('Asked by Claude');
    expect(html).not.toContain('From Lattice');
    expect(html).toMatch(/<button class="btn sm primary cq-reply" disabled=""/);
    expect(html.match(/<button class="[^"]*\bprimary\b/g)).toHaveLength(1);
    expect(html.indexOf('-note">Sends a message')).toBeLessThan(html.indexOf('cq-reply'));
    expect(html).toContain('Sends a message from you to Claude. Nothing else happens.');
    expect(html).toContain('aria-live="polite"');
    const several = draw(view({ body: { ...body, multiple: true, allowOther: true } }));
    expect(several.match(/type="checkbox"/g)).toHaveLength(4);
    expect(several).toContain('Your own answer');
    // the own answer is a row in the same list, "Something else…", its label kept for a screen reader; a square with a tick
    // where several may be picked
    expect(several).toMatch(/<div class="cq-option own"><span class="cq-mark"><input type="checkbox" id="([^"]+)-own"[^>]*\/><svg[^>]*cq-tick[\s\S]*?<label class="cq-label sr-only" for="\1-own">Your own answer<\/label><textarea class="cq-other" rows="1" maxLength="2000" aria-label="Your own answer, in your words" placeholder="Something else…">/);
    expect(several.match(/cq-tick/g)).toHaveLength(4);
    expect(html).not.toContain('cq-tick');
    expect(several).toContain('Pick at least one, or write your own answer.');
    // the reply button, disabled until something is picked, is described by that hint and by what it sends
    // (slice 2 review) a single choice draws no hint: its rings and "Something else…" already show it; the reply is then
    // described by what it sends. A rule the rows do not show ("Pick at least one") keeps its hint, which describes both.
    expect(html).not.toContain('Pick one.');
    expect(html).toContain('<fieldset class="cq-fieldset"><legend');
    expect(html).toMatch(/<button class="btn sm primary cq-reply" disabled="" aria-label="Reply" aria-describedby="[^" ]+-note"/);
    const hint = /<p class="cmp-note" id="([^"]+)">Pick at least one, or write your own answer\.<\/p>/.exec(several)?.[1];
    expect(hint).toBeTruthy();
    expect(several).toContain(`<fieldset class="cq-fieldset" aria-describedby="${hint}">`);
    expect(several).toMatch(new RegExp(`<button class="btn sm primary cq-reply" disabled="" aria-label="Reply" aria-describedby="${hint} [^"]+-note"`));
    expect(pickHint(body)).toBe('Pick one.');
    expect(pickHint({ ...body, multiple: true })).toBe('Pick at least one.');
    expect(pickHint({ ...body, allowOther: true })).toBe('Pick one, or write your own answer.');
  });
  it('draws a row from the snapshot’s record, and compares rows by revision and delivery only', () => {
    expect(renderToStaticMarkup(createElement(ComponentRow, { componentId: view().id, sessionId: 's1', view: view(), agentName: 'Claude', onPutBackText: () => undefined }))).toContain(`data-component="${view().id}"`);
    expect(renderToStaticMarkup(createElement(ComponentRow, { componentId: view().id, sessionId: 's1', view: undefined, agentName: 'Claude', onPutBackText: () => undefined }))).toContain('Loading the question…');
    const compare = (ComponentRow as unknown as { compare: (a: object, b: object) => boolean }).compare;
    const props = { componentId: view().id, sessionId: 's1', agentName: 'Claude', onPutBackText: () => undefined };
    // a new snapshot brings a new object of the same revision: the row does not draw again
    expect(compare({ ...props, view: view() }, { ...props, view: view() })).toBe(true);
    expect(compare({ ...props, view: view() }, { ...props, view: view({ rev: 2 }) })).toBe(false);
    expect(compare({ ...props, view: answered('queued') }, { ...props, view: answered('acknowledged') })).toBe(false);
  });
});

describe('the reply line under the person’s message', () => {
  it('reads the user event’s reply and says what it answers', () => {
    const ref = replyRefOf({ provenance: 'user', reply: { componentId: 'c', interactionId: 'press-1', reply: 'answer', value: { choices: [1] }, labels: ['Move it to Redis'] } });
    expect(ref).toMatchObject({ componentId: 'c', labels: ['Move it to Redis'] });
    expect(replyNote('Claude')).toBe('Answers Claude’s question');
    expect(replyBody(ref!)).toEqual({ labels: ['Move it to Redis'] });
    expect(replyBody({ componentId: 'c', interactionId: 'p', reply: 'answer', value: { choices: [], other: '  my words ' }, labels: [] })).toEqual({ labels: [], own: 'my words' });
    expect(replyRefOf({ provenance: 'user' })).toBeUndefined();
    expect(replyRefOf({ reply: { componentId: 1 } })).toBeUndefined();
  });
});
