import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { EventStore, subscriptionId, type EventSubscription } from '../mcp-gateway/event-store.js';
import { eventFilters, type MessageObservation } from '../mcp-gateway/event-definition.js';
import { answerVolumeCheck, tmpDir } from './helpers.js';

answerVolumeCheck();

const team = 'a'.repeat(32), room = 'b'.repeat(32), owner = 'aura:aura', now = Date.now(), epoch = randomUUID();
const secret = `whsec_${Buffer.alloc(32, 17).toString('base64')}`, url = 'https://callback.example/private-path';
const filters = eventFilters.parse({ team_id: team, conversation_id: room, aura_mentions_only: true });
const grant = { kind: 'bearer' as const, id: 'aura', scopes: ['read_messages' as const], tokenHash: 'c'.repeat(64), listener: 'aura', expiresAt: new Date(now + 600_000).toISOString() };
const sub = (): EventSubscription => ({ id: subscriptionId(owner, url, filters), owner, filters, url, secret, previousSecret: null, rotateUntil: 0, grant, expiresAt: now + 500_000, epoch, startSeq: 0 });
const event = (sourceSeq: number, change: Partial<MessageObservation> = {}): MessageObservation => ({ conversationId: room, teamId: team, messageSeq: sourceSeq, sourceSeq, at: new Date(now).toISOString(), mentionedAura: true, origin: 'other', ...change });
/** Six failed attempts in a row, as an outage of about 31 seconds gives. */
function exhaust(store: EventStore, from: number): number {
  let at = from;
  for (let i = 0; i < 6; i++) { const item = store.claim(at)!; expect(item.attempts).toBe(i + 1); store.finish(item, 503, at); at += 60_000; }
  return at;
}
const FIVE_MINUTES = 5 * 60_000;
async function fixture() {
  const dir = tmpDir('aos-event-store-'), file = path.join(dir, 'events.sqlite'), key = Buffer.alloc(32, 41);
  const store = await EventStore.open(file, key);
  store.initializeSource(epoch, 0, 1, false);
  store.putSubscription(sub(), [], 0, now, store.beginSubscription(sub().id, owner, now));
  return { dir, file, key, store };
}

describe('encrypted event subscription and outbox state', () => {
  it('filters events, deduplicates replays and recovers the same ID and bytes after a restart', async () => {
    const f = await fixture();
    f.store.ingest(epoch, event(1, { teamId: 'd'.repeat(32) }), now);
    f.store.ingest(epoch, event(2, { mentionedAura: false }), now);
    f.store.ingest(epoch, event(3, { origin: 'aura' }), now);
    f.store.ingest(epoch, event(4), now);
    f.store.ingest(epoch, event(4), now);
    const first = f.store.claim(now)!;
    expect(first.sourceSeq).toBe(4);
    expect(JSON.parse(first.body.toString())).toMatchObject({ eventId: first.eventId, cursor: `${epoch}:3`, data: { conversation_id: room, message_seq: 4 } });
    expect(first.body.toString()).not.toContain(secret);
    f.store.close();
    const restarted = await EventStore.open(f.file, f.key);
    expect(restarted.claim(now + 1)).toBeUndefined();
    const retry = restarted.claim(now + 120_001)!;
    expect(retry.eventId).toBe(first.eventId); expect(retry.body.equals(first.body)).toBe(true); expect(retry.attempts).toBe(2);
    restarted.finish(retry, 200, now + 120_002);
    expect(restarted.claim(now + 120_003)).toBeUndefined();
    restarted.close();
    const raw = fs.readFileSync(f.file);
    expect(raw.includes(Buffer.from(secret))).toBe(false); expect(raw.includes(Buffer.from(url))).toBe(false); expect(raw.includes(Buffer.from(grant.tokenHash))).toBe(false);
  });
  it('keeps retries ordered and never advances past a delivery still waiting to be retried', async () => {
    const f = await fixture(); f.store.ingest(epoch, event(1), now); f.store.ingest(epoch, event(2), now);
    const first = f.store.claim(now)!; f.store.finish(first, 503, now);
    expect(f.store.claim(now)).toBeUndefined();
    const retry = f.store.claim(now + 1000)!; expect(retry.eventId).toBe(first.eventId);
    f.store.finish(retry, 503, now + 1000);
    expect(f.store.claim(now + 1000)).toBeUndefined(); expect(f.store.safeCursor(sub().id, epoch)).toBe(`${epoch}:0`);
    f.store.close();
  });
  it.each([410, 413, 400, 404])('does not retry a %s, and the next message in that conversation still goes out', async status => {
    const f = await fixture(); f.store.ingest(epoch, event(1), now); f.store.ingest(epoch, event(2), now);
    const first = f.store.claim(now)!; f.store.finish(first, status, now);
    const next = f.store.claim(now + 1)!; expect(next.sourceSeq).toBe(2); f.store.finish(next, 200, now + 1);
    expect(f.store.claim(now + 2)).toBeUndefined(); expect(f.store.nextAttempt(now + 2)).toBe(sub().expiresAt);
    expect(f.store.safeCursor(sub().id, epoch)).toBe(`${epoch}:2`);
    // a replay from an older cursor does not resend what the receiver refused
    const renewed = f.store.putSubscription(sub(), [event(1), event(2)], 2, now + 2, f.store.beginSubscription(sub().id, owner, now + 2));
    expect(renewed.id).toBe(sub().id); expect(f.store.claim(now + 3)).toBeUndefined();
    f.store.close();
  });
  it('recovers on its own after an outage of any length, in order, with the same event IDs', async () => {
    const f = await fixture(), long = { ...sub(), expiresAt: now + 3600_000 };
    f.store.putSubscription(long, [], 0, now, f.store.beginSubscription(long.id, owner, now));
    f.store.ingest(epoch, event(1), now);
    const first = f.store.claim(now)!; f.store.finish(first, 503, now);
    let at = now + 1000;
    for (let i = 0; i < 5; i++) { const retry = f.store.claim(at)!; f.store.finish(retry, 503, at); at += 60_000; }
    const parkedAt = at - 60_000;
    f.store.ingest(epoch, event(2), at);
    expect(f.store.claim(at)).toBeUndefined();
    expect(f.store.nextAttempt(at)).toBe(parkedAt + FIVE_MINUTES);
    expect(f.store.claim(parkedAt + FIVE_MINUTES - 1)).toBeUndefined();
    // still down: one attempt each interval, not another six
    const probe = f.store.claim(parkedAt + FIVE_MINUTES)!; expect(probe.eventId).toBe(first.eventId); expect(probe.body.equals(first.body)).toBe(true);
    f.store.finish(probe, 503, parkedAt + FIVE_MINUTES);
    expect(f.store.claim(parkedAt + FIVE_MINUTES + 1000)).toBeUndefined();
    // back up: the held delivery goes first, then the message written during the outage
    const recovered = f.store.claim(parkedAt + 2 * FIVE_MINUTES)!; expect(recovered.eventId).toBe(first.eventId);
    f.store.finish(recovered, 200, parkedAt + 2 * FIVE_MINUTES);
    const later = f.store.claim(parkedAt + 2 * FIVE_MINUTES)!; expect(later.sourceSeq).toBe(2); f.store.finish(later, 200, parkedAt + 2 * FIVE_MINUTES);
    expect(f.store.safeCursor(sub().id, epoch)).toBe(`${epoch}:2`);
    f.store.close();
  });
  it('retries at once when the subscriber renews, because its callback has just answered', async () => {
    const f = await fixture(); f.store.ingest(epoch, event(1), now); f.store.ingest(epoch, event(2), now);
    const at = exhaust(f.store, now);
    expect(f.store.claim(at)).toBeUndefined();
    f.store.putSubscription(sub(), [], 2, at, f.store.beginSubscription(sub().id, owner, at));
    const released = f.store.claim(at)!; expect(released.sourceSeq).toBe(1); expect(released.attempts).toBe(1);
    f.store.finish(released, 200, at);
    const later = f.store.claim(at)!; expect(later.sourceSeq).toBe(2); f.store.close();
  });
  it('does not carry a stalled delivery into a later subscription with the same id', async () => {
    const f = await fixture(), long = { ...sub(), expiresAt: now + 3600_000 }; f.store.ingest(epoch, event(1), now);
    const at = exhaust(f.store, now);
    f.store.unsubscribe(sub().id, owner);
    f.store.putSubscription(long, [], 1, at, f.store.beginSubscription(long.id, owner, at));
    f.store.ingest(epoch, event(2), at);
    const next = f.store.claim(at)!; expect(next.sourceSeq).toBe(2); expect(JSON.parse(next.body.toString()).cursor).toBe(`${epoch}:1`); f.store.finish(next, 200, at);
    // nor after expiry; a cursor from before it can still recover the delivery, as for any other unacknowledged one
    f.store.ingest(epoch, event(3), at);
    const after = exhaust(f.store, at), expired = long.expiresAt + 1;
    expect(after).toBeLessThan(expired); expect(f.store.claim(expired)).toBeUndefined();
    const renewed = { ...long, expiresAt: expired + 30_000 };
    f.store.putSubscription(renewed, [event(1), event(2), event(3)], 3, expired, f.store.beginSubscription(renewed.id, owner, expired));
    const replayed = f.store.claim(expired)!; expect(replayed.sourceSeq).toBe(1); expect(replayed.attempts).toBe(1); f.store.close();
  });
  it('stops counting an abandoned stall toward the outbox limit once its subscription has gone', async () => {
    const f = await fixture(); f.store.ingest(epoch, event(1), now);
    exhaust(f.store, now);
    f.store.unsubscribe(sub().id, owner); f.store.close();
    const { DatabaseSync } = await import('node:sqlite'), db = new DatabaseSync(f.file);
    expect(db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE status IN ('pending', 'inflight', 'blocked')").get()).toMatchObject({ n: 0 }); db.close();
  });
  it('heals rows the earlier code left blocked for good', async () => {
    const f = await fixture(); f.store.ingest(epoch, event(1), now); f.store.ingest(epoch, event(2), now); f.store.ingest(epoch, event(3), now);
    const gone = subscriptionId(owner, 'https://gone.example/', filters), { DatabaseSync } = await import('node:sqlite');
    const item = f.store.claim(now)!; f.store.finish(item, 503, now); f.store.close();
    const db = new DatabaseSync(f.file);
    db.prepare("UPDATE outbox SET status = 'blocked', attempts = 6, next_at = ?, lease = NULL, lease_until = NULL WHERE seq = 1").run(now);
    db.prepare("INSERT INTO outbox(sub_id, event_id, seq, body, status, attempts, next_at) SELECT ?, event_id, seq, body, 'blocked', 6, next_at FROM outbox WHERE seq = 1").run(gone);
    db.close();
    const reopened = await EventStore.open(f.file, f.key), healed = reopened.claim(now + 1)!;
    expect(healed.sourceSeq).toBe(1); reopened.finish(healed, 200, now + 1);
    expect(reopened.claim(now + 1)!.sourceSeq).toBe(2); reopened.close();
    const check = new DatabaseSync(f.file);
    expect(check.prepare('SELECT status FROM outbox WHERE sub_id = ?').get(gone)).toMatchObject({ status: 'cancelled' }); check.close();
  });
  it('gives up on a delivery still failing a day after its message, so nothing holds a conversation for good', async () => {
    const f = await fixture(), day = 24 * 60 * 60_000;
    const long = { ...sub(), expiresAt: now + 3 * day };
    f.store.putSubscription(long, [], 0, now, f.store.beginSubscription(long.id, owner, now));
    f.store.ingest(epoch, event(1), now); f.store.ingest(epoch, event(2, { at: new Date(now + day).toISOString() }), now + day);
    let at = exhaust(f.store, now);
    expect(f.store.safeCursor(long.id, epoch)).toBe(`${epoch}:0`);
    at = now + day + 1;
    const last = f.store.claim(at)!; expect(last.sourceSeq).toBe(1); f.store.finish(last, 503, at);
    const next = f.store.claim(at)!; expect(next.sourceSeq).toBe(2); f.store.finish(next, 200, at);
    expect(f.store.safeCursor(long.id, epoch)).toBe(`${epoch}:2`);
    f.store.close();
  });
  it('allows another conversation to proceed while retaining the blocked cursor for replay', async () => {
    const f = await fixture(), allFilters = eventFilters.parse({ all_conversations: true });
    f.store.unsubscribe(sub().id, owner);
    const all = { ...sub(), id: subscriptionId(owner, url, allFilters), filters: allFilters, grant: { ...grant, scopes: ['read_messages' as const, 'read_managed_messages' as const] } };
    f.store.putSubscription(all, [], 0, now, f.store.beginSubscription(all.id, owner, now));
    f.store.ingest(epoch, event(1), now);
    const at = exhaust(f.store, now);
    f.store.ingest(epoch, event(2, { conversationId: 'f'.repeat(32) }), at);
    const other = f.store.claim(at)!; expect(other.sourceSeq).toBe(2); expect(JSON.parse(other.body.toString()).cursor).toBe(`${epoch}:0`); f.store.finish(other, 200, at);
    expect(f.store.safeCursor(all.id, epoch)).toBe(`${epoch}:0`);
    f.store.close();
  });
  it('keeps older bodies in order if their original cursor could skip a pending conversation', async () => {
    const f = await fixture(), allFilters = eventFilters.parse({ all_conversations: true });
    f.store.unsubscribe(sub().id, owner);
    const all = { ...sub(), id: subscriptionId(owner, url, allFilters), filters: allFilters, grant: { ...grant, scopes: ['read_messages' as const, 'read_managed_messages' as const] } };
    f.store.putSubscription(all, [], 0, now, f.store.beginSubscription(all.id, owner, now));
    f.store.ingest(epoch, event(1), now); f.store.ingest(epoch, event(2, { conversationId: 'f'.repeat(32) }), now); f.store.close();
    const { DatabaseSync } = await import('node:sqlite'), db = new DatabaseSync(f.file);
    const row = db.prepare('SELECT body FROM outbox WHERE sub_id = ? AND seq = 2').get(all.id) as { body: Uint8Array };
    const legacy = JSON.parse(Buffer.from(row.body).toString('utf8')); legacy.cursor = `${epoch}:2`;
    db.prepare('UPDATE outbox SET body = ? WHERE sub_id = ? AND seq = 2').run(Buffer.from(JSON.stringify(legacy)), all.id); db.close();
    const reopened = await EventStore.open(f.file, f.key);
    const at = exhaust(reopened, now);
    expect(reopened.claim(at)).toBeUndefined(); expect(reopened.safeCursor(all.id, epoch)).toBe(`${epoch}:0`);
    reopened.close();
  });
  it('rotates secrets, enforces expiry and makes owner-scoped unsubscribe idempotent', async () => {
    const f = await fixture(), second = `whsec_${Buffer.alloc(32, 19).toString('base64')}`;
    const refreshed = f.store.putSubscription({ ...sub(), secret: second }, [], 0, now + 1, f.store.beginSubscription(sub().id, owner, now + 1));
    expect(refreshed.previousSecret).toBe(secret); expect(refreshed.rotateUntil).toBeGreaterThan(now);
    f.store.unsubscribe(sub().id, 'other:owner'); expect(f.store.subscription(sub().id)).toBeDefined();
    f.store.ingest(epoch, event(1), now + 2);
    const inFlight = f.store.claim(now + 2)!;
    f.store.unsubscribe(sub().id, owner); f.store.unsubscribe(sub().id, owner);
    f.store.finish(inFlight, 200, now + 3);
    expect(f.store.claim(now + 4)).toBeUndefined(); expect(f.store.subscription(sub().id)).toBeUndefined();
    f.store.close();
  });
  it('replays an unacknowledged delivery after expiry without repeating acknowledged deliveries', async () => {
    const f = await fixture();
    f.store.ingest(epoch, event(1), now); f.store.ingest(epoch, event(2), now);
    const acknowledged = f.store.claim(now)!; f.store.finish(acknowledged, 200, now);
    const pending = f.store.claim(now)!;
    const expired = sub().expiresAt + 1;
    expect(f.store.claim(expired)).toBeUndefined();
    const renewed = { ...sub(), expiresAt: expired + 30_000 };
    f.store.putSubscription(renewed, [event(1), event(2)], 2, expired, f.store.beginSubscription(renewed.id, owner, expired));
    const replayed = f.store.claim(expired)!;
    expect(replayed.eventId).toBe(pending.eventId); expect(replayed.body.equals(pending.body)).toBe(true);
    f.store.finish(replayed, 200, expired);
    expect(f.store.claim(expired)).toBeUndefined(); f.store.close();
  });
  it('refuses a wrong storage key and stops on missing or conflicting source evidence', async () => {
    const f = await fixture(); f.store.ingest(epoch, event(1), now); f.store.close();
    await expect(EventStore.open(f.file, Buffer.alloc(32, 42))).rejects.toThrow(/preserved/);
    const reopened = await EventStore.open(f.file, f.key);
    expect(() => reopened.ingest(epoch, event(1, { messageSeq: 9 }), now)).toThrow(/unknown/);
    expect(reopened.source()).toMatchObject({ seq: 1, blocked: 1 });
    expect(reopened.claim(now)).toBeUndefined(); reopened.close();
  });
  it('stops without advancing when source retention has moved past its checkpoint', async () => {
    const f = await fixture(); f.store.ingest(epoch, event(1), now);
    expect(f.store.initializeSource(epoch, 5, 3, false)).toMatchObject({ seq: 1, blocked: 1 });
    expect(f.store.claim(now)).toBeUndefined(); f.store.close();
  });
  it('refuses unknown outbox or future schema state without replacing it', async () => {
    const f = await fixture(); f.store.ingest(epoch, event(1), now); f.store.close();
    const { DatabaseSync } = await import('node:sqlite');
    let db = new DatabaseSync(f.file); db.exec("UPDATE outbox SET status = 'unknown-future-state'"); db.close();
    await expect(EventStore.open(f.file, f.key)).rejects.toThrow(/preserved/);
    db = new DatabaseSync(f.file);
    expect(db.prepare('SELECT status FROM outbox').get()).toMatchObject({ status: 'unknown-future-state' });
    db.exec('PRAGMA user_version = 999'); db.close();
    await expect(EventStore.open(f.file, f.key)).rejects.toThrow(/preserved/);
    db = new DatabaseSync(f.file); expect(db.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 999 }); db.close();
  });
  it('preserves unknown in-flight subscription operations', async () => {
    const f = await fixture(); f.store.close();
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(f.file);
    db.prepare('INSERT INTO operations(id, owner, nonce, expires) VALUES (?, ?, ?, ?)').run(sub().id, owner, 'unknown', now - 1);
    db.close();
    await expect(EventStore.open(f.file, f.key)).rejects.toThrow(/preserved/);
    const inspect = new DatabaseSync(f.file);
    expect(inspect.prepare('SELECT nonce FROM operations').get()).toMatchObject({ nonce: 'unknown' }); inspect.close();
  });
});
