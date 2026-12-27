import type { LogEvent } from '../../../shared/collab/protocol.js';
import type { CopyItem } from '../session/replica.js';
import type { ProjectDatabase } from '../store/database.js';
import { lastEventSeq, readEventsOfTypes } from '../store/event-reads.js';

/**
 * Which documents' comments and suggestions changed (package T1, the first live run, 2026-11-22). Threads and suggestions
 * are records in the project log, not in a document's text, so nothing about a member's new comment reached the page:
 * the editor's socket hears text changes only, and a document's record (what the hub turns into the live message) does
 * not change. The documents service follows the log for these four types (the host its own log, a replica its copy, as
 * the room's engine does) and says `doc-changed` with `record` for each document they touched; the page then reads the
 * document's comments again (DocPane's `subscribeCollab`). Ids only, as every documents event.
 *
 * The first look at a project reads nothing old: comments made before this engine run are read with the document.
 */

export const DISCUSSION_TYPES = ['doc.comment', 'doc.comment.resolve', 'doc.suggest', 'doc.suggestion.decide'] as const;
const DISCUSSION = new Set<string>(DISCUSSION_TYPES);
/** Events read from a host's log per look, at most; the rest are read at the next look. */
const PER_LOOK = 256;

const docOf = (event: Partial<Pick<LogEvent, 'payload'>>): string | null => {
  const id = (event.payload as { docId?: unknown } | null)?.docId;
  return typeof id === 'string' && id.length > 0 && id.length <= 128 ? id : null;
};

type Place = { kind: 'log'; seq: number } | { kind: 'copy'; items: readonly CopyItem[]; read: number };

export class DiscussionFollower {
  private readonly places = new Map<string, Place>();

  /** On the host: the documents whose discussion changed in its log since the last look. */
  fromLog(projectId: string, database: ProjectDatabase): string[] {
    const place = this.places.get(projectId);
    if (!place || place.kind !== 'log') { this.places.set(projectId, { kind: 'log', seq: lastEventSeq(database) }); return []; }
    const events = readEventsOfTypes(database, DISCUSSION_TYPES, place.seq, PER_LOOK);
    if (events.length) place.seq = events.at(-1)!.seq;
    return unique(events.map(docOf));
  }

  /**
   * On a replica: the documents whose discussion changed in its copy since the last look. A fresh snapshot replaces the
   * copy's items array and never touches the old one again, so the rest of the old one is read first, then the new one.
   */
  fromCopy(projectId: string, current: readonly CopyItem[]): string[] {
    const place = this.places.get(projectId);
    if (!place || place.kind !== 'copy') { this.places.set(projectId, { kind: 'copy', items: current, read: current.length }); return []; }
    const found: Array<string | null> = [];
    for (;;) {
      for (let i = place.read; i < place.items.length; i++) {
        const item = place.items[i]!;
        if (item.k === 'event' && DISCUSSION.has(item.event.type)) found.push(docOf(item.event));
      }
      place.read = place.items.length;
      if (place.items === current) break;
      place.items = current;
      place.read = 0;
    }
    return unique(found);
  }

  forget(projectId: string): void { this.places.delete(projectId); }
}

const unique = (ids: Array<string | null>): string[] => [...new Set(ids.filter((id): id is string => id !== null))];
