import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { RoomDelivery, RoomMessage } from '@shared/rooms';
import { IDENTITY_SLOTS, identity } from '@shared/identity';
import { forParticipant, groupTranscript, replyCounts, writingDeliveries } from '../transcript';

const at = '2026-10-10T20:00:00.000Z';
const user = (seq: number, recipients: string[], text = `request ${seq}`): RoomMessage => ({ seq, roomId: 'r', author: 'user', text, at, recipients });
const reply = (seq: number, author: string, replyTo: number): RoomMessage => ({ seq, roomId: 'r', author, text: `reply ${seq}`, at, replyTo, outcome: 'finished' });

describe('transcript grouping (2026-10-10)', () => {
  it('gathers parallel replies under the request they answer, even when other messages arrived between them', () => {
    const messages = [user(1, ['a', 'b', 'c']), reply(2, 'b', 1), user(3, ['a']), reply(4, 'a', 3), reply(5, 'a', 1), { seq: 6, roomId: 'r', author: 'system', kind: 'notice', text: 'note', at, recipients: ['c'] } as RoomMessage, reply(7, 'c', 1), reply(8, 'z', 0)];
    const g = groupTranscript(messages);
    expect(g.map(x => x.key)).toEqual(['r1', 'r3', 'n6', 'o8']);
    expect(g[0]!.replies.map(r => r.seq)).toEqual([2, 5, 7]);
    expect(g[1]!.replies.map(r => r.seq)).toEqual([4]);
    expect(g[3]).toMatchObject({ orphan: true });
    // One participant: requests addressed to it with its own replies only, and notices addressed to it.
    expect(forParticipant(g, 'a').map(x => [x.key, x.replies.map(r => r.seq)])).toEqual([['r1', [5]], ['r3', [4]]]);
    expect(forParticipant(g, 'c').map(x => x.key)).toEqual(['r1', 'n6']);
    expect(Object.fromEntries(replyCounts(messages))).toEqual({ a: 2, b: 1, c: 1, z: 1 });
  });

  it('open floor (2026-11-07): a reply to another participant\'s reply joins the request that started the exchange', () => {
    const messages = [user(1, ['a', 'b']), reply(2, 'a', 1), reply(3, 'b', 2), reply(4, 'a', 3), user(5, ['b']), reply(6, 'b', 5), reply(7, 'a', 6)];
    const g = groupTranscript(messages);
    expect(g.map(x => [x.key, x.replies.map(r => r.seq)])).toEqual([['r1', [2, 3, 4]], ['r5', [6, 7]]]);
    expect(forParticipant(g, 'a').map(x => [x.key, x.replies.map(r => r.seq)])).toEqual([['r1', [2, 4]], ['r5', [7]]]);
  });

  it('assignments are requests too; input order does not matter', () => {
    const assignment: RoomMessage = { seq: 1, roomId: 'r', author: 'system', kind: 'assignment', text: 'T1', at, recipients: ['a'], taskId: 't1' };
    expect(groupTranscript([reply(2, 'a', 1), assignment]).map(x => [x.key, x.replies.length])).toEqual([['r1', 1]]);
  });
});

describe('agent identity palette', () => {
  it('twelve stable slots: eight hues with their own shapes, then four outlined repeats; never the same hue and shape twice', () => {
    const slots = Array.from({ length: IDENTITY_SLOTS }, (_, i) => identity(i));
    expect(new Set(slots.map(s => `${s.color}|${s.shape}|${s.ring}`)).size).toBe(IDENTITY_SLOTS);
    expect(new Set(slots.slice(0, 8).map(s => s.color)).size).toBe(8);
    expect(identity(undefined)).toEqual(identity(0));
    expect(identity(13).slot).toBe(1);
  });

  // qa/ is gitignored and complete only in the main checkout (docs/STATE.md): a worktree without the audit skips this, by
  // name, where it used to fail on the missing file (cross-check of 2026-11-20, D2)
  const auditFile = path.resolve(__dirname, '../../../../qa/theme-audit.mjs');
  it.skipIf(!fs.existsSync(auditFile))('the theme audit knows every identity hue (so it never flags them, and only them)', () => {
    const audit = fs.readFileSync(auditFile, 'utf8');
    for (let i = 0; i < 8; i++) expect(audit).toContain(`'${identity(i).color}'`);
  });
});

describe('replies being written (package A, 2026-11-12)', () => {
  const delivery = (id: string, messageSeq: number, participantId: string, over: Partial<RoomDelivery> = {}): RoomDelivery => ({ id, roomId: 'r', messageSeq, participantId, sessionId: `s-${participantId}`, key: id, state: 'sending', actionId: `act-${id}`, createdAt: at, updatedAt: at, ...over });
  it('shows a live row for each turn in progress under its request, or under the reply that woke it, until its reply is posted', () => {
    const [g] = groupTranscript([user(1, ['a', 'b']), reply(2, 'a', 1)]);
    const list = [delivery('d1', 1, 'b'), delivery('d2', 2, 'c'), delivery('d3', 1, 'a', { state: 'finished', replySeq: 2 }), delivery('d4', 1, 'q', { actionId: undefined }), delivery('d5', 9, 'z'), delivery('d6', 1, 'y', { state: 'queued' })];
    expect(writingDeliveries(list, g!).map((d) => d.id)).toEqual(['d1', 'd2']);
    expect(writingDeliveries(list, g!, 'c').map((d) => d.id)).toEqual(['d2']);
    expect(writingDeliveries(list, { replies: [] })).toEqual([]);
  });
});
