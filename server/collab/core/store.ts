import type { CommandOutcome, LogEvent } from '../../../shared/collab/protocol.js';
import type { ProjectState } from '../../../shared/collab/records.js';

/**
 * The storage the project log runs on (docs/collab/ARCHITECTURE.md, decision 2). Package 1C implements it on
 * `node:sqlite`; `MemoryLogStore` below is the in-memory one the core's tests use. The log never touches storage any
 * other way, so these few calls are the whole contract.
 *
 * Invariants a store keeps:
 * - `commit` is atomic: the outcome and its event are both written or neither is. Sequences are contiguous from 1.
 * - An outcome, once written, is returned unchanged by `readOutcome` until `compact` drops it.
 * - `compact` drops only outcomes whose command's `basisSeq` is below the floor it writes, and writes the floor and the
 *   snapshot in the same transaction, so a command whose outcome was dropped is always recognisable as too old.
 * - Snapshots are a cache: the events are the truth, and a snapshot can be ignored and the log replayed.
 *
 * Keys (second fix pass, 2026-11-22). An outcome is stored under the deduplication key `<deviceId>/<commandId>`, and at
 * any moment at most one outcome has a given key. An event's `commandKey` is `<deviceId>/<commandId>#<commandHash>`: it
 * is unique across the whole log, so two events never share one, but it is not the outcome's key. Nothing may assume one
 * event per command id, nor that an event's key equals its outcome's.
 *
 * The deduplication contract the log keeps on these calls:
 * - Within the replay horizon (the last `COLLAB_LIMITS.replayHorizonEvents` events, remembered in the state's
 *   `recentCommands`, so snapshots and `compact` keep it): identical bytes get the stored outcome back (rebuilt from the
 *   event if `compact` dropped the outcome), and the same command id with other bytes is refused as `command-id-reused`.
 * - Beyond it: identical bytes whose basis is below the floor are refused `too-old` (reconcile), and a command re-signed
 *   by its author with a fresh basis is a new command, appended under its own unique event key.
 * - Rejections are remembered only while their outcome is stored (until `compact` drops it).
 */

export interface StoredOutcome {
  commandKey: string;
  /** SHA-256 of the command's bytes: the same key with different bytes is not a retry. */
  commandHash: string;
  /** The command's basis sequence: what `compact` decides by. */
  basisSeq: number;
  outcome: CommandOutcome;
}

export interface LogWrite {
  outcome: StoredOutcome;
  /** The accepted event, or null when the outcome is a rejection (nothing is appended). */
  event: LogEvent | null;
}

export interface LoadedLog {
  /** The newest snapshot saved, or null. Its `head.seq` says which events it already includes. */
  snapshot: ProjectState | null;
  /** The deduplication floor `compact` last wrote (0 before any). */
  dedupFloorSeq: number;
}

export interface CollabLogStore {
  load(): LoadedLog;
  /** Events after `afterSeq`, oldest first, at most `limit` of them. */
  readEvents(afterSeq: number, limit: number): LogEvent[];
  readOutcome(commandKey: string): StoredOutcome | null;
  /** One atomic write of an outcome and the event it accepted. Throws, writing nothing, if it cannot. */
  commit(write: LogWrite): void;
  /** Saves a snapshot of the state (a copy: the log keeps changing its own). */
  saveSnapshot(state: ProjectState): void;
  /** In one transaction: save the snapshot, raise the floor to `floorSeq` and drop outcomes whose basis is below it. */
  compact(state: ProjectState, floorSeq: number): void;
  /**
   * Package 7A: stored outcomes by key, after `afterKey`, in key order, at most `limit`: a move hands the whole
   * deduplication state to the new host. Optional; a store without it moves only the outcomes its events name.
   */
  listOutcomes?(afterKey: string, limit: number): StoredOutcome[];
  /** Package 7A: the deduplication floor `compact` last wrote, for a move to give the new host the same one. */
  floorSeq?(): number;
}

/** The in-memory store: the contract above with nothing durable, for tests and for a stand-in host. */
export class MemoryLogStore implements CollabLogStore {
  private events: LogEvent[] = [];
  private outcomes = new Map<string, StoredOutcome>();
  private snapshot: ProjectState | null = null;
  private floor = 0;
  /** Makes the next commit throw before writing anything, as a crash between checking and storing would. */
  failNextCommit = false;

  load(): LoadedLog {
    return { snapshot: this.snapshot ? structuredClone(this.snapshot) : null, dedupFloorSeq: this.floor };
  }

  readEvents(afterSeq: number, limit: number): LogEvent[] {
    return this.events.slice(Math.max(0, afterSeq), Math.max(0, afterSeq) + limit).map((e) => structuredClone(e));
  }

  readOutcome(commandKey: string): StoredOutcome | null {
    const o = this.outcomes.get(commandKey);
    return o ? structuredClone(o) : null;
  }

  commit(write: LogWrite): void {
    if (this.failNextCommit) { this.failNextCommit = false; throw new Error('the store failed before writing'); }
    if (this.outcomes.has(write.outcome.commandKey)) throw new Error('an outcome is already stored under this key');
    if (write.event && write.event.seq !== this.events.length + 1) throw new Error('events are appended in sequence');
    if (write.event) this.events.push(structuredClone(write.event));
    this.outcomes.set(write.outcome.commandKey, structuredClone(write.outcome));
  }

  saveSnapshot(state: ProjectState): void {
    this.snapshot = structuredClone(state);
  }

  compact(state: ProjectState, floorSeq: number): void {
    this.snapshot = structuredClone(state);
    this.floor = Math.max(this.floor, floorSeq);
    for (const [key, o] of this.outcomes) if (o.basisSeq < this.floor) this.outcomes.delete(key);
  }

  listOutcomes(afterKey: string, limit: number): StoredOutcome[] {
    return [...this.outcomes.keys()].filter((k) => k > afterKey).sort().slice(0, Math.max(0, limit)).map((k) => structuredClone(this.outcomes.get(k)!));
  }

  floorSeq(): number { return this.floor; }

  /** For tests: what is stored, as a store would show it to an inspector. */
  get eventCount(): number { return this.events.length; }
  get outcomeCount(): number { return this.outcomes.size; }
  /** For tests: writes an event as another build would have, bypassing the log. */
  appendRaw(event: LogEvent): void { this.events.push(structuredClone(event)); }
}
