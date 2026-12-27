import type { UnreadableKeys } from './keys.js';

/**
 * What the binding does after keys.json could not be read (Shared projects package 2D, third fix pass, item 4). The keys it
 * held are lost, so any keyed create or join whose key is not known since may be a retry of one that already did its work
 * before a crash; running it would make a second project or a second copy. Those are answered `in-doubt` until either:
 * - the service has read what this engine actually holds: `project.list` answered after the engine's start finished
 *   completing or undoing interrupted creations (so the list is whole), which is when the service can match its own
 *   unanswered requests against real projects; or
 * - one key lifetime has passed since the file was found, after which the service no longer retries those keys anyway.
 * Submits are not held: their command id comes from the key, so the outbox or the log answers them. Invitations are not
 * held either: a second invitation makes nothing that cannot be cancelled.
 */
export class KeysDoubt {
  private open: boolean;
  private reconciled = false;
  private readonly until: number;
  private readonly now: () => number;

  constructor(unreadable: UnreadableKeys | null, ttlMs: number, now: () => number) {
    this.open = unreadable !== null;
    this.until = unreadable ? unreadable.at + ttlMs : 0;
    this.now = now;
  }

  /** Whether a keyed op whose key is not known must be answered `in-doubt` now. */
  holds(op: string): boolean {
    if (!this.open) return false;
    if (this.now() >= this.until) { this.open = false; return false; }
    return op === 'project.create' || op === 'project.join';
  }

  /** The engine's start completed or undid every interrupted creation: from now a project list is the whole truth. */
  startDone(): void { this.reconciled = true; }

  /** A project list was answered: once the start is done, the service has read the truth, and the doubt ends. */
  listed(): void { if (this.reconciled) this.open = false; }
}

/** The event's and the refusal's words. */
export const keysUnreadableText = (movedTo: string | null): string =>
  `The record of request keys could not be read${movedTo ? '; it was moved aside and kept' : ' and could not be moved aside, so it is left as it was'}. Until the projects are read again (project.list) or ten minutes pass, a create or join with a request key it may have held is answered in-doubt.`;

export const KEYS_IN_DOUBT_TEXT = 'The record of request keys was lost when the engine started, so this key may belong to a request that already did its work; it is not run. Read the projects (project.list) to see what exists, then ask again with a new key if it is still needed.';
