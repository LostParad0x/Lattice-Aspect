import fs from 'node:fs';
import path from 'node:path';
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod/v4';
import { attentionPayload, CONVERSATION_ATTENTION, eventFilters, matchesEvent, messageObservation, messagePayload, MESSAGE_CREATED, subscriptionEvent, type EventName, type MessageObservation } from './event-definition.js';
import { eventGrantSchema } from './security.js';
import { signingSecret } from './event-webhook.js';
import { requireLocalStorage } from './clients.js';
import { IssueEventStore } from './issue-events.js';

const MAX_SUBSCRIPTIONS = 32, MAX_PENDING = 10_000, SOURCE_RETAIN = 10_000, ROTATION_MS = 5 * 60_000;
/** After its six attempts a delivery waits in `blocked`, then gets one attempt each interval until a day after its message. */
const PARKED_RETRY_MS = 5 * 60_000, GIVE_UP_MS = 24 * 60 * 60_000;
const subscriptionSchema = z.object({
  id: z.string().regex(/^sub_[a-f0-9]{64}$/), owner: z.string().min(1).max(90), filters: eventFilters,
  url: z.string().max(2048), secret: z.string().refine(signingSecret), previousSecret: z.string().refine(signingSecret).nullable(), rotateUntil: z.number().int().nonnegative(),
  grant: eventGrantSchema, expiresAt: z.number().int().positive(), epoch: z.string().uuid(), startSeq: z.number().int().nonnegative().safe(),
  /** Herdr H3 (2026-11-07): the opt-in. Absent is message.created, as every subscription stored before it. */
  name: z.literal(CONVERSATION_ATTENTION).optional(),
}).strict();
export type EventSubscription = z.infer<typeof subscriptionSchema>;
type SourceState = { epoch: string; seq: number; blocked: number };
type SourceRow = { seq: number; value: string };
type SubscriptionRow = { id: string; payload: Uint8Array; expires?: number };
type DeliveryRow = { sub_id: string; event_id: string; seq: number; body: Uint8Array; attempts: number; lease: string };
export interface ClaimedDelivery { subscription: EventSubscription; eventId: string; sourceSeq: number; body: Buffer; attempts: number; lease: string }

/** Encrypted secrets and grants in a SQLite journal. A caller must supply an owner-managed 256-bit key. */
export class EventStore {
  private constructor(private readonly db: DatabaseSync, private readonly key: Buffer) {}
  static async open(file: string, key: Buffer): Promise<EventStore> {
    if (!path.isAbsolute(file) || file.startsWith('\\\\') || file.startsWith('//') || key.length !== 32) throw new Error('Event store unavailable.');
    const resolved = requireLocalStorage(file);
    if (fs.existsSync(resolved) && (!fs.lstatSync(resolved).isFile() || fs.statSync(resolved).nlink > 1)) throw new Error('Event store unavailable.');
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(resolved);
    const store = new EventStore(db, Buffer.from(key));
    try {
      const version = Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
      if (version === 0) {
        const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all();
        if (tables.length) throw new Error('Unknown event store.');
        db.exec('BEGIN IMMEDIATE');
        try {
          db.exec(`CREATE TABLE metadata (id TEXT PRIMARY KEY, value BLOB NOT NULL);
            CREATE TABLE subscriptions (id TEXT PRIMARY KEY, payload BLOB NOT NULL, expires INTEGER NOT NULL);
            CREATE TABLE source (id INTEGER PRIMARY KEY CHECK(id = 1), epoch TEXT NOT NULL, seq INTEGER NOT NULL, blocked INTEGER NOT NULL);
            CREATE TABLE records (epoch TEXT NOT NULL, seq INTEGER NOT NULL, value TEXT NOT NULL, PRIMARY KEY(epoch, seq));
            CREATE TABLE operations (id TEXT PRIMARY KEY, owner TEXT NOT NULL, nonce TEXT NOT NULL, expires INTEGER NOT NULL);
            CREATE TABLE outbox (sub_id TEXT NOT NULL, event_id TEXT NOT NULL, seq INTEGER NOT NULL, body BLOB NOT NULL,
              status TEXT NOT NULL, attempts INTEGER NOT NULL, next_at INTEGER NOT NULL, lease TEXT, lease_until INTEGER,
              PRIMARY KEY(sub_id, event_id));
            CREATE INDEX outbox_due ON outbox(status, next_at);
            PRAGMA user_version = 1;`);
          db.prepare('INSERT INTO metadata(id, value) VALUES (?, ?)').run('keycheck', store.seal('keycheck', { check: 'agentic-os-events-v1' }));
          db.exec('COMMIT');
        } catch (error) { db.exec('ROLLBACK'); throw error; }
      } else if (version !== 1) throw new Error('Unknown event store.');
      const check = db.prepare('SELECT value FROM metadata WHERE id = ?').get('keycheck') as { value: Uint8Array } | undefined;
      if (!check || (store.unseal('keycheck', check.value) as { check?: unknown }).check !== 'agentic-os-events-v1') throw new Error('Event store key mismatch.');
      // Validate every stored subscription before permitting writes; unknown records stay untouched.
      store.validateStoredState();
      db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000;');
      // An additive index works with existing v1 databases and keeps one blocked conversation from stalling others.
      db.exec(`CREATE INDEX IF NOT EXISTS outbox_conversation ON outbox(sub_id, COALESCE(json_extract(CAST(body AS TEXT), '$.data.conversation_kind'), 'room'), json_extract(CAST(body AS TEXT), '$.data.conversation_id'), seq, status);`);
      return store;
    } catch { db.close(); throw new Error('Event store unavailable; existing data was preserved.'); }
  }
  close() { this.db.close(); this.key.fill(0); }
  /**
   * Issue and release events (package D, issue-events.ts): tables of their own in this file, sealed with the same key. An
   * older gateway validates only the tables above, so it opens this file as before. Throws when those tables hold anything
   * this build does not read: issue events are then off and the message events go on.
   */
  issueStore(): IssueEventStore { return new IssueEventStore(this.db, (id, value) => this.seal(id, value), (id, input) => this.unseal(id, input)); }
  private seal(id: string, value: unknown): Buffer {
    const nonce = randomBytes(12), cipher = createCipheriv('aes-256-gcm', this.key, nonce);
    cipher.setAAD(Buffer.from(`agentic-os-events-v1:${id}`));
    const bytes = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), bytes]);
  }
  private unseal(id: string, input: Uint8Array): unknown {
    const bytes = Buffer.from(input);
    if (bytes.length < 29 || bytes.length > 128 * 1024) throw new Error('Invalid encrypted record.');
    const cipher = createDecipheriv('aes-256-gcm', this.key, bytes.subarray(0, 12));
    cipher.setAAD(Buffer.from(`agentic-os-events-v1:${id}`)); cipher.setAuthTag(bytes.subarray(12, 28));
    return JSON.parse(Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString('utf8'));
  }
  private readSubscription(row: SubscriptionRow): EventSubscription {
    const value = subscriptionSchema.parse(this.unseal(row.id, row.payload));
    if (value.id !== row.id || (row.expires !== undefined && Number(row.expires) !== value.expiresAt)) throw new Error('Invalid subscription.');
    return value;
  }
  private validateStoredState(): void {
    const source = this.source();
    if (source && (!z.string().uuid().safeParse(source.epoch).success || !Number.isSafeInteger(source.seq) || source.seq < 0 || ![0, 1].includes(source.blocked))) throw new Error('Unknown source state.');
    const subscriptions = this.db.prepare('SELECT id, payload, expires FROM subscriptions').all() as unknown as SubscriptionRow[];
    if (subscriptions.length > MAX_SUBSCRIPTIONS || (subscriptions.length && !source)) throw new Error('Unknown subscription state.');
    for (const row of subscriptions) this.readSubscription(row);
    const operations = this.db.prepare('SELECT id, owner, nonce, expires FROM operations').all() as unknown as Array<{ id: string; owner: string; nonce: string; expires: number }>;
    if (operations.length > 1000 || operations.some(row => !/^sub_[a-f0-9]{64}$/.test(row.id) || typeof row.owner !== 'string' || !row.owner.length || row.owner.length > 90 || !z.string().uuid().safeParse(row.nonce).success || !Number.isSafeInteger(row.expires) || row.expires <= 0)) throw new Error('Unknown subscription operation.');
    const records = this.db.prepare('SELECT epoch, seq, value FROM records ORDER BY seq').all() as unknown as Array<SourceRow & { epoch: string }>;
    if (records.length > SOURCE_RETAIN || (records.length && !source)) throw new Error('Unknown source records.');
    for (const [i, row] of records.entries()) {
      const value = messageObservation.parse(JSON.parse(row.value));
      if (row.epoch !== source?.epoch || Number(row.seq) !== value.sourceSeq || (i && Number(row.seq) !== Number(records[i - 1]!.seq) + 1)) throw new Error('Unknown source records.');
    }
    if (records.length && Number(records.at(-1)!.seq) !== source?.seq) throw new Error('Unknown source checkpoint.');
    const count = Number((this.db.prepare('SELECT COUNT(*) AS n FROM outbox').get() as { n: number }).n);
    if (count > 1_000_000) throw new Error('Outbox inspection limit.');
    const bodySchema = z.union([z.object({ eventId: z.string().regex(/^evt_[a-f0-9]{64}$/), name: z.literal(MESSAGE_CREATED), timestamp: z.iso.datetime({ offset: true }), data: messagePayload, cursor: z.string().max(100) }).strict(),
      z.object({ eventId: z.string().regex(/^evt_[a-f0-9]{64}$/), name: z.literal(CONVERSATION_ATTENTION), timestamp: z.iso.datetime({ offset: true }), data: attentionPayload, cursor: z.string().max(100) }).strict()]);
    const rows = this.db.prepare('SELECT sub_id, event_id, seq, body, status, attempts, next_at, lease, lease_until FROM outbox').all() as unknown as Array<{ sub_id: string; event_id: string; seq: number; body: Uint8Array; status: string; attempts: number; next_at: number; lease: string | null; lease_until: number | null }>;
    for (const row of rows) {
      if (!/^sub_[a-f0-9]{64}$/.test(row.sub_id) || !Number.isSafeInteger(row.seq) || row.seq < 1 || !['pending', 'inflight', 'delivered', 'blocked', 'cancelled', 'denied'].includes(row.status) || !Number.isSafeInteger(row.attempts) || row.attempts < 0 || row.attempts > 6 || !Number.isSafeInteger(row.next_at) || row.next_at < 0 || Buffer.from(row.body).length > 256 * 1024) throw new Error('Unknown outbox state.');
      if (row.status === 'inflight' ? !z.string().uuid().safeParse(row.lease).success || !Number.isSafeInteger(row.lease_until) || Number(row.lease_until) <= 0 : row.lease !== null || row.lease_until !== null) throw new Error('Unknown lease state.');
      const body = bodySchema.parse(JSON.parse(Buffer.from(row.body).toString('utf8')));
      // An attention event's ID also hashes its internal state, which never leaves the PC: its shape is checked instead.
      const expected = body.name === CONVERSATION_ATTENTION ? body.eventId : `evt_${createHash('sha256').update(`${MESSAGE_CREATED}:${body.data.conversation_kind ? `${body.data.conversation_kind}:` : ''}${body.data.conversation_id}:${body.data.message_seq}`).digest('hex')}`;
      const cursor = /^([a-f0-9-]{36}):(0|[1-9]\d{0,15})$/i.exec(body.cursor), cursorSeq = cursor ? Number(cursor[2]) : NaN;
      if (body.eventId !== row.event_id || body.eventId !== expected || !cursor || cursor[1] !== source?.epoch || !Number.isSafeInteger(cursorSeq) || cursorSeq > row.seq) throw new Error('Unknown outbox evidence.');
    }
  }
  private transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try { const value = fn(); this.db.exec('COMMIT'); return value; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  source(): SourceState | undefined { return this.db.prepare('SELECT epoch, seq, blocked FROM source WHERE id = 1').get() as SourceState | undefined; }
  /** An existing cursor is never advanced over an unknown epoch or retention gap. */
  initializeSource(epoch: string, head: number, oldest: number, gap: boolean): SourceState {
    return this.transaction(() => {
      let current = this.source();
      if (!current) {
        this.db.prepare('INSERT INTO source(id, epoch, seq, blocked) VALUES (1, ?, ?, ?)').run(epoch, head, gap || this.allSubscriptions().length ? 1 : 0);
        current = this.source()!;
      } else if (gap || current.epoch !== epoch || current.seq > head || current.seq < oldest - 1) {
        this.db.prepare('UPDATE source SET blocked = 1 WHERE id = 1').run(); current = { ...current, blocked: 1 };
      }
      return current;
    });
  }
  subscription(id: string): EventSubscription | undefined {
    const row = this.db.prepare('SELECT id, payload FROM subscriptions WHERE id = ?').get(id) as SubscriptionRow | undefined;
    return row ? this.readSubscription(row) : undefined;
  }
  private allSubscriptions(): EventSubscription[] {
    return (this.db.prepare('SELECT id, payload FROM subscriptions').all() as unknown as SubscriptionRow[]).map(row => this.readSubscription(row));
  }
  private expire(now: number) {
    const rows = this.db.prepare('SELECT id FROM subscriptions WHERE expires <= ?').all(now) as unknown as Array<{ id: string }>;
    for (const row of rows) {
      this.db.prepare('DELETE FROM subscriptions WHERE id = ?').run(row.id);
      this.db.prepare("UPDATE outbox SET status = 'cancelled', lease = NULL, lease_until = NULL WHERE sub_id = ? AND status IN ('pending', 'inflight')").run(row.id);
    }
    // Nothing can retry a blocked delivery once its subscription has gone, and it must not hold back a later one with the
    // same id. Cancelled, a resume from an older cursor can still recover it. Also clears rows left by earlier builds.
    this.db.prepare("UPDATE outbox SET status = 'cancelled', lease = NULL, lease_until = NULL WHERE status = 'blocked' AND sub_id NOT IN (SELECT id FROM subscriptions)").run();
  }
  /** Expiration must work even while the source backend is offline or blocked. */
  expireDue(now: number): number | undefined {
    return this.transaction(() => {
      this.expire(now);
      const row = this.db.prepare('SELECT MIN(expires) AS at FROM subscriptions').get() as { at: number | null };
      return row.at === null ? undefined : Number(row.at);
    });
  }
  private enqueue(sub: EventSubscription, value: MessageObservation, now: number) {
    const name: EventName = sub.name ?? MESSAGE_CREATED;
    if (value.sourceSeq <= sub.startSeq || !matchesEvent(name, sub.filters, value)) return;
    const event = subscriptionEvent(name, value), previous = this.db.prepare('SELECT body, status, seq FROM outbox WHERE sub_id = ? AND event_id = ?').get(sub.id, event.eventId) as { body: Uint8Array; status: string; seq: number } | undefined;
    // The same transition recorded again (a later source record, a replay) is the same event: it never wakes twice.
    if (previous && name === CONVERSATION_ATTENTION) return;
    if (previous) {
      const prior = JSON.parse(Buffer.from(previous.body).toString('utf8')) as typeof event;
      if (previous.seq !== value.sourceSeq || JSON.stringify({ ...prior, cursor: null }) !== JSON.stringify(event)) throw new Error('Conflicting event evidence.');
    }
    if (previous && previous.status !== 'cancelled') return;
    const count = Number((this.db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE status IN ('pending', 'inflight', 'blocked')").get() as { n: number }).n);
    if (count >= MAX_PENDING) throw new Error('Event outbox full.');
    if (previous) this.db.prepare("UPDATE outbox SET status = 'pending', attempts = 0, next_at = ? WHERE sub_id = ? AND event_id = ? AND status = 'cancelled'").run(now, sub.id, event.eventId);
    else {
      // A delivery may overtake a blocked different conversation. Its stable cursor must remain behind every earlier pending event.
      const safe = this.safeCursor(sub.id, sub.epoch), floor = Number(safe.slice(safe.lastIndexOf(':') + 1));
      const body = Buffer.from(JSON.stringify(subscriptionEvent(name, value, `${sub.epoch}:${Math.min(value.sourceSeq - 1, floor)}`)));
      this.db.prepare("INSERT INTO outbox(sub_id, event_id, seq, body, status, attempts, next_at) VALUES (?, ?, ?, ?, 'pending', 0, ?)").run(sub.id, event.eventId, value.sourceSeq, body, now);
    }
  }
  /** The source checkpoint and all matching outbox records commit together. */
  ingest(epoch: string, input: MessageObservation, now: number): void {
    const event = messageObservation.parse(input), encoded = JSON.stringify(event);
    let fault = false;
    try { this.transaction(() => {
      const state = this.source();
      if (!state || state.blocked || state.epoch !== epoch) { fault = true; return; }
      if (event.sourceSeq <= state.seq) {
        const prior = this.db.prepare('SELECT value FROM records WHERE epoch = ? AND seq = ?').get(epoch, event.sourceSeq) as { value: string } | undefined;
        if (!prior || prior.value !== encoded) { this.db.prepare('UPDATE source SET blocked = 1 WHERE id = 1').run(); fault = true; }
        return;
      }
      if (event.sourceSeq !== state.seq + 1) { this.db.prepare('UPDATE source SET blocked = 1 WHERE id = 1').run(); fault = true; return; }
      this.db.prepare('INSERT INTO records(epoch, seq, value) VALUES (?, ?, ?)').run(epoch, event.sourceSeq, encoded);
      for (const sub of this.allSubscriptions()) if (sub.epoch === epoch && sub.expiresAt > now) this.enqueue(sub, event, now);
      this.db.prepare('UPDATE source SET seq = ? WHERE id = 1').run(event.sourceSeq);
      this.db.prepare('DELETE FROM records WHERE epoch = ? AND seq <= ?').run(epoch, Math.max(0, event.sourceSeq - SOURCE_RETAIN));
    }); } catch (error) {
      // An outbox failure or conflicting record is unknown evidence: stop rather than advance or spin.
      this.db.prepare('UPDATE source SET blocked = 1 WHERE id = 1').run();
      throw error;
    }
    if (fault) throw new Error('Event source history is unknown.');
  }
  /** Replay retained backend records and source records that arrived during subscription verification. */
  beginSubscription(id: string, owner: string, now: number): string {
    return this.transaction(() => {
      this.db.prepare('DELETE FROM operations WHERE expires <= ?').run(now);
      const count = Number((this.db.prepare('SELECT COUNT(*) AS n FROM operations').get() as { n: number }).n);
      if (count >= 1000) throw new Error('Subscription operation limit.');
      const nonce = randomUUID();
      this.db.prepare('INSERT INTO operations(id, owner, nonce, expires) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET owner = excluded.owner, nonce = excluded.nonce, expires = excluded.expires').run(id, owner, nonce, now + 30_000);
      return nonce;
    });
  }
  putSubscription(input: EventSubscription, history: MessageObservation[], historyHead: number, now: number, nonce: string): EventSubscription {
    const candidate = subscriptionSchema.parse(input);
    return this.transaction(() => {
      const state = this.source();
      if (!state || state.blocked || state.epoch !== candidate.epoch) throw new Error('Event source unavailable.');
      const operation = this.db.prepare('SELECT owner, nonce, expires FROM operations WHERE id = ?').get(candidate.id) as { owner: string; nonce: string; expires: number } | undefined;
      if (!operation || operation.owner !== candidate.owner || operation.nonce !== nonce || operation.expires <= now) throw new Error('Subscription operation superseded.');
      this.expire(now);
      const prior = this.subscription(candidate.id);
      if (!prior && this.allSubscriptions().length >= MAX_SUBSCRIPTIONS) throw new Error('Subscription limit.');
      if (prior && prior.owner !== candidate.owner) throw new Error('Subscription owner mismatch.');
      const changedKey = !!prior && prior.secret !== candidate.secret;
      const keepOld = !!prior && prior.rotateUntil > now;
      const sub = subscriptionSchema.parse({ ...candidate, startSeq: prior?.startSeq ?? candidate.startSeq,
        previousSecret: changedKey ? prior!.secret : keepOld ? prior!.previousSecret : null,
        rotateUntil: changedKey ? now + ROTATION_MS : keepOld ? prior!.rotateUntil : 0 });
      const recent = this.db.prepare('SELECT seq, value FROM records WHERE epoch = ? AND seq > ? AND seq <= ? ORDER BY seq').all(candidate.epoch, historyHead, state.seq) as unknown as SourceRow[];
      if (state.seq > historyHead && (recent.length !== state.seq - historyHead || recent[0]?.seq !== historyHead + 1)) throw new Error('Event source history is unknown.');
      // The callback has just answered its challenge: a blocked delivery need not wait for its next attempt.
      this.db.prepare("UPDATE outbox SET status = 'pending', attempts = 0, next_at = ? WHERE sub_id = ? AND status = 'blocked'").run(now, sub.id);
      for (const event of [...history, ...recent.map(row => messageObservation.parse(JSON.parse(row.value)))]) this.enqueue(sub, event, now);
      this.db.prepare('INSERT INTO subscriptions(id, payload, expires) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET payload = excluded.payload, expires = excluded.expires').run(sub.id, this.seal(sub.id, sub), sub.expiresAt);
      this.db.prepare('DELETE FROM operations WHERE id = ? AND nonce = ?').run(sub.id, nonce);
      return sub;
    });
  }
  unsubscribe(id: string, owner: string): void {
    this.transaction(() => {
      this.db.prepare('DELETE FROM operations WHERE id = ? AND owner = ?').run(id, owner);
      const sub = this.subscription(id);
      if (!sub || sub.owner !== owner) return;
      this.db.prepare('DELETE FROM subscriptions WHERE id = ?').run(id);
      this.db.prepare("UPDATE outbox SET status = 'cancelled', lease = NULL, lease_until = NULL WHERE sub_id = ? AND status IN ('pending', 'inflight', 'blocked')").run(id);
    });
  }
  claim(now: number): ClaimedDelivery | undefined {
    return this.transaction(() => {
      this.expire(now);
      const state = this.source(); if (!state || state.blocked) return undefined;
      this.db.prepare("UPDATE outbox SET status = CASE WHEN attempts >= 6 THEN 'blocked' ELSE 'pending' END, lease = NULL, lease_until = NULL WHERE status = 'inflight' AND lease_until <= ?").run(now);
      // One more attempt, not six: 5 becomes the sixth when it is claimed.
      this.db.prepare("UPDATE outbox SET status = 'pending', attempts = 5, next_at = ? WHERE status = 'blocked' AND next_at <= ? AND sub_id IN (SELECT id FROM subscriptions WHERE expires > ?)").run(now, now, now);
      const row = this.db.prepare(`SELECT o.sub_id, o.event_id, o.seq, o.body, o.attempts FROM outbox o JOIN subscriptions s ON s.id = o.sub_id
        WHERE o.status = 'pending' AND o.next_at <= ? AND s.expires > ? AND NOT EXISTS
        (SELECT 1 FROM outbox p WHERE p.sub_id = o.sub_id AND p.seq < o.seq AND p.status IN ('pending', 'inflight', 'blocked') AND
          (CAST(substr(json_extract(CAST(o.body AS TEXT), '$.cursor'), instr(json_extract(CAST(o.body AS TEXT), '$.cursor'), ':') + 1) AS INTEGER) >= p.seq OR
          (COALESCE(json_extract(CAST(p.body AS TEXT), '$.data.conversation_kind'), 'room') = COALESCE(json_extract(CAST(o.body AS TEXT), '$.data.conversation_kind'), 'room')
          AND json_extract(CAST(p.body AS TEXT), '$.data.conversation_id') = json_extract(CAST(o.body AS TEXT), '$.data.conversation_id')))) ORDER BY o.next_at, o.seq LIMIT 1`).get(now, now) as Omit<DeliveryRow, 'lease'> | undefined;
      if (!row) return undefined;
      const sub = this.subscription(row.sub_id); if (!sub) return undefined;
      const lease = randomUUID(), attempts = row.attempts + 1;
      this.db.prepare("UPDATE outbox SET status = 'inflight', attempts = ?, lease = ?, lease_until = ? WHERE sub_id = ? AND event_id = ?").run(attempts, lease, now + 120_000, row.sub_id, row.event_id);
      return { subscription: sub, eventId: row.event_id, sourceSeq: row.seq, body: Buffer.from(row.body), attempts, lease };
    });
  }
  finish(item: ClaimedDelivery, status: number | null, now: number): void {
    this.transaction(() => {
      const row = this.db.prepare('SELECT status, lease FROM outbox WHERE sub_id = ? AND event_id = ?').get(item.subscription.id, item.eventId) as { status: string; lease: string | null } | undefined;
      if (!row || row.status !== 'inflight' || row.lease !== item.lease) return;
      const ok = status !== null && status >= 200 && status < 300;
      // The receiver refused it: never sent again, and it holds nothing back. Events carry no text and may arrive out of
      // order, so the next message in the conversation still wakes the reader, who reads what came before it.
      const refused = status === 410 || status === 413 || (status !== null && status >= 400 && status < 500 && status !== 408 && status !== 429);
      // Out of attempts is an outage, not a refusal: it keeps its place and its conversation's order until the receiver is back.
      const exhausted = !ok && !refused && item.attempts >= 6;
      const stale = exhausted && now - Date.parse((JSON.parse(item.body.toString('utf8')) as { timestamp: string }).timestamp) >= GIVE_UP_MS;
      const state = ok ? 'delivered' : refused || stale ? 'denied' : exhausted ? 'blocked' : 'pending';
      const next = now + (exhausted ? PARKED_RETRY_MS : Math.min(60_000, 1000 * 2 ** Math.max(0, item.attempts - 1)));
      this.db.prepare('UPDATE outbox SET status = ?, next_at = ?, lease = NULL, lease_until = NULL WHERE sub_id = ? AND event_id = ?').run(state, next, item.subscription.id, item.eventId);
    });
  }
  deny(item: ClaimedDelivery): void {
    this.transaction(() => { this.db.prepare("UPDATE outbox SET status = 'denied', lease = NULL, lease_until = NULL WHERE sub_id = ? AND event_id = ? AND status = 'inflight' AND lease = ?").run(item.subscription.id, item.eventId, item.lease); });
  }
  nextAttempt(now: number): number | undefined {
    const expiry = (this.db.prepare('SELECT MIN(expires) AS at FROM subscriptions').get() as { at: number | null }).at;
    if (this.source()?.blocked) return expiry === null ? undefined : Math.max(now, Number(expiry));
    const row = this.db.prepare(`SELECT MIN(CASE WHEN o.status = 'inflight' THEN o.lease_until ELSE o.next_at END) AS at FROM outbox o JOIN subscriptions s ON s.id = o.sub_id
      WHERE o.status IN ('pending', 'inflight', 'blocked') AND s.expires > ? AND NOT EXISTS
      (SELECT 1 FROM outbox p WHERE p.sub_id = o.sub_id AND p.seq < o.seq AND p.status IN ('pending', 'inflight', 'blocked') AND
        (CAST(substr(json_extract(CAST(o.body AS TEXT), '$.cursor'), instr(json_extract(CAST(o.body AS TEXT), '$.cursor'), ':') + 1) AS INTEGER) >= p.seq OR
        (COALESCE(json_extract(CAST(p.body AS TEXT), '$.data.conversation_kind'), 'room') = COALESCE(json_extract(CAST(o.body AS TEXT), '$.data.conversation_kind'), 'room')
        AND json_extract(CAST(p.body AS TEXT), '$.data.conversation_id') = json_extract(CAST(o.body AS TEXT), '$.data.conversation_id'))))`).get(now) as { at: number | null };
    const values = [row.at, expiry].filter((value): value is number => value !== null);
    return values.length ? Math.max(now, Math.min(...values.map(Number))) : undefined;
  }
  safeCursor(id: string, epoch: string): string {
    const source = this.source();
    if (!source || source.blocked || source.epoch !== epoch) throw new Error('Event source unavailable.');
    const row = this.db.prepare("SELECT MIN(seq) AS seq FROM outbox WHERE sub_id = ? AND status IN ('pending', 'inflight', 'blocked')").get(id) as { seq: number | null };
    return `${epoch}:${row.seq === null ? source.seq : Math.min(source.seq, Number(row.seq) - 1)}`;
  }
}

export function subscriptionId(owner: string, url: string, filters: z.infer<typeof eventFilters>, name: EventName = MESSAGE_CREATED): string {
  const normalized = eventFilters.parse(filters);
  const args = { team_id: normalized.team_id ?? null, conversation_id: normalized.conversation_id ?? null, aura_mentions_only: normalized.aura_mentions_only };
  return `sub_${createHash('sha256').update(JSON.stringify([owner, new URL(url).href, name, args])).digest('hex')}`;
}
