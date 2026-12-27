import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import type { LogEvent } from '../../../../shared/collab/protocol.js';
import { readEventsOfTypes, lastEventSeq } from '../event-reads.js';
import { ProjectStore } from '../project-store.js';
import { RoomRows, type RoomRow } from '../room-rows.js';

/**
 * Package 3B's additions to the store: the room's rows (a derived cache on the project's own database, tables made with
 * IF NOT EXISTS) and reading the log by event type. Nothing existing in the store changed; these tests use only the new
 * parts and the store's public opening.
 *
 * Caps: temporary folders only, every store closed in afterEach; no process, no network.
 */

const PID = `sp_${'3b'.repeat(16)}`;
const open: ProjectStore[] = [];
afterEach(() => { for (const s of open.splice(0)) s.close(); });

async function store(root = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'collab-3b-rows-')), 'collab')): Promise<{ s: ProjectStore; root: string }> {
  const s = await ProjectStore.open(root, PID);
  open.push(s);
  return { s, root };
}

const msg = (id: string, pos: number, over: Partial<RoomRow> = {}): RoomRow => ({ kind: 'message', id, scope: 'project', conv: 'main', parent: null, author: 'pid1_a', pos, at: 1000 + pos, deleted: false, mine: false, tag: null, body: JSON.stringify({ text: id }), ...over });

function fakeEvent(seq: number, type: string): LogEvent {
  return {
    seq, projectId: PID, incarnationId: `inc_${'0'.repeat(32)}`, epoch: 1, type, commandKey: `d/c${seq}#${'0'.repeat(64)}`, commandHash: '0'.repeat(64), causationId: null,
    prevHash: null, actor: { personId: 'pid1_x', deviceId: 'd', delegationSeq: 1, delegationNotAfter: null }, target: { type: 't', id: String(seq) }, revision: 1, scopeId: 'project',
    audience: null, withdrawFrom: null, issuedAt: seq, payload: { n: seq }, hash: String(seq).padStart(64, '0'),
  };
}

describe('the room\'s rows', () => {
  it('keeps one row per record, pages conversations and threads, counts unread, mentions and thread sizes', { timeout: 10_000 }, async () => {
    const { s } = await store();
    const rows = new RoomRows(s.database);
    expect(rows.insertNew(msg('m1', 1))).toBe(true);
    // a duplicate never replaces the first
    expect(rows.insertNew(msg('m1', 9, { body: '"other"' }))).toBe(false);
    expect(rows.get('message', 'm1')!.pos).toBe(1);
    rows.insertNew(msg('m2', 2, { author: 'pid1_b', mine: true }));
    rows.insertNew(msg('r1', 3, { parent: 'm1', author: 'pid1_b' }));
    rows.insertNew(msg('r2', 4, { parent: 'm1', author: 'pid1_b', deleted: true }));
    rows.insertNew(msg('m3', 5, { conv: 'other', scope: 'secret', author: 'pid1_b', mine: true }));
    expect(rows.roots('main', Number.MAX_SAFE_INTEGER, 10).map((r) => r.id)).toEqual(['m2', 'm1']);
    expect(rows.roots('main', 2, 10).map((r) => r.id)).toEqual(['m1']);
    expect(rows.replies('m1', 0, 10).map((r) => r.id)).toEqual(['r1', 'r2']);
    expect(rows.threadSizes(['m1', 'm2'])).toEqual(new Map([['m1', { replies: 1, lastAt: 1003 }]]));
    expect(rows.unread('main', 0, 'pid1_a')).toEqual({ unread: 2, mentions: 1 });
    expect(rows.unread('main', 2, 'pid1_a')).toEqual({ unread: 1, mentions: 0 });
    expect(rows.mentions(Number.MAX_SAFE_INTEGER, 10).map((r) => r.id)).toEqual(['m3', 'm2']);
    expect(rows.conversationSizes()).toEqual(new Map([['main', { messages: 3, lastAt: 1003 }], ['other', { messages: 1, lastAt: 1005 }]]));
    expect(rows.update('message', 'm2', { deleted: true, mine: false })).toBe(true);
    expect(rows.update('message', 'nope', { deleted: true })).toBe(false);
    expect(rows.unread('main', 0, 'pid1_a')).toEqual({ unread: 1, mentions: 0 });
    // a scope taken away takes its rows
    expect(rows.deleteOutside(['project'])).toBe(1);
    expect(rows.get('message', 'm3')).toBeNull();
    rows.setState('pos', '5');
    expect(rows.state('pos')).toBe('5');
    rows.setState('pos', null);
    expect(rows.state('pos')).toBeNull();
  });

  it('survives a reopen, bounds rows and messages, and reads as empty on a read-only database that never had it', { timeout: 10_000 }, async () => {
    const { s, root } = await store();
    const rows = new RoomRows(s.database);
    for (let i = 1; i <= 10; i++) rows.insertNew(msg(`m${i}`, i));
    rows.insertNew({ ...msg('t1', 11), kind: 'task', tag: 'open' });
    expect(rows.trimMessages(4)).toBe(6);
    expect(rows.roots('main', Number.MAX_SAFE_INTEGER, 100).map((r) => r.id)).toEqual(['m10', 'm9', 'm8', 'm7']);
    expect(rows.after('task', 0, 10, 'open').map((r) => r.id)).toEqual(['t1']);
    expect(() => rows.insertNew(msg('big', 20, { body: 'x'.repeat(300 * 1024) }))).toThrow(/larger than a device keeps/);
    s.close(); open.splice(open.indexOf(s), 1);
    const again = (await store(root)).s;
    expect(new RoomRows(again.database).roots('main', Number.MAX_SAFE_INTEGER, 100).length).toBe(4);
    again.close(); open.splice(open.indexOf(again), 1);

    // a database a newer build wrote (read-only here) and that never had the room's tables: reads are empty, nothing is made
    const other = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'collab-3b-ro-')), 'collab');
    const fresh = (await store(other)).s;
    const dbPath = fresh.database.paths.db;
    fresh.close(); open.splice(open.indexOf(fresh), 1);
    const raw = new DatabaseSync(dbPath);
    raw.exec('PRAGMA user_version = 99');
    raw.close();
    const ro = (await store(other)).s;
    expect(ro.readOnly).toBe(true);
    const roRows = new RoomRows(ro.database);
    expect([roRows.present, roRows.get('message', 'm1'), roRows.roots('main', 10, 10), roRows.state('pos')]).toEqual([false, null, [], null]);
    const check = new DatabaseSync(dbPath, { readOnly: true });
    expect(check.prepare("SELECT name FROM sqlite_master WHERE name = 'room_rows'").get()).toBeUndefined();
    check.close();
  });
});

describe('reading the log by event type', () => {
  it('reads only the types asked for, after a sequence, oldest first, a page at a time', { timeout: 10_000 }, async () => {
    const { s } = await store();
    const types = ['project.create', 'room.message.post', 'resource.declare', 'room.task.create', 'room.message.post'];
    types.forEach((type, i) => s.log.commit({ outcome: { commandKey: `d/c${i + 1}`, commandHash: '0'.repeat(64), basisSeq: 0, outcome: { status: 'accepted', commandKey: `d/c${i + 1}`, seq: i + 1, eventHash: '0'.repeat(64), target: { type: 't', id: String(i + 1) }, revision: 1 } }, event: fakeEvent(i + 1, type) }));
    expect(readEventsOfTypes(s.database, ['room.message.post', 'room.task.create'], 0, 10).map((e) => e.seq)).toEqual([2, 4, 5]);
    expect(readEventsOfTypes(s.database, ['room.message.post', 'room.task.create'], 2, 1).map((e) => e.seq)).toEqual([4]);
    expect(readEventsOfTypes(s.database, ['room.message.post'], 5, 10)).toEqual([]);
    expect(readEventsOfTypes(s.database, [], 0, 10)).toEqual([]);
    expect(() => readEventsOfTypes(s.database, Array.from({ length: 65 }, (_, i) => `t${i}`), 0, 10)).toThrow(RangeError);
    expect(lastEventSeq(s.database)).toBe(5);
  });
});
