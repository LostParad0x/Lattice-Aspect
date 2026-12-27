import fs from 'node:fs';
import { constants, createHash, createPublicKey, verify, type KeyObject } from 'node:crypto';
import { z } from 'zod/v4';
import { ALL_TOOL_NAMES, iso, toolName, type ToolName } from './contracts.js';
import { eventGrantSchema, GatewayError, type Authenticator, type EventGrant, type Principal } from './security.js';

/**
 * OAuth 2.1 resource-server checks for a remote listener (Aura through ChatGPT; docs/AGENTIC-OS-MCP-REMOTE-READINESS.md,
 * R2/R3). Access tokens are JWTs from one owner-chosen issuer, verified against keys the owner pins in the private folder:
 * nothing here fetches keys, metadata or token introspection, so no token can steer an outbound call. A token counts
 * only for its exact audience (this listener's resource URI), within its lifetime, for a principal the owner registered
 * (issuer subject, optionally the OAuth client), and only for tool scopes both the token and the principal hold.
 * Principals and keys are re-read on every check, so changes to the local revocation and notBefore settings apply on
 * the next check. Issuer-side revocation is not communicated to this offline JWT validator.
 */

export const ALGORITHMS = ['RS256', 'PS256', 'ES256'] as const;
const MAX_TOKEN = 8192;
/** The issuer's clock and this PC's can differ; a token is judged with this much tolerance. */
const SKEW_S = 60;

export const principalSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9-]{1,39}$/),
  /** The token's `sub` as the issuer sets it for the owner’s account. */
  subject: z.string().min(1).max(200),
  /** When set, the token's `azp` or `client_id` must equal it (the ChatGPT client registered at the issuer). */
  clientId: z.string().min(1).max(200).optional(),
  scopes: z.array(toolName).min(1).max(32),
  expiresAt: iso,
  revokedAt: iso.optional(),
  /** Tokens issued before this locally configured cutoff are refused; issuer changes do not set it automatically. */
  notBefore: iso.optional(),
}).strict();

export const oauthSchema = z.object({
  kind: z.literal('oauth'),
  issuer: z.string().url().startsWith('https://').max(300),
  /** The canonical resource URI ChatGPT asks tokens for; tokens must name it as their audience. */
  resource: z.string().url().startsWith('https://').max(300),
  /** File name of the pinned JWKS, inside the private MCP folder. */
  jwksFile: z.string().regex(/^[A-Za-z0-9._-]{1,80}\.json$/),
  algorithms: z.array(z.enum(ALGORITHMS)).min(1).max(3),
  principals: z.array(principalSchema).min(1).max(8),
  /**
   * One permission that stands for "the tools this principal's list grants" (the owner, 2026-10-25). With it, the authorization server grants only this scope, and the
   * principal's own `scopes` in this file decide the tools, so a new tool needs no new permission or reconnect. A token
   * carrying per-tool scopes instead still works as before.
   */
  accessScope: z.string().regex(/^[a-z][a-z0-9:_-]{1,39}$/).optional(),
}).strict();
export type OAuthConfig = z.infer<typeof oauthSchema>;

const jwkSchema = z.object({ kid: z.string().min(1).max(200), kty: z.enum(['RSA', 'EC']) }).loose();
const jwksSchema = z.object({ keys: z.array(jwkSchema).min(1).max(16) }).strict();
const headerSchema = z.object({ alg: z.string(), kid: z.string().min(1).max(200), typ: z.string().max(40).optional() }).loose();
const claimsSchema = z.object({
  iss: z.string(), sub: z.string(), aud: z.union([z.string(), z.array(z.string()).max(8)]), exp: z.number(),
  nbf: z.number().optional(), iat: z.number().optional(), scope: z.string().max(2000).optional(), scp: z.array(z.string()).max(32).optional(),
  azp: z.string().optional(), client_id: z.string().optional(),
}).loose();

const b64json = (part: string): unknown => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
const keyHash = (key: KeyObject) => createHash('sha256').update(key.export({ format: 'der', type: 'spki' })).digest('hex');

function checkSignature(alg: (typeof ALGORITHMS)[number], key: KeyObject, data: Buffer, signature: Buffer): boolean {
  if (alg === 'RS256') return key.asymmetricKeyType === 'rsa' && verify('sha256', data, key, signature);
  if (alg === 'PS256') return (key.asymmetricKeyType === 'rsa' || key.asymmetricKeyType === 'rsa-pss') && verify('sha256', data, { key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 }, signature);
  return key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails?.namedCurve === 'prime256v1' && verify('sha256', data, { key, dsaEncoding: 'ieee-p1363' }, signature);
}

export class JwtAuthenticator implements Authenticator {
  /**
   * config(): this listener's OAuth settings, re-read on every check from the remote configuration (remote.ts);
   * jwksPath(name): the pinned key file inside the private folder.
   */
  constructor(private readonly config: () => OAuthConfig, private readonly jwksPath: (name: string) => string, private readonly now = Date.now) {}

  read(): { config: OAuthConfig; keys: z.infer<typeof jwksSchema> } {
    const config = oauthSchema.parse(this.config());
    const file = this.jwksPath(config.jwksFile);
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > 64 * 1024) throw new Error('Invalid key set.');
    const keys = jwksSchema.parse(JSON.parse(fs.readFileSync(file, 'utf8')));
    if (new Set(keys.keys.map((k) => k.kid)).size !== keys.keys.length) throw new Error('Duplicate key ids.');
    return { config, keys };
  }

  private verified(header: string | undefined) {
    const match = /^Bearer ([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(header ?? '');
    if (!match || header!.length > MAX_TOKEN) throw new GatewayError('UNAUTHORIZED');
    try {
      const { config, keys } = this.read();
      const head = headerSchema.parse(b64json(match[1]!));
      const alg = config.algorithms.find((a) => a === head.alg);
      // the key comes only from the pinned set, by kid: jku, x5u, jwk and x5c in a token are never used
      const jwk = keys.keys.find((k) => k.kid === head.kid);
      if (!alg || !jwk) throw new GatewayError('UNAUTHORIZED');
      const key = createPublicKey({ key: jwk as never, format: 'jwk' });
      if (!checkSignature(alg, key, Buffer.from(`${match[1]}.${match[2]}`), Buffer.from(match[3]!, 'base64url'))) throw new GatewayError('UNAUTHORIZED');
      const claims = claimsSchema.parse(b64json(match[2]!));
      const now = this.now() / 1000;
      const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
      // Tolerance for one call only: captureEventGrant still holds a background subscription to the token's own expiry.
      if (claims.iss !== config.issuer || !audiences.includes(config.resource) || claims.exp <= now - SKEW_S || (claims.nbf !== undefined && claims.nbf > now + SKEW_S) || (claims.iat !== undefined && claims.iat > now + SKEW_S)) throw new GatewayError('UNAUTHORIZED');
      const client = claims.azp ?? claims.client_id;
      const p = config.principals.find((x) => x.subject === claims.sub && (!x.clientId || x.clientId === client));
      if (!p || p.revokedAt || Date.parse(p.expiresAt) <= this.now() || (p.notBefore && (claims.iat === undefined || claims.iat * 1000 < Date.parse(p.notBefore)))) throw new GatewayError('UNAUTHORIZED');
      const granted = new Set([...(claims.scope?.split(' ') ?? []), ...(claims.scp ?? [])]);
      // the access scope grants exactly the principal's own list; without it, each tool needs its own scope. A token
      // issued before the switch carries per-tool scopes only (ChatGPT asks for what its saved tool list named), so any
      // Agentic OS permission counts as access too; the principal's list on the PC still decides every tool.
      const all = !!config.accessScope && (granted.has(config.accessScope) || ALL_TOOL_NAMES.some((t) => granted.has(t)));
      const principal: Principal = { id: p.id, scopes: ALL_TOOL_NAMES.filter((t) => (all || granted.has(t)) && p.scopes.includes(t)) };
      return { principal, config, principalRecord: p, claims, client, key, keyId: head.kid, algorithm: alg };
    } catch (error) {
      if (error instanceof GatewayError) throw error;
      throw new GatewayError('UNAUTHORIZED');
    }
  }

  authenticate(header: string | undefined, scope?: ToolName): Principal {
    const { principal } = this.verified(header);
    if (scope && !principal.scopes.includes(scope)) throw new GatewayError('FORBIDDEN');
    return principal;
  }

  /** scope (package D): the scope the event needs; message events read_messages, issue events issues_read. */
  captureEventGrant(header: string | undefined, scope: ToolName = 'read_messages'): EventGrant {
    try {
      const v = this.verified(header);
      if (!v.principal.scopes.includes(scope)) throw new GatewayError('FORBIDDEN');
      if (v.config.principals.filter(p => p.id === v.principal.id).length !== 1) throw new GatewayError('UNAUTHORIZED');
      const expiry = Math.min(v.claims.exp * 1000, Date.parse(v.principalRecord.expiresAt));
      if (!Number.isFinite(expiry) || expiry <= this.now()) throw new GatewayError('UNAUTHORIZED');
      return eventGrantSchema.parse({ kind: 'oauth', id: v.principal.id, scopes: v.principal.scopes, expiresAt: new Date(expiry).toISOString(),
        subject: v.claims.sub, clientId: v.client ?? null, issuer: v.config.issuer, resource: v.config.resource,
        keyId: v.keyId, keyHash: keyHash(v.key), algorithm: v.algorithm, issuedAt: v.claims.iat ?? null, accessScope: v.config.accessScope ?? null });
    } catch (error) { if (error instanceof GatewayError) throw error; throw new GatewayError('UNAUTHORIZED'); }
  }

  recheckEventGrant(value: EventGrant, scope: ToolName = 'read_messages'): Principal {
    try {
      const parsed = eventGrantSchema.safeParse(value);
      if (!parsed.success) throw new GatewayError('BACKEND_INVALID');
      const grant = parsed.data;
      if (grant.kind !== 'oauth' || Date.parse(grant.expiresAt) <= this.now()) throw new GatewayError('UNAUTHORIZED');
      let current: ReturnType<JwtAuthenticator['read']>;
      try { current = this.read(); } catch { throw new GatewayError('BACKEND_UNAVAILABLE'); }
      const { config, keys } = current;
      if (config.issuer !== grant.issuer || config.resource !== grant.resource || (config.accessScope ?? null) !== grant.accessScope || !config.algorithms.includes(grant.algorithm)) throw new GatewayError('UNAUTHORIZED');
      const matches = config.principals.filter(p => p.id === grant.id);
      const p = matches[0], jwk = keys.keys.find(k => k.kid === grant.keyId);
      if (matches.length !== 1 || !p || p.subject !== grant.subject || (p.clientId && p.clientId !== grant.clientId) || p.revokedAt || Date.parse(p.expiresAt) <= this.now() || (p.notBefore && (grant.issuedAt === null || grant.issuedAt * 1000 < Date.parse(p.notBefore))) || !jwk) throw new GatewayError('UNAUTHORIZED');
      if (keyHash(createPublicKey({ key: jwk as never, format: 'jwk' })) !== grant.keyHash) throw new GatewayError('UNAUTHORIZED');
      const scopes = grant.scopes.filter(s => p.scopes.includes(s));
      if (!scopes.includes(scope)) throw new GatewayError('FORBIDDEN');
      return { id: p.id, scopes };
    } catch (error) { if (error instanceof GatewayError) throw error; throw new GatewayError('BACKEND_UNAVAILABLE'); }
  }
}
