import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { CollabPersonView } from '@shared/collab/api';
import type { GuestWork, OwnComputer, SharedWithMe } from '@shared/compute';
import { PersonRow, SharedCard, WorkList, canDo, ticksOf } from '../ComputersViews';
import { listWords, minutesSince } from '../words';

/**
 * The Computers tab (2026-12-22): sharing is a person at a time, computers and jobs ticked by their owner; the words say what
 * the other person can and can't reach; what runs for someone has Stop.
 */
const ROBIN = `pid1_${'t'.repeat(43)}`, SAM = `pid1_${'s'.repeat(43)}`;
const person = (personId: string, label: string, you = false) => ({ personId, label, you, status: 'active', role: 'contributor', devices: [] }) as unknown as CollabPersonView;
const people = new Map([[ROBIN, person(ROBIN, 'Robin', true)], [SAM, person(SAM, 'Sam')]]);
const own: OwnComputer[] = [{ id: 'pc', label: 'This PC', card: 'RTX 4080 SUPER', text: ['Strata'], pictures: true }, { id: 'my-workstation', label: 'my-workstation', card: 'Radeon AI PRO R9700', text: [], pictures: false }];
const row = (o: Partial<Parameters<typeof PersonRow>[0]> = {}) => renderToStaticMarkup(createElement(PersonRow, { person: people.get(SAM)!, people, me: ROBIN, own, onLet: () => undefined, ...o }));

describe('who may use your computers', () => {
  it('is nobody until the owner opens the row, and one press shares what is ticked', () => {
    expect(row()).toContain('Not shared');
    expect(row()).toContain('Share my computers…');
    const open = row({ startOpen: true });
    expect(open.match(/type="checkbox"/g)).toHaveLength(5);
    expect(open.match(/checked=""/g)).toHaveLength(5);
    expect(open).toContain('Share with Sam');
    expect(open).toContain('Now: pictures and video · Strata');
    expect(open).toContain('Now: nothing is set up or running there now');
    expect(open).toMatch(/can’t see your files or your screen/);
  });
  it('says what someone holds, with Change and Stop sharing', () => {
    const held = row({ held: { personId: SAM, jobs: ['video', 'picture'], computers: ['my-workstation'] } });
    expect(held).toContain('Pictures and Video on my-workstation.');
    expect(held).toContain('Stop sharing');
    expect(row({ held: { personId: SAM, jobs: ['text'], computers: ['one-that-is-gone'] } })).toContain('Text on no computer that is here now.');
  });
  it('ticks what a grant names now, and a computer added later only when its owner does', () => {
    expect(ticksOf(own)).toEqual(['pc', 'my-workstation']);
    expect(ticksOf(own, { personId: SAM, jobs: ['text'], computers: 'all' })).toEqual(['pc', 'my-workstation']);
    expect(ticksOf([...own, { id: 'new', label: 'new', text: [], pictures: false }], { personId: SAM, jobs: ['text'], computers: ['pc', 'gone'] })).toEqual(['pc']);
    expect(canDo(own[0]!)).toBe('pictures and video · Strata');
  });
});

describe('what runs, and what others share', () => {
  const work: GuestWork = { id: 'words-1', personId: SAM, kind: 'video', what: 'MiniMax H3', where: 'my-workstation', state: 'waiting', since: '2026-12-22T10:00:00.000Z' };
  it('names the person, the kind and how long, with Stop, and never what they asked for', () => {
    const html = renderToStaticMarkup(createElement(WorkList, { work: [work], people, me: ROBIN, busy: null, now: Date.parse('2026-12-22T11:05:00.000Z'), onStop: () => undefined }));
    expect(html).toContain('A video');
    expect(html).toContain('Sam');
    expect(html).toContain('MiniMax H3 on my-workstation · for 1 h 5 min');
    expect(html).toContain('Waiting');
    expect(html).toContain('Stop');
    expect(renderToStaticMarkup(createElement(WorkList, { work: [], people, me: ROBIN, busy: null, onStop: () => undefined }))).toContain('Nothing is running for anyone.');
  });
  it('says what is there for the jobs that are shared, and why one can’t be reached', () => {
    const item: SharedWithMe = { computeId: 'sc_1', personId: ROBIN, jobs: ['text', 'picture'], state: 'ready', offer: { places: [{ id: 'a', label: 'my-workstation', ready: true, busy: true, card: 'Radeon AI PRO R9700' }], text: [{ id: 'b', label: 'Strata', model: 'qwen4-35b.gguf', context: 262144 }] } };
    const card = (i: SharedWithMe, me = SAM) => renderToStaticMarkup(createElement(SharedCard, { item: i, people, me }));
    expect(card(item)).toContain('You may use their computers for text and pictures.');
    expect(card(item)).toContain('Busy now: yours would wait.');
    expect(card(item)).toContain('qwen4-35b.gguf, 256k context');
    expect(card({ ...item, offer: { places: [], text: [] } })).toContain('No model is running there now. Nothing there makes pictures or video now.');
    expect(card({ ...item, state: 'away', detail: 'That computer cannot be reached now.', offer: undefined })).toMatch(/Can’t be reached.*That computer cannot be reached now\./);
    expect(card(item, ROBIN)).toContain('Your other PC');
  });
  it('counts and lists in words', () => {
    expect([listWords([]), listWords(['a']), listWords(['a', 'b', 'c'])]).toEqual(['', 'a', 'a, b and c']);
    expect(minutesSince('not a date', 0)).toBe('since less than a minute ago');
  });
});
