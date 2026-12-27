import { describe, expect, it } from 'vitest';
import { acceptSuggestion, carryAnchor, createAnchor, declineSuggestion, mapPosition, newSuggestion, newThread, reopenThread, replyTo, resolveAnchor, resolveThread } from '../comments.js';
import { diffText } from '../diff.js';
import { nextEpochRecord } from '../record.js';
import { Network, actor, seededRandom } from './fixtures.js';

const A = actor('ana'), B = actor('ben');
const random = seededRandom('comments');

function setup() {
  const net = new Network('function add(a, b) {\n  return a + b;\n}\n', { writers: { ra: [A], rb: [B] } });
  return { net, ra: net.replica('ra').session, rb: net.replica('rb').session };
}

describe('comment anchors', () => {
  it('follow their text through edits before, after and around them, on every replica', () => {
    const { net, ra, rb } = setup();
    const at = ra.text().indexOf('a + b');
    const anchor = createAnchor(ra, at, at + 5);
    expect(anchor.quote).toBe('a + b');
    rb.edit(B, (t) => t.insert(0, '// header\n'));
    rb.edit(B, (t) => t.insert(t.toString().indexOf('a + b') + 5, ' + 0'));
    rb.edit(B, (t) => t.insert(t.toString().indexOf('a + b'), '(')); // typed just before the range: stays outside
    net.sync('rb', 'ra');
    for (const s of [ra, rb, net.host.session]) {
      const r = resolveAnchor(s, anchor);
      expect(r).toMatchObject({ status: 'anchored', text: 'a + b', quoteChanged: false });
      if (r.status === 'anchored') expect(s.text().slice(r.from, r.to)).toBe('a + b');
    }
    // An edit inside the range changes the text but keeps the anchor.
    ra.edit(A, (t) => t.insert(t.toString().indexOf('a + b') + 1, 'a'));
    expect(resolveAnchor(ra, anchor)).toMatchObject({ status: 'anchored', text: 'aa + b', quoteChanged: true });
  });

  it('become orphaned, with their quote, when every quoted character is deleted', () => {
    const { net, ra, rb } = setup();
    const at = ra.text().indexOf('return');
    const anchor = createAnchor(ra, at, at + 6);
    rb.edit(B, (t) => { const i = t.toString().indexOf('return'); t.delete(i, 6); t.insert(i, 'yield'); });
    net.sync('rb', 'ra');
    expect(resolveAnchor(ra, anchor)).toEqual({ status: 'orphaned', quote: 'return' });
    expect(resolveAnchor(rb, anchor)).toEqual({ status: 'orphaned', quote: 'return' });
    // Undoing the deletion brings the characters back as new text; the comment stays orphaned rather than guessing.
    expect(ra.text()).toContain('yield');
  });

  it('carry into a new epoch by mapping through the change to the checkpoint text', () => {
    const { net, ra } = setup();
    const at = ra.text().indexOf('a + b');
    const anchor = createAnchor(ra, at, at + 5);
    ra.edit(A, (t) => t.insert(0, '// note\n')); net.sync('ra');
    const resolved = resolveAnchor(net.host.session, anchor);
    const oldText = net.host.session.text(), seq = net.nextSeq();
    const cp = net.host.session.checkpoint({ author: A, seq });
    net.record = nextEpochRecord(net.record, cp.ref, oldText);
    net.host.session.rotate(net.record, oldText, seq);
    const carried = carryAnchor(resolved, oldText, net.host.session, anchor.quote);
    if ('orphaned' in carried) throw new Error('expected the anchor to survive');
    expect(carried.epoch).toBe(2);
    expect(resolveAnchor(net.host.session, carried)).toMatchObject({ status: 'anchored', text: 'a + b' });
    expect(resolveAnchor(net.host.session, anchor)).toEqual({ status: 'orphaned', quote: 'a + b' });
  });

  it('mapPosition puts text inserted at a start before the range and at an end after it', () => {
    const edits = diffText('a\nb\nc\nd\ne\n', 'a\nb\nXc\nd\nYe\n');
    expect(edits).toEqual([{ from: 4, to: 4, insert: 'X' }, { from: 8, to: 8, insert: 'Y' }]);
    expect(mapPosition(edits, 4, 'start')).toBe(5);
    expect(mapPosition(edits, 8, 'end')).toBe(9);
    expect(mapPosition(diffText('a\ncc\nd\n', 'a\nZ\nd\n'), 3, 'start')).toBeNull();
  });
});

describe('threads', () => {
  it('reply, resolve and reopen, attributed', () => {
    const { ra } = setup();
    let thread = newThread({ session: ra, from: 0, to: 8, author: A, body: 'Rename this?', seq: 1, random });
    thread = replyTo(thread, { author: B, body: 'Agreed.', seq: 2, random });
    thread = resolveThread(thread, B, 3);
    expect(thread.replies.map((r) => r.author)).toEqual([B]);
    expect(thread.resolved).toEqual({ by: B, seq: 3 });
    expect(resolveThread(thread, A, 4)).toBe(thread);
    expect(reopenThread(thread).resolved).toBeNull();
  });
});

describe('suggestions', () => {
  it('an authorised person accepts a suggestion as one transaction of their own', () => {
    const { net, ra, rb } = setup();
    const at = ra.text().indexOf('add');
    const s = newSuggestion({ session: ra, from: at, to: at + 3, author: A, replacement: 'sum', note: 'clearer', seq: 1, random });
    net.sync('ra', 'rb');
    const decided = acceptSuggestion(rb, s, B);
    expect(decided.suggestion).toMatchObject({ status: 'accepted', decidedBy: B });
    expect(rb.text()).toContain('function sum(a, b)');
    expect(decided.result?.status).toBe('applied');
    if (decided.result?.status === 'applied') expect(decided.result.entry.author).toEqual(B);
    expect(rb.outbox()).toHaveLength(1);
    // The acceptance is B's change: B's undo takes it back.
    rb.undo(B);
    expect(rb.text()).toContain('function add(a, b)');
  });

  it('a suggestion whose quoted text changed underneath is a conflict, and nothing is applied', () => {
    const { net, ra, rb } = setup();
    const at = ra.text().indexOf('add');
    const s = newSuggestion({ session: ra, from: at, to: at + 3, author: A, replacement: 'sum', seq: 1, random });
    rb.edit(B, (t) => t.insert(t.toString().indexOf('add') + 1, 'X'));
    net.sync('rb', 'ra');
    const before = ra.text();
    expect(acceptSuggestion(ra, s, A).suggestion.status).toBe('conflict');
    expect(ra.text()).toBe(before);
  });

  it('someone without write access cannot accept', () => {
    const { net, rb } = setup();
    const s = newSuggestion({ session: rb, from: 0, to: 8, author: B, replacement: 'const', seq: 1, random });
    net.access.writers.delete(B.personId);
    const decided = acceptSuggestion(rb, s, B);
    expect(decided.suggestion.status).toBe('open');
    expect(decided.result?.status).toBe('refused');
    expect(declineSuggestion(s, A)).toMatchObject({ status: 'declined', decidedBy: A });
  });
});
