import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { PendingRequest, RuntimeQuestion } from '@shared/unified';
import { RUNTIME_DECISIONS } from '@shared/unified';
import { autoAdvance, decisionLabel, pickAfter, requestAnswers, requestReady, requestValue, stepOf, type RequestPicks } from '../components/request-model';
import { RequestCard } from '../components/RequestCard';
import { RequestFace } from '../components/RequestFace';

vi.mock('../managed-api', () => ({ managedApi: { answer: vi.fn() }, sessionQuery: () => ({ refresh: () => undefined }) }));

/**
 * The request card's new face (Phase 2, 2026-11-25): a request's questions drawn with the question component's form
 * elements, the card marked as a paused turn with the time left from its own deadline, and what it sends unchanged: one
 * string per question touched, in the order touched, as the text box before sent it.
 */
const single: RuntimeQuestion = { id: 'cache', question: 'Which cache?', options: ['Memory', 'Redis', 'None'] };
const multi: RuntimeQuestion = { id: 'checks', question: 'Which checks?', options: ['Typecheck', 'Lint', 'Tests'], multiple: true };
const text: RuntimeQuestion = { id: 'why', question: 'Why?', options: [] };
const optional: RuntimeQuestion = { id: 'note', question: 'Anything else?', options: [], optional: true };
const request = (over: Partial<PendingRequest> = {}): PendingRequest => ({ id: 'r1', sessionId: 's1', actionId: 'a1', nativeId: 'n1', nativeTurnId: 't1', itemId: 'i1', generation: 'g', argsDigest: 'd'.repeat(64), policyVersion: 3, binding: 'b'.repeat(64), kind: 'approval', title: 'Claude wants to run Bash', detail: 'npm test', scope: 'This turn', questions: [], decisions: ['allow-once', 'allow-turn', 'deny', 'cancel'], state: 'pending', createdAt: new Date().toISOString(), ...over });
const draw = (r: PendingRequest) => renderToStaticMarkup(createElement(RequestCard, { request: r, refresh: () => undefined }));
/** Every button's text, in order, with whether it is disabled. */
const buttons = (html: string) => [...html.matchAll(/<button([^>]*)>([^<]*)<\/button>/g)].map((m) => `${m[2]}${/ disabled=""/.test(m[1]!) ? ' (disabled)' : ''}`);
const touch = (picks: RequestPicks, q: RuntimeQuestion, c: Parameters<typeof pickAfter>[2]): RequestPicks => ({ ...picks, [q.id]: pickAfter(q, picks[q.id], c) });

describe('what a request sends', () => {
  it('sends one string per question touched, in the order touched, as the text box did', () => {
    expect(requestAnswers([single], {})).toEqual({});
    let p: RequestPicks = {};
    p = touch(p, text, { text: '  because  ' });
    p = touch(p, single, { option: 1, on: true });
    expect(requestAnswers([single, text], p)).toEqual({ why: ['  because  '], cache: ['Redis'] });
    expect(Object.keys(requestAnswers([single, text], p))).toEqual(['why', 'cache']);
    // several picked: the labels in the request's order, joined as one typed "A, B" was, with the person's own words last
    let m: RequestPicks = {};
    m = touch(m, multi, { option: 2, on: true });
    m = touch(m, multi, { option: 0, on: true });
    expect(requestAnswers([multi], m)).toEqual({ checks: ['Typecheck, Tests'] });
    m = touch(m, multi, { text: 'Build' });
    expect(requestAnswers([multi], m)).toEqual({ checks: ['Typecheck, Tests, Build'] });
  });
  it('sends a single question the option or the person\'s own words, never both, and an emptied one as an empty string', () => {
    let p: RequestPicks = touch({}, single, { option: 0, on: true });
    p = touch(p, single, { text: 'Disk' });
    expect(requestValue(single, p.cache)).toBe('Disk');
    expect(p.cache!.choices).toEqual([]);
    p = touch(p, single, { option: 2, on: true });
    expect(requestValue(single, p.cache)).toBe('None');
    // a question touched and then emptied sends [''], as a text box typed in and cleared did
    let q: RequestPicks = touch({}, text, { text: 'x' });
    q = touch(q, text, { text: '' });
    expect(requestAnswers([text], q)).toEqual({ why: [''] });
  });
  it('lets Send answer be pressed only when every required question has something in it', () => {
    expect(requestReady([single, optional], {})).toBe(false);
    expect(requestReady([single, optional], touch({}, single, { option: 0, on: true }))).toBe(true);
    expect(requestReady([text], touch({}, text, { text: '   ' }))).toBe(false);
    expect(requestReady([optional], {})).toBe(true);
  });
  it('keeps every decision label as it was', () => {
    expect(RUNTIME_DECISIONS.map(decisionLabel)).toEqual(['Allow once', 'Allow for this reply', 'Allow for this task', 'Allow for this Team Run', 'Always allow for this agent', 'Deny', 'Cancel request', 'Send answer']);
  });
});

describe('the card', () => {
  it('marks a waiting approval as a paused turn, with no time limit, and keeps its decisions in order', () => {
    const html = draw(request());
    expect(html).toContain('The agent is paused until you decide.');
    expect(html).not.toMatch(/left\.|minute|expire/i);
    expect(html).toContain('Needs you');
    expect(html).toContain('role="group"');
    expect(html).toMatch(/aria-label="Approval needed: Claude wants to run Bash\. The agent is paused until you decide\."/);
    expect(buttons(html)).toEqual(['Allow once', 'Allow for this reply', 'Deny', 'Cancel request']);
    expect(html).not.toContain('<input');
  });
  it('keeps a short scope on the header row and gives one with a path its own line, breaking after each separator', () => {
    const short = draw(request({ scope: 'This action only' }));
    expect(short).toContain('<span class="rq-scope">This action only</span>');
    expect(short).not.toContain('rq-scope-line');
    const long = draw(request({ scope: 'Runs in C:\\Dev\\app\\src (not the agent\u2019s own folder)' }));
    expect(long).not.toContain('class="rq-scope"');
    expect(long).toContain('<p class="rq-scope-line">Runs in C:\\<wbr/>Dev\\<wbr/>app\\<wbr/>src (not the agent’s own folder)</p>');
    // its own line comes after the header and before the paused line, in the card's fixed top
    expect(long.indexOf('rq-scope-line')).toBeGreaterThan(long.indexOf('</header>'));
    expect(long.indexOf('rq-scope-line')).toBeLessThan(long.indexOf('rq-paused'));
  });
  it('draws a single-choice question as radio rows in a labelled group, with the own-answer row, and waits for an answer', () => {
    const html = draw(request({ kind: 'input', title: 'Claude asks', detail: '', questions: [single], decisions: ['answer', 'deny', 'cancel'] }));
    expect(html).toContain('The agent is paused until you answer.');
    expect(html).toMatch(/<fieldset class="cq-fieldset" aria-describedby="[^"]+-how"><legend class="cq-question">Which cache\?<\/legend>/);
    expect(html.match(/type="radio"/g)).toHaveLength(4);
    expect(html).not.toContain('type="checkbox"');
    expect(html).toContain('Pick one, or write your own answer.');
    expect(html).toContain('Your own answer');
    expect(html).not.toContain('<datalist');
    expect(buttons(html)).toEqual(['Send answer (disabled)', 'Deny', 'Cancel request']);
  });
  it('draws a question that takes several as checkbox rows, and one with no options as a labelled text field', () => {
    const html = draw(request({ kind: 'input', questions: [multi, text, optional], decisions: ['answer', 'cancel'] }));
    expect(html.match(/type="checkbox"/g)).toHaveLength(4);
    expect(html).toContain('Pick at least one, or write your own answer.');
    expect(html).toMatch(/<label class="cq-question" for="([^"]+)">Why\?<\/label><input id="\1" type="text"/);
    expect(html).toContain('You may leave it empty.');
  });
  it('once answered, says what was sent and no longer says the agent is paused', () => {
    const html = draw(request({ kind: 'input', state: 'sent', questions: [single], decisions: ['answer'], response: { decision: 'answer', answers: { cache: ['Redis'] } } }));
    expect(html).not.toContain('paused');
    expect(html).toContain('You answered: <strong>Redis</strong>');
    expect(html).toContain('You answered. Sent. Waiting for the agent to confirm it has it.');
    expect(buttons(html)).toEqual([]);
  });
});

describe('what became of a request, in plain words', () => {
  const RAW = /\b(resolved|responding|pending|unknown|allow-once|allow-turn|native receipt)\b/;
  /** The card's words, outside the binding details (which keep the record's facts) and the class names. */
  const words = (html: string) => html.replace(/<details class="rq-binding">[\s\S]*?<\/details>/, '').replace(/<[^>]+>/g, ' ');
  it('says what the person decided and where it stands, never a raw state name', () => {
    const cases: Array<[Partial<PendingRequest>, string, string]> = [
      [{ state: 'resolved', response: { decision: 'allow-once' } }, 'Done', 'You allowed it once. The agent has it.'],
      [{ state: 'resolved', response: { decision: 'allow-turn' } }, 'Done', 'You allowed it for this turn. The agent has it.'],
      [{ state: 'resolved', response: { decision: 'deny' } }, 'Done', 'You denied it. The agent has it.'],
      [{ state: 'resolved', response: { decision: 'cancel' } }, 'Done', 'You cancelled the request. The agent has it.'],
      [{ state: 'resolved' }, 'Done', 'The agent went on. No answer from this card was recorded.'],
      [{ state: 'responding', response: { decision: 'deny' } }, 'Sending', 'You denied it. Sending it now.'],
      [{ state: 'cancelled' }, 'Cancelled', 'The request ended before it was answered, because its reply stopped.'],
      [{ state: 'unknown', response: { decision: 'allow-once' } }, 'Unknown', 'You allowed it once. Whether the agent received it is not known, and it is not sent again.'],
      [{ state: 'expired' }, 'Ended', 'It ended without an answer, and its reply is over, so it can’t be answered now.'],
    ];
    for (const [over, chip, line] of cases) {
      const html = draw(request(over));
      expect(html, line).toContain(`>${chip}</span>`);
      expect(html, line).toContain(line);
      expect(words(html), line).not.toMatch(RAW);
      expect(buttons(html), line).toEqual([]);
    }
  });
  it('draws an old pending record whose 15-minute deadline passed long ago as waiting, with its answer controls', () => {
    // written before 2026-11-25, when the app set expiresAt: the service takes its answer now, so the card offers it
    const old = request({ kind: 'input', questions: [single, text], decisions: ['answer', 'cancel'], expiresAt: '2026-11-01T00:00:00.000Z' });
    const html = draw(old);
    expect(html).toContain('The agent is paused until you answer.');
    expect(html).toContain('>Needs you</span>');
    // two questions (slice 2): the first is shown with Continue in Send answer's place until every required question has
    // something in it; Send answer is on the last question, waiting as before (its stepping is in request-card-drive)
    expect(buttons(html)).toEqual(['Continue (disabled)', 'Cancel request']);
    expect(buttons(face(old, 1))).toEqual(['Send answer (disabled)', 'Cancel request']);
    expect(html.match(/type="radio"/g)).toHaveLength(4);
    expect(html).not.toMatch(/expire/i);
  });
});

/** RequestFace at a step, as RequestCard draws it (the card itself always starts at the first question). */
const face = (r: PendingRequest, step = 0, picks: RequestPicks = {}) => renderToStaticMarkup(createElement(RequestFace, { request: r, name: 'rq', picks, step }));

describe('the anatomy (slice 2, 2026-12-01: Beautiful UI’s ApprovalCard)', () => {
  it('makes the title the heading and draws what would run right under it, whole, in its own block', () => {
    const long = 'npm run build && '.repeat(60);
    const html = draw(request({ detail: long }));
    expect(html).toMatch(/<div class="cmp-body"><p class="rq-title">Claude wants to run Bash<\/p><pre class="rq-detail">/);
    expect(html).toContain(`<pre class="rq-detail">${long.replace(/&/g, '&amp;')}</pre>`);
  });
  it('draws the decisions in their order, the allowing one the primary, and keeps the binding where it was', () => {
    const html = draw(request());
    expect(html).toContain('<div class="rq-actions dq-actions dq-from-right">');
    expect(html.match(/<button type="button" class="btn sm primary"[^>]*>([^<]*)</)?.[1]).toBe('Allow once');
    expect(html.match(/\bprimary\b/g)).toHaveLength(1);
    expect(html).toContain('<details class="rq-binding"><summary>Request binding</summary><div class="faint">Policy 3 · turn t1</div><code>' + 'd'.repeat(64) + '</code></details>');
    // an input request: Send answer is the primary, as before
    expect(draw(request({ kind: 'input', questions: [single], decisions: ['answer', 'deny', 'cancel'] })).match(/<button type="button" class="btn sm primary"[^>]*>([^<]*)</)?.[1]).toBe('Send answer');
  });
  it('shows one of several questions at a time, keeping every one in the page, with a counter and Previous and Next', () => {
    const r = request({ kind: 'input', questions: [single, multi, text], decisions: ['answer', 'cancel'] });
    const first = face(r, 0);
    expect(first.match(/<div class="dq-pane"( hidden="")?>/g)).toEqual(['<div class="dq-pane">', '<div class="dq-pane" hidden="">', '<div class="dq-pane" hidden="">']);
    expect(first).toContain('Which checks?');
    expect(first).toMatch(/<span class="dq-count" aria-live="polite"><span class="sr-only">Question <\/span><span class="dq-digit" data-dir="up">1<\/span><span aria-hidden="true">\/<\/span><span class="sr-only"> of <\/span>3<\/span>/);
    expect(first).toMatch(/<button type="button" class="dq-step-btn" aria-label="Previous question" disabled="">/);
    expect(first).toMatch(/<button type="button" class="dq-step-btn" aria-label="Next question">/);
    const lastStep = face(r, 2);
    expect(lastStep.match(/<div class="dq-pane"( hidden="")?>/g)).toEqual(['<div class="dq-pane" hidden="">', '<div class="dq-pane" hidden="">', '<div class="dq-pane">']);
    expect(lastStep).toMatch(/aria-label="Next question" disabled="">/);
    expect(buttons(lastStep)).toEqual(['Send answer (disabled)', 'Cancel request']);
    // a step out of range is the nearest question
    expect(face(r, 9)).toBe(lastStep);
    // one question: no stepper, no pane
    const one = draw(request({ kind: 'input', questions: [single], decisions: ['answer', 'cancel'] }));
    expect(one).not.toContain('dq-stepper');
    expect(one).not.toContain('dq-pane');
  });
  it('offers Continue once the shown question has something in it, Skip on an optional one left empty, and Send answer whenever it could be pressed', () => {
    const r = request({ kind: 'input', questions: [optional, single], decisions: ['answer', 'cancel'] });
    expect(buttons(face(r, 0))).toEqual(['Continue (disabled)', 'Skip', 'Cancel request']);
    const wrote = { note: { choices: [], own: true, other: 'hi' } };
    expect(buttons(face(r, 0, wrote))).toEqual(['Continue', 'Cancel request']);
    // every required question answered: Send answer stands in its place on any question, enabled
    const ready = { cache: { choices: [1], own: false, other: '' } };
    expect(buttons(face(r, 0, ready))).toEqual(['Send answer', 'Cancel request']);
    // once answered, every question and what was sent, no stepper
    const sent = draw(request({ kind: 'input', state: 'sent', questions: [single, text], decisions: ['answer'], response: { decision: 'answer', answers: { cache: ['Redis'], why: ['fast'] } } }));
    expect(sent).not.toContain('dq-stepper');
    expect(sent).toContain('You answered: <strong>Redis</strong>');
    expect(sent).toContain('You answered: <strong>fast</strong>');
  });
  it('moves to the next question by itself only for an option chosen on the shown single-choice question that is not the last', () => {
    const qs = [single, multi, text];
    expect(autoAdvance(qs, single, { option: 1, on: true }, 0)).toBe(true);
    expect(autoAdvance(qs, single, { option: 1, on: false }, 0)).toBe(false);
    expect(autoAdvance(qs, single, { text: 'mine' }, 0)).toBe(false);
    expect(autoAdvance(qs, single, { own: true }, 0)).toBe(false);
    expect(autoAdvance(qs, multi, { option: 0, on: true }, 1)).toBe(false);
    expect(autoAdvance(qs, single, { option: 0, on: true }, 1)).toBe(false);
    expect(autoAdvance([multi, single], single, { option: 0, on: true }, 1)).toBe(false);
    expect(stepOf({ id: 'r1', step: 2, dir: 'up' }, 'r1')).toBe(2);
    expect(stepOf({ id: 'r1', step: 2, dir: 'up' }, 'r2')).toBe(0);
  });
});
