import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod/v4';
import { StreamSilent, type Backend, type ReadFor, type StreamHeartbeat } from './backend.js';
import { attentionPayload, conversationAttentionDefinition, CONVERSATION_ATTENTION, eventFilters, matchesEvent, messageCreatedDefinition, messagePayload, MESSAGE_CREATED, type EventFilters } from './event-definition.js';
import { subscriptionId, type ClaimedDelivery, type EventStore, type EventSubscription } from './event-store.js';
import { CallbackError, postCallback, signingSecret, validateCallbackDestination, verifyCallback, type CallbackDependencies } from './event-webhook.js';
import { GatewayError, type Authenticator, type EventGrant } from './security.js';
import { EventRpcError } from './event-errors.js';
import { isIssueEventName } from './issue-event-definition.js';
import type { IssueEvents } from './issue-events.js';

// DEFAULT_TTL (2026-11-08): a day, not an hour. Aura renews at refreshBefore; with an hour's lifetime one failed renewal while
// the app was closed lapsed her subscription and nothing woke her again until she subscribed afresh. The grant's own expiry
// and MAX_TTL still bound it; a client may still ask for less.
const DEFAULT_TTL = 24 * 60 * 60_000, MAX_TTL = 24 * 60 * 60_000, VERIFY_CACHE_MS = 5 * 60_000, MAX_REPLAY = 500;
const callback = z.object({ mode: z.literal('webhook'), url: z.string().min(1).max(2048), secret: z.string().refine(signingSecret) }).strict();
const unsubscribeDelivery = z.object({ mode: z.literal('webhook'), url: z.string().min(1).max(2048) }).strict();
/** conversation.attention (Herdr H3, 2026-11-07) is its own subscription: the opt-in. It has no mention filter. */
const eventName = z.enum([MESSAGE_CREATED, CONVERSATION_ATTENTION]);
const noMentionFilter = (value: { name: string; arguments: EventFilters }) => value.name !== CONVERSATION_ATTENTION || !value.arguments.aura_mentions_only;
const subscribeInput = z.object({ name: eventName, arguments: eventFilters, delivery: callback,
  cursor: z.string().max(100).nullable().optional(), ttlMs: z.number().int().positive().safe().nullable().optional(), _meta: z.record(z.string(), z.unknown()).optional() }).strict().refine(noMentionFilter);
const unsubscribeInput = z.object({ name: eventName, arguments: eventFilters, delivery: unsubscribeDelivery, _meta: z.record(z.string(), z.unknown()).optional() }).strict().refine(noMentionFilter);
/** The conversation a stored delivery concerns, whichever event it is. */
const deliveryPayload = z.union([messagePayload, attentionPayload]);
const cursorPattern = /^([a-f0-9-]{36}):(0|[1-9]\d{0,15})$/i;
type EventBackend = Pick<Backend, 'eventHead' | 'eventMeta' | 'eventHistory' | 'eventStream'> & Partial<Pick<Backend, 'eventResource'>>;
type SourceFeatures = { attention: boolean; heartbeat: boolean };
type SubscriptionResult = { id: string; refreshBefore: string; cursor: string; truncated: boolean };

export { EventRpcError };
class AuthorizationLost extends Error {}
class ResourceLost extends Error {}
class RetryLater extends Error {}
/**
 * The owner's level for this assistant refused a check (TURNED_OFF, S9, 2026-11-20): that delivery is dropped unsent, as a
 * conversation it may no longer read is, and the subscription is kept, so turning the assistant back on lets the next
 * ones go (a lapsed subscription stops every wake until the assistant subscribes afresh; see DEFAULT_TTL's note).
 */
class AssistantOff extends Error {}
/** The tool name a subscription's checks carry to the service (TRUST_IDS.tool), shown in the record of refused calls. */
const EVENTS_TOOL = 'events';

export class EventService {
  private readonly stop = new AbortController();
  private sourceTask?: Promise<void>;
  private pumpTask?: Promise<void>;
  private timer?: NodeJS.Timeout;
  private expiryTimer?: NodeJS.Timeout;
  private active?: { id: string; abort: AbortController };
  private readonly verified = new Map<string, number>();
  private readonly pendingSubscriptions = new Map<string, { fingerprint: string; promise: Promise<SubscriptionResult>; abort: AbortController }>();
  private readonly inflightSubscriptions = new Set<Promise<SubscriptionResult>>();
  private closed = false;
  private closing?: Promise<void>;
  /** What the running service offers (head?features=1); an older service offers nothing and is asked for nothing new. */
  private features?: SourceFeatures;
  /** issues (package D, issue-events.ts): the issue and release events, when the store's issue tables could be read. */
  constructor(private readonly options: { store: EventStore; backend: EventBackend; auth: Authenticator; listener: string; enabled: () => boolean; access?: () => 'allowed' | 'denied' | 'unknown'; webhook?: CallbackDependencies; now?: () => number; streamSilenceMs?: number; issues?: IssueEvents }) {}
  private now() { return (this.options.now ?? Date.now)(); }
  /** Whether issue events can be subscribed to here (server/discover offers events to an issues_read principal then). */
  get offersIssues(): boolean { return !!this.options.issues; }
  start() { if (!this.sourceTask && !this.closed) { this.scheduleExpiry(); this.sourceTask = this.sourceLoop(); this.options.issues?.start(); } }
  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true; this.stop.abort(); this.active?.abort.abort(); if (this.timer) clearTimeout(this.timer); if (this.expiryTimer) clearTimeout(this.expiryTimer);
    // the issue events share the store's file: they stop first
    return this.closing = (async () => { await Promise.allSettled([this.sourceTask, this.pumpTask, ...this.inflightSubscriptions, this.options.issues?.close()]); this.options.store.close(); })();
  }
  list(header: string | undefined) {
    // message events need read_messages, issue events issues_read (package D); a principal with neither is refused as before
    const principal = this.options.auth.authenticate(header);
    if (!this.options.enabled() || !this.options.auth.captureEventGrant || !this.options.auth.recheckEventGrant) throw new EventRpcError(-32000, 'not_authorized');
    const events = [...(principal.scopes.includes('read_messages') ? [messageCreatedDefinition, conversationAttentionDefinition] : []), ...(this.options.issues?.definitions(principal.scopes) ?? [])];
    if (!events.length) throw new GatewayError('FORBIDDEN');
    return { events };
  }
  private principal(header: string | undefined, filters?: EventFilters): { owner: string; grant: EventGrant } {
    if (!this.options.enabled() || !this.options.auth.captureEventGrant || !this.options.auth.recheckEventGrant) throw new EventRpcError(-32000, 'not_authorized');
    const principal = this.options.auth.authenticate(header, 'read_messages'), grant = this.options.auth.captureEventGrant(header);
    if (principal.id !== grant.id || filters?.all_conversations && (!principal.scopes.includes('read_managed_messages') || !grant.scopes.includes('read_managed_messages'))) throw new EventRpcError(-32000, 'not_authorized');
    return { owner: `${this.options.listener}:${principal.id}`, grant };
  }
  /**
   * Whom a subscription's checks are for (S9, 2026-11-20): its principal, the id in `owner` (`listener:principal`), with
   * the tool name `events`, so the service decides them by the owner's level for that assistant as it decides the
   * assistant's other reads. A service that names no level for it, or one from before 4b.5, answers as before.
   */
  private readFor(owner: string): ReadFor { return { client: owner.slice(owner.indexOf(':') + 1), tool: EVENTS_TOOL }; }
  /** A check the owner's level refused (TURNED_OFF) as AssistantOff; any other failure as it came. */
  private async levelChecked<T>(check: () => Promise<T>): Promise<T> {
    try { return await check(); }
    catch (error) { if (error instanceof GatewayError && error.code === 'TURNED_OFF') throw new AssistantOff(); throw error; }
  }
  private ensureSource(head: { epoch: string; head: number; oldest: number; gap: boolean }) {
    const current = this.options.store.source() ?? this.options.store.initializeSource(head.epoch, head.head, head.oldest, head.gap);
    if (!current.blocked && (head.gap || current.epoch !== head.epoch || current.seq < head.oldest - 1)) this.options.store.initializeSource(head.epoch, head.head, head.oldest, true);
    if (current.blocked || current.epoch !== head.epoch || head.gap || current.seq < head.oldest - 1) throw new EventRpcError(-32000, 'history_unavailable');
    return current;
  }
  async subscribe(header: string | undefined, input: unknown, signal?: AbortSignal) {
    if (this.closed) throw new EventRpcError(-32000, 'subscription_unavailable');
    // issue.changed and release.changed (package D) have their own subscriptions, scope and source
    if (isIssueEventName((input as { name?: unknown } | null)?.name)) {
      if (!this.options.issues) throw new EventRpcError(-32602, 'invalid_arguments');
      return this.options.issues.subscribe(header, input, signal);
    }
    const parsed = subscribeInput.safeParse(input);
    if (!parsed.success) throw new EventRpcError(-32602, 'invalid_arguments');
    const p = parsed.data, { owner, grant } = this.principal(header, p.arguments);
    let url: string;
    try { url = new URL(p.delivery.url).href; } catch { throw new EventRpcError(-32015, 'invalid_destination'); }
    const id = subscriptionId(owner, url, p.arguments, p.name);
    const fingerprint = createHash('sha256').update(JSON.stringify([p.delivery.secret, p.cursor ?? null, p.ttlMs ?? null, grant])).digest('hex');
    const pending = this.pendingSubscriptions.get(id);
    if (pending?.fingerprint === fingerprint) return pending.promise;
    // A newer subscription attempt supersedes the old nonce and should stop its verification I/O too.
    pending?.abort.abort();
    const abort = new AbortController();
    const combined = signal ? AbortSignal.any([signal, abort.signal]) : abort.signal;
    const promise = this.subscribeOnce(header, p, owner, url, id, combined);
    this.inflightSubscriptions.add(promise);
    this.pendingSubscriptions.set(id, { fingerprint, promise, abort });
    try { return await promise; }
    finally { this.inflightSubscriptions.delete(promise); if (this.pendingSubscriptions.get(id)?.promise === promise) this.pendingSubscriptions.delete(id); }
  }
  private async subscribeOnce(header: string | undefined, p: z.infer<typeof subscribeInput>, owner: string, url: string, id: string, signal?: AbortSignal): Promise<SubscriptionResult> {
    const nonce = this.options.store.beginSubscription(id, owner, this.now());
    const deadline = AbortSignal.timeout(6000), combined = AbortSignal.any([deadline, this.stop.signal, ...(signal ? [signal] : [])]);
    try {
      const checkpointBefore = this.options.store.source();
      const meta = await this.options.backend.eventMeta(p.arguments, combined, this.readFor(owner));
      if (checkpointBefore && checkpointBefore.epoch === meta.epoch && checkpointBefore.seq > meta.head) { this.options.store.initializeSource(meta.epoch, meta.head, meta.oldest, true); throw new EventRpcError(-32000, 'history_unavailable'); }
      if (!meta.allowed) throw new EventRpcError(-32000, 'not_authorized');
      this.ensureSource(meta);
      const cacheKey = createHash('sha256').update(`${owner}\0${url}\0${p.delivery.secret}`).digest('hex');
      for (const [key, expires] of this.verified) if (expires <= this.now()) this.verified.delete(key);
      if ((this.verified.get(cacheKey) ?? 0) <= this.now()) {
        await verifyCallback({ id, url, secret: p.delivery.secret }, { ...this.options.webhook, signal: combined });
        if (combined.aborted || this.closed) throw new EventRpcError(-32000, 'subscription_unavailable');
        if (this.verified.size >= 128) this.verified.delete(this.verified.keys().next().value!);
        this.verified.set(cacheKey, this.now() + VERIFY_CACHE_MS);
      } else await validateCallbackDestination(url, { ...this.options.webhook, signal: combined });
      let after = meta.head, truncated = false;
      if (p.cursor) {
        const match = cursorPattern.exec(p.cursor), seq = match ? Number(match[2]) : NaN;
        if (!match || !Number.isSafeInteger(seq)) throw new EventRpcError(-32602, 'invalid_cursor');
        if (match[1] !== meta.epoch || seq < meta.oldest - 1) { truncated = true; after = meta.oldest - 1; }
        else if (seq > meta.head) throw new EventRpcError(-32602, 'invalid_cursor');
        else after = seq;
      }
      const asked = { attention: (await this.sourceFeatures(combined)).attention };
      let history = await this.options.backend.eventHistory(meta.epoch, after, combined, asked);
      if (history.gap && after < history.oldest - 1) { truncated = true; after = history.oldest - 1; history = await this.options.backend.eventHistory(meta.epoch, after, combined, asked); }
      if (history.gap || history.epoch !== meta.epoch) throw new EventRpcError(-32000, 'history_unavailable');
      // Further back than this replays only the newest, reported like a gap: a client renews from its last saved cursor, so
      // a refusal here could never clear. Deliveries already queued keep their place, and the cursor stays behind them.
      const matching = history.events.filter(event => matchesEvent(p.name, p.arguments, event));
      if (matching.length > MAX_REPLAY) {
        const from = matching.at(-MAX_REPLAY)!.sourceSeq;
        truncated = true; after = from - 1; history = { ...history, events: history.events.filter(event => event.sourceSeq >= from) };
      }
      const checkpointBeforeFinal = this.options.store.source();
      const final = this.principal(header, p.arguments), checked = await this.options.backend.eventMeta(p.arguments, combined, this.readFor(final.owner));
      if (final.owner !== owner || !checked.allowed || checked.gap || checked.epoch !== meta.epoch) throw new EventRpcError(-32000, 'not_authorized');
      if (checkpointBeforeFinal?.epoch === checked.epoch && checkpointBeforeFinal.seq > checked.head) { this.options.store.initializeSource(checked.epoch, checked.head, checked.oldest, true); throw new EventRpcError(-32000, 'history_unavailable'); }
      this.ensureSource(checked);
      this.checkGrant(final.grant, p.arguments);
      const now = this.now(), lifetime = Math.min(p.ttlMs ?? DEFAULT_TTL, MAX_TTL, Date.parse(final.grant.expiresAt) - now);
      if (lifetime < 1000) throw new EventRpcError(-32000, 'authorization_expiring');
      const sub: EventSubscription = { id, owner, filters: p.arguments, url, secret: p.delivery.secret, previousSecret: null, rotateUntil: 0,
        grant: final.grant, expiresAt: now + lifetime, epoch: meta.epoch, startSeq: after, ...(p.name === CONVERSATION_ATTENTION ? { name: p.name } : {}) };
      if (combined.aborted || this.closed) throw new EventRpcError(-32000, 'subscription_unavailable');
      this.options.store.putSubscription(sub, history.events, history.head, now, nonce);
      this.scheduleExpiry();
      this.kick();
      return { id, refreshBefore: new Date(sub.expiresAt).toISOString(), cursor: this.options.store.safeCursor(id, sub.epoch), truncated };
    } catch (error) {
      if (error instanceof EventRpcError) throw error;
      if (error instanceof AuthorizationLost) throw new EventRpcError(-32000, 'not_authorized');
      if (error instanceof CallbackError) throw new EventRpcError(-32015, error.reason);
      if (combined.aborted) throw new EventRpcError(-32015, 'timeout');
      // TURNED_OFF: the owner turned this assistant off (S9), so it may not subscribe until he turns it on again
      if (error instanceof GatewayError) throw new EventRpcError(-32000, error.code === 'FORBIDDEN' || error.code === 'UNAUTHORIZED' || error.code === 'TURNED_OFF' ? 'not_authorized' : 'backend_unavailable');
      throw new EventRpcError(-32000, 'subscription_unavailable');
    }
  }
  unsubscribe(header: string | undefined, input: unknown) {
    if (isIssueEventName((input as { name?: unknown } | null)?.name)) {
      if (!this.options.issues) throw new EventRpcError(-32602, 'invalid_arguments');
      return this.options.issues.unsubscribe(header, input);
    }
    const parsed = unsubscribeInput.safeParse(input);
    if (!parsed.success) throw new EventRpcError(-32602, 'invalid_arguments');
    if (!this.options.enabled()) throw new EventRpcError(-32000, 'not_authorized');
    const principal = this.options.auth.authenticate(header), owner = `${this.options.listener}:${principal.id}`;
    let url: string; try { url = new URL(parsed.data.delivery.url).href; } catch { throw new EventRpcError(-32602, 'invalid_arguments'); }
    const id = subscriptionId(owner, url, parsed.data.arguments, parsed.data.name);
    this.options.store.unsubscribe(id, owner);
    this.pendingSubscriptions.get(id)?.abort.abort();
    this.pendingSubscriptions.delete(id);
    if (this.active?.id === id) this.active.abort.abort();
    return {};
  }
  private noteFeatures(head: { features?: string[] }): SourceFeatures {
    return this.features = { attention: !!head.features?.includes('attention'), heartbeat: !!head.features?.includes('heartbeat') };
  }
  private async sourceFeatures(signal: AbortSignal): Promise<SourceFeatures> {
    return this.features ?? this.noteFeatures(await this.options.backend.eventHead(signal));
  }
  private async sourceLoop() {
    let wait = 1000;
    while (!this.stop.signal.aborted) {
      let silent = false;
      try {
        const head = await this.options.backend.eventHead(this.stop.signal), features = this.noteFeatures(head);
        const state = this.options.store.initializeSource(head.epoch, head.head, head.oldest, head.gap);
        if (state.blocked) return;
        this.kick();
        const asked = { attention: features.attention, heartbeat: features.heartbeat, ...(this.options.streamSilenceMs ? { silenceMs: this.options.streamSilenceMs } : {}) };
        for await (const item of this.options.backend.eventStream(state.epoch, state.seq, this.stop.signal, asked)) {
          if ('heartbeat' in item) { await this.heartbeat(state.epoch, item, features); wait = 1000; continue; }
          this.options.store.ingest(state.epoch, item, this.now()); this.kick(); wait = 1000;
        }
      } catch (error) {
        if (this.stop.signal.aborted) return;
        try { if (this.options.store.source()?.blocked) return; } catch { return; }
        silent = error instanceof StreamSilent;
      }
      // A stream silent past its limit is dead, not refused: resume from the checkpoint at once (Herdr H3).
      if (silent) continue;
      try { await delay(wait, undefined, { signal: this.stop.signal, ref: false }); } catch { return; }
      wait = Math.min(60_000, wait * 2);
    }
  }
  /**
   * A heartbeat says the service had nothing queued for this stream at `head`. A head past the checkpoint therefore means
   * records that never arrived: replay them from history, in order, through the same ingest. A changed epoch or a head
   * behind the checkpoint ends the stream, and the reconnect's own checks decide (they block on unknown evidence).
   */
  private async heartbeat(epoch: string, beat: StreamHeartbeat, features: SourceFeatures) {
    const source = this.options.store.source();
    if (!source || source.blocked || beat.epoch !== epoch || source.epoch !== epoch || beat.head < source.seq) throw new Error('Event source position changed.');
    if (beat.head === source.seq) return;
    const history = await this.options.backend.eventHistory(epoch, source.seq, this.stop.signal, { attention: features.attention });
    if (history.gap || history.epoch !== epoch) throw new Error('Event history unavailable.');
    for (const event of history.events) if (event.sourceSeq > (this.options.store.source()?.seq ?? Number.MAX_SAFE_INTEGER)) this.options.store.ingest(epoch, event, this.now());
    this.kick();
  }
  private async authorize(sub: EventSubscription, item?: ClaimedDelivery): Promise<EventSubscription> {
    const current = this.options.store.subscription(sub.id);
    if (!current || current.owner !== sub.owner || current.expiresAt <= this.now() || !this.options.auth.recheckEventGrant) throw new AuthorizationLost();
    this.checkListenerAccess();
    if (current.secret !== sub.secret) throw new RetryLater();
    this.checkGrant(current.grant, current.filters);
    const checkpointBefore = this.options.store.source(), who = this.readFor(current.owner);
    const meta = await this.levelChecked(() => this.options.backend.eventMeta(current.filters, this.stop.signal, who));
    if (!meta.allowed) throw new AuthorizationLost();
    if (item && this.options.backend.eventResource) {
      const payload = deliveryPayload.parse(JSON.parse(item.body.toString('utf8')).data);
      const resource = await this.levelChecked(() => this.options.backend.eventResource!(payload.conversation_id, payload.conversation_kind ?? 'room', this.stop.signal, who));
      if (!resource.allowed) throw new ResourceLost();
      if (resource.gap || resource.epoch !== current.epoch) throw new RetryLater();
    } else if (item && current.filters.all_conversations) throw new RetryLater();
    const source = this.options.store.source();
    if (!source || source.blocked || meta.gap || meta.epoch !== current.epoch || source.seq < meta.oldest - 1 || (checkpointBefore?.epoch === meta.epoch && checkpointBefore.seq > meta.head)) { this.options.store.initializeSource(meta.epoch, meta.head, meta.oldest, true); throw new RetryLater(); }
    const latest = this.options.store.subscription(sub.id);
    if (!latest || latest.owner !== sub.owner || latest.expiresAt <= this.now()) throw new AuthorizationLost();
    this.checkListenerAccess();
    if (latest.secret !== sub.secret) throw new RetryLater();
    this.checkGrant(latest.grant, latest.filters);
    return latest;
  }
  private checkListenerAccess() {
    const status = this.options.access?.() ?? (this.options.enabled() ? 'allowed' : 'denied');
    if (status === 'unknown') throw new RetryLater();
    if (status !== 'allowed') throw new AuthorizationLost();
  }
  private checkGrant(grant: EventGrant, filters: EventFilters) {
    try { const current = this.options.auth.recheckEventGrant!(grant); if (current.id !== grant.id || filters.all_conversations && !current.scopes.includes('read_managed_messages')) throw new AuthorizationLost(); }
    catch (error) {
      if (error instanceof AuthorizationLost || (error instanceof GatewayError && (error.code === 'UNAUTHORIZED' || error.code === 'FORBIDDEN'))) throw new AuthorizationLost();
      // An unreadable registry or key is unknown authority, not evidence that a user revoked access.
      throw new RetryLater();
    }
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
  private scheduleExpiry() {
    if (this.closed) return;
    if (this.expiryTimer) clearTimeout(this.expiryTimer); this.expiryTimer = undefined;
    let next: number | undefined;
    try { next = this.options.store.expireDue(this.now()); }
    catch { next = this.now() + 5000; }
    if (next !== undefined) { this.expiryTimer = setTimeout(() => this.scheduleExpiry(), Math.max(1, next - this.now())); this.expiryTimer.unref?.(); }
  }
  private async pump() {
    while (!this.closed) {
      const item = this.options.store.claim(this.now());
      if (!item) return;
      const abort = new AbortController(); this.active = { id: item.subscription.id, abort };
      try {
        const sub = await this.authorize(item.subscription, item);
        const result = await postCallback({ id: sub.id, url: sub.url, secret: sub.secret, ...(sub.previousSecret && sub.rotateUntil > this.now() ? { previousSecret: sub.previousSecret } : {}) }, item.eventId, item.body,
          { ...this.options.webhook, signal: AbortSignal.any([abort.signal, this.stop.signal]), beforeSend: () => this.authorize(sub, item).then(() => undefined) });
        this.options.store.finish(item, result.status, this.now());
      } catch (error) {
        if (error instanceof AuthorizationLost) this.options.store.unsubscribe(item.subscription.id, item.subscription.owner);
        // a conversation it may no longer read, or an assistant the owner turned off: this delivery is dropped, the
        // subscription kept
        else if (error instanceof ResourceLost || error instanceof AssistantOff) this.options.store.deny(item);
        else this.options.store.finish(item, null, this.now());
      } finally { if (this.active?.abort === abort) this.active = undefined; }
    }
  }
}
