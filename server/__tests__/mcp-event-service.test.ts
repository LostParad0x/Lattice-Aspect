import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { EventService } from '../mcp-gateway/event-service.js';
import { EventStore, subscriptionId } from '../mcp-gateway/event-store.js';
import { Credentials, GatewayError, hashToken, type Registry } from '../mcp-gateway/security.js';
import type { ReadFor } from '../mcp-gateway/backend.js';
import type { MessageObservation } from '../mcp-gateway/event-definition.js';
import type { CallbackDependencies } from '../mcp-gateway/event-webhook.js';
import { answerVolumeCheck, tmpDir } from './helpers.js';

answerVolumeCheck();

const team = 'a'.repeat(32), room = 'b'.repeat(32), epoch = randomUUID();
const secret = `whsec_${Buffer.alloc(32, 9).toString('base64')}`, url = 'https://callback.example/events';
const input = { name: 'message.created', arguments: { team_id: team, conversation_id: room, aura_mentions_only: true }, delivery: { mode: 'webhook', url, secret }, cursor: null };
const observation = (seq: number, changes: Partial<MessageObservation> = {}): MessageObservation => ({ conversationId: room, teamId: team, messageSeq: seq, sourceSeq: seq, at: '2026-10-28T00:00:00Z', mentionedAura: true, origin: 'other', ...changes });

class Source {
  events: MessageObservation[] = []; oldest = 1; denied = new Set<string>(); private wake?: () => void;
  /** S9 (2026-11-20): the clients the owner turned off, which the service refuses (TURNED_OFF), each client and tool a
   * check named, and how many checks were refused. */
  off = new Set<string>(); named: string[] = []; refused = 0;
  private level(who?: ReadFor) {
    if (who) this.named.push(`${who.client}/${who.tool}`);
    if (who && this.off.has(who.client)) { this.refused++; throw new GatewayError('TURNED_OFF'); }
  }
  async eventHead() { return { epoch, head: this.events.at(-1)?.sourceSeq ?? 0, oldest: this.oldest, gap: false }; }
  async eventMeta(filters: { team_id?: string; conversation_id?: string }, _signal?: AbortSignal, who?: ReadFor) { this.level(who); return { ...await this.eventHead(), allowed: (!filters.team_id || filters.team_id === team) && (!filters.conversation_id || filters.conversation_id === room) }; }
  async eventResource(id: string, _kind?: string, _signal?: AbortSignal, who?: ReadFor) { this.level(who); return { ...await this.eventHead(), allowed: !this.denied.has(id) }; }
  async eventHistory(requestEpoch: string, after: number) { const head = await this.eventHead(), gap = requestEpoch !== epoch || after < this.oldest - 1 || after > head.head; return { ...head, gap, events: gap ? [] : this.events.filter(e => e.sourceSeq > after && e.sourceSeq >= this.oldest) }; }
  async *eventStream(_epoch: string, after: number, signal: AbortSignal): AsyncGenerator<MessageObservation> {
    let offset = after;
    while (!signal.aborted) {
      const events = this.events.filter(e => e.sourceSeq > offset);
      if (events.length) { for (const e of events) { offset = e.sourceSeq; yield e; } continue; }
      await new Promise<void>(resolve => { const done = () => { this.wake = undefined; signal.removeEventListener('abort', done); resolve(); }; this.wake = done; signal.addEventListener('abort', done, { once: true }); if (signal.aborted) done(); });
    }
  }
  emit(event: MessageObservation) { this.events.push(event); this.wake?.(); }
}
async function waitFor(condition: () => boolean, ms = 4000) {
  const end = Date.now() + ms;
  while (!condition()) { if (Date.now() > end) throw new Error('fixture timed out'); await new Promise(resolve => setTimeout(resolve, 10)); }
}
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

async function fixture(delivery: (body: Record<string, unknown>) => number = () => 200, now?: () => number) {
  const root = tmpDir('aos-event-service-'), file = path.join(root, 'store.sqlite'), registryFile = path.join(root, 'clients.json');
  const token = `aos_mcp_${randomBytes(32).toString('base64url')}`, registry: Registry = { version: 1, clients: [{ id: 'aura', listener: 'aura', scopes: ['read_messages'], tokenHash: hashToken(token), expiresAt: new Date(Date.now() + 600_000).toISOString() }] };
  const save = () => fs.writeFileSync(registryFile, JSON.stringify(registry)); save();
  const source = new Source(), bodies: Array<Record<string, unknown>> = [], verification: string[] = [], signatures: string[] = [], access = { enabled: true };
  const webhook: CallbackDependencies = { resolve: async () => [{ address: '8.8.8.8', family: 4 }], send: async (_url, _address, headers, bytes) => {
    const body = JSON.parse(bytes.toString()) as Record<string, unknown>;
    if (body.type === 'verification') { verification.push(headers['webhook-id']!); return { status: 200, body: Buffer.from(JSON.stringify({ challenge: body.challenge })) }; }
    bodies.push(body); signatures.push(headers['webhook-signature']!); return { status: delivery(body), body: Buffer.alloc(0) };
  } };
  const key = Buffer.alloc(32, 21), store = await EventStore.open(file, key), auth = new Credentials(registryFile, Date.now, 'aura');
  const service = new EventService({ store, backend: source, auth, listener: 'aura', enabled: () => access.enabled, webhook, ...(now ? { now } : {}) }); service.start();
  cleanup.push(() => service.close());
  return { root, file, key, registryFile, registry, save, source, bodies, verification, signatures, access, service, store, header: `Bearer ${token}`, webhook, auth };
}

describe('event subscriptions and delivery', () => {
  it('requires separate managed-history access for all conversations and stops when that scope is removed', async () => {
    const f = await fixture(), all = { ...input, arguments: { all_conversations: true } };
    await expect(f.service.subscribe(f.header, all)).rejects.toMatchObject({ reason: 'not_authorized' });
    expect(f.verification).toHaveLength(0);
    f.registry.clients[0]!.scopes.push('read_managed_messages'); f.save();
    await f.service.subscribe(f.header, all);
    f.source.emit(observation(1, { teamId: null, mentionedAura: false }));
    f.source.emit(observation(2, { teamId: null, conversationKind: 'managed', mentionedAura: false }));
    f.source.emit(observation(3, { origin: 'aura' }));
    await waitFor(() => f.bodies.length === 2);
    expect((f.bodies[1]!.data as Record<string, unknown>).conversation_kind).toBe('managed');
    f.registry.clients[0]!.scopes = ['read_messages']; f.save();
    f.source.emit(observation(4, { teamId: null, conversationKind: 'managed' }));
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(f.bodies).toHaveLength(2);
  });
  it('skips a no-longer-authorized conversation and continues delivering other conversations', async () => {
    const f = await fixture(), all = { ...input, arguments: { all_conversations: true } };
    f.registry.clients[0]!.scopes.push('read_managed_messages'); f.save();
    const subscription = await f.service.subscribe(f.header, all);
    f.source.denied.add(room);
    f.source.emit(observation(1));
    f.source.emit(observation(2, { conversationId: 'd'.repeat(32), teamId: null, conversationKind: 'managed' }));
    await waitFor(() => f.bodies.length === 1);
    expect((f.bodies[0]!.data as Record<string, unknown>).message_seq).toBe(2);
    expect(f.store.subscription(subscription.id)).toBeDefined();
  });
  it('rechecks the exact conversation after DNS and before opening a callback', async () => {
    const f = await fixture(), all = { ...input, arguments: { all_conversations: true } };
    f.registry.clients[0]!.scopes.push('read_managed_messages'); f.save();
    await f.service.subscribe(f.header, all);
    f.webhook.resolve = async () => { f.source.denied.add(room); return [{ address: '8.8.8.8', family: 4 }]; };
    f.source.emit(observation(1));
    f.source.emit(observation(2, { conversationId: 'd'.repeat(32), teamId: null, conversationKind: 'managed' }));
    await waitFor(() => f.bodies.length === 1);
    expect((f.bodies[0]!.data as Record<string, unknown>).message_seq).toBe(2);
  });
  it('verifies once, matches only selected messages, excludes Aura and unsubscribes', async () => {
    const f = await fixture();
    const first = await f.service.subscribe(f.header, input);
    const again = await f.service.subscribe(f.header, input);
    expect(first.id).toBe(again.id); expect(f.verification).toHaveLength(1);
    f.source.emit(observation(1, { teamId: 'c'.repeat(32) }));
    f.source.emit(observation(2, { origin: 'aura' }));
    f.source.emit(observation(3, { mentionedAura: false }));
    f.source.emit(observation(4));
    await waitFor(() => f.bodies.length === 1);
    expect(f.bodies[0]).toMatchObject({ name: 'message.created', data: { conversation_id: room, message_seq: 4 } });
    expect(JSON.stringify(f.bodies[0])).not.toContain(secret);
    expect(f.service.unsubscribe(f.header, { name: input.name, arguments: input.arguments, delivery: { mode: 'webhook', url } })).toEqual({});
    f.source.emit(observation(5)); await new Promise(resolve => setTimeout(resolve, 50));
    expect(f.bodies).toHaveLength(1);
  });
  it('names the subscription\'s client on its checks: Off refuses a subscribe and drops a due delivery unsent, the subscription kept; on again, deliveries go on (S9, 2026-11-20)', async () => {
    const f = await fixture();
    // with no level set, as before: subscribed, delivered
    const sub = await f.service.subscribe(f.header, input);
    f.source.emit(observation(1));
    await waitFor(() => f.bodies.length === 1);
    // every check named the subscription's principal, and only the subscription's own checks named anyone
    expect([...new Set(f.source.named)]).toEqual(['aura/events']);
    // Off: a new subscription is refused before any verification is sent
    f.source.off.add('aura');
    await expect(f.service.subscribe(f.header, { ...input, delivery: { ...input.delivery, url: 'https://callback.example/other' } })).rejects.toMatchObject({ reason: 'not_authorized' });
    expect(f.verification).toHaveLength(1);
    // and a delivery due while it is Off is dropped: not posted, not retried, the subscription still there
    const before = f.source.refused;
    f.source.emit(observation(2));
    await waitFor(() => f.source.refused > before);
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(f.bodies).toHaveLength(1);
    expect(f.store.subscription(sub.id)).toBeDefined();
    // on again: the next one is delivered on the same subscription, and the dropped one does not come back
    f.source.off.delete('aura');
    f.source.emit(observation(3));
    await waitFor(() => f.bodies.length === 2);
    expect((f.bodies[1]!.data as { message_seq: number }).message_seq).toBe(3);
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(f.bodies).toHaveLength(2);
  });
  it('denies a different resource before verification and stops after scope revocation', async () => {
    const f = await fixture();
    await expect(f.service.subscribe(f.header, { ...input, arguments: { team_id: 'd'.repeat(32) } })).rejects.toMatchObject({ reason: 'not_authorized' });
    expect(f.verification).toHaveLength(0);
    await f.service.subscribe(f.header, input);
    f.registry.clients[0]!.scopes = ['get_system_status']; f.save();
    f.source.emit(observation(1)); await new Promise(resolve => setTimeout(resolve, 100));
    expect(f.bodies).toHaveLength(0);
  });
  it('retries with the same event ID and body after a transient callback failure', async () => {
    let tries = 0;
    const f = await fixture(() => ++tries === 1 ? 503 : 200);
    await f.service.subscribe(f.header, input); f.source.emit(observation(1));
    await waitFor(() => f.bodies.length === 2, 5000);
    expect(f.bodies[1]).toEqual(f.bodies[0]);
  });
  it('delivers again after a callback outage longer than its retries, in order, with nothing done by hand', async () => {
    let offset = 0, down = true;
    const f = await fixture(() => down ? 503 : 200, () => Date.now() + offset), wake = () => (f.service as unknown as { kick(): void }).kick();
    f.registry.clients[0]!.expiresAt = new Date(Date.now() + 24 * 3600_000).toISOString(); f.save();
    const at = new Date().toISOString(), seqs = () => f.bodies.map(body => (body.data as { message_seq: number }).message_seq);
    await f.service.subscribe(f.header, input); f.source.emit(observation(1, { at }));
    for (let attempt = 1; attempt <= 6; attempt++) { await waitFor(() => f.bodies.length === attempt); await new Promise(resolve => setTimeout(resolve, 20)); offset += 61_000; wake(); }
    down = false; f.source.emit(observation(2, { at }));
    await waitFor(() => f.store.source()?.seq === 2); await new Promise(resolve => setTimeout(resolve, 50));
    expect(seqs()).toEqual([1, 1, 1, 1, 1, 1]);
    offset += 5 * 60_000; wake();
    await waitFor(() => f.bodies.length === 8);
    expect(seqs().slice(6)).toEqual([1, 2]); expect(f.bodies[6]).toEqual(f.bodies[0]);
  });
  it('recovers a pending retry after the gateway restarts', async () => {
    let tries = 0;
    const f = await fixture(() => ++tries === 1 ? 503 : 200);
    await f.service.subscribe(f.header, input); f.source.emit(observation(1));
    await waitFor(() => f.bodies.length === 1);
    await f.service.close();
    const reopened = await EventStore.open(f.file, f.key);
    const replacement = new EventService({ store: reopened, backend: f.source, auth: f.auth, listener: 'aura', enabled: () => true, webhook: f.webhook });
    replacement.start(); cleanup.push(() => replacement.close());
    await waitFor(() => f.bodies.length === 2, 5000);
    expect(f.bodies[1]).toEqual(f.bodies[0]);
  });
  it('replays a cursor without duplicating already acknowledged events on refresh', async () => {
    const f = await fixture();
    f.source.emit(observation(1)); f.source.emit(observation(2));
    await waitFor(() => f.store.source()?.seq === 2);
    const result = await f.service.subscribe(f.header, { ...input, cursor: `${epoch}:0` });
    expect(result.cursor).toBe(`${epoch}:0`);
    await waitFor(() => f.bodies.length === 2);
    await f.service.subscribe(f.header, { ...input, cursor: `${epoch}:0` });
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(f.bodies).toHaveLength(2);
  });
  it('reports truncated history and replays only the retained events', async () => {
    const f = await fixture();
    f.source.emit(observation(1)); f.source.emit(observation(2)); f.source.emit(observation(3));
    await waitFor(() => f.store.source()?.seq === 3); f.source.oldest = 2;
    const result = await f.service.subscribe(f.header, { ...input, cursor: `${epoch}:0` });
    expect(result.truncated).toBe(true); expect(result.cursor).toBe(`${epoch}:1`);
    await waitFor(() => f.bodies.length === 2);
    expect(f.bodies.map(body => (body.data as { message_seq: number }).message_seq)).toEqual([2, 3]);
  });
  it('replays only the newest 500 matching events on a resume further back than that, and can renew from there', async () => {
    const f = await fixture(), { DatabaseSync } = await import('node:sqlite');
    // seq 3 does not match this subscription, so it neither counts nor is sent
    for (let seq = 1; seq <= 503; seq++) f.source.emit(observation(seq, seq === 3 ? { mentionedAura: false } : {}));
    await waitFor(() => f.store.source()?.seq === 503, 15000);
    const rows = () => { const db = new DatabaseSync(f.file, { readOnly: true }); try { return db.prepare('SELECT COUNT(*) AS n, MIN(seq) AS low, MAX(seq) AS high FROM outbox').get(); } finally { db.close(); } };
    const result = await f.service.subscribe(f.header, { ...input, cursor: `${epoch}:0` });
    expect(result.truncated).toBe(true); expect(result.cursor).toBe(`${epoch}:3`);
    expect(rows()).toMatchObject({ n: 500, low: 4, high: 503 });
    await waitFor(() => f.bodies.length >= 3);
    expect(f.bodies.slice(0, 3).map(body => (body.data as { message_seq: number }).message_seq)).toEqual([4, 5, 6]);
    // the old cursor again adds nothing, and the cursor it returned is exactly 500 back: not truncated
    expect((await f.service.subscribe(f.header, { ...input, cursor: `${epoch}:0` })).truncated).toBe(true);
    expect(rows()).toMatchObject({ n: 500, low: 4, high: 503 });
    expect((await f.service.subscribe(f.header, { ...input, cursor: result.cursor })).truncated).toBe(false);
    expect(rows()).toMatchObject({ n: 500, low: 4, high: 503 });
  });
  it('does not resurrect a subscription cancelled while its challenge is in flight', async () => {
    const f = await fixture(); let release!: () => void, challenged = false, aborted = false;
    const original = f.webhook.send!;
    f.webhook.send = async (...args) => { challenged = true; args[4].addEventListener('abort', () => { aborted = true; }, { once: true }); await new Promise<void>(resolve => { release = resolve; }); return original(...args); };
    const pending = f.service.subscribe(f.header, input);
    await waitFor(() => challenged);
    f.service.unsubscribe(f.header, { name: input.name, arguments: input.arguments, delivery: { mode: 'webhook', url } });
    expect(aborted).toBe(true);
    release(); await expect(pending).rejects.toMatchObject({ reason: 'subscription_unavailable' });
    f.source.emit(observation(1)); await new Promise(resolve => setTimeout(resolve, 100));
    expect(f.bodies).toHaveLength(0);
  });
  it('coalesces simultaneous identical subscription challenges', async () => {
    const f = await fixture(); let release!: () => void, challenged = false;
    const original = f.webhook.send!;
    f.webhook.send = async (...args) => { challenged = true; await new Promise<void>(resolve => { release = resolve; }); return original(...args); };
    const first = f.service.subscribe(f.header, input), second = f.service.subscribe(f.header, input);
    await waitFor(() => challenged); release();
    const [a, b] = await Promise.all([first, second]);
    expect(a.id).toBe(b.id); expect(f.verification).toHaveLength(1);
  });
  it('aborts a superseded challenge and accepts the replacement subscription', async () => {
    const f = await fixture(); let release!: () => void, challenged = false, aborted = false;
    const original = f.webhook.send!;
    f.webhook.send = async (...args) => {
      if (!challenged) {
        challenged = true;
        args[4].addEventListener('abort', () => { aborted = true; }, { once: true });
        await new Promise<void>(resolve => { release = resolve; });
      }
      return original(...args);
    };
    const first = f.service.subscribe(f.header, input);
    const rejected = expect(first).rejects.toMatchObject({ reason: 'subscription_unavailable' });
    await waitFor(() => challenged);
    const replacement = `whsec_${Buffer.alloc(32, 13).toString('base64')}`;
    const second = f.service.subscribe(f.header, { ...input, delivery: { ...input.delivery, secret: replacement } });
    expect(aborted).toBe(true);
    release(); await rejected;
    const result = await second;
    expect(f.store.subscription(result.id)?.secret).toBe(replacement);
  });
  it('does not commit a subscription during shutdown', async () => {
    const f = await fixture(); let release!: () => void, challenged = false;
    const original = f.webhook.send!;
    f.webhook.send = async (...args) => { challenged = true; await new Promise<void>(resolve => { release = resolve; }); return original(...args); };
    const pending = f.service.subscribe(f.header, input);
    const rejected = expect(pending).rejects.toMatchObject({ reason: 'subscription_unavailable' });
    await waitFor(() => challenged);
    const closing = f.service.close(); release(); await rejected; await closing;
    const reopened = await EventStore.open(f.file, f.key);
    expect(reopened.subscription(subscriptionId('aura:aura', url, input.arguments))).toBeUndefined();
    reopened.close();
  });
  it('revalidates DNS even when callback verification is cached', async () => {
    const f = await fixture(); await f.service.subscribe(f.header, input);
    f.webhook.resolve = async () => [{ address: '127.0.0.1', family: 4 }];
    await expect(f.service.subscribe(f.header, input)).rejects.toMatchObject({ code: -32015, reason: 'invalid_destination' });
    expect(f.verification).toHaveLength(1);
  });
  it('rechecks authorization after DNS resolution and before opening the callback', async () => {
    const f = await fixture();
    const sub = await f.service.subscribe(f.header, input);
    let release!: () => void, resolving = false;
    f.webhook.resolve = async () => { resolving = true; await new Promise<void>(resolve => { release = resolve; }); return [{ address: '8.8.8.8', family: 4 }]; };
    f.source.emit(observation(1)); await waitFor(() => resolving);
    f.registry.clients[0]!.scopes = ['get_system_status']; f.save(); release();
    await waitFor(() => !f.store.subscription(sub.id));
    expect(f.bodies).toHaveLength(0);
  });
  it('preserves a subscription when its registry is temporarily unreadable, then retries after recovery', async () => {
    const f = await fixture(), sub = await f.service.subscribe(f.header, input);
    let release!: () => void, resolving = false;
    f.webhook.resolve = async () => { resolving = true; await new Promise<void>(resolve => { release = resolve; }); return [{ address: '8.8.8.8', family: 4 }]; };
    f.source.emit(observation(1)); await waitFor(() => resolving);
    fs.writeFileSync(f.registryFile, '{invalid');
    f.webhook.resolve = async () => [{ address: '8.8.8.8', family: 4 }]; release();
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(f.store.subscription(sub.id)).toBeDefined(); expect(f.bodies).toHaveLength(0);
    f.save(); await waitFor(() => f.bodies.length === 1, 5000);
  });
  it('documents that local revocation takes effect at the next recheck, then stays denied across restart', async () => {
    const f = await fixture(), sub = await f.service.subscribe(f.header, input);
    let release!: () => void, sending = false;
    const original = f.webhook.send!;
    f.webhook.send = async (...args) => {
      const body = JSON.parse(args[3].toString()) as { type?: string };
      if (body.type !== 'verification') { sending = true; await new Promise<void>(resolve => { release = resolve; }); }
      return original(...args);
    };
    f.source.emit(observation(1)); f.source.emit(observation(2));
    await waitFor(() => sending && f.store.source()?.seq === 2);
    f.registry.clients[0]!.revokedAt = new Date().toISOString(); f.save();
    // No local change notification is wired yet: queued state is retained while this callback is in flight.
    expect(f.store.subscription(sub.id)).toBeDefined();
    release(); await waitFor(() => !f.store.subscription(sub.id));
    expect(f.bodies).toHaveLength(1); // The first callback was already in flight when access changed.
    await f.service.close();
    const reopened = await EventStore.open(f.file, f.key);
    const replacement = new EventService({ store: reopened, backend: f.source, auth: f.auth, listener: 'aura', enabled: () => true, webhook: f.webhook });
    replacement.start(); cleanup.push(() => replacement.close());
    await expect(replacement.subscribe(f.header, input)).rejects.toThrow('UNAUTHORIZED');
    await new Promise(resolve => setTimeout(resolve, 100)); expect(f.bodies).toHaveLength(1);
  });
  it('aborts an in-flight request and cancels queued deliveries on explicit unsubscribe, including after restart', async () => {
    const f = await fixture(), sub = await f.service.subscribe(f.header, input);
    let sending = false, aborted = false;
    f.webhook.send = async (_url, _address, _headers, _body, signal) => {
      sending = true;
      return new Promise((_resolve, reject) => {
        const stop = () => { aborted = true; reject(new Error('cancelled')); };
        if (signal.aborted) stop(); else signal.addEventListener('abort', stop, { once: true });
      });
    };
    f.source.emit(observation(1)); f.source.emit(observation(2));
    await waitFor(() => sending && f.store.source()?.seq === 2);
    f.service.unsubscribe(f.header, { name: input.name, arguments: input.arguments, delivery: { mode: 'webhook', url } });
    await waitFor(() => aborted); expect(f.store.subscription(sub.id)).toBeUndefined();
    await f.service.close();
    const reopened = await EventStore.open(f.file, f.key);
    expect(reopened.claim(Date.now() + 120_001)).toBeUndefined(); reopened.close();
  });
  it('a subscription without a requested lifetime lasts a day, bounded by the grant (2026-11-08)', async () => {
    const f = await fixture();
    f.registry.clients[0]!.expiresAt = new Date(Date.now() + 48 * 3600_000).toISOString(); f.save(); // a grant longer than a day
    const before = Date.now(), sub = await f.service.subscribe(f.header, input);
    const grantMs = Date.parse(f.registry.clients[0]!.expiresAt) - before, expected = Math.min(24 * 60 * 60_000, grantMs), got = Date.parse(sub.refreshBefore) - before;
    expect(got).toBeGreaterThan(expected - 60_000); expect(got).toBeLessThanOrEqual(expected + 60_000);
    expect(got).toBeGreaterThan(60 * 60_000 + 60_000); // more than the old hour
    f.service.unsubscribe(f.header, { name: input.name, arguments: input.arguments, delivery: { mode: 'webhook', url } });
  });
  it('stops matching events after its granted lifetime', async () => {
    const f = await fixture();
    const sub = await f.service.subscribe(f.header, { ...input, ttlMs: 1000 });
    await new Promise(resolve => setTimeout(resolve, 1100));
    f.source.emit(observation(1)); await new Promise(resolve => setTimeout(resolve, 100));
    expect(f.bodies).toHaveLength(0);
    expect(f.store.subscription(sub.id)).toBeUndefined();
  });
  it('expires a stored subscription after restart even if the source backend stays offline', async () => {
    const f = await fixture();
    const sub = await f.service.subscribe(f.header, { ...input, ttlMs: 1000 });
    await f.service.close();
    const reopened = await EventStore.open(f.file, f.key);
    const backend = { eventHead: async () => { throw new Error('offline'); }, eventMeta: f.source.eventMeta.bind(f.source), eventHistory: f.source.eventHistory.bind(f.source), eventStream: f.source.eventStream.bind(f.source) };
    const replacement = new EventService({ store: reopened, backend, auth: f.auth, listener: 'aura', enabled: () => true, webhook: f.webhook });
    replacement.start(); cleanup.push(() => replacement.close());
    await waitFor(() => !reopened.subscription(sub.id));
    expect(f.bodies).toHaveLength(0);
  });
  it('verifies a replacement key and signs with both keys during rotation', async () => {
    const f = await fixture();
    const first = await f.service.subscribe(f.header, input);
    const replacement = `whsec_${Buffer.alloc(32, 11).toString('base64')}`;
    const refreshed = await f.service.subscribe(f.header, { ...input, delivery: { ...input.delivery, secret: replacement } });
    expect(refreshed.id).toBe(first.id); expect(f.verification).toHaveLength(2);
    f.source.emit(observation(1)); await waitFor(() => f.bodies.length === 1);
    expect(f.signatures[0]!.split(' ')).toHaveLength(2);
  });
  it('stops delivery when its listener is disabled', async () => {
    const f = await fixture(); await f.service.subscribe(f.header, input);
    f.access.enabled = false; f.source.emit(observation(1)); await new Promise(resolve => setTimeout(resolve, 100));
    expect(f.bodies).toHaveLength(0);
  });
});
