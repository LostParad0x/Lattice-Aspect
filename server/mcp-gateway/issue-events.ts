import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod/v4';
import type { Backend } from './backend.js';
import { ISSUE_EVENT_NAMES, gapEvent, issueChangedDefinition, issueEvent, issueEventFilters, issueEventPayload, matchesIssueEvent, releaseChangedDefinition, type IssueEventFilters, type IssueEventName, type IssueEventRecord } from './issue-event-definition.js';
import { CallbackError, postCallback, signingSecret, validateCallbackDestination, verifyCallback, type CallbackDependencies } from './event-webhook.js';
import { GatewayError, eventGrantSchema, type Authenticator, type EventGrant } from './security.js';
import { EventRpcError } from './event-errors.js';

/**
 * Issue and release events at the gateway (package D, 2026-11-19; docs/issues/notes/D.md), beside the message events and
 * built the same way: the subscriber names a callback, a signed challenge proves it, each delivery is signed with Standard
 * Webhooks headers, a stable event id and the same body on every retry, and the subscription lasts at most a day, bounded
 * by the grant. What differs, and why:
 *
 * - The source is the service's issue change feed (server/platform/mcp-issues.ts), which lives in the service's memory:
 *   its numbers start again with each service (a new epoch) and it holds the newest 500. The gateway reads it every few
 *   seconds while a subscription lives (no stream). A cursor of another epoch, or one older than the feed holds, is a gap:
 *   each live subscription is told once with a "gap" callback, and reading goes on from the oldest change held. Nothing is
 *   blocked waiting for the owner, since the missed changes can never be read from the feed anyway; the reader reads the
 *   records with issues_read.
 * - Its own tables in the same encrypted SQLite file (issue_source, issue_subscriptions, issue_outbox). An older gateway
 *   validates only its own tables, so it reads the file as before, and these never hold anything it would refuse.
 * - The scope is issues_read, captured into the grant and rechecked before every delivery; the owner's level for the
 *   assistant and the project are asked of the service before every delivery too (an assistant turned Off receives
 *   nothing, and so does one whose key lost the scope or was revoked: its subscription ends).
 * - A change the subscriber made itself (an assistant actor with its principal's id) is never sent to it. A callback holds
 *   ids and the kind of change only.
 * - At most 32 issue subscriptions and 2000 deliveries waiting, apart from the message events' own limits.
 */

const MAX_SUBSCRIPTIONS = 32, MAX_PENDING = 2000, MAX_REPLAY = 500, ROTATION_MS = 5 * 60_000;
const DEFAULT_TTL = 24 * 60 * 60_000, MAX_TTL = 24 * 60 * 60_000, VERIFY_CACHE_MS = 5 * 60_000;
const PARKED_RETRY_MS = 5 * 60_000, GIVE_UP_MS = 24 * 60 * 60_000;
const cursorPattern = /^([a-f0-9-]{36}):(0|[1-9]\d{0,15})$/i;
const subscriptionSchema = z.object({
  id: z.string().regex(/^isub_[a-f0-9]{64}$/), owner: z.string().min(1).max(90), principal: z.string().regex(/^[a-z][a-z0-9-]{1,39}$/),
  name: z.enum(ISSUE_EVENT_NAMES), filters: issueEventFilters,
  url: z.string().max(2048), secret: z.string().refine(signingSecret), previousSecret: z.string().refine(signingSecret).nullable(), rotateUntil: z.number().int().nonnegative(),
  grant: eventGrantSchema, expiresAt: z.number().int().positive(), epoch: z.string().uuid(), startSeq: z.number().int().nonnegative().safe(),
}).strict();
export type IssueSubscription = z.infer<typeof subscriptionSchema>;
const bodySchema = z.object({ eventId: z.string().regex(/^evt_[a-f0-9]{64}$/), name: z.enum(ISSUE_EVENT_NAMES), timestamp: z.iso.datetime({ offset: true }), data: issueEventPayload, cursor: z.string().max(100) }).strict();
type Body = z.infer<typeof bodySchema>;
export interface ClaimedIssueDelivery { subscription: IssueSubscription; eventId: string; body: Buffer; attempts: number; lease: string; projectId: string }

/** Issue subscriptions and their deliveries, in tables of their own inside the gateway's event store (EventStore.issueStore). */
export class IssueEventStore {
  constructor(private readonly db: DatabaseSync, private readonly seal: (id: string, value: unknown) => Buffer, private readonly unseal: (id: string, input: Uint8Array) => unknown) {
    db.exec(`CREATE TABLE IF NOT EXISTS issue_source (id INTEGER PRIMARY KEY CHECK(id = 1), epoch TEXT NOT NULL, seq INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS issue_subscriptions (id TEXT PRIMARY KEY, payload BLOB NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS issue_outbox (sub_id TEXT NOT NULL, event_id TEXT NOT NULL, ord INTEGER NOT NULL, body BLOB NOT NULL,
        status TEXT NOT NULL, attempts INTEGER NOT NULL, next_at INTEGER NOT NULL, lease TEXT, lease_until INTEGER, PRIMARY KEY(sub_id, event_id));
      CREATE INDEX IF NOT EXISTS issue_outbox_due ON issue_outbox(status, next_at);`);
    this.validate();
  }
  /** Every stored row read in its exact shape before anything is written; anything else refuses issue events, keeping the rows. */
  private validate(): void {
    const source = this.source();
    if (source && (!z.string().uuid().safeParse(source.epoch).success || !Number.isSafeInteger(source.seq) || source.seq < 0)) throw new Error('Unknown issue event source.');
    const subs = this.db.prepare('SELECT id, payload, expires FROM issue_subscriptions').all() as unknown as Array<{ id: string; payload: Uint8Array; expires: number }>;
    if (subs.length > MAX_SUBSCRIPTIONS) throw new Error('Unknown issue subscriptions.');
    for (const row of subs) this.read(row);
    for (const row of this.db.prepare('SELECT sub_id, event_id, body, status, attempts FROM issue_outbox').all() as unknown as Array<{ sub_id: string; event_id: string; body: Uint8Array; status: string; attempts: number }>) {
      const body = bodySchema.parse(JSON.parse(Buffer.from(row.body).toString('utf8')));
      if (body.eventId !== row.event_id || !/^isub_[a-f0-9]{64}$/.test(row.sub_id) || !['pending', 'inflight', 'delivered', 'blocked', 'cancelled', 'denied'].includes(row.status) || row.attempts < 0 || row.attempts > 6) throw new Error('Unknown issue outbox.');
    }
  }
  private read(row: { id: string; payload: Uint8Array; expires?: number }): IssueSubscription {
    const value = subscriptionSchema.parse(this.unseal(row.id, row.payload));
    if (value.id !== row.id || (row.expires !== undefined && Number(row.expires) !== value.expiresAt)) throw new Error('Invalid issue subscription.');
    return value;
  }
  private transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try { const value = fn(); this.db.exec('COMMIT'); return value; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  source(): { epoch: string; seq: number } | undefined { return this.db.prepare('SELECT epoch, seq FROM issue_source WHERE id = 1').get() as { epoch: string; seq: number } | undefined; }
  private setSource(epoch: string, seq: number): void { this.db.prepare('INSERT INTO issue_source(id, epoch, seq) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET epoch = excluded.epoch, seq = excluded.seq').run(epoch, seq); }
  subscription(id: string): IssueSubscription | undefined { const row = this.db.prepare('SELECT id, payload FROM issue_subscriptions WHERE id = ?').get(id) as { id: string; payload: Uint8Array } | undefined; return row ? this.read(row) : undefined; }
  all(): IssueSubscription[] { return (this.db.prepare('SELECT id, payload FROM issue_subscriptions').all() as unknown as Array<{ id: string; payload: Uint8Array }>).map((row) => this.read(row)); }
  live(now: number): boolean { return !!(this.db.prepare('SELECT 1 AS x FROM issue_subscriptions WHERE expires > ? LIMIT 1').get(now)); }
  private enqueue(subId: string, body: Body, now: number): void {
    const prior = this.db.prepare('SELECT status FROM issue_outbox WHERE sub_id = ? AND event_id = ?').get(subId, body.eventId) as { status: string } | undefined;
    // the same change, replayed or read again, is the same event: it is sent once, unless a cancelled one is asked for again
    if (prior && prior.status !== 'cancelled') return;
    const waiting = Number((this.db.prepare("SELECT COUNT(*) AS n FROM issue_outbox WHERE status IN ('pending', 'inflight', 'blocked')").get() as { n: number }).n);
    if (waiting >= MAX_PENDING) throw new Error('Issue event outbox full.');
    if (prior) { this.db.prepare("UPDATE issue_outbox SET status = 'pending', attempts = 0, next_at = ? WHERE sub_id = ? AND event_id = ?").run(now, subId, body.eventId); return; }
    const ord = Number((this.db.prepare('SELECT COALESCE(MAX(ord), 0) + 1 AS n FROM issue_outbox').get() as { n: number }).n);
    this.db.prepare("INSERT INTO issue_outbox(sub_id, event_id, ord, body, status, attempts, next_at) VALUES (?, ?, ?, ?, 'pending', 0, ?)").run(subId, body.eventId, ord, Buffer.from(JSON.stringify(bodySchema.parse(body))), now);
  }
  /** A subscription and the changes it is to be sent first, in one transaction; the source is set when it is the first. */
  put(sub: IssueSubscription, backlog: Body[], head: { epoch: string; seq: number }, now: number): IssueSubscription {
    const candidate = subscriptionSchema.parse(sub);
    return this.transaction(() => {
      this.expire(now);
      const prior = this.subscription(candidate.id);
      if (!prior && this.all().length >= MAX_SUBSCRIPTIONS) throw new Error('Issue subscription limit.');
      if (prior && prior.owner !== candidate.owner) throw new Error('Subscription owner mismatch.');
      const changedKey = !!prior && prior.secret !== candidate.secret, keepOld = !!prior && prior.rotateUntil > now;
      const next = subscriptionSchema.parse({ ...candidate, previousSecret: changedKey ? prior!.secret : keepOld ? prior!.previousSecret : null, rotateUntil: changedKey ? now + ROTATION_MS : keepOld ? prior!.rotateUntil : 0 });
      if (!this.source()) this.setSource(head.epoch, head.seq);
      this.db.prepare("UPDATE issue_outbox SET status = 'pending', attempts = 0, next_at = ? WHERE sub_id = ? AND status = 'blocked'").run(now, next.id);
      for (const body of backlog) this.enqueue(next.id, body, now);
      this.db.prepare('INSERT INTO issue_subscriptions(id, payload, expires) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET payload = excluded.payload, expires = excluded.expires').run(next.id, this.seal(next.id, next), next.expiresAt);
      return next;
    });
  }
  /**
   * The changes read from the feed after the checkpoint, each matched to every live subscription of that epoch, and the
   * checkpoint moved, together. A gap first tells each live subscription once and moves them all to this epoch.
   */
  ingest(epoch: string, events: IssueEventRecord[], to: number, now: number, gap?: { from: string; at: string }): void {
    this.transaction(() => {
      let subs = this.all().filter((s) => s.expiresAt > now);
      if (gap) {
        // a subscription made in this run already started here; every other one is told, once, and moved to this run
        for (const s of subs) {
          if (s.epoch === epoch) continue;
          this.enqueue(s.id, gapEvent(s.name, s.id, s.filters, gap.from, `${epoch}:${to}`, gap.at), now);
          const moved = subscriptionSchema.parse({ ...s, epoch, startSeq: to });
          this.db.prepare('UPDATE issue_subscriptions SET payload = ? WHERE id = ?').run(this.seal(moved.id, moved), moved.id);
        }
        subs = subs.map((s) => (s.epoch === epoch ? s : { ...s, epoch, startSeq: to }));
      }
      let last = to;
      for (const record of events) {
        for (const s of subs) if (s.epoch === epoch && record.seq > s.startSeq && matchesIssueEvent(s.name, s.filters, s.principal, record)) this.enqueue(s.id, issueEvent(s.name, epoch, record, `${epoch}:${record.seq}`), now);
        last = Math.max(last, record.seq);
      }
      this.setSource(epoch, last);
    });
  }
  unsubscribe(id: string, owner: string): void {
    this.transaction(() => {
      const sub = this.subscription(id);
      if (!sub || sub.owner !== owner) return;
      this.db.prepare('DELETE FROM issue_subscriptions WHERE id = ?').run(id);
      this.db.prepare("UPDATE issue_outbox SET status = 'cancelled', lease = NULL, lease_until = NULL WHERE sub_id = ? AND status IN ('pending', 'inflight', 'blocked')").run(id);
    });
  }
  private expire(now: number): void {
    for (const row of this.db.prepare('SELECT id FROM issue_subscriptions WHERE expires <= ?').all(now) as unknown as Array<{ id: string }>) {
      this.db.prepare('DELETE FROM issue_subscriptions WHERE id = ?').run(row.id);
      this.db.prepare("UPDATE issue_outbox SET status = 'cancelled', lease = NULL, lease_until = NULL WHERE sub_id = ? AND status IN ('pending', 'inflight', 'blocked')").run(row.id);
    }
  }
  /** The next delivery due: per subscription in order, one blocked delivery holding the later ones back until it is given up. */
  claim(now: number): ClaimedIssueDelivery | undefined {
    return this.transaction(() => {
      this.expire(now);
      this.db.prepare("UPDATE issue_outbox SET status = CASE WHEN attempts >= 6 THEN 'blocked' ELSE 'pending' END, lease = NULL, lease_until = NULL WHERE status = 'inflight' AND lease_until <= ?").run(now);
      this.db.prepare("UPDATE issue_outbox SET status = 'pending', attempts = 5, next_at = ? WHERE status = 'blocked' AND next_at <= ?").run(now, now);
      const row = this.db.prepare(`SELECT o.sub_id, o.event_id, o.body, o.attempts FROM issue_outbox o JOIN issue_subscriptions s ON s.id = o.sub_id
        WHERE o.status = 'pending' AND o.next_at <= ? AND s.expires > ? AND NOT EXISTS
        (SELECT 1 FROM issue_outbox p WHERE p.sub_id = o.sub_id AND p.ord < o.ord AND p.status IN ('pending', 'inflight', 'blocked')) ORDER BY o.next_at, o.ord LIMIT 1`).get(now, now) as { sub_id: string; event_id: string; body: Uint8Array; attempts: number } | undefined;
      if (!row) return undefined;
      const sub = this.subscription(row.sub_id); if (!sub) return undefined;
      const lease = randomUUID(), attempts = row.attempts + 1, body = Buffer.from(row.body);
      this.db.prepare("UPDATE issue_outbox SET status = 'inflight', attempts = ?, lease = ?, lease_until = ? WHERE sub_id = ? AND event_id = ?").run(attempts, lease, now + 120_000, row.sub_id, row.event_id);
      return { subscription: sub, eventId: row.event_id, body, attempts, lease, projectId: (JSON.parse(body.toString('utf8')) as Body).data.project_id };
    });
  }
  finish(item: ClaimedIssueDelivery, status: number | null, now: number): void {
    this.transaction(() => {
      const row = this.db.prepare('SELECT status, lease FROM issue_outbox WHERE sub_id = ? AND event_id = ?').get(item.subscription.id, item.eventId) as { status: string; lease: string | null } | undefined;
      if (!row || row.status !== 'inflight' || row.lease !== item.lease) return;
      const ok = status !== null && status >= 200 && status < 300;
      const refused = status === 410 || status === 413 || (status !== null && status >= 400 && status < 500 && status !== 408 && status !== 429);
      const exhausted = !ok && !refused && item.attempts >= 6;
      const stale = exhausted && now - Date.parse((JSON.parse(item.body.toString('utf8')) as Body).timestamp) >= GIVE_UP_MS;
      const state = ok ? 'delivered' : refused || stale ? 'denied' : exhausted ? 'blocked' : 'pending';
      const next = now + (exhausted ? PARKED_RETRY_MS : Math.min(60_000, 1000 * 2 ** Math.max(0, item.attempts - 1)));
      this.db.prepare('UPDATE issue_outbox SET status = ?, next_at = ?, lease = NULL, lease_until = NULL WHERE sub_id = ? AND event_id = ?').run(state, next, item.subscription.id, item.eventId);
    });
  }
  /** Not sent and never will be (the subscriber may not have it now); it holds nothing back. */
  deny(item: ClaimedIssueDelivery): void {
    this.transaction(() => { this.db.prepare("UPDATE issue_outbox SET status = 'denied', lease = NULL, lease_until = NULL WHERE sub_id = ? AND event_id = ? AND status = 'inflight' AND lease = ?").run(item.subscription.id, item.eventId, item.lease); });
  }
  nextAttempt(now: number): number | undefined {
    const row = this.db.prepare("SELECT MIN(CASE WHEN status = 'inflight' THEN lease_until ELSE next_at END) AS at FROM issue_outbox WHERE status IN ('pending', 'inflight', 'blocked')").get() as { at: number | null };
    return row.at === null ? undefined : Math.max(now, Number(row.at));
  }
  /** Where a subscriber resumes: behind every delivery of its still waiting, else the checkpoint. */
  safeCursor(id: string): string {
    const source = this.source();
    if (!source) throw new Error('Issue event source unavailable.');
    const waiting = (this.db.prepare("SELECT body FROM issue_outbox WHERE sub_id = ? AND status IN ('pending', 'inflight', 'blocked') ORDER BY ord LIMIT 1").get(id) as { body: Uint8Array } | undefined);
    if (!waiting) return `${source.epoch}:${source.seq}`;
    const m = cursorPattern.exec((JSON.parse(Buffer.from(waiting.body).toString('utf8')) as Body).cursor);
    return m && m[1] === source.epoch ? `${source.epoch}:${Math.max(0, Number(m[2]) - 1)}` : `${source.epoch}:${source.seq}`;
  }
  /** Outbox rows for one subscription (tests and diagnostics): the bodies hold ids and kinds only. */
  deliveries(id: string): Array<{ eventId: string; status: string; body: Body }> {
    return (this.db.prepare('SELECT event_id, status, body FROM issue_outbox WHERE sub_id = ? ORDER BY ord').all(id) as unknown as Array<{ event_id: string; status: string; body: Uint8Array }>).map((r) => ({ eventId: r.event_id, status: r.status, body: JSON.parse(Buffer.from(r.body).toString('utf8')) as Body }));
  }
}

const callback = z.object({ mode: z.literal('webhook'), url: z.string().min(1).max(2048), secret: z.string().refine(signingSecret) }).strict();
const subscribeInput = z.object({ name: z.enum(ISSUE_EVENT_NAMES), arguments: issueEventFilters, delivery: callback, cursor: z.string().max(100).nullable().optional(), ttlMs: z.number().int().positive().safe().nullable().optional(), _meta: z.record(z.string(), z.unknown()).optional() }).strict();
const unsubscribeInput = z.object({ name: z.enum(ISSUE_EVENT_NAMES), arguments: issueEventFilters, delivery: z.object({ mode: z.literal('webhook'), url: z.string().min(1).max(2048) }).strict(), _meta: z.record(z.string(), z.unknown()).optional() }).strict();
type IssueEventBackend = Pick<Backend, 'issueEventHead' | 'issueEventHistory' | 'issueEventMeta'>;
class AuthorizationLost extends Error {}
class ResourceLost extends Error {}
class RetryLater extends Error {}

export function issueSubscriptionId(owner: string, url: string, name: IssueEventName, filters: IssueEventFilters): string {
  const f = issueEventFilters.parse(filters);
  return `isub_${createHash('sha256').update(JSON.stringify([owner, new URL(url).href, name, f.project_id ?? null, !!f.all_projects])).digest('hex')}`;
}

export class IssueEvents {
  private readonly stop = new AbortController();
  private pollTask?: Promise<void>;
  private pumpTask?: Promise<void>;
  private timer?: NodeJS.Timeout;
  private active?: { id: string; abort: AbortController };
  private readonly verified = new Map<string, number>();
  private closed = false;
  private closing?: Promise<void>;
  constructor(private readonly options: { store: IssueEventStore; backend: IssueEventBackend; auth: Authenticator; listener: string; enabled: () => boolean; access?: () => 'allowed' | 'denied' | 'unknown'; webhook?: CallbackDependencies; now?: () => number; pollMs?: number }) {}
  private now() { return (this.options.now ?? Date.now)(); }
  /** The definitions this principal may subscribe to: both with issues_read, none without. */
  definitions(scopes: readonly string[]) { return scopes.includes('issues_read') ? [issueChangedDefinition, releaseChangedDefinition] : []; }
  start() { if (!this.pollTask && !this.closed) this.pollTask = this.poll(); }
  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true; this.stop.abort(); this.active?.abort.abort(); if (this.timer) clearTimeout(this.timer);
    return this.closing = (async () => { await Promise.allSettled([this.pollTask, this.pumpTask]); })();
  }
  private principal(header: string | undefined): { owner: string; id: string; grant: EventGrant } {
    if (!this.options.enabled() || !this.options.auth.captureEventGrant || !this.options.auth.recheckEventGrant) throw new EventRpcError(-32000, 'not_authorized');
    const principal = this.options.auth.authenticate(header, 'issues_read'), grant = this.options.auth.captureEventGrant(header, 'issues_read');
    if (principal.id !== grant.id) throw new EventRpcError(-32000, 'not_authorized');
    return { owner: `${this.options.listener}:${principal.id}`, id: principal.id, grant };
  }
  async subscribe(header: string | undefined, input: unknown, signal?: AbortSignal) {
    if (this.closed) throw new EventRpcError(-32000, 'subscription_unavailable');
    const parsed = subscribeInput.safeParse(input);
    if (!parsed.success) throw new EventRpcError(-32602, 'invalid_arguments');
    const p = parsed.data, who = this.principal(header);
    let url: string;
    try { url = new URL(p.delivery.url).href; } catch { throw new EventRpcError(-32015, 'invalid_destination'); }
    const id = issueSubscriptionId(who.owner, url, p.name, p.arguments), project = p.arguments.project_id ?? null;
    const combined = AbortSignal.any([AbortSignal.timeout(6000), this.stop.signal, ...(signal ? [signal] : [])]);
    try {
      const meta = await this.options.backend.issueEventMeta(who.id, project, combined);
      if (!meta.allowed) throw new EventRpcError(-32000, 'not_authorized');
      const cacheKey = createHash('sha256').update(`${who.owner}\0${url}\0${p.delivery.secret}`).digest('hex');
      for (const [k, at] of this.verified) if (at <= this.now()) this.verified.delete(k);
      if ((this.verified.get(cacheKey) ?? 0) <= this.now()) {
        await verifyCallback({ id, url, secret: p.delivery.secret }, { ...this.options.webhook, signal: combined });
        if (this.verified.size >= 128) this.verified.delete(this.verified.keys().next().value!);
        this.verified.set(cacheKey, this.now() + VERIFY_CACHE_MS);
      } else await validateCallbackDestination(url, { ...this.options.webhook, signal: combined });
      // where to start: the head; a cursor of this run that the feed still holds; otherwise the oldest held, said as truncated
      let after = meta.head, truncated = false;
      if (p.cursor) {
        const m = cursorPattern.exec(p.cursor), seq = m ? Number(m[2]) : NaN;
        if (!m || !Number.isSafeInteger(seq)) throw new EventRpcError(-32602, 'invalid_cursor');
        if (m[1] !== meta.epoch || seq < meta.oldest - 1 || seq > meta.head) { truncated = true; after = meta.oldest - 1; } else after = seq;
      }
      let history = await this.options.backend.issueEventHistory(meta.epoch, after, combined);
      if (history.gap) { truncated = true; after = history.oldest - 1; history = await this.options.backend.issueEventHistory(meta.epoch, after, combined); }
      if (history.gap || history.epoch !== meta.epoch) throw new EventRpcError(-32000, 'history_unavailable');
      let matching = history.events.filter((r) => matchesIssueEvent(p.name, p.arguments, who.id, r));
      if (matching.length > MAX_REPLAY) { truncated = true; matching = matching.slice(-MAX_REPLAY); }
      // checked again at the end: a key revoked or a level turned off while the challenge ran stops it here
      const final = this.principal(header), checked = await this.options.backend.issueEventMeta(who.id, project, combined);
      if (final.owner !== who.owner || !checked.allowed) throw new EventRpcError(-32000, 'not_authorized');
      this.checkGrant(final.grant);
      const now = this.now(), lifetime = Math.min(p.ttlMs ?? DEFAULT_TTL, MAX_TTL, Date.parse(final.grant.expiresAt) - now);
      if (lifetime < 1000) throw new EventRpcError(-32000, 'authorization_expiring');
      if (combined.aborted || this.closed) throw new EventRpcError(-32000, 'subscription_unavailable');
      const sub: IssueSubscription = { id, owner: who.owner, principal: who.id, name: p.name, filters: p.arguments, url, secret: p.delivery.secret, previousSecret: null, rotateUntil: 0, grant: final.grant, expiresAt: now + lifetime, epoch: meta.epoch, startSeq: history.head };
      const source = this.options.store.source();
      // a checkpoint of another run is moved by the next poll, which says the gap to every subscription; this one starts in this run
      this.options.store.put(sub, matching.map((r) => issueEvent(p.name, meta.epoch, r, `${meta.epoch}:${r.seq}`)), source && source.epoch === meta.epoch ? source : { epoch: meta.epoch, seq: history.head }, now);
      this.kick();
      return { id, refreshBefore: new Date(sub.expiresAt).toISOString(), cursor: this.options.store.safeCursor(id), truncated };
    } catch (error) {
      if (error instanceof EventRpcError) throw error;
      if (error instanceof AuthorizationLost) throw new EventRpcError(-32000, 'not_authorized');
      if (error instanceof CallbackError) throw new EventRpcError(-32015, error.reason);
      if (combined.aborted) throw new EventRpcError(-32015, 'timeout');
      if (error instanceof GatewayError) throw new EventRpcError(-32000, error.code === 'FORBIDDEN' || error.code === 'UNAUTHORIZED' ? 'not_authorized' : 'backend_unavailable');
      throw new EventRpcError(-32000, 'subscription_unavailable');
    }
  }
  unsubscribe(header: string | undefined, input: unknown) {
    const parsed = unsubscribeInput.safeParse(input);
    if (!parsed.success) throw new EventRpcError(-32602, 'invalid_arguments');
    if (!this.options.enabled()) throw new EventRpcError(-32000, 'not_authorized');
    const principal = this.options.auth.authenticate(header), owner = `${this.options.listener}:${principal.id}`;
    let url: string; try { url = new URL(parsed.data.delivery.url).href; } catch { throw new EventRpcError(-32602, 'invalid_arguments'); }
    const id = issueSubscriptionId(owner, url, parsed.data.name, parsed.data.arguments);
    this.options.store.unsubscribe(id, owner);
    if (this.active?.id === id) this.active.abort.abort();
    return {};
  }
  /** Reads the feed while a subscription lives; a gap (another run, or more changed than it holds) is said, then passed. */
  private async poll() {
    while (!this.stop.signal.aborted) {
      try {
        if (this.options.store.live(this.now())) await this.readFeed();
      } catch { /* the service is down, or has no issues module: asked again on the next round */ }
      try { await delay(this.options.pollMs ?? 5000, undefined, { signal: this.stop.signal, ref: false }); } catch { return; }
    }
  }
  /** One round of the feed, exposed for tests (the loop calls it). */
  async readFeed(): Promise<void> {
    const head = await this.options.backend.issueEventHead(this.stop.signal), source = this.options.store.source(), now = this.now();
    let gap: { from: string; at: string } | undefined, from = source;
    if (!source || source.epoch !== head.epoch || source.seq > head.head || source.seq < head.oldest - 1) {
      if (source) gap = { from: `${source.epoch}:${source.seq}`, at: new Date(now).toISOString() };
      from = { epoch: head.epoch, seq: source ? head.oldest - 1 : head.head };
    }
    if (!from) return;
    let events: IssueEventRecord[] = [];
    if (head.head > from.seq) {
      const history = await this.options.backend.issueEventHistory(from.epoch, from.seq, this.stop.signal);
      // more changed between two reads than the feed holds: the next round sees the checkpoint behind the oldest and says so
      if (history.gap || history.epoch !== from.epoch) { if (gap) this.options.store.ingest(from.epoch, [], from.seq, now, gap); return; }
      events = history.events;
    }
    if (!gap && !events.length && source?.seq === from.seq) return;
    this.options.store.ingest(from.epoch, events, from.seq, now, gap);
    this.kick();
  }
  private checkGrant(grant: EventGrant) {
    try { const current = this.options.auth.recheckEventGrant!(grant, 'issues_read'); if (current.id !== grant.id) throw new AuthorizationLost(); }
    catch (error) {
      if (error instanceof AuthorizationLost || (error instanceof GatewayError && (error.code === 'UNAUTHORIZED' || error.code === 'FORBIDDEN'))) throw new AuthorizationLost();
      throw new RetryLater();
    }
  }
  private async authorize(sub: IssueSubscription): Promise<IssueSubscription> {
    const current = this.options.store.subscription(sub.id);
    if (!current || current.owner !== sub.owner || current.expiresAt <= this.now() || !this.options.auth.recheckEventGrant) throw new AuthorizationLost();
    const status = this.options.access?.() ?? (this.options.enabled() ? 'allowed' : 'denied');
    if (status === 'unknown') throw new RetryLater();
    if (status !== 'allowed') throw new AuthorizationLost();
    if (current.secret !== sub.secret) throw new RetryLater();
    this.checkGrant(current.grant);
    const meta = await this.options.backend.issueEventMeta(current.principal, current.filters.project_id ?? null, this.stop.signal);
    if (!meta.allowed) throw new ResourceLost();
    return current;
  }
  private kick() {
    if (this.closed || this.pumpTask) return;
    if (this.timer) clearTimeout(this.timer); this.timer = undefined;
    let failed = false;
    this.pumpTask = this.pump().catch(() => { failed = true; }).finally(() => {
      this.pumpTask = undefined;
      if (this.closed) return;
      let next: number | undefined;
      try { next = this.options.store.nextAttempt(this.now()); } catch { failed = true; }
      if (failed || next !== undefined) { this.timer = setTimeout(() => this.kick(), failed ? 5000 : Math.max(1, next! - this.now())); this.timer.unref?.(); }
    });
  }
  private async pump() {
    while (!this.closed) {
      const item = this.options.store.claim(this.now());
      if (!item) return;
      const abort = new AbortController(); this.active = { id: item.subscription.id, abort };
      try {
        const sub = await this.authorize(item.subscription);
        const result = await postCallback({ id: sub.id, url: sub.url, secret: sub.secret, ...(sub.previousSecret && sub.rotateUntil > this.now() ? { previousSecret: sub.previousSecret } : {}) }, item.eventId, item.body,
          { ...this.options.webhook, signal: AbortSignal.any([abort.signal, this.stop.signal]), beforeSend: () => this.authorize(sub).then(() => undefined) });
        this.options.store.finish(item, result.status, this.now());
      } catch (error) {
        if (error instanceof AuthorizationLost) this.options.store.unsubscribe(item.subscription.id, item.subscription.owner);
        else if (error instanceof ResourceLost) this.options.store.deny(item);
        else this.options.store.finish(item, null, this.now());
      } finally { if (this.active?.abort === abort) this.active = undefined; }
    }
  }
}
