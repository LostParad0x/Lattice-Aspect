import { randomUUID } from 'node:crypto';
import { CollabStoreError, guardStoreMethods, ITEM_ID_RE } from './paths.js';
import type { ProjectDatabase } from './database.js';

/**
 * The transactional outbox and inbox of one shared project, and what each standby has acknowledged
 * (docs/collab/BRIEF.md 6.4; package 1C). The synchronisation package drives these in the engine; the page reads the
 * durability they record.
 *
 * Outbox: a command composed on this device (offline or not) is saved here before anything is sent. Its row moves
 * pending → sent → accepted, or → rejected, where it is kept as a draft for its author to change or drop; nothing here
 * deletes a rejected row. A sender claims due rows with a lease that expires, so rows a crashed sender held are claimed
 * again once the lease runs out; every claim counts an attempt and pushes the next try back. Sending again after a lost
 * reply is safe because the host answers a retry from its stored outcome.
 *
 * Inbox: an event received from the host is saved here before it is applied, under a stable id, so a duplicate delivery
 * is recognised and a crash between receiving and applying loses nothing. Claims and leases work as in the outbox. A row
 * that could not be applied ends `failed`, kept with its reason for someone to look at (`discardInbox` drops it); failed
 * rows do not hold the queue full, and only the newest `inboxFailedKept` of them are kept. Applied rows are pruned by the
 * store itself past `inboxAppliedKept` (store fix pass 2), so they cannot grow when nobody calls `pruneInbox`.
 *
 * Both are bounded: a full queue refuses a new row with a code rather than dropping an old one.
 *
 * The tables are the queues' own: a replica's copy and commands live in tables of their own (schema 2), so pruning,
 * dropping or counting here never reaches them. Every method checks its values and is wrapped so that nothing it throws
 * is a raw SQLite error (`guardStoreMethods`).
 *
 * The four durability facts the page shows (BRIEF 6.4) all come from rows that survive a restart: saved on this device
 * (the outbox row, or the event in the log), pending synchronisation (pending or sent), accepted by host (accepted, with
 * its sequence), replicated to standby (the sequence is inside a range a standby acknowledged).
 */

export type OutboxState = 'pending' | 'sent' | 'accepted' | 'rejected';
export type InboxState = 'pending' | 'applied' | 'failed';

export interface QueueLimits {
  /** Outbox rows not yet accepted (pending, sent, rejected drafts) before a new one is refused (10 000). */
  outboxRows: number;
  /** Accepted outbox rows kept for showing durability; the oldest beyond this are forgotten (1 000). */
  acceptedKept: number;
  /** Inbox rows waiting to be applied (pending) before a new one is refused (10 000). Failed rows do not count. */
  inboxRows: number;
  /** Failed inbox rows kept, with their reason, for someone to look at; the oldest beyond this are discarded (1 000). */
  inboxFailedKept: number;
  /** Applied inbox rows kept until their events are pruned; the oldest beyond this are forgotten by the store (1 000). */
  inboxAppliedKept: number;
  /** The largest body of one row (1 MiB, the control frame ceiling). */
  bodyBytes: number;
  /** The first retry wait and the longest (1 s, 5 min). */
  retryBaseMs: number;
  retryMaxMs: number;
  /** Ranges kept per standby; nearer ranges are merged long before this (256). */
  standbyRanges: number;
  /** Standby devices tracked at once; a new one past this is refused until one is forgotten (32). */
  standbyDevices: number;
}

export const QUEUE_LIMITS: QueueLimits = { outboxRows: 10_000, acceptedKept: 1000, inboxRows: 10_000, bodyBytes: 1024 * 1024, retryBaseMs: 1000, retryMaxMs: 5 * 60_000, standbyRanges: 256, inboxFailedKept: 1000, inboxAppliedKept: 1000, standbyDevices: 32 };

export interface OutboxItem {
  id: string;
  commandKey: string | null;
  kind: string;
  body: Uint8Array;
  state: OutboxState;
  attempts: number;
  nextAt: number;
  lease: string | null;
  leaseUntil: number | null;
  acceptedSeq: number | null;
  detail: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface InboxItem {
  id: string;
  seq: number;
  source: string;
  body: Uint8Array;
  state: InboxState;
  attempts: number;
  lease: string | null;
  leaseUntil: number | null;
  detail: string | null;
  receivedAt: number;
}

/** Where one piece of this device's work stands, as the page shows it. */
export interface Durability {
  savedOnDevice: boolean;
  pendingSync: boolean;
  acceptedByHost: boolean;
  acceptedSeq: number | null;
  /** Standby devices that acknowledged holding the accepted event. */
  replicatedTo: string[];
  /** Rejected by the host and kept as a draft. */
  rejected: boolean;
  detail: string | null;
}

type OutboxRow = { id: string; command_key: string | null; kind: string; body: Uint8Array; state: OutboxState; attempts: number; next_at: number; lease: string | null; lease_until: number | null; accepted_seq: number | null; detail: string | null; created_at: number; updated_at: number };
type InboxRow = { id: string; seq: number; source: string; body: Uint8Array; state: InboxState; attempts: number; lease: string | null; lease_until: number | null; detail: string | null; received_at: number };

const toOutbox = (r: OutboxRow): OutboxItem => ({
  id: r.id, commandKey: r.command_key, kind: r.kind, body: new Uint8Array(r.body), state: r.state, attempts: Number(r.attempts), nextAt: Number(r.next_at),
  lease: r.lease, leaseUntil: r.lease_until === null ? null : Number(r.lease_until), acceptedSeq: r.accepted_seq === null ? null : Number(r.accepted_seq),
  detail: r.detail, createdAt: Number(r.created_at), updatedAt: Number(r.updated_at),
});
const toInbox = (r: InboxRow): InboxItem => ({
  id: r.id, seq: Number(r.seq), source: r.source, body: new Uint8Array(r.body), state: r.state, attempts: Number(r.attempts), lease: r.lease,
  leaseUntil: r.lease_until === null ? null : Number(r.lease_until), detail: r.detail, receivedAt: Number(r.received_at),
});
const words = (s: string | undefined | null, n = 1000) => (s === undefined || s === null ? null : String(s).slice(0, n));
const OUTBOX_STATES: readonly OutboxState[] = ['pending', 'sent', 'accepted', 'rejected'];

// Value checks: a value from a peer or a caller that is the wrong kind is refused with a code before any statement runs.
function needText(value: unknown, what: string, max = 160): string {
  if (typeof value !== 'string' || !value || value.length > max) throw new CollabStoreError('bad-id', `${what} is 1 to ${max} characters.`);
  return value;
}
function needDetail(value: unknown): void {
  if (value !== undefined && value !== null && typeof value !== 'string') throw new CollabStoreError('bad-value', 'A reason is text.');
}
function needCount(value: unknown, what: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new CollabStoreError('bad-value', `${what} is a number from 0.`);
  return Math.floor(value);
}
function needSeq(value: unknown, what: string, min = 1): number {
  if (!Number.isSafeInteger(value) || (value as number) < min) throw new CollabStoreError('bad-index', `${what} is a whole number from ${min}.`);
  return value as number;
}
function needClaim(value: unknown): { leaseMs: number; limit: number } {
  if (!value || typeof value !== 'object') throw new CollabStoreError('bad-value', 'A claim needs its lease and limit.');
  const o = value as { leaseMs?: unknown; limit?: unknown };
  return { leaseMs: needCount(o.leaseMs, 'A lease'), limit: needCount(o.limit, 'A limit') };
}

export class ProjectQueues {
  private readonly database: ProjectDatabase;
  readonly limits: QueueLimits;

  constructor(database: ProjectDatabase, limits: Partial<QueueLimits> = {}) {
    this.database = database;
    this.limits = { ...QUEUE_LIMITS, ...limits };
  }

  private get db() { return this.database.db; }
  private now(): number { return this.database.now(); }

  private checkBody(body: Uint8Array): void {
    if (!(body instanceof Uint8Array)) throw new CollabStoreError('bad-value', 'An item\'s body is bytes.');
    if (body.byteLength > this.limits.bodyBytes) throw new CollabStoreError('too-large', `The item is larger than ${Math.round(this.limits.bodyBytes / 1024)} KB, so it was not saved.`);
  }

  // ---- outbox ----

  /** Saves a composed command. The same id or command key again returns the row already saved (a double click saves once). */
  enqueue(input: { id?: string; commandKey?: string | null; kind: string; body: Uint8Array }): OutboxItem {
    if (!input || typeof input !== 'object') throw new CollabStoreError('bad-value', 'An outbox item is needed.');
    const id = input.id ?? randomUUID().replace(/-/g, '');
    if (typeof id !== 'string' || !ITEM_ID_RE.test(id)) throw new CollabStoreError('bad-id', 'An outbox id is 1 to 64 letters, digits, dashes or underscores.');
    if (input.commandKey !== undefined && input.commandKey !== null) needText(input.commandKey, 'A command key', 240);
    if (typeof input.kind !== 'string' || !input.kind || input.kind.length > 80) throw new CollabStoreError('bad-id', 'An outbox item needs a short kind.');
    this.checkBody(input.body);
    return this.database.transaction(() => {
      const existing = this.db.prepare('SELECT * FROM outbox WHERE id = ? OR (command_key IS NOT NULL AND command_key = ?)').get(id, input.commandKey ?? null) as OutboxRow | undefined;
      if (existing) return toOutbox(existing);
      const open = Number((this.db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE state <> 'accepted'").get() as { n: number }).n);
      if (open >= this.limits.outboxRows) throw new CollabStoreError('outbox-full', 'Too much work is waiting to be sent; it is kept, and this item was not saved until some of it is sent or dropped.');
      const now = this.now();
      this.db.prepare("INSERT INTO outbox (id, command_key, kind, body, state, attempts, next_at, created_at, updated_at) VALUES (?, ?, ?, ?, 'pending', 0, ?, ?, ?)")
        .run(id, input.commandKey ?? null, input.kind, input.body, now, now, now);
      return toOutbox(this.db.prepare('SELECT * FROM outbox WHERE id = ?').get(id) as OutboxRow);
    });
  }

  outboxItem(id: string): OutboxItem | null {
    if (typeof id !== 'string') return null;
    const row = this.db.prepare('SELECT * FROM outbox WHERE id = ?').get(id) as OutboxRow | undefined;
    return row ? toOutbox(row) : null;
  }

  /** Every row in the order it was saved, at most `limit`. */
  outbox(limit = 1000, states?: readonly OutboxState[]): OutboxItem[] {
    const max = needCount(limit, 'A limit');
    if (states !== undefined && !Array.isArray(states)) throw new CollabStoreError('bad-value', 'States come as a list.');
    const only = (states ?? OUTBOX_STATES).filter((s) => OUTBOX_STATES.includes(s));
    if (!only.length) return [];
    const rows = this.db.prepare(`SELECT * FROM outbox WHERE state IN (${only.map(() => '?').join(', ')}) ORDER BY created_at, rowid LIMIT ?`).all(...only, max) as OutboxRow[];
    return rows.map(toOutbox);
  }

  /** Pending rows due now with no live lease: leased to the caller for `leaseMs`, each counted as an attempt. */
  claimOutbox(o: { leaseMs: number; limit: number }): Array<OutboxItem & { lease: string }> {
    o = needClaim(o);
    return this.database.transaction(() => {
      const now = this.now();
      const rows = this.db.prepare("SELECT * FROM outbox WHERE state = 'pending' AND next_at <= ? AND (lease IS NULL OR lease_until <= ?) ORDER BY created_at, rowid LIMIT ?")
        .all(now, now, Math.max(0, Math.floor(o.limit))) as OutboxRow[];
      const claimed: Array<OutboxItem & { lease: string }> = [];
      for (const row of rows) {
        const lease = randomUUID();
        const attempts = Number(row.attempts) + 1;
        const wait = Math.min(this.limits.retryMaxMs, this.limits.retryBaseMs * 2 ** Math.min(20, attempts - 1));
        this.db.prepare('UPDATE outbox SET lease = ?, lease_until = ?, attempts = ?, next_at = ?, updated_at = ? WHERE id = ?').run(lease, now + o.leaseMs, attempts, now + wait, now, row.id);
        claimed.push({ ...toOutbox({ ...row, lease, lease_until: now + o.leaseMs, attempts, next_at: now + wait, updated_at: now }), lease });
      }
      return claimed;
    });
  }

  /** The claimed row was handed to the transport: it waits for the host's answer. Refused if the lease ran out and was taken. */
  markSent(id: string, lease: string): OutboxItem {
    return this.leased(id, lease, (row, now) => { this.db.prepare("UPDATE outbox SET state = 'sent', lease = NULL, lease_until = NULL, updated_at = ? WHERE id = ?").run(now, row.id); });
  }

  /** The send failed: the lease is let go and the row waits for its next try. */
  release(id: string, lease: string, detail?: string): OutboxItem {
    needDetail(detail);
    return this.leased(id, lease, (row, now) => { this.db.prepare('UPDATE outbox SET lease = NULL, lease_until = NULL, detail = ?, updated_at = ? WHERE id = ?').run(words(detail), now, row.id); });
  }

  /** After a reconnect: rows sent with no answer go back to pending (the host answers a retry from its stored outcome). */
  requeueSent(): number {
    return this.database.transaction(() => Number(this.db.prepare("UPDATE outbox SET state = 'pending', next_at = ?, updated_at = ? WHERE state = 'sent'").run(this.now(), this.now()).changes));
  }

  /** The host accepted it at `seq`. Old accepted rows beyond the number kept are forgotten. */
  markAccepted(id: string, seq: number): OutboxItem {
    needSeq(seq, 'An accepted sequence');
    return this.database.transaction(() => {
      const row = this.requireOutbox(id);
      if (row.state === 'accepted') return toOutbox(row);
      const now = this.now();
      this.db.prepare("UPDATE outbox SET state = 'accepted', accepted_seq = ?, lease = NULL, lease_until = NULL, detail = NULL, updated_at = ? WHERE id = ?").run(seq, now, id);
      this.db.prepare(`DELETE FROM outbox WHERE state = 'accepted' AND id NOT IN (SELECT id FROM outbox WHERE state = 'accepted' ORDER BY updated_at DESC, rowid DESC LIMIT ?)`).run(this.limits.acceptedKept);
      return toOutbox(this.db.prepare('SELECT * FROM outbox WHERE id = ?').get(id) as OutboxRow);
    });
  }

  /** The host rejected it: kept as a draft with the reason, never retried by itself. */
  markRejected(id: string, detail: string): OutboxItem {
    needDetail(detail);
    return this.database.transaction(() => {
      const row = this.requireOutbox(id);
      if (row.state === 'accepted') return toOutbox(row);
      this.db.prepare("UPDATE outbox SET state = 'rejected', detail = ?, lease = NULL, lease_until = NULL, updated_at = ? WHERE id = ?").run(words(detail), this.now(), id);
      return toOutbox(this.db.prepare('SELECT * FROM outbox WHERE id = ?').get(id) as OutboxRow);
    });
  }

  /** The author dropped a draft or an unsent item. An accepted one is history and stays. */
  dropOutbox(id: string): boolean {
    if (typeof id !== 'string') return false;
    return this.database.transaction(() => Number(this.db.prepare("DELETE FROM outbox WHERE id = ? AND state <> 'accepted'").run(id).changes) > 0);
  }

  pendingOutboxCount(): number {
    return Number((this.db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE state IN ('pending', 'sent')").get() as { n: number }).n);
  }

  private requireOutbox(id: string): OutboxRow {
    if (typeof id !== 'string') throw new CollabStoreError('unknown-item', 'There is no such outbox item.');
    const row = this.db.prepare('SELECT * FROM outbox WHERE id = ?').get(id) as OutboxRow | undefined;
    if (!row) throw new CollabStoreError('unknown-item', 'There is no such outbox item.');
    return row;
  }

  private leased(id: string, lease: string, fn: (row: OutboxRow, now: number) => void): OutboxItem {
    return this.database.transaction(() => {
      const row = this.requireOutbox(id);
      if (row.state !== 'pending' || typeof lease !== 'string' || row.lease !== lease) throw new CollabStoreError('lease-lost', 'This item\'s lease ran out and another sender has it now.');
      const now = this.now();
      fn(row, now);
      return toOutbox(this.db.prepare('SELECT * FROM outbox WHERE id = ?').get(id) as OutboxRow);
    });
  }

  // ---- inbox ----

  /** Saves a received event before it is applied. Returns false when a row with this id is already here (a duplicate delivery). */
  receive(input: { id: string; seq: number; source: string; body: Uint8Array }): boolean {
    if (!input || typeof input !== 'object') throw new CollabStoreError('bad-value', 'An inbox item is needed.');
    needText(input.id, 'An inbox id');
    if (typeof input.source !== 'string') throw new CollabStoreError('bad-value', 'An inbox item names its source.');
    if (!Number.isSafeInteger(input.seq) || input.seq < 1) throw new CollabStoreError('bad-id', 'An inbox item needs the event\'s sequence.');
    this.checkBody(input.body);
    return this.database.transaction(() => {
      if (this.db.prepare('SELECT 1 FROM inbox WHERE id = ?').get(input.id)) return false;
      const open = Number((this.db.prepare("SELECT COUNT(*) AS n FROM inbox WHERE state = 'pending'").get() as { n: number }).n);
      if (open >= this.limits.inboxRows) throw new CollabStoreError('inbox-full', 'Too many received events wait to be applied; this one was not saved and will be asked for again.');
      const now = this.now();
      this.db.prepare("INSERT INTO inbox (id, seq, source, body, state, attempts, received_at, updated_at) VALUES (?, ?, ?, ?, 'pending', 0, ?, ?)").run(input.id, input.seq, input.source.slice(0, 160), input.body, now, now);
      return true;
    });
  }

  /** Pending rows in sequence order with no live lease, leased to the caller. */
  claimInbox(o: { leaseMs: number; limit: number }): Array<InboxItem & { lease: string }> {
    o = needClaim(o);
    return this.database.transaction(() => {
      const now = this.now();
      const rows = this.db.prepare("SELECT * FROM inbox WHERE state = 'pending' AND (lease IS NULL OR lease_until <= ?) ORDER BY seq, rowid LIMIT ?").all(now, Math.max(0, Math.floor(o.limit))) as InboxRow[];
      return rows.map((row) => {
        const lease = randomUUID();
        this.db.prepare('UPDATE inbox SET lease = ?, lease_until = ?, attempts = attempts + 1, updated_at = ? WHERE id = ?').run(lease, now + o.leaseMs, now, row.id);
        return { ...toInbox({ ...row, lease, lease_until: now + o.leaseMs, attempts: Number(row.attempts) + 1 }), lease };
      });
    });
  }

  /** Applied: the row is marked and later pruned. `failed` keeps it with the reason for someone to look at. */
  settleInbox(id: string, lease: string, state: 'applied' | 'failed', detail?: string): void {
    if (state !== 'applied' && state !== 'failed') throw new CollabStoreError('bad-value', 'An inbox item is settled applied or failed.');
    needDetail(detail);
    if (typeof id !== 'string') throw new CollabStoreError('unknown-item', 'There is no such inbox item.');
    this.database.transaction(() => {
      const row = this.db.prepare('SELECT * FROM inbox WHERE id = ?').get(id) as InboxRow | undefined;
      if (!row) throw new CollabStoreError('unknown-item', 'There is no such inbox item.');
      if (row.state !== 'pending' || typeof lease !== 'string' || row.lease !== lease) throw new CollabStoreError('lease-lost', 'This item\'s lease ran out and another worker has it now.');
      this.db.prepare('UPDATE inbox SET state = ?, detail = ?, lease = NULL, lease_until = NULL, updated_at = ? WHERE id = ?').run(state, words(detail), this.now(), id);
      if (state === 'failed') this.db.prepare("DELETE FROM inbox WHERE state = 'failed' AND id NOT IN (SELECT id FROM inbox WHERE state = 'failed' ORDER BY updated_at DESC, rowid DESC LIMIT ?)").run(this.limits.inboxFailedKept);
      // applied rows only wait for pruneInbox; past the bound the oldest go here, so a caller that never prunes cannot make
      // them grow (their events are in the log, so forgetting the oldest loses nothing)
      else this.db.prepare("DELETE FROM inbox WHERE state = 'applied' AND id NOT IN (SELECT id FROM inbox WHERE state = 'applied' ORDER BY seq DESC, rowid DESC LIMIT ?)").run(this.limits.inboxAppliedKept);
    });
  }

  /** Drops a failed inbox row once someone has looked at it. Pending and applied rows are not dropped this way. */
  discardInbox(id: string): boolean {
    if (typeof id !== 'string') return false;
    return this.database.transaction(() => Number(this.db.prepare("DELETE FROM inbox WHERE id = ? AND state = 'failed'").run(id).changes) > 0);
  }

  inboxItem(id: string): InboxItem | null {
    if (typeof id !== 'string') return null;
    const row = this.db.prepare('SELECT * FROM inbox WHERE id = ?').get(id) as InboxRow | undefined;
    return row ? toInbox(row) : null;
  }

  /** Forgets applied rows at or below `throughSeq` (their events are in the log now). */
  pruneInbox(throughSeq: number): number {
    needSeq(throughSeq, 'A sequence', 0);
    return this.database.transaction(() => Number(this.db.prepare("DELETE FROM inbox WHERE state = 'applied' AND seq <= ?").run(throughSeq).changes));
  }

  // ---- standby acknowledgments ----

  /** A standby said it holds events `fromSeq` to `toSeq` durably. Touching or overlapping ranges are merged into one. */
  acknowledgeStandby(deviceId: string, fromSeq: number, toSeq: number): void {
    if (typeof deviceId !== 'string' || !deviceId || deviceId.length > 160) throw new CollabStoreError('bad-id', 'A standby needs its device id.');
    if (!Number.isSafeInteger(fromSeq) || !Number.isSafeInteger(toSeq) || fromSeq < 1 || toSeq < fromSeq) throw new CollabStoreError('bad-index', 'A standby acknowledges a range of sequences from 1 up.');
    this.database.transaction(() => {
      const known = this.db.prepare('SELECT 1 FROM standby_acks WHERE device_id = ? LIMIT 1').get(deviceId);
      if (!known) {
        const devices = Number((this.db.prepare('SELECT COUNT(DISTINCT device_id) AS n FROM standby_acks').get() as { n: number }).n);
        if (devices >= this.limits.standbyDevices) throw new CollabStoreError('too-many-standbys', `At most ${this.limits.standbyDevices} standby devices are tracked; forget one before adding another.`);
      }
      const touching = this.db.prepare('SELECT from_seq, to_seq FROM standby_acks WHERE device_id = ? AND to_seq >= ? AND from_seq <= ?').all(deviceId, fromSeq - 1, toSeq + 1) as Array<{ from_seq: number; to_seq: number }>;
      let from = fromSeq, to = toSeq;
      for (const r of touching) { from = Math.min(from, Number(r.from_seq)); to = Math.max(to, Number(r.to_seq)); }
      this.db.prepare('DELETE FROM standby_acks WHERE device_id = ? AND to_seq >= ? AND from_seq <= ?').run(deviceId, fromSeq - 1, toSeq + 1);
      this.db.prepare('INSERT INTO standby_acks (device_id, from_seq, to_seq, acked_at) VALUES (?, ?, ?, ?)').run(deviceId, from, to, this.now());
      // the oldest ranges go first when a standby reports too many disjoint ones: what it holds most recently matters most
      this.db.prepare('DELETE FROM standby_acks WHERE device_id = ? AND from_seq NOT IN (SELECT from_seq FROM standby_acks WHERE device_id = ? ORDER BY to_seq DESC LIMIT ?)').run(deviceId, deviceId, this.limits.standbyRanges);
    });
  }

  /** Forgets a standby device and what it acknowledged (it stopped being a standby). */
  forgetStandby(deviceId: string): boolean {
    if (typeof deviceId !== 'string') return false;
    return this.database.transaction(() => Number(this.db.prepare('DELETE FROM standby_acks WHERE device_id = ?').run(deviceId).changes) > 0);
  }

  /** The ranges a standby acknowledged, oldest first. */
  standbyRanges(deviceId: string): Array<{ from: number; to: number }> {
    if (typeof deviceId !== 'string') return [];
    return (this.db.prepare('SELECT from_seq, to_seq FROM standby_acks WHERE device_id = ? ORDER BY from_seq').all(deviceId) as Array<{ from_seq: number; to_seq: number }>).map((r) => ({ from: Number(r.from_seq), to: Number(r.to_seq) }));
  }

  /** The highest sequence up to which a standby holds every event (0 when it does not hold event 1). */
  replicatedThrough(deviceId: string): number {
    if (typeof deviceId !== 'string') return 0;
    const first = this.db.prepare('SELECT to_seq FROM standby_acks WHERE device_id = ? AND from_seq = 1').get(deviceId) as { to_seq: number } | undefined;
    return first ? Number(first.to_seq) : 0;
  }

  /** The standby devices that hold event `seq`. */
  standbysHolding(seq: number): string[] {
    if (!Number.isSafeInteger(seq)) return [];
    return (this.db.prepare('SELECT DISTINCT device_id FROM standby_acks WHERE from_seq <= ? AND to_seq >= ? ORDER BY device_id').all(seq, seq) as Array<{ device_id: string }>).map((r) => r.device_id);
  }

  /** Where an outbox item stands: the four facts the page shows. Null when there is no such item. */
  durability(id: string): Durability | null {
    const item = this.outboxItem(id);
    if (!item) return null;
    const accepted = item.state === 'accepted';
    return {
      savedOnDevice: true,
      pendingSync: item.state === 'pending' || item.state === 'sent',
      acceptedByHost: accepted,
      acceptedSeq: item.acceptedSeq,
      replicatedTo: accepted && item.acceptedSeq !== null ? this.standbysHolding(item.acceptedSeq) : [],
      rejected: item.state === 'rejected',
      detail: item.detail,
    };
  }
}
guardStoreMethods(ProjectQueues);
