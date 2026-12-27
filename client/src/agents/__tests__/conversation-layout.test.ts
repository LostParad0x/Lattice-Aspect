import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { REST_GAP, restDelta } from '../thread-scroll';

/**
 * The managed conversation's layout (slice 2 review, 2026-12-01): a script's scrollIntoView had scrolled the conversation
 * box itself (its header cut off, the floating composer lifted off the panel's foot). The rules that keep the
 * conversation fitted to its panel with the transcript as its only scroller, and the arithmetic that rests a waiting
 * request's decisions above the floating composer by scrolling the transcript alone.
 */
const read = (f: string) => fs.readFileSync(path.resolve(__dirname, '..', f), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const rule = (css: string, selector: string) => {
  const at = css.indexOf(`${selector} {`);
  return at < 0 ? '' : css.slice(at, css.indexOf('}', at));
};

describe('the conversation fits its panel and only the transcript scrolls', () => {
  const turn = read('turn.css'), managed = read('managed.css');
  it('sizes the thread and the transcript from the room left, never from the transcript’s content', () => {
    const thread = rule(turn, '.managed-conversation .tp-thread');
    expect(thread).toMatch(/flex: 1 1 0;/);
    expect(thread).toMatch(/min-height: 0;/);
    const transcript = rule(turn, ':is(html, [data-shell]) .managed-conversation .tp-thread > .managed-transcript.tp-transcript');
    expect(transcript).toMatch(/flex: 1 1 0;/);
    expect(transcript).toMatch(/min-height: 0;/);
  });
  it('clips the thread, the conversation and its boxes up to the panel body, so no script can scroll them', () => {
    expect(rule(turn, '.managed-conversation .tp-thread')).toMatch(/overflow: hidden;\s*overflow: clip;/);
    const boxes = /([^{}]*)\{\s*overflow: hidden;\s*overflow: clip;\s*\}/g;
    const selectors = [...turn.matchAll(boxes)].map((m) => m[1]!).join(',');
    for (const s of ['.managed-conversation.sw-fill', '.fr-ctab-body:has(> .managed-conversation)', '.fr-convo:has(> .fr-ctab-body > .managed-conversation)', '.sw-panel-body:has(']) expect(selectors).toContain(s);
  });
  it('bounds long conversation controls by the panel, leaving the thread and composer outside the scrollable header', () => {
    const spatial = read('../styles/spatial.css'), view = read('ManagedConversation.tsx');
    const native = spatial.slice(spatial.indexOf('@container native-conversation'), spatial.indexOf('.sw-convo .ag-convo {'));
    expect(rule(native, '.ag-convo.docked .ag-convo-head')).toMatch(/max-height: \d+cqh;\s*overflow: auto;/);
    expect(rule(native, '.ag-convo.docked .ag-composer')).toMatch(/max-height: \d+cqh;\s*overflow-y: auto;/);
    const compact = turn.slice(turn.indexOf('@container managed-thread'));
    expect(rule(compact, '.managed-conversation .managed-info')).toMatch(/max-height: \d+%;\s*overflow: auto;/);
    expect(view).toMatch(/<div className="managed-info">[\s\S]+?<\/div> : null\}\s*<RuntimeCustody snapshot=\{data\} \/>\s*\{warning/);
    expect(rule(turn, '.managed-conversation > .managed-custody')).toMatch(/flex: none;/);
    expect(rule(turn, '.managed-conversation > .managed-custody')).toMatch(/overflow: visible;/);
    expect(view.indexOf('className="managed-waiting"')).toBeLessThan(view.indexOf('className="tp-thread"'));
  });
  it('keeps no floor on the transcript while the waiting request is in the thread', () => {
    expect(managed).toContain('.managed-conversation:has(.managed-inline-request[open]:not(.tp-request) .rq) .managed-transcript { min-height: 72px; }');
    expect(managed).not.toMatch(/:has\(\.managed-inline-request\[open\] \.rq\) \.managed-transcript/);
  });
});

describe('a waiting request’s decisions rest above the floating composer', () => {
  const room = { top: 100, bottom: 900 }, dock = 180, floor = room.bottom - dock - REST_GAP;
  it('scrolls the transcript so the decisions’ foot sits the dock’s height and 16px above the transcript’s foot', () => {
    const foot = { top: 1150, bottom: 1200 };
    const d = restDelta(foot, room, dock);
    expect(foot.bottom - d).toBe(floor);
  });
  it('does nothing when they already rest there, and brings them down when they are above the top', () => {
    expect(restDelta({ top: 500, bottom: 540 }, room, dock)).toBe(0);
    expect(restDelta({ top: 40, bottom: 80 }, room, dock)).toBe(40 - (room.top + REST_GAP));
  });
  it('rests the foot above the dock even when the card is taller than the room', () => {
    const foot = { top: 300, bottom: 1700 };
    expect(foot.bottom - restDelta(foot, room, dock)).toBe(floor);
  });
  it('speaks in the transcript’s own pixels at a reading scale', () => {
    expect(restDelta({ top: 1150, bottom: 1200 }, room, dock, 1.25)).toBeCloseTo((1200 - floor) / 1.25, 6);
    expect(restDelta({ top: 1150, bottom: 1200 }, room, dock, 0)).toBe(1200 - floor);
  });
});
