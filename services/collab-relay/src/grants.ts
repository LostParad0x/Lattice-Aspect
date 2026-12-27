import fs from 'node:fs';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { secretBytes } from './config.js';
import { readJson, statePaths, writeFileAtomic } from './state.js';

/**
 * Service grants: what an operator gives a person so their app may use this relay, its rendezvous records and its TURN
 * credentials.
 *
 * A grant is a token, `lsg1.<payload>.<signature>`, both parts base64url. The payload is JSON:
 *   { "v": 1, "id": "g_…", "kid": "<8 hex>", "iat": <unix s>, "exp": <unix s>, "lim": { … }?, "peers": ["12D3…"]? }
 * and the signature is HMAC-SHA-256 over the bytes `lsg1.<payload>` with the signing secret whose key id is `kid`. The
 * key id is the first 8 hex digits of a SHA-256 of the secret, so a token says which secret signed it without saying
 * anything about the secret. Two secrets are accepted at once, current and previous, which is how a rotation works:
 * issue with the new one while tokens signed with the old one still verify, then drop the old one.
 *
 * The token is self-contained, so the service verifies it without a lookup. The state folder keeps what each grant is
 * (for `grant list`) and which grants are revoked; it never keeps a token. A token is printed once, when issued.
 */

export const TOKEN_PREFIX = 'lsg1';
const MAX_TOKEN_LENGTH = 2048;
const MAX_PEERS = 16;
const ID_RE = /^g_[A-Za-z0-9_-]{16,40}$/;
/** Clocks drift: a token issued up to five minutes "in the future" is still accepted. */
const SKEW_SECONDS = 300;

export interface GrantLimits {
  /** Relay reservations held at once. */
  reservations?: number;
  /** Rendezvous records held at once. */
  records?: number;
  /** Writes and credential requests per minute. */
  rate?: number;
  /** Bytes per relayed connection (lowers the relay's own limit, never raises it). */
  relayBytes?: number;
  /** Seconds per relayed connection (likewise). */
  relaySeconds?: number;
  /** Peer ids that may be bound to the grant at once: may raise the service default, up to its limit. */
  devices?: number;
  /** Relayed bytes per budget window (lowers the service's budget, never raises it). */
  budgetBytes?: number;
}
const LIMIT_KEYS: (keyof GrantLimits)[] = ['reservations', 'records', 'rate', 'relayBytes', 'relaySeconds', 'devices', 'budgetBytes'];

export interface GrantClaims { v: 1; id: string; kid: string; iat: number; exp: number; lim?: GrantLimits; peers?: string[] }
export interface IssuedGrant { id: string; label: string; issuedAt: number; expiresAt: number; kid: string; limits?: GrantLimits; peers?: string[] }
/** unavailable: the revocation list cannot be read, so no grant is accepted until it can (fail closed). */
export type VerifyFailure = 'malformed' | 'invalid' | 'expired' | 'revoked' | 'unavailable';
export type VerifyResult = { ok: true; grant: GrantClaims } | { ok: false; reason: VerifyFailure };

const b64url = (b: Buffer | string) => Buffer.from(b).toString('base64url');
export const keyId = (secret: Buffer) => createHash('sha256').update('lattice-relay-grant-kid\0').update(secret).digest('hex').slice(0, 8);
const sign = (secret: Buffer, signed: string) => createHmac('sha256', secret).update(signed).digest();

/** A fresh signing secret: 32 random bytes, base64url. */
export const newSecret = () => randomBytes(32).toString('base64url');

export interface GrantStoreOptions {
  stateDir: string;
  /** The current signing secret; issuing needs it, verifying needs it or the previous one. */
  secret?: string;
  previousSecret?: string;
  now?: () => number;
}

export class GrantStore {
  private readonly keys = new Map<string, Buffer>();
  private readonly currentKid: string | undefined;
  private readonly now: () => number;
  private revoked = new Map<string, number>();
  private revokedMtime = -1;
  private revocationsOk = true;

  constructor(private readonly opts: GrantStoreOptions) {
    this.now = opts.now ?? Date.now;
    for (const s of [opts.secret, opts.previousSecret]) {
      if (!s) continue;
      const bytes = secretBytes(s);
      if (!bytes || bytes.length < 32) throw new Error('A grant signing secret must decode to at least 32 bytes.');
      this.keys.set(keyId(bytes), bytes);
    }
    if (opts.secret) this.currentKid = keyId(secretBytes(opts.secret)!);
    // at start an unreadable revocation list is an error the operator must fix: nothing starts on top of it
    this.refreshRevocations({ throwOnError: true });
  }

  private get paths() { return statePaths(this.opts.stateDir); }
  private nowSeconds() { return Math.floor(this.now() / 1000); }

  /** Issues a grant: returns the token (shown once) and records what it is, never the token. */
  issue(input: { label?: string; ttlSeconds: number; limits?: GrantLimits; peers?: string[] }): { token: string; grant: IssuedGrant } {
    if (!this.currentKid) throw new Error('Issuing a grant needs RELAY_GRANT_SECRET.');
    if (!Number.isSafeInteger(input.ttlSeconds) || input.ttlSeconds < 60 || input.ttlSeconds > 5 * 366 * 86400) throw new Error('A grant lasts from one minute to five years.');
    const peers = [...new Set(input.peers ?? [])];
    if (peers.length > MAX_PEERS) throw new Error(`A grant names at most ${MAX_PEERS} peers.`);
    for (const p of peers) if (!/^[1-9A-HJ-NP-Za-km-z]{40,64}$/.test(p)) throw new Error(`Not a peer id: ${p.slice(0, 70)}`);
    const limits = cleanLimits(input.limits);
    const iat = this.nowSeconds();
    const claims: GrantClaims = { v: 1, id: `g_${randomBytes(16).toString('base64url')}`, kid: this.currentKid, iat, exp: iat + input.ttlSeconds, ...(limits ? { lim: limits } : {}), ...(peers.length ? { peers } : {}) };
    const payload = b64url(JSON.stringify(claims));
    const signed = `${TOKEN_PREFIX}.${payload}`;
    const token = `${signed}.${b64url(sign(this.keys.get(this.currentKid)!, signed))}`;
    const grant: IssuedGrant = { id: claims.id, label: (input.label ?? '').slice(0, 120), issuedAt: iat, expiresAt: claims.exp, kid: claims.kid, ...(limits ? { limits } : {}), ...(peers.length ? { peers } : {}) };
    const issued = readJson<IssuedGrant[]>(this.paths.issued, []);
    issued.push(grant);
    writeFileAtomic(this.paths.issued, `${JSON.stringify(issued, null, 2)}\n`);
    return { token, grant };
  }

  /** Every issued grant with its standing; tokens are not kept, so none is shown. */
  list(): (IssuedGrant & { status: 'active' | 'expired' | 'revoked' })[] {
    this.refreshRevocations();
    const now = this.nowSeconds();
    return readJson<IssuedGrant[]>(this.paths.issued, []).map((g) => ({ ...g, status: this.revoked.has(g.id) ? 'revoked' : g.expiresAt <= now ? 'expired' : 'active' }));
  }

  /** Revokes a grant by id. The running service picks it up within RELAY_REVOCATION_POLL_SECONDS. */
  revoke(id: string): boolean {
    if (!ID_RE.test(id)) throw new Error('Not a grant id (they look like g_ followed by 22 characters).');
    this.refreshRevocations({ throwOnError: true });
    if (this.revoked.has(id)) return false;
    const now = this.nowSeconds();
    const issued = readJson<IssuedGrant[]>(this.paths.issued, []);
    // a revocation outlives its grant by a day, then is dropped: an expired token is refused anyway
    const keep = Object.fromEntries([...this.revoked].filter(([rid]) => { const g = issued.find((x) => x.id === rid); return !g || g.expiresAt + 86400 > now; }));
    keep[id] = now;
    writeFileAtomic(this.paths.revoked, `${JSON.stringify(keep, null, 2)}\n`);
    this.revoked = new Map(Object.entries(keep));
    try { this.revokedMtime = fs.statSync(this.paths.revoked).mtimeMs; } catch { /* reread next time */ }
    return true;
  }

  /**
   * Rereads the revocation list when its file changed (the CLI writes it while the service runs). When it cannot be
   * read (a corrupt or half-copied file), the service fails closed: every grant verification answers `unavailable`
   * and readiness reports it, until the file reads cleanly again. The file is retried on every call until then.
   */
  refreshRevocations(opts: { throwOnError?: boolean } = {}): void {
    let mtime = 0;
    try { mtime = fs.statSync(this.paths.revoked).mtimeMs; } catch { mtime = 0; }
    if (mtime === this.revokedMtime && this.revocationsOk) return;
    try {
      const raw = readJson<Record<string, number>>(this.paths.revoked, {});
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('revoked.json must hold one JSON object');
      this.revoked = new Map(Object.entries(raw).filter(([k, v]) => ID_RE.test(k) && typeof v === 'number'));
      this.revokedMtime = mtime;
      this.revocationsOk = true;
    } catch (error) {
      this.revocationsOk = false;
      if (opts.throwOnError) throw error;
    }
  }

  /** False while the revocation list cannot be read; grants are refused meanwhile. */
  revocationsReadable(): boolean { return this.revocationsOk; }

  isRevoked(id: string): boolean { return this.revoked.has(id); }

  /** Every revoked grant id, for removing a revoked grant's records. */
  revokedIds(): string[] { return [...this.revoked.keys()]; }

  /** Checks a token: shape, signature (in constant time), expiry and revocation. */
  verify(token: unknown): VerifyResult {
    if (!this.revocationsOk) return { ok: false, reason: 'unavailable' };
    if (typeof token !== 'string' || token.length > MAX_TOKEN_LENGTH) return { ok: false, reason: 'malformed' };
    const parts = token.split('.');
    if (parts.length !== 3 || parts[0] !== TOKEN_PREFIX || !/^[A-Za-z0-9_-]+$/.test(parts[1]!) || !/^[A-Za-z0-9_-]+$/.test(parts[2]!)) return { ok: false, reason: 'malformed' };
    let claims: GrantClaims;
    try { claims = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as GrantClaims; } catch { return { ok: false, reason: 'malformed' }; }
    if (!claims || claims.v !== 1 || typeof claims.id !== 'string' || !ID_RE.test(claims.id) || typeof claims.kid !== 'string' || !Number.isSafeInteger(claims.iat) || !Number.isSafeInteger(claims.exp)) return { ok: false, reason: 'malformed' };
    if (claims.peers !== undefined && (!Array.isArray(claims.peers) || claims.peers.length > MAX_PEERS || !claims.peers.every((p) => typeof p === 'string'))) return { ok: false, reason: 'malformed' };
    const key = this.keys.get(claims.kid);
    // an unknown key id costs the same as a wrong signature, so timing does not tell which secrets exist
    const expected = sign(key ?? Buffer.alloc(32), `${parts[0]}.${parts[1]}`);
    const given = Buffer.from(parts[2]!, 'base64url');
    const match = given.length === expected.length && timingSafeEqual(given, expected);
    if (!key || !match) return { ok: false, reason: 'invalid' };
    const now = this.nowSeconds();
    if (claims.exp <= now || claims.iat > now + SKEW_SECONDS) return { ok: false, reason: 'expired' };
    if (this.revoked.has(claims.id)) return { ok: false, reason: 'revoked' };
    const lim = cleanLimits(claims.lim);
    return { ok: true, grant: { v: 1, id: claims.id, kid: claims.kid, iat: claims.iat, exp: claims.exp, ...(lim ? { lim } : {}), ...(claims.peers?.length ? { peers: claims.peers } : {}) } };
  }
}

function cleanLimits(lim: unknown): GrantLimits | undefined {
  if (!lim || typeof lim !== 'object') return undefined;
  const out: GrantLimits = {};
  for (const k of LIMIT_KEYS) {
    const v = (lim as Record<string, unknown>)[k];
    if (typeof v === 'number' && Number.isSafeInteger(v) && v > 0) out[k] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

/** A grant's limit, never above the service's own. */
export const effective = (grant: GrantClaims, key: keyof GrantLimits, serviceLimit: number) => Math.min(serviceLimit, grant.lim?.[key] ?? serviceLimit);

/** Constant-time equality for two ids or secrets given as text. */
export function sameText(a: string, b: string): boolean {
  const x = createHash('sha256').update(a).digest(), y = createHash('sha256').update(b).digest();
  return timingSafeEqual(x, y);
}
