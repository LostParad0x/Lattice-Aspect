// Caps (test/helpers.ts): this file starts no libp2p node and no HTTP server; it binds nothing.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli } from '../src/cli.js';
import { ConfigError, loadConfig } from '../src/config.js';
import { GrantStore, newSecret } from '../src/grants.js';
import { RecordStore } from '../src/records.js';
import { statePaths } from '../src/state.js';
import { cleanup, tempDir } from './helpers.js';

afterEach(cleanup);

const T0 = Date.parse('2026-06-01T00:00:00Z');

describe('service grants', () => {
  it('issues a token that verifies, and keeps what it is but never the token', { timeout: 5000 }, () => {
    const dir = tempDir();
    const store = new GrantStore({ stateDir: dir, secret: newSecret(), now: () => T0 });
    const { token, grant } = store.issue({ label: 'design team', ttlSeconds: 3600, limits: { reservations: 2, records: 5 } });
    expect(token).toMatch(/^lsg1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    const r = store.verify(token);
    expect(r).toMatchObject({ ok: true, grant: { id: grant.id, exp: T0 / 1000 + 3600, lim: { reservations: 2, records: 5 } } });
    const issued = fs.readFileSync(path.join(dir, 'grants', 'issued.json'), 'utf8');
    expect(issued).toContain(grant.id);
    expect(issued).not.toContain(token.split('.')[2]);
    expect(store.list()[0]).toMatchObject({ id: grant.id, label: 'design team', status: 'active' });
  });

  it('refuses a tampered, malformed, foreign or expired token', { timeout: 5000 }, () => {
    let now = T0;
    const store = new GrantStore({ stateDir: tempDir(), secret: newSecret(), now: () => now });
    const { token } = store.issue({ ttlSeconds: 600 });
    const [p, body, sig] = token.split('.');
    const claims = JSON.parse(Buffer.from(body!, 'base64url').toString());
    const forged = `${p}.${Buffer.from(JSON.stringify({ ...claims, exp: claims.exp + 999999 })).toString('base64url')}.${sig}`;
    expect(store.verify(forged)).toEqual({ ok: false, reason: 'invalid' });
    expect(store.verify('lsg1.abc')).toEqual({ ok: false, reason: 'malformed' });
    expect(store.verify(`${p}.!!!.${sig}`)).toEqual({ ok: false, reason: 'malformed' });
    expect(store.verify(42)).toEqual({ ok: false, reason: 'malformed' });
    expect(store.verify(`lsg1.${'a'.repeat(3000)}.b`)).toEqual({ ok: false, reason: 'malformed' });
    const other = new GrantStore({ stateDir: tempDir(), secret: newSecret(), now: () => now });
    expect(other.verify(token)).toEqual({ ok: false, reason: 'invalid' });
    now = T0 + 601_000;
    expect(store.verify(token)).toEqual({ ok: false, reason: 'expired' });
    expect(store.list()[0]!.status).toBe('expired');
  });

  it('refuses a revoked grant, also in another process reading the same state folder', { timeout: 5000 }, () => {
    const dir = tempDir(), secret = newSecret();
    const service = new GrantStore({ stateDir: dir, secret, now: () => T0 });
    const cli = new GrantStore({ stateDir: dir, now: () => T0 });
    const { token, grant } = service.issue({ ttlSeconds: 600 });
    expect(service.verify(token).ok).toBe(true);
    expect(cli.revoke(grant.id)).toBe(true);
    expect(cli.revoke(grant.id)).toBe(false);
    service.refreshRevocations();
    expect(service.verify(token)).toEqual({ ok: false, reason: 'revoked' });
    expect(service.list()[0]!.status).toBe('revoked');
    expect(() => cli.revoke('not-an-id')).toThrow(/Not a grant id/);
  });

  it('rotates: a token signed with the previous secret still works, and stops working once that secret is removed', { timeout: 5000 }, () => {
    const dir = tempDir(), oldSecret = newSecret(), newer = newSecret();
    const before = new GrantStore({ stateDir: dir, secret: oldSecret, now: () => T0 });
    const { token: oldToken } = before.issue({ ttlSeconds: 3600 });
    const during = new GrantStore({ stateDir: dir, secret: newer, previousSecret: oldSecret, now: () => T0 });
    expect(during.verify(oldToken).ok).toBe(true);
    const { token: newToken } = during.issue({ ttlSeconds: 3600 });
    expect(during.verify(newToken).ok).toBe(true);
    const after = new GrantStore({ stateDir: dir, secret: newer, now: () => T0 });
    expect(after.verify(oldToken)).toEqual({ ok: false, reason: 'invalid' });
    expect(after.verify(newToken).ok).toBe(true);
  });

  it('binds a grant to peer ids and checks issue limits', { timeout: 5000 }, () => {
    const store = new GrantStore({ stateDir: tempDir(), secret: newSecret(), now: () => T0 });
    const peer = '12D3KooWSWgD5AsQcsiiVk91kJCzUGGS1brERbkaf6mC33FcKcNY';
    const { token } = store.issue({ ttlSeconds: 600, peers: [peer] });
    expect(store.verify(token)).toMatchObject({ ok: true, grant: { peers: [peer] } });
    expect(() => store.issue({ ttlSeconds: 10 })).toThrow(/one minute/);
    expect(() => store.issue({ ttlSeconds: 600, peers: ['nope'] })).toThrow(/Not a peer id/);
    expect(() => new GrantStore({ stateDir: tempDir() }).issue({ ttlSeconds: 600 })).toThrow(/RELAY_GRANT_SECRET/);
    expect(() => new GrantStore({ stateDir: tempDir(), secret: 'c2hvcnQ' })).toThrow(/32 bytes/);
  });
});

describe('configuration', () => {
  it('reports every problem at once, with the setting named', { timeout: 5000 }, () => {
    let error: unknown;
    try { loadConfig({ RELAY_GRANT_SECRET: 'short', RELAY_TCP_PORT: 'x', RELAY_TURN_URLS: 'http://nope', RELAY_LOG_LEVEL: 'loud', RELAY_ANNOUNCE: 'not-a-multiaddr' } as NodeJS.ProcessEnv); } catch (e) { error = e; }
    expect(error).toBeInstanceOf(ConfigError);
    const problems = (error as ConfigError).problems.join('\n');
    for (const name of ['RELAY_GRANT_SECRET', 'RELAY_TCP_PORT', 'RELAY_TURN_URLS', 'RELAY_LOG_LEVEL', 'RELAY_ANNOUNCE']) expect(problems).toContain(name);
    expect(problems).not.toContain('short');
  });

  it('reads an optional file, with the environment winning, and refuses unknown names in it', { timeout: 5000 }, () => {
    const dir = tempDir();
    const file = path.join(dir, 'relay.json');
    fs.writeFileSync(file, JSON.stringify({ RELAY_HTTP_PORT: 9000, RELAY_RECORDS_PER_GRANT: 7, RELAY_GRANT_SECRET: newSecret() }));
    const c = loadConfig({ RELAY_CONFIG_FILE: file, RELAY_HTTP_PORT: '9100', RELAY_STATE_DIR: dir } as NodeJS.ProcessEnv);
    expect(c.httpPort).toBe(9100);
    expect(c.recordsPerGrant).toBe(7);
    expect(c.metricsHost).toBe('127.0.0.1');
    fs.writeFileSync(file, JSON.stringify({ RELAY_NOPE: 1 }));
    expect(() => loadConfig({ RELAY_CONFIG_FILE: file } as NodeJS.ProcessEnv)).toThrow(/unknown setting: RELAY_NOPE/);
  });
});

describe('fix pass: defaults and failing closed', () => {
  it('defaults: dialers need a grant, budgets and grantless limits are on (items 1 and 2)', { timeout: 5000 }, () => {
    const c = loadConfig({ RELAY_GRANT_SECRET: newSecret(), RELAY_STATE_DIR: tempDir() } as NodeJS.ProcessEnv);
    expect(c.requireDialerGrant).toBe(true);
    expect(c.grantBudgetBytes).toBe(1024 ** 3);
    expect(c.grantBudgetWindowSeconds).toBe(3600);
    expect(c.connectsPerDestinationPerMinute).toBe(30);
    expect(c.maxRelayedPerPeer).toBe(4);
    expect([c.unboundIdleSeconds, c.unboundMaxAgeSeconds, c.unboundSharePercent, c.unboundPerAddress]).toEqual([10, 20, 25, 8]);
    expect([c.maxPeersPerGrant, c.maxPeersPerGrantLimit, c.grantPresentTimeoutMs]).toEqual([4, 16, 5000]);
    expect([c.turnRequestsPerGrantPerMinute, c.turnMaxBps, c.turnBpsCapacity]).toEqual([6, 1_000_000, 50_000_000]);
  });

  it('refuses every grant while the revocation list cannot be read, and fails at start (item 5)', { timeout: 5000 }, () => {
    const dir = tempDir(), secret = newSecret();
    const store = new GrantStore({ stateDir: dir, secret, now: () => T0 });
    const { token } = store.issue({ ttlSeconds: 600 });
    fs.writeFileSync(path.join(dir, 'grants', 'revoked.json'), '[not json');
    store.refreshRevocations();
    expect(store.revocationsReadable()).toBe(false);
    expect(store.verify(token)).toEqual({ ok: false, reason: 'unavailable' });
    expect(() => new GrantStore({ stateDir: dir, secret })).toThrow(/revoked\.json/);
    fs.writeFileSync(path.join(dir, 'grants', 'revoked.json'), '{}');
    store.refreshRevocations();
    expect(store.verify(token).ok).toBe(true);
  });

  it("grant revoke removes the grant's records (item 7)", { timeout: 10000 }, async () => {
    const dir = tempDir(), secret = newSecret();
    const store = new GrantStore({ stateDir: dir, secret });
    const g = store.issue({ ttlSeconds: 600 }), keep = store.issue({ ttlSeconds: 600 });
    const records = new RecordStore(statePaths(dir).records);
    records.open();
    await records.put('h7Kq2vXnR4tY8bW1zLm9pA3s', g.grant.id, Buffer.from('x'), 600, { perWriter: 5, total: 10 });
    await records.put('Zz9yX8wV7uT6sR5qP4oN3mL2', keep.grant.id, Buffer.from('y'), 600, { perWriter: 5, total: 10 });
    const out: string[] = [];
    expect(await runCli(['grant', 'revoke', g.grant.id], { out: (s) => out.push(s), err: () => {}, env: { RELAY_STATE_DIR: dir } as NodeJS.ProcessEnv })).toBe(0);
    expect(out.join()).toContain('removed its 1 record');
    expect(fs.readdirSync(statePaths(dir).records)).toHaveLength(1);
  });
});

describe('grant commands', () => {
  it('issue prints the settings block once; list and revoke never print a token', { timeout: 10000 }, async () => {
    const dir = tempDir(), secret = newSecret();
    const env = { RELAY_STATE_DIR: dir, RELAY_GRANT_SECRET: secret, RELAY_ANNOUNCE: '/dns4/relay.example.org/tcp/443/wss', RELAY_PUBLIC_URL: 'https://relay.example.org' } as NodeJS.ProcessEnv;
    const out: string[] = [], err: string[] = [];
    const io = { out: (s: string) => out.push(s), err: (s: string) => err.push(s), env };
    expect(await runCli(['grant', 'issue', '--label', 'alex', '--expires', '7d', '--reservations', '2'], io)).toBe(0);
    const settings = JSON.parse(out.slice(2).join('\n'));
    expect(settings.relay[0]).toMatch(/^\/dns4\/relay\.example\.org\/tcp\/443\/wss\/p2p\/12D3KooW/);
    expect(settings.rendezvous).toBe('https://relay.example.org');
    expect(settings.grant).toMatch(/^lsg1\./);
    expect(out.join('\n')).not.toContain(secret);
    out.length = 0;
    expect(await runCli(['grant', 'list'], io)).toBe(0);
    expect(out.join('\n')).toContain('alex');
    expect(out.join('\n')).not.toContain(settings.grant);
    const id = /g_[A-Za-z0-9_-]+/.exec(out.join('\n'))![0];
    out.length = 0;
    expect(await runCli(['grant', 'revoke', id], { ...io, env: { RELAY_STATE_DIR: dir } as NodeJS.ProcessEnv })).toBe(0);
    expect(out.join('\n')).toContain(`Revoked ${id}`);
    expect(await runCli(['grant', 'issue', '--bogus', '1'], io)).toBe(1);
    expect(err.join('\n')).toContain('--bogus');
    expect(await runCli(['grant', 'issue'], { ...io, env: { RELAY_STATE_DIR: dir } as NodeJS.ProcessEnv })).toBe(78);
    expect(await runCli(['grant', 'new-secret'], io)).toBe(0);
    expect(Buffer.from(out.at(-1)!, 'base64url').length).toBe(32);
  });
});
