import type { MoveStep, ReconcileItem } from '../../../shared/collab/hosting.js';
import type { SignedStatement } from '../../../shared/collab/protocol.js';
import type { ProjectStore } from '../store/project-store.js';

/**
 * What this device keeps about hosting one shared project (package 7A), beside the log: where a move it is part of
 * stands, what a standby last heard from its host, the proof a recovered host holds for the old one, an old host's
 * superseded record, and reconciliation items. The log is the truth for authority (who hosts, at which epoch and
 * incarnation); this record is for driving the steps between log events and for telling the person what happened.
 * Each save is one atomic write of the whole record.
 */

export interface SourceMove {
  moveId: string;
  to: string;
  step: MoveStep;
  reason: string | null;
  at: number;
  /** Where peers will reach the destination (from the owner's `hosting.move.begin`). */
  addrs: string[];
  /** The head the destination verified it holds; the fence is written only while the log's head is still this. */
  verified: { seq: number; hash: string | null } | null;
}

export interface DestinationMove {
  moveId: string;
  from: string;
  step: MoveStep;
  at: number;
}

export interface RecoveredRecord {
  from: { incarnationId: string; epoch: number; hostDeviceId: string; addrs: string[] };
  incarnationId: string;
  at: number;
  knownMissing: number;
  /** The owner's signed `hosting.recover` command: the proof shown to the old host when it is reached. */
  proof: { command: string; signature: string; delegation: SignedStatement };
  /** The old host acknowledged it was superseded (and sent what it kept accepting). */
  delivered: boolean;
}

export interface SupersededRecord {
  by: string;
  byDevice: string;
  /** Where the recovered host said it is reached. */
  byAddrs: string[];
  at: number;
  /** The last event both histories share. */
  checkpointSeq: number;
  divergent: number;
}

export interface HostingRecord {
  v: 1;
  /** A standby's view of its host: the head it last reported and when. */
  standby: { hostHead: number; heardAt: number } | null;
  /** This device was chosen as the standby (seen in the project's events). */
  standbyMe: boolean;
  source: SourceMove | null;
  destination: DestinationMove | null;
  recovered: RecoveredRecord | null;
  superseded: SupersededRecord | null;
  reconcile: ReconcileItem[];
}

export const emptyHostingRecord = (): HostingRecord => ({ v: 1, standby: null, standbyMe: false, source: null, destination: null, recovered: null, superseded: null, reconcile: [] });

export interface HostingStore {
  load(): HostingRecord | null;
  save(record: HostingRecord): void;
}

export class MemoryHostingStore implements HostingStore {
  private record: HostingRecord | null = null;
  /** Makes the next save throw, as a crash in the middle of a step would. */
  failNextSave = false;
  load(): HostingRecord | null { return this.record ? structuredClone(this.record) : null; }
  save(record: HostingRecord): void {
    if (this.failNextSave) { this.failNextSave = false; throw new Error('the hosting record could not be saved'); }
    this.record = structuredClone(record);
  }
}

const DOC = 'hosting.record';

/** The record on the project's own store (1C's key-value documents), one transaction per save. */
export class SqliteHostingStore implements HostingStore {
  private readonly store: ProjectStore;
  constructor(store: ProjectStore) { this.store = store; }
  load(): HostingRecord | null {
    const text = this.store.keyValue.get(DOC);
    if (text === null || text === undefined) return null;
    try {
      const r = JSON.parse(text) as HostingRecord;
      return r && r.v === 1 ? { ...emptyHostingRecord(), ...r } : null;
    } catch { return null; }
  }
  save(record: HostingRecord): void { this.store.keyValue.set(DOC, JSON.stringify(record)); }
}
