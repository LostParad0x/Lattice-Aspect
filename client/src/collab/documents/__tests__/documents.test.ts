import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { DOC_FRAME, frameBytes, frameJson, fromB64url, readFrame, toB64url } from '@shared/collab/doc-live';
import { decodeCursor, encodeCursor, type LiveState } from '../live';
import { SYNC_WORDS, accessWords, liveWords, pathProblem } from '../words';

/**
 * The Documents tab's pure parts (package 4E): the socket's frames as both sides read them, a cursor carried as relative
 * positions that still point at the same text after an edit before it, the paths a person may name, and the save states
 * in words (saved here, sent and accepted are three different things). The live path itself is tested end to end with
 * two real engines in server/collab/doc-routes/__tests__/live-engines.test.ts.
 */

const base: LiveState = { status: 'live', sync: 'accepted', unsent: 0, writable: true, door: false, message: null, closedFor: null, generation: 0, peers: [], kept: null, retryAt: null };

describe('the live socket\'s frames', () => {
  it('reads what it wrote, bytes and JSON alike, and refuses a short or broken frame', () => {
    const raw = readFrame(frameBytes(DOC_FRAME.push, new Uint8Array([1, 2, 3])), false)!;
    expect([raw.kind, [...raw.bytes]]).toEqual([DOC_FRAME.push, [1, 2, 3]]);
    const j = readFrame(frameJson(DOC_FRAME.pulled, { sync: 'accepted' }, new Uint8Array([9])), true)!;
    expect([j.kind, j.json, [...j.bytes]]).toEqual([DOC_FRAME.pulled, { sync: 'accepted' }, [9]]);
    expect(readFrame(new Uint8Array([18, 0, 0, 0, 50, 1]), true)).toBeNull();
    expect(readFrame(new Uint8Array(0), false)).toBeNull();
    expect([...fromB64url(toB64url(new Uint8Array([0, 255, 128, 7])))!]).toEqual([0, 255, 128, 7]);
    expect(fromB64url('not base64!')).toBeNull();
  });
});

describe('a cursor', () => {
  it('stays on the same text when someone types before it', () => {
    const a = new Y.Doc(); a.getText('text').insert(0, 'the tide is high');
    const b = new Y.Doc(); Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
    const bytes = encodeCursor(a, a.getText('text'), { anchor: 4, head: 8 });
    b.getText('text').insert(0, 'Note: ');
    const c = decodeCursor('dev', toB64url(bytes))!;
    const at = (r: Y.RelativePosition | null) => Y.createAbsolutePositionFromRelativePosition(r!, b)!.index;
    expect(b.getText('text').toString().slice(at(c.anchor), at(c.head))).toBe('tide');
    expect(decodeCursor('dev', toB64url(new TextEncoder().encode('{"v":2}')))).toBeNull();
  });
});

describe('words', () => {
  it('names a project path or says what is wrong with it', () => {
    expect(pathProblem('docs/plan.md')).toBeNull();
    for (const bad of ['', '../x.md', 'C:/x.md', '/x.md', 'a\\b.md', 'a//b.md', 'a/./b']) expect(pathProblem(bad)).not.toBeNull();
  });
  it('tells saved here, sent and accepted apart, and says when nothing is sent yet or the connection dropped', () => {
    expect(new Set(Object.values(SYNC_WORDS).map((w) => w.label)).size).toBe(Object.keys(SYNC_WORDS).length);
    expect(liveWords({ ...base, unsent: 1 }).label).toBe('Not sent yet');
    expect(liveWords({ ...base, sync: 'saved-local' }).label).toBe('Saved on this PC');
    expect(liveWords({ ...base, sync: 'pending-sync' }).label).toBe('Sent, waiting for the host');
    expect(liveWords(base).label).toBe('Accepted by the host');
    expect(liveWords({ ...base, status: 'reconnecting', unsent: 2 })).toMatchObject({ label: 'Disconnected, reconnecting', detail: expect.stringContaining('sent once') });
    expect(liveWords({ ...base, status: 'closed', message: 'Taken over.' })).toMatchObject({ label: 'Closed', detail: 'Taken over.' });
    expect(accessWords({ writable: false, suggest: true, discuss: true, scopeId: 'project' })).toBe('You can comment and suggest · everyone in the project can read it');
  });
});
