import fs from 'node:fs';
import path from 'node:path';
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { JwtAuthenticator, type OAuthConfig } from '../mcp-gateway/oauth.js';
import { Credentials, hashToken, type Registry } from '../mcp-gateway/security.js';
import { tmpDir } from './helpers.js';

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
describe('background event authorization', () => {
  it('rechecks a listener-bound bearer grant, including scope removal, token rotation, expiry and revocation', () => {
    const dir = tmpDir(), file = path.join(dir, 'clients.json'), token = `aos_mcp_${randomBytes(32).toString('base64url')}`;
    let now = Date.now();
    const registry: Registry = { version: 1, clients: [{ id: 'aura', listener: 'aura', scopes: ['read_messages'], tokenHash: hashToken(token), expiresAt: new Date(now + 60_000).toISOString() }] };
    const save = () => fs.writeFileSync(file, JSON.stringify(registry)); save();
    const auth = new Credentials(file, () => now, 'aura'), grant = auth.captureEventGrant(`Bearer ${token}`);
    expect(JSON.stringify(grant)).not.toContain(token);
    expect(auth.recheckEventGrant(grant)).toMatchObject({ id: 'aura', scopes: ['read_messages'] });
    fs.writeFileSync(file, '{invalid'); expect(() => auth.recheckEventGrant(grant)).toThrow('BACKEND_UNAVAILABLE'); save();
    expect(() => new Credentials(file, () => now, 'other').recheckEventGrant(grant)).toThrow('UNAUTHORIZED');
    registry.clients[0]!.scopes = ['get_system_status']; save(); expect(() => auth.recheckEventGrant(grant)).toThrow('FORBIDDEN');
    registry.clients[0]!.scopes = ['read_messages']; registry.clients[0]!.tokenHash = hashToken('different'); save(); expect(() => auth.recheckEventGrant(grant)).toThrow('UNAUTHORIZED');
    registry.clients[0]!.tokenHash = hashToken(token); registry.clients[0]!.revokedAt = new Date(now).toISOString(); save(); expect(() => auth.recheckEventGrant(grant)).toThrow('UNAUTHORIZED');
    delete registry.clients[0]!.revokedAt; save(); now += 60_001; expect(() => auth.recheckEventGrant(grant)).toThrow('UNAUTHORIZED');
  });
  it('captures no OAuth token and fails closed on current policy, pinned key and token lifetime changes', () => {
    const dir = tmpDir(), file = path.join(dir, 'jwks.json'), pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const saveKey = (key = pair.publicKey) => fs.writeFileSync(file, JSON.stringify({ keys: [{ ...key.export({ format: 'jwk' }), kid: 'fixture' }] })); saveKey();
    let now = Date.now();
    const config: OAuthConfig = { kind: 'oauth', issuer: 'https://auth.example.test', resource: 'https://mcp.example.test/mcp', jwksFile: 'jwks.json', algorithms: ['RS256'], principals: [{ id: 'aura', subject: 'fixture-user', clientId: 'fixture-client', scopes: ['read_messages'], expiresAt: new Date(now + 120_000).toISOString() }] };
    const payload = { iss: config.issuer, aud: config.resource, sub: 'fixture-user', azp: 'fixture-client', iat: Math.floor(now / 1000) - 2, exp: Math.floor(now / 1000) + 60, scope: 'read_messages' };
    const prefix = `${b64({ alg: 'RS256', kid: 'fixture' })}.${b64(payload)}`;
    const token = `${prefix}.${sign('sha256', Buffer.from(prefix), pair.privateKey).toString('base64url')}`;
    const auth = new JwtAuthenticator(() => config, () => file, () => now), grant = auth.captureEventGrant(`Bearer ${token}`);
    const signed = (claims: typeof payload & { nbf?: number }) => {
      const data = `${b64({ alg: 'RS256', kid: 'fixture' })}.${b64(claims)}`;
      return `Bearer ${data}.${sign('sha256', Buffer.from(data), pair.privateKey).toString('base64url')}`;
    };
    expect(() => auth.authenticate(signed({ ...payload, exp: Math.floor(now / 1000) - 61 }))).toThrow('UNAUTHORIZED');
    expect(() => auth.authenticate(signed({ ...payload, nbf: Math.floor(now / 1000) + 61 }))).toThrow('UNAUTHORIZED');
    expect(() => auth.authenticate(signed({ ...payload, iat: Math.floor(now / 1000) + 61 }))).toThrow('UNAUTHORIZED');
    expect(JSON.stringify(grant)).not.toContain(token);
    expect(auth.recheckEventGrant(grant)).toMatchObject({ id: 'aura', scopes: ['read_messages'] });
    fs.writeFileSync(file, '{invalid'); expect(() => auth.recheckEventGrant(grant)).toThrow('BACKEND_UNAVAILABLE'); saveKey();
    fs.writeFileSync(file, JSON.stringify({ keys: [{ kid: 'fixture', kty: 'RSA' }] }));
    expect(() => auth.recheckEventGrant(grant)).toThrow('BACKEND_UNAVAILABLE'); saveKey();
    config.principals[0]!.scopes = ['get_system_status']; expect(() => auth.recheckEventGrant(grant)).toThrow('FORBIDDEN');
    config.principals[0]!.scopes = ['read_messages']; config.principals[0]!.notBefore = new Date(now).toISOString(); expect(() => auth.recheckEventGrant(grant)).toThrow('UNAUTHORIZED');
    delete config.principals[0]!.notBefore; saveKey(generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey); expect(() => auth.recheckEventGrant(grant)).toThrow('UNAUTHORIZED');
    saveKey(); now += 61_000; expect(() => auth.recheckEventGrant(grant)).toThrow('UNAUTHORIZED');
  });
  it('allows 60 seconds of clock difference on exp, nbf and iat, and no more', () => {
    const dir = tmpDir(), file = path.join(dir, 'jwks.json'), pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
    fs.writeFileSync(file, JSON.stringify({ keys: [{ ...pair.publicKey.export({ format: 'jwk' }), kid: 'fixture' }] }));
    const seconds = 1_900_000_000, now = seconds * 1000;
    const config: OAuthConfig = { kind: 'oauth', issuer: 'https://auth.example.test', resource: 'https://mcp.example.test/mcp', jwksFile: 'jwks.json', algorithms: ['RS256'], principals: [{ id: 'aura', subject: 'fixture-user', clientId: 'fixture-client', scopes: ['read_messages'], expiresAt: new Date(now + 3600_000).toISOString() }] };
    const auth = new JwtAuthenticator(() => config, () => file, () => now);
    const signed = (change: Record<string, number>) => {
      const data = `${b64({ alg: 'RS256', kid: 'fixture' })}.${b64({ iss: config.issuer, aud: config.resource, sub: 'fixture-user', azp: 'fixture-client', iat: seconds - 5, exp: seconds + 600, scope: 'read_messages', ...change })}`;
      return `Bearer ${data}.${sign('sha256', Buffer.from(data), pair.privateKey).toString('base64url')}`;
    };
    for (const inside of [{ exp: seconds - 59 }, { nbf: seconds + 60 }, { iat: seconds + 60 }]) expect(auth.authenticate(signed(inside)).id).toBe('aura');
    for (const outside of [{ exp: seconds - 60 }, { nbf: seconds + 61 }, { iat: seconds + 61 }]) expect(() => auth.authenticate(signed(outside))).toThrow('UNAUTHORIZED');
    // the tolerance is for one call: a background subscription never outlives the token's own expiry
    expect(() => auth.captureEventGrant(signed({ exp: seconds - 30 }))).toThrow('UNAUTHORIZED');
    expect(Date.parse(auth.captureEventGrant(signed({ exp: seconds + 30 })).expiresAt)).toBe(now + 30_000);
  });
});
