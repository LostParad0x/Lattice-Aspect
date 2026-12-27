import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import type { CopyItem } from '../../session/replica.js';
import type { ProjectDatabase } from '../../store/database.js';
import { DiscussionFollower } from '../discussion.js';

// Package T1 (the first live run, 2026-11-22): a member's comment reached the host's log but never the host's page,
// since comments are log records and neither a document's text nor its record changed. The follower says which documents'
// comments or suggestions changed, from the host's log or a replica's copy, so the service can send the live message.

function log(): { database: ProjectDatabase; add: (type: string, payload: unknown) => void } {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE events (seq INTEGER PRIMARY KEY, type TEXT NOT NULL, body TEXT NOT NULL)');
  let seq = 0;
  return {
    database: { db } as unknown as ProjectDatabase,
    add: (type, payload) => { seq++; db.prepare('INSERT INTO events (seq, type, body) VALUES (?, ?, ?)').run(seq, type, JSON.stringify({ seq, type, payload })); },
  };
}
const item = (type: string, payload: unknown, cursor: string): CopyItem => ({ k: 'event', cursor, event: { type, payload } } as unknown as CopyItem);

describe('which documents a new comment or suggestion touched', () => {
  it('on the host: nothing old at the first look, then each document once, and only the four types', () => {
    const l = log(), f = new DiscussionFollower();
    l.add('doc.comment', { docId: 'doc_old' });
    expect(f.fromLog('sp_1', l.database)).toEqual([]);
    l.add('doc.comment', { docId: 'doc_a' });
    l.add('doc.comment.resolve', { docId: 'doc_a', threadId: 'th_1' });
    l.add('doc.suggest', { docId: 'doc_b' });
    l.add('room.message.post', { docId: 'doc_c' });
    l.add('doc.edit', { docId: 'doc_c' });
    expect(f.fromLog('sp_1', l.database).sort()).toEqual(['doc_a', 'doc_b']);
    expect(f.fromLog('sp_1', l.database)).toEqual([]);
    l.add('doc.suggestion.decide', { docId: 'doc_c' });
    expect(f.fromLog('sp_1', l.database)).toEqual(['doc_c']);
  });

  it("on a replica: from its copy's items, through a replaced copy, and nothing for a payload without a document", () => {
    const f = new DiscussionFollower();
    const first: CopyItem[] = [item('doc.comment', { docId: 'doc_old' }, 'c1')];
    expect(f.fromCopy('sp_1', first)).toEqual([]);
    first.push(item('doc.comment', { docId: 'doc_a' }, 'c2'), item('doc.comment', { nothing: true }, 'c3'), item('room.task.create', { docId: 'doc_x' }, 'c4'));
    expect(f.fromCopy('sp_1', first)).toEqual(['doc_a']);
    // a fresh snapshot replaced the items: the rest of the old array is read, then the new one from its start
    first.push(item('doc.suggest', { docId: 'doc_b' }, 'c5'));
    const second: CopyItem[] = [item('doc.comment.resolve', { docId: 'doc_c' }, 'c6')];
    expect(f.fromCopy('sp_1', second).sort()).toEqual(['doc_b', 'doc_c']);
    expect(f.fromCopy('sp_1', second)).toEqual([]);
  });

  it('a forgotten project starts again with nothing old', () => {
    const l = log(), f = new DiscussionFollower();
    expect(f.fromLog('sp_1', l.database)).toEqual([]);
    l.add('doc.comment', { docId: 'doc_a' });
    f.forget('sp_1');
    expect(f.fromLog('sp_1', l.database)).toEqual([]);
  });
});
