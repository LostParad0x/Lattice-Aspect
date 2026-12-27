import type { LogEvent } from '../../../shared/collab/protocol.js';
import type { ProjectDatabase } from './database.js';

/**
 * Reading a project's log by event type (package 3B, an addition to package 1C's store; nothing existing changed). The
 * room's engine service rebuilds and follows its records from the log on the host, and needs only its own types: this
 * reads them after a sequence, oldest first, a page at a time, without parsing every other event's body. The scan is over
 * the sequence's primary key with the type compared in SQLite; the events table has no index on type, and adding one
 * would be a schema change, so a long range with few matches still walks the range (3B.md, "Not done").
 */

/** At most this many types in one read (the room has sixteen). */
export const EVENT_TYPES_MAX = 64;

/** Events whose type is one of `types`, with a sequence above `afterSeq`, oldest first, at most `limit`. */
export function readEventsOfTypes(database: ProjectDatabase, types: readonly string[], afterSeq: number, limit: number): LogEvent[] {
  if (!(limit > 0) || types.length === 0) return [];
  if (types.length > EVENT_TYPES_MAX) throw new RangeError(`At most ${EVENT_TYPES_MAX} event types are read at once.`);
  const marks = types.map(() => '?').join(', ');
  const rows = database.db.prepare(`SELECT body FROM events WHERE seq > ? AND type IN (${marks}) ORDER BY seq LIMIT ?`)
    .all(Math.max(0, Math.floor(afterSeq)), ...types, Math.floor(limit)) as Array<{ body: string }>;
  return rows.map((r) => JSON.parse(r.body) as LogEvent);
}

/** The newest sequence in the log at or below which there is nothing more to read (0 for an empty log). */
export function lastEventSeq(database: ProjectDatabase): number {
  return Number((database.db.prepare('SELECT COALESCE(MAX(seq), 0) AS n FROM events').get() as { n: number }).n);
}
