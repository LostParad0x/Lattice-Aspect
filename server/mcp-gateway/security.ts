import fs from 'node:fs';
import path from 'node:path';
import { createHash, timingSafeEqual } from 'node:crypto';
import { z } from 'zod/v4';
import { iso, toolName, type ToolName } from './contracts.js';

export class GatewayError extends Error {
  constructor(readonly code: 'UNAUTHORIZED' | 'FORBIDDEN' | 'INVALID_ARGUMENT' | 'BACKEND_UNAVAILABLE' | 'BACKEND_TIMEOUT' | 'BACKEND_INVALID' | 'NOT_FOUND' | 'RATE_LIMITED' | 'TURN_CAP_REACHED' | 'STATUS_MISMATCH' | 'PAUSED' | 'UPDATING' | 'VERSION_MISMATCH' | 'NOT_PROVEN' | 'TURNED_OFF' | 'INTERNAL') { super(code); }
}

/** What a client is told beside the code (2026-11-08, after a night of Aura reading "internal error" while the app was closed): the
 * cause in plain words and whether its own access is at fault. Nothing here names a path, a key or a port other than the app's own. */
export const GATEWAY_ERROR_TEXT: Partial<Record<GatewayError['code'], string>> = {
  BACKEND_UNAVAILABLE: 'Lattice Aspect is not running on the PC, or its service did not answer. Your access is not the problem; try again once the app is open.',
  BACKEND_TIMEOUT: 'Lattice Aspect took too long to answer. Try again shortly.',
  BACKEND_INVALID: 'Lattice Aspect answered in a shape this gateway did not expect (the two may be on different builds).',
  RATE_LIMITED: 'Too many calls in a short time; wait a moment.',
  TURN_CAP_REACHED: 'Your cap on agent turns for this conversation this hour is used up.',
  // Pause everything (upgrade plan 1.2): the service refused before anything was sent or started
  PAUSED: 'Lattice Aspect is paused by its owner, so nothing new starts. Nothing was sent or started and your access is not the problem; try again once the pause is released.',
  // Install and restart (upgrade plan 1.5): the app is closed while its build is replaced, and the install's marker says so
  UPDATING: 'Lattice Aspect is updating on the PC and will be back shortly. Nothing was sent or started and your access is not the problem; try again in about a minute.',
  // The service's proof to the gateway (second review of claude/upgrade-sec-reads, item 2): until one side changes, not "updating"
  VERSION_MISMATCH: 'This MCP gateway and Lattice Aspect on the PC are different versions (the app\'s build is older), so nothing was sent or started. Your access is not the problem; installing the current build fixes it.',
  NOT_PROVEN: 'Lattice Aspect on the PC did not prove it holds this gateway\'s key, so nothing was sent. Your access is not the problem; if the key was replaced, restarting Lattice Aspect fixes it.',
  // what each agent may see (upgrade plan 4b.5): the owner's level for this assistant in Agentic OS does not cover the call
  TURNED_OFF: 'The owner has limited what you may do in Lattice Aspect: your access is off, or read only and this tool acts. Nothing was sent, started or read. Your key is still valid; ask the owner for more.',
  UNAUTHORIZED: 'This credential was not accepted.',
  FORBIDDEN: 'Your key does not hold the scope for this tool.',
};
/** The body of a tool failure: the code, and its plain-words message where one exists. */
export function errorBody(code: GatewayError['code']): string { const message = GATEWAY_ERROR_TEXT[code]; return JSON.stringify(message ? { error: code, message } : { error: code }); }

/** A remote listener's id (remote.ts). A credential bound to one is refused everywhere else, the local listener included. */
export const listenerId = z.string().regex(/^[a-z][a-z0-9-]{1,39}$/);
export const clientSchema = z.object({ id: z.string().regex(/^[a-z][a-z0-9-]{1,39}$/), tokenHash: z.string().regex(/^[a-f0-9]{64}$/), scopes: z.array(toolName).min(1).max(32), expiresAt: iso, revokedAt: iso.optional(), listener: listenerId.optional() }).strict();
export const registrySchema = z.object({ version: z.literal(1), clients: z.array(clientSchema).max(128) }).strict().superRefine((value, ctx) => {
  if (new Set(value.clients.map(c => c.id)).size !== value.clients.length || new Set(value.clients.map(c => c.tokenHash)).size !== value.clients.length) ctx.addIssue({ code: 'custom', message: 'Duplicate clients or credentials.' });
});
export type ClientRecord = z.infer<typeof clientSchema>;
export type Registry = z.infer<typeof registrySchema>;
export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

/** Who a request authenticated as, and the tools it may call. Authority comes from here only. */
export interface Principal { id: string; scopes: ToolName[] }

/** Non-bearer authority captured at subscription; it is rechecked against current local policy before delivery. */
export const eventGrantSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('bearer'), id: z.string().regex(/^[a-z][a-z0-9-]{1,39}$/), scopes: z.array(toolName).min(1).max(32), expiresAt: iso, tokenHash: z.string().regex(/^[a-f0-9]{64}$/), listener: listenerId.optional() }).strict(),
  z.object({ kind: z.literal('oauth'), id: z.string().regex(/^[a-z][a-z0-9-]{1,39}$/), scopes: z.array(toolName).min(1).max(32), expiresAt: iso,
    subject: z.string().min(1).max(200), clientId: z.string().max(200).nullable(), issuer: z.string().max(300), resource: z.string().max(300),
    keyId: z.string().min(1).max(200), keyHash: z.string().regex(/^[a-f0-9]{64}$/), algorithm: z.enum(['RS256', 'PS256', 'ES256']),
    issuedAt: z.number().finite().nullable(), accessScope: z.string().max(40).nullable(),
  }).strict(),
]);
export type EventGrant = z.infer<typeof eventGrantSchema>;

/** A listener's authentication: bearer credentials (this file) or OAuth access tokens (oauth.ts). */
export interface Authenticator {
  /** Fails closed before a listener binds when its configuration is missing or malformed. */
  read(): unknown;
  authenticate(header: string | undefined, scope?: ToolName): Principal;
  /** Optional for legacy/test authenticators: event support fails closed when these are absent. */
  /** scope (package D): the scope the event needs, read_messages unless named (issue events: issues_read). */
  captureEventGrant?(header: string | undefined, scope?: ToolName): EventGrant;
  recheckEventGrant?(grant: EventGrant, scope?: ToolName): Principal;
}

/**
 * Dedicated MCP credentials only. No Agentic OS device/approval token or provider profile is read. A registry entry
 * bound to a remote listener (`listener`) authenticates only there; unbound entries only on the local listener.
 */
export class Credentials implements Authenticator {
  constructor(readonly file: string, private readonly now = Date.now, readonly listener?: string) {
    if (!path.isAbsolute(file)) throw new Error('MCP credential registry must be an absolute path.');
  }
  read(): Registry {
    // No cache: revocation, scope removal, expiry and deletion apply on the next check, including before a result leaves.
    const fd = fs.openSync(this.file, 'r');
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size > 64 * 1024) throw new Error('Invalid registry.');
      return registrySchema.parse(JSON.parse(fs.readFileSync(fd, 'utf8')));
    } finally { fs.closeSync(fd); }
  }
  authenticate(header: string | undefined, scope?: ToolName): ClientRecord {
    const match = /^Bearer (aos_mcp_[A-Za-z0-9_-]{43})$/.exec(header ?? '');
    if (!match) throw new GatewayError('UNAUTHORIZED');
    try {
      const digest = Buffer.from(hashToken(match[1]!), 'hex');
      const client = this.read().clients.find(c => timingSafeEqual(digest, Buffer.from(c.tokenHash, 'hex')));
      if (!client || client.revokedAt || Date.parse(client.expiresAt) <= this.now() || client.listener !== this.listener) throw new GatewayError('UNAUTHORIZED');
      if (scope && !client.scopes.includes(scope)) throw new GatewayError('FORBIDDEN');
      return client;
    } catch (error) { if (error instanceof GatewayError) throw error; throw new GatewayError('UNAUTHORIZED'); }
  }
  captureEventGrant(header: string | undefined, scope: ToolName = 'read_messages'): EventGrant {
    const client = this.authenticate(header, scope);
    return eventGrantSchema.parse({ kind: 'bearer', id: client.id, scopes: client.scopes, expiresAt: client.expiresAt, tokenHash: client.tokenHash, ...(client.listener ? { listener: client.listener } : {}) });
  }
  recheckEventGrant(value: EventGrant, scope: ToolName = 'read_messages'): Principal {
    try {
      const parsed = eventGrantSchema.safeParse(value);
      if (!parsed.success) throw new GatewayError('BACKEND_INVALID');
      const grant = parsed.data;
      if (grant.kind !== 'bearer' || grant.listener !== this.listener || Date.parse(grant.expiresAt) <= this.now()) throw new GatewayError('UNAUTHORIZED');
      let registry: Registry;
      try { registry = this.read(); } catch { throw new GatewayError('BACKEND_UNAVAILABLE'); }
      const current = registry.clients.find(c => c.id === grant.id && c.listener === this.listener);
      if (!current || current.revokedAt || Date.parse(current.expiresAt) <= this.now() || !timingSafeEqual(Buffer.from(current.tokenHash, 'hex'), Buffer.from(grant.tokenHash, 'hex'))) throw new GatewayError('UNAUTHORIZED');
      const scopes = grant.scopes.filter(s => current.scopes.includes(s));
      if (!scopes.includes(scope)) throw new GatewayError('FORBIDDEN');
      return { id: current.id, scopes };
    } catch (error) { if (error instanceof GatewayError) throw error; throw new GatewayError('UNAUTHORIZED'); }
  }
}

/** Bounded token buckets; keys are validated client IDs, never bearer tokens or arbitrary request data. */
export class RateLimits {
  private buckets = new Map<string, { at: number; tokens: number }>();
  private attempts = new Map<string, { at: number; tokens: number }>();
  private fixed = new Map<string, { at: number; tokens: number }>();
  constructor(private readonly now = Date.now) {}
  take(key: string, capacity: number): boolean {
    return this.takeAll([[key, capacity]]);
  }
  /** Admission is atomic: a denied client/concurrency request must not spend another client's global budget. */
  takeAll(entries: ReadonlyArray<readonly [string, number]>): boolean {
    const now = this.now();
    for (const table of [this.buckets, this.attempts]) for (const [id, b] of table) if (now - b.at > 120000) table.delete(id);
    const admitted: Array<{ at: number; tokens: number }> = [];
    if (new Set(entries.map(([key]) => key)).size !== entries.length) return false;
    for (const [key, capacity] of entries) {
      if (!Number.isFinite(capacity) || capacity < 1) return false;
      const fixed = key === 'global' || key === 'authfail';
      if (!fixed && !/^(client|attempt|write):[a-z][a-z0-9-]{1,39}$/.test(key)) return false;
      const table = fixed ? this.fixed : key.startsWith('attempt:') ? this.attempts : this.buckets;
      let bucket = table.get(key);
      if (!bucket) {
        if (!fixed && table.size >= 256) {
          // The registry allows 128 clients; retain recent rotation history without evicting live token debt.
          const idle = [...table].filter(([, b]) => now - b.at >= 60000).sort((a, b) => a[1].at - b[1].at)[0];
          if (!idle) return false;
          table.delete(idle[0]);
        }
        bucket = { at: now, tokens: capacity }; table.set(key, bucket);
      }
      bucket.tokens = Math.min(capacity, bucket.tokens + Math.max(0, now - bucket.at) * capacity / 60000);
      bucket.at = Math.max(now, bucket.at);
      if (bucket.tokens < 1) return false;
      admitted.push(bucket);
    }
    for (const bucket of admitted) bucket.tokens--;
    return true;
  }
}

/** the owner, 2026-11-03 (was 6, an agent's starting point). */
export const DEFAULT_TURNS_PER_HOUR = 10;
const TURN_WINDOW_MS = 3600_000, MAX_TURN_KEYS = 1024;

/**
 * How many turns Aura can start in one conversation in a rolling hour (docs/MCP-EVENTS.md). A wake can lead to a message,
 * the turn it starts to a reply, and the reply to another wake, with nobody watching; the write limit above is per
 * principal and per minute, so it never stops that. In memory like the limits above: a gateway restart starts it afresh.
 */
export class TurnCap {
  private ledger = new Map<string, Array<{ at: number; requestId?: string }>>();
  constructor(readonly limit = DEFAULT_TURNS_PER_HOUR, private readonly now = Date.now) {}
  /** A refund for a message the service definitely refused, or undefined when the cap is reached. A retry counts once. */
  take(conversation: string, requestId?: string): (() => void) | undefined {
    const now = this.now();
    for (const [key, turns] of this.ledger) {
      const live = turns.filter(t => t.at > now - TURN_WINDOW_MS);
      if (live.length) this.ledger.set(key, live); else this.ledger.delete(key);
    }
    const turns = this.ledger.get(conversation) ?? [];
    if (requestId && turns.some(t => t.requestId === requestId)) return () => undefined;
    // full of live conversations: refuse rather than forget one's count
    if (turns.length >= this.limit || (!turns.length && this.ledger.size >= MAX_TURN_KEYS)) return undefined;
    const turn = { at: now, ...(requestId ? { requestId } : {}) };
    turns.push(turn); this.ledger.set(conversation, turns);
    return () => { const left = this.ledger.get(conversation)?.filter(t => t !== turn); if (left?.length) this.ledger.set(conversation, left); else this.ledger.delete(conversation); };
  }
}

/** AOS_MCP_AURA_TURNS_PER_HOUR, 1 to 1000. Anything else keeps the default: a typo must not lift the cap. */
export function turnCapFrom(value: string | undefined): TurnCap {
  const limit = /^[1-9]\d{0,3}$/.test(value ?? '') ? Number(value) : NaN;
  return new TurnCap(limit <= 1000 ? limit : DEFAULT_TURNS_PER_HOUR);
}

export interface AuditRecord { at: string; clientId: string | null; action: ToolName | 'request' | 'tools/list' | 'metadata' | 'server/discover' | 'events/list' | 'events/subscribe' | 'events/unsubscribe'; outcome: string; durationMs: number; /** Remote listeners only. */ listener?: string }
export type Audit = (record: AuditRecord) => void;
