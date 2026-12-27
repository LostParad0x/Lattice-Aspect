import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { ComponentDeliveryState, ComponentView, QuestionBody } from '@shared/components';
import { deliveryWords, listSummary, pointerRevs, rowView, sendBlockOf, stranded } from '../components/model';
import { ComponentBody } from '../components/ComponentRow';

vi.mock('../managed-api', () => ({ managedApi: { component: vi.fn(), components: vi.fn(), replyComponent: vi.fn() }, sessionQuery: () => ({ refresh: () => undefined }) }));

/**
 * The review of the page half (2026-11-25): what needs the person stays findable when its row is not drawn, a row draws
 * the snapshot's record whenever it has one, an archived or held conversation shows a question read only, and a held,
 * failed or cancelled answer offers exactly one control the service really allows.
 */
const at = '2026-11-25T10:00:00.000Z';
const body: QuestionBody = { question: 'Which cache?', options: [{ label: 'Memory' }, { label: 'Redis', detail: 'Survives a restart' }, { label: 'None' }], multiple: false, allowOther: false };
let n = 0;
const id = () => `0b5e7f1c-1111-4222-8333-${String(++n).padStart(12, '0')}`;
const view = (over: Partial<ComponentView> = {}): ComponentView => ({ schema: 1, id: id(), type: 'question', v: 1, rev: 1, sessionId: 'a'.repeat(32), origin: { kind: 'agent', sessionId: 'a'.repeat(32), actionId: 'act', callId: 'c', tool: 'show_question', provider: 'claude' }, state: 'open', createdAt: at, updatedAt: at, body, sources: {}, refs: [], interactions: [], text: 'Question: Which cache?', speech: '', drawable: true, ...over } as ComponentView);
const answered = (state: ComponentDeliveryState, over: Partial<ComponentView> = {}) => view({ state: 'answered', rev: 3, interactions: [{ id: 'press-abc-123', kind: 'reply', reply: 'answer', by: 'person', at, value: { choices: [1] }, text: 'Answer to your question "Which cache?": Redis\n[question 0b5e7f1c answered: options 2]', status: 'sent', actionKey: 'component:x:press-abc-123', actionId: 'act2' }], delivery: { state }, ...over } as Partial<ComponentView>);
const draw = (v: ComponentView, extra: { blocked?: string; retryHold?: boolean } = {}) => renderToStaticMarkup(createElement(ComponentBody, { view: v, sessionId: 's1', agentName: 'Claude', onView: () => undefined, onPutBackText: () => undefined, ...extra }));

describe('what needs the person stays findable', () => {
  it('finds an open question or an unsent answer that has no row drawn, and nothing that has one or needs nothing', () => {
    const open = view(), drawnOpen = view(), saved = answered('recorded'), unsent = answered('unsent'), sent = answered('acknowledged'), failed = answered('failed');
    const drawn = new Set([drawnOpen.id]);
    expect(stranded([open, drawnOpen, saved, unsent, sent, failed], drawn).map((c) => c.id)).toEqual([open.id, saved.id, unsent.id]);
    expect(stranded([drawnOpen], drawn)).toEqual([]);
  });
  it('says the counts that matter in the list summary, leaving out a count of 0', () => {
    expect(listSummary(4, [view(), answered('unsent'), answered('acknowledged')])).toBe('4 questions in this conversation · 1 open · 1 answer not sent');
    expect(listSummary(1, [answered('acknowledged')])).toBe('1 question in this conversation');
    expect(listSummary(7, [view(), view(), answered('recorded'), answered('unsent')])).toBe('7 questions in this conversation · 2 open · 2 answers not sent');
  });
});

describe('which record a row draws', () => {
  it('prefers the snapshot record, drops a fetched copy once the snapshot holds it, and keeps a reply answer only while newer', () => {
    const snap = view({ rev: 2 }), fetched = view({ id: snap.id, rev: 1 });
    expect(rowView(snap, { view: fetched, from: 'fetch' }, 2)).toEqual({ view: snap, fetch: false, dropCopy: true });
    // a fetched copy is dropped even when it is newer: the snapshot's record is the one shown
    expect(rowView(snap, { view: view({ id: snap.id, rev: 5 }), from: 'fetch' }, 5)).toMatchObject({ view: snap, dropCopy: true });
    const reply = view({ id: snap.id, rev: 3, state: 'answered' });
    expect(rowView(snap, { view: reply, from: 'reply' }, 2)).toEqual({ view: reply, fetch: false, dropCopy: false });
    expect(rowView(view({ id: snap.id, rev: 3 }), { view: reply, from: 'reply' }, 3)).toMatchObject({ dropCopy: true, fetch: false });
  });
  it('without the snapshot record, shows its copy and reads it again only for a newer pointer revision', () => {
    const copy = view({ rev: 2 });
    expect(rowView(undefined, { view: copy, from: 'fetch' }, 2)).toEqual({ view: copy, fetch: false, dropCopy: false });
    expect(rowView(undefined, { view: copy, from: 'fetch' }, 3)).toEqual({ view: copy, fetch: true, dropCopy: false });
    expect(rowView(undefined, undefined, 1)).toEqual({ fetch: true, dropCopy: false });
  });
  it('reads the newest pointer revision of each component from the events', () => {
    const a = id(), b = id(), p = (c: string, rev: number) => ({ kind: 'state', detail: { aosComponent: { id: c, rev, type: 'question', state: 'open' } } });
    expect([...pointerRevs([p(a, 1), { kind: 'text' }, p(b, 1), p(a, 3), p(a, 2)])]).toEqual([[a, 3], [b, 1]]);
  });
});

describe('a conversation that cannot send now', () => {
  it('says why, in the conversation own words', () => {
    expect(sendBlockOf({ archivedAt: at })).toBe('This conversation is archived. The question can be answered after it is restored.');
    expect(sendBlockOf({ heldBy: { blocksSend: true, state: 'holding', label: 'Lives in the Claude app' } })).toBe('Lives in the Claude app: reply there, or archive it there and take it back to answer here.');
    expect(sendBlockOf({ heldBy: { blocksSend: true, state: 'released', label: 'Released by the Claude app' } })).toBe('Released by the Claude app. Take it back to answer from here.');
    expect(sendBlockOf({ heldBy: { blocksSend: false, state: 'open', label: 'x' } })).toBeUndefined();
    expect(sendBlockOf({})).toBeUndefined();
  });
  it('draws the open question read only, with no Reply, and a saved answer with no Send', () => {
    const line = 'This conversation is archived. The question can be answered after it is restored.';
    const open = draw(view(), { blocked: line });
    expect(open).not.toContain('cq-reply');
    expect(open).toContain(`<p class="cmp-note cq-blocked" role="note">${line}</p>`);
    expect(open).toMatch(/<fieldset class="cq-fieldset" disabled=""/);
    const saved = draw(answered('recorded'), { blocked: line });
    expect(saved).not.toMatch(/>Send<\/button>/);
    expect(saved).toContain(line);
    expect(draw(answered('recorded'))).toMatch(/>Send<\/button>/);
  });
});

describe('a held, failed or cancelled answer', () => {
  it('points a hold the conversation Retry takes to that Retry, and offers Put back for every other ending, never both', () => {
    expect(deliveryWords('held', true)).toMatchObject({ words: 'Held', retry: true, putBack: false, resend: false });
    expect(deliveryWords('held', false)).toMatchObject({ words: 'Held', retry: false, putBack: true });
    for (const s of ['failed', 'cancelled'] as const) { expect(deliveryWords(s, true)).toMatchObject({ retry: false, putBack: true }); expect(deliveryWords(s).explain).toMatch(/not delivered.*composer/); }
    const retry = draw(answered('held'), { retryHold: true });
    expect(retry).toContain('Click Retry on the held message under the conversation');
    expect(retry).not.toContain('Put back in composer');
    expect(retry).not.toContain('cq-putback-text');
    for (const [s, hold] of [['held', false], ['failed', true], ['cancelled', false]] as const) {
      const html = draw(answered(s), { retryHold: hold });
      expect(html).toContain('Put back in composer');
      expect(html).toContain('It was not delivered');
      expect(html).not.toContain('Use Retry');
    }
  });
});
