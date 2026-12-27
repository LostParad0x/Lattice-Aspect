// Caps (test/helpers.ts): no libp2p node; at most 2 HTTP servers at once (each test starts one, the restart test two in
// turn), each counted from listen to close; everything on 127.0.0.1; every test with its own time limit; everything
// stopped in afterEach.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RelayConfig } from '../src/config.js';
import { GrantStore } from '../src/grants.js';
import { createApi } from '../src/http.js';
import { createLogger } from '../src/log.js';
import { Metrics } from '../src/metrics.js';
import { handleHash, RecordStore } from '../src/records.js';
import { ensureStateDir, statePaths } from '../src/state.js';
import { coturnConfig, ipv4Range, TURN_DENIED_V4, TURN_DENIED_V6, turnCredential } from '../src/turn.js';
import { call, cleanup, listenCounted, testConfig } from './helpers.js';

afterEach(cleanup, 10000);

const T0 = Date.parse('2026-06-01T00:00:00Z');
const HANDLE = 'h7Kq2vXnR4tY8bW1zLm9pA3s';
const OTHER = 'Zz9yX8wV7uT6sR5qP4oN3mL2';
const blob = (n: number) => Buffer.alloc(n, 7).toString('base64');

interface Harness { port: number; clock: { t: number }; grants: GrantStore; records: RecordStore; metrics: Metrics; lines: string[]; config: RelayConfig; ready: { relay: boolean; state: boolean; grants: boolean } }

async function harness(overrides: Record<string, string> = {}, reuse?: { config: RelayConfig; clock: { t: number } }): Promise<Harness> {
  const config = reuse?.config ?? testConfig(overrides);
  const clock = reuse?.clock ?? { t: T0 };
  const now = () => clock.t;
  ensureStateDir(config.stateDir);
  const lines: string[] = [];
  const log = createLogger({ level: 'debug', write: (l) => lines.push(l), now });
  log.addSecret(config.grantSecret);
  if (config.turnSecret) log.addSecret(config.turnSecret);
  const grants = new GrantStore({ stateDir: config.stateDir, secret: config.grantSecret, now });
  const records = new RecordStore(statePaths(config.stateDir).records, now);
  records.open();
  const metrics = new Metrics();
  const ready = { relay: true, state: true, grants: true };
  const port = await listenCounted(createApi({ config, grants, records, log, metrics, now, ready: () => ({ ...ready, grants: ready.grants && grants.revocationsReadable() }) }));
  return { port, clock, grants, records, metrics, lines, config, ready };
}

describe('rendezvous records', () => {
  it('put, get by anyone who knows the handle, delete only by the writer', { timeout: 10000 }, async () => {
    const h = await harness();
    const writer = h.grants.issue({ ttlSeconds: 3600 }).token, other = h.grants.issue({ ttlSeconds: 3600 }).token;
    const put = await call(h.port, 'PUT', `/v1/records/${HANDLE}`, { token: writer, body: { ttlSeconds: 900, blob: blob(100) } });
    expect(put.status).toBe(201);
    expect(put.json).toEqual({ ttlSeconds: 900, expiresAt: new Date(T0 + 900_000).toISOString() });
    const get = await call(h.port, 'GET', `/v1/records/${HANDLE}`);
    expect(get.status).toBe(200);
    expect(get.json.blob).toBe(blob(100));
    expect(get.headers.get('cache-control')).toBe('no-store');
    expect((await call(h.port, 'PUT', `/v1/records/${HANDLE}`, { token: other, body: { ttlSeconds: 60, blob: blob(5) } })).status).toBe(409);
    expect((await call(h.port, 'PUT', `/v1/records/${HANDLE}`, { token: writer, body: { ttlSeconds: 60, blob: blob(5) } })).status).toBe(200);
    expect((await call(h.port, 'DELETE', `/v1/records/${HANDLE}`, { token: other })).status).toBe(404);
    expect((await call(h.port, 'DELETE', `/v1/records/${HANDLE}`)).status).toBe(401);
    expect((await call(h.port, 'DELETE', `/v1/records/${HANDLE}`, { token: writer })).status).toBe(204);
    expect((await call(h.port, 'GET', `/v1/records/${HANDLE}`)).status).toBe(404);
  });

  it('has no listing, refuses short handles, unknown routes and wrong methods', { timeout: 10000 }, async () => {
    const h = await harness();
    const token = h.grants.issue({ ttlSeconds: 3600 }).token;
    await call(h.port, 'PUT', `/v1/records/${HANDLE}`, { token, body: { ttlSeconds: 900, blob: blob(10) } });
    expect((await call(h.port, 'GET', '/v1/records')).status).toBe(404);
    expect((await call(h.port, 'GET', '/v1/records/')).status).toBe(400);
    expect((await call(h.port, 'GET', '/v1/records/?list=1', { token })).status).toBe(400);
    expect((await call(h.port, 'GET', '/v1/records/short')).json).toEqual({ error: 'bad-handle', minLength: 22 });
    expect((await call(h.port, 'GET', `/v1/records/${HANDLE.slice(0, 20)}..`)).status).toBe(400);
    expect((await call(h.port, 'POST', `/v1/records/${HANDLE}`, { token })).status).toBe(405);
    expect((await call(h.port, 'GET', '/v1/turn-credentials')).status).toBe(405);
    expect((await call(h.port, 'GET', '/')).status).toBe(404);
  });

  it('expires records on their TTL, caps the TTL, and purges them from disk', { timeout: 10000 }, async () => {
    const h = await harness();
    const token = h.grants.issue({ ttlSeconds: 7 * 86400 }).token;
    expect((await call(h.port, 'PUT', `/v1/records/${HANDLE}`, { token, body: { ttlSeconds: 900, blob: blob(10) } })).status).toBe(201);
    const capped = await call(h.port, 'PUT', `/v1/records/${OTHER}`, { token, body: { ttlSeconds: 10_000_000, blob: blob(10) } });
    expect(capped.json.ttlSeconds).toBe(86400);
    h.clock.t = T0 + 899_000;
    expect((await call(h.port, 'GET', `/v1/records/${HANDLE}`)).status).toBe(200);
    h.clock.t = T0 + 901_000;
    expect((await call(h.port, 'GET', `/v1/records/${HANDLE}`)).status).toBe(404);
    h.clock.t = T0 + 86_401_000;
    expect(await h.records.purge()).toBe(1);
    expect(fs.readdirSync(statePaths(h.config.stateDir).records)).toEqual([]);
  });

  it('enforces the size ceiling and refuses malformed bodies without falling over', { timeout: 10000 }, async () => {
    const h = await harness();
    const token = h.grants.issue({ ttlSeconds: 3600 }).token;
    const route = `/v1/records/${HANDLE}`;
    expect((await call(h.port, 'PUT', route, { token, body: { ttlSeconds: 60, blob: blob(4096) } })).status).toBe(201);
    expect((await call(h.port, 'PUT', route, { token, body: { ttlSeconds: 60, blob: blob(4097) } })).json).toEqual({ error: 'too-large', maxBytes: 4096 });
    expect((await call(h.port, 'PUT', route, { token, raw: 'x'.repeat(200_000), headers: { 'content-type': 'application/json' } })).status).toBe(413);
    expect((await call(h.port, 'PUT', route, { token, raw: '{"ttlSeconds":', headers: { 'content-type': 'application/json' } })).json).toEqual({ error: 'malformed-json' });
    expect((await call(h.port, 'PUT', route, { token, raw: '[1,2]', headers: { 'content-type': 'application/json' } })).status).toBe(400);
    expect((await call(h.port, 'PUT', route, { token, raw: 'ttl=1', headers: { 'content-type': 'text/plain' } })).status).toBe(415);
    expect((await call(h.port, 'PUT', route, { token, body: { ttlSeconds: 0, blob: blob(5) } })).json).toEqual({ error: 'bad-ttl' });
    expect((await call(h.port, 'PUT', route, { token, body: { ttlSeconds: 60, blob: '***' } })).json).toEqual({ error: 'bad-blob' });
    expect((await call(h.port, 'PUT', route, { token, body: { ttlSeconds: 60 } })).json).toEqual({ error: 'bad-blob' });
    expect((await call(h.port, 'PUT', route, { body: { ttlSeconds: 60, blob: blob(5) } })).json).toEqual({ error: 'unauthorized', reason: 'missing' });
    expect((await call(h.port, 'PUT', route, { token: 'lsg1.x.y', body: { ttlSeconds: 60, blob: blob(5) } })).json).toEqual({ error: 'unauthorized', reason: 'malformed' });
    // raw garbage on the socket, and a header too large: answered, and the server keeps serving
    const garbage = await new Promise<string>((resolve) => {
      const s = net.connect(h.port, '127.0.0.1', () => s.write('NOT HTTP AT ALL\r\n\r\n'));
      let got = '';
      s.on('data', (d) => { got += d.toString(); });
      s.on('close', () => resolve(got));
      s.setTimeout(3000, () => s.destroy());
    });
    expect(garbage).toMatch(/^HTTP\/1\.1 400/);
    expect((await call(h.port, 'GET', '/healthz', { headers: { 'x-big': 'a'.repeat(20_000) } })).status).toBe(431);
    expect((await call(h.port, 'GET', '/healthz')).status).toBe(200);
  });

  it('rate limits by client address and by grant, and caps records per grant', { timeout: 15000 }, async () => {
    const h = await harness({ RELAY_RATE_PER_ADDRESS_PER_MINUTE: '6', RELAY_RATE_PER_GRANT_PER_MINUTE: '3', RELAY_RECORDS_PER_GRANT: '2' });
    const token = h.grants.issue({ ttlSeconds: 3600 }).token;
    const handles = ['aaaaaaaaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbbbbbbbb', 'cccccccccccccccccccccc'];
    expect((await call(h.port, 'PUT', `/v1/records/${handles[0]}`, { token, body: { ttlSeconds: 600, blob: blob(5) } })).status).toBe(201);
    expect((await call(h.port, 'PUT', `/v1/records/${handles[1]}`, { token, body: { ttlSeconds: 60, blob: blob(5) } })).status).toBe(201);
    expect((await call(h.port, 'PUT', `/v1/records/${handles[2]}`, { token, body: { ttlSeconds: 60, blob: blob(5) } })).json).toEqual({ error: 'grant-record-quota', max: 2 });
    const limited = await call(h.port, 'PUT', `/v1/records/${handles[2]}`, { token, body: { ttlSeconds: 60, blob: blob(5) } });
    expect(limited.status).toBe(429);
    expect(limited.json).toEqual({ error: 'rate-limited', scope: 'grant' });
    expect(limited.headers.get('retry-after')).toBe('10');
    // reads need no grant but count against the address: six in the minute, then refused
    expect((await call(h.port, 'GET', `/v1/records/${handles[0]}`)).status).toBe(200);
    expect((await call(h.port, 'GET', `/v1/records/${handles[0]}`)).status).toBe(200);
    expect((await call(h.port, 'GET', `/v1/records/${handles[0]}`)).json).toEqual({ error: 'rate-limited', scope: 'address' });
    // health is never rate limited, so a monitor cannot be locked out
    expect((await call(h.port, 'GET', '/healthz')).status).toBe(200);
    h.clock.t += 60_000;
    expect((await call(h.port, 'GET', `/v1/records/${handles[0]}`)).status).toBe(200);
    expect(h.metrics.value('http_rate_limited_total', { scope: 'address' })).toBe(1);
  });

  it('keeps records across a restart within their lifetime, and drops those that expired meanwhile', { timeout: 15000 }, async () => {
    const first = await harness();
    const token = first.grants.issue({ ttlSeconds: 3600 }).token;
    await call(first.port, 'PUT', `/v1/records/${HANDLE}`, { token, body: { ttlSeconds: 600, blob: blob(33) } });
    await call(first.port, 'PUT', `/v1/records/${OTHER}`, { token, body: { ttlSeconds: 60, blob: blob(10) } });
    const files = fs.readdirSync(statePaths(first.config.stateDir).records);
    expect(files.sort()).toEqual([`${handleHash(HANDLE)}.json`, `${handleHash(OTHER)}.json`].sort());
    expect(files.join()).not.toContain(HANDLE);
    await cleanup({ keepDirs: true });
    first.clock.t += 120_000;
    const second = await harness({}, { config: first.config, clock: first.clock });
    expect(second.records.size).toBe(1);
    expect((await call(second.port, 'GET', `/v1/records/${HANDLE}`)).json.blob).toBe(blob(33));
    expect((await call(second.port, 'GET', `/v1/records/${OTHER}`)).status).toBe(404);
  });
});

describe('fix pass: records', () => {
  it('answers an expired record as missing without waiting for its file to be deleted (item 6)', { timeout: 10000 }, async () => {
    const h = await harness();
    const token = h.grants.issue({ ttlSeconds: 3600 }).token;
    await call(h.port, 'PUT', `/v1/records/${HANDLE}`, { token, body: { ttlSeconds: 60, blob: blob(10) } });
    h.clock.t += 61_000;
    // a delete that never finishes: an answer that waited for it would never come
    const rm = vi.spyOn(fs.promises, 'rm').mockImplementation(() => new Promise<void>(() => {}));
    try {
      const started = Date.now();
      expect((await call(h.port, 'GET', `/v1/records/${HANDLE}`)).status).toBe(404);
      expect(Date.now() - started).toBeLessThan(2000);
      expect(h.records.size).toBe(0);
    } finally { rm.mockRestore(); }
  });

  it("hides and removes a revoked grant's records (item 7)", { timeout: 10000 }, async () => {
    const h = await harness();
    const g = h.grants.issue({ ttlSeconds: 3600 });
    const other = h.grants.issue({ ttlSeconds: 3600 });
    await call(h.port, 'PUT', `/v1/records/${HANDLE}`, { token: g.token, body: { ttlSeconds: 600, blob: blob(10) } });
    await call(h.port, 'PUT', `/v1/records/${OTHER}`, { token: other.token, body: { ttlSeconds: 600, blob: blob(10) } });
    h.grants.revoke(g.grant.id);
    expect((await call(h.port, 'GET', `/v1/records/${HANDLE}`)).status).toBe(404);
    expect((await call(h.port, 'GET', `/v1/records/${OTHER}`)).status).toBe(200);
    expect(await h.records.deleteByWriter(g.grant.id)).toBe(0);
    // the command line's revoke removes the files while the service runs
    await call(h.port, 'PUT', `/v1/records/${'q'.repeat(22)}`, { token: other.token, body: { ttlSeconds: 600, blob: blob(10) } });
    expect(await RecordStore.deleteWriterFiles(statePaths(h.config.stateDir).records, other.grant.id)).toBe(2);
    expect((await call(h.port, 'GET', `/v1/records/${OTHER}`)).status).toBe(404);
  });

  it('fails closed while the revocation list cannot be read, and recovers when it can (item 5)', { timeout: 10000 }, async () => {
    const h = await harness();
    const token = h.grants.issue({ ttlSeconds: 3600 }).token;
    fs.writeFileSync(statePaths(h.config.stateDir).revoked, '{"g_trunc');
    h.grants.refreshRevocations();
    const ready = await call(h.port, 'GET', '/readyz');
    expect(ready.status).toBe(503);
    expect(ready.json.checks.grants).toBe(false);
    expect((await call(h.port, 'PUT', `/v1/records/${HANDLE}`, { token, body: { ttlSeconds: 60, blob: blob(5) } })).json).toEqual({ error: 'revocations-unreadable' });
    expect(h.grants.verify(token)).toEqual({ ok: false, reason: 'unavailable' });
    fs.writeFileSync(statePaths(h.config.stateDir).revoked, '{}');
    h.grants.refreshRevocations();
    expect((await call(h.port, 'GET', '/readyz')).status).toBe(200);
    expect((await call(h.port, 'PUT', `/v1/records/${HANDLE}`, { token, body: { ttlSeconds: 60, blob: blob(5) } })).status).toBe(201);
  });
});

describe('fix pass: images are pinned by digest (item 8)', () => {
  it('pins every base image in the Dockerfile and the Compose file by digest, keeping the tag', { timeout: 5000 }, () => {
    const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const froms = fs.readFileSync(path.join(dir, 'Dockerfile'), 'utf8').split('\n').filter((l) => /^FROM /.test(l));
    const images = fs.readFileSync(path.join(dir, 'docker-compose.yml'), 'utf8').split('\n').filter((l) => /^\s+image: /.test(l) && !l.includes('lattice-collab-relay'));
    expect(froms.length).toBe(2);
    expect(images.length).toBe(2);
    for (const l of [...froms, ...images]) expect(l).toMatch(/[a-z0-9./-]+:[\w.-]+@sha256:[0-9a-f]{64}/);
  });
});

describe('TURN credentials', () => {
  it("computes coturn's shared-secret credential: a known vector checked against openssl", { timeout: 10000 }, () => {
    // printf '%s' '1767225600:g_test' | openssl dgst -sha1 -hmac 'coturn-shared-secret' -binary | base64
    expect(turnCredential('coturn-shared-secret', 1767225600, 'g_test')).toEqual({ username: '1767225600:g_test', credential: 'Lv+Vsmzh76HZcydpFnwykpmMgHs=' });
    let viaOpenssl: string | undefined;
    try { viaOpenssl = execFileSync('openssl', ['dgst', '-sha1', '-hmac', 'coturn-shared-secret', '-binary'], { input: '1767225600:g_test', timeout: 5000 }).toString('base64'); } catch { /* openssl not on PATH: the literal above stands */ }
    if (viaOpenssl) expect(viaOpenssl).toBe('Lv+Vsmzh76HZcydpFnwykpmMgHs=');
  });

  it('prints a coturn configuration with the same secret and the private ranges denied', { timeout: 5000 }, () => {
    expect(ipv4Range('10.0.0.0/8')).toBe('10.0.0.0-10.255.255.255');
    expect(ipv4Range('172.16.0.0/12')).toBe('172.16.0.0-172.31.255.255');
    expect(ipv4Range('224.0.0.0/4')).toBe('224.0.0.0-239.255.255.255');
    const conf = coturnConfig({ secret: 'coturn-shared-secret', turnUrls: ['turn:relay.example.org:3478?transport=udp'] });
    expect(conf).toContain('use-auth-secret\nstatic-auth-secret=coturn-shared-secret\n');
    expect(conf).toContain('realm=relay.example.org\n');
    expect(conf.match(/^denied-peer-ip=/gm)).toHaveLength(TURN_DENIED_V4.length + TURN_DENIED_V6.length);
  });

  it('coturn: no TCP relay, bandwidth caps, NAT64 and 6to4 denied, and the host addresses the operator names (item 4)', { timeout: 5000 }, () => {
    const conf = coturnConfig({ secret: 'coturn-shared-secret', turnUrls: ['turn:relay.example.org:3478'], maxBps: 250000, bpsCapacity: 9000000, extraDenied: ['203.0.113.7', '198.51.100.0/24', '2001:db8::7'] });
    for (const line of ['no-tcp-relay', 'max-bps=250000', 'bps-capacity=9000000', 'denied-peer-ip=::', 'denied-peer-ip=64:ff9b::-64:ff9b::ffff:ffff', 'denied-peer-ip=2002::-2002:ffff:ffff:ffff:ffff:ffff:ffff:ffff', 'denied-peer-ip=203.0.113.7', 'denied-peer-ip=198.51.100.0-198.51.100.255', 'denied-peer-ip=2001:db8::7']) expect(conf.split('\n')).toContain(line);
  });

  it('gives a grant the same username for a whole period, so coturn quotas bind to the grant, and rate limits requests (item 4)', { timeout: 10000 }, async () => {
    const h = await harness({ RELAY_TURN_SECRET: 'coturn-shared-secret', RELAY_TURN_URLS: 'turn:relay.example.org:3478', RELAY_TURN_TTL_SECONDS: '3600', RELAY_TURN_REQUESTS_PER_GRANT_PER_MINUTE: '3' });
    const g = h.grants.issue({ ttlSeconds: 86400 });
    const first = await call(h.port, 'POST', '/v1/turn-credentials', { token: g.token });
    h.clock.t += 5_000;
    const second = await call(h.port, 'POST', '/v1/turn-credentials', { token: g.token });
    expect(second.json.username).toBe(first.json.username);
    expect(first.json.username).toBe(`${T0 / 1000 + 7200}:${g.grant.id}`);
    expect(second.json.ttlSeconds).toBe(7195);
    expect((await call(h.port, 'POST', '/v1/turn-credentials', { token: g.token })).status).toBe(200);
    expect((await call(h.port, 'POST', '/v1/turn-credentials', { token: g.token })).json).toEqual({ error: 'rate-limited', scope: 'turn' });
  });

  it('issues credentials to a grant holder, never past the grant, and says when TURN is off', { timeout: 10000 }, async () => {
    const h = await harness({ RELAY_TURN_SECRET: 'coturn-shared-secret', RELAY_TURN_URLS: 'turn:relay.example.org:3478?transport=udp,turns:relay.example.org:5349', RELAY_STUN_URLS: 'stun:relay.example.org:3478', RELAY_TURN_TTL_SECONDS: '3600' });
    const g = h.grants.issue({ ttlSeconds: 1800 });
    const r = await call(h.port, 'POST', '/v1/turn-credentials', { token: g.token });
    expect(r.status).toBe(200);
    const exp = T0 / 1000 + 1800;
    expect(r.json).toEqual({
      username: `${exp}:${g.grant.id}`,
      credential: turnCredential('coturn-shared-secret', exp, g.grant.id).credential,
      ttlSeconds: 1800,
      expiresAt: new Date(exp * 1000).toISOString(),
      iceServers: [
        { urls: ['turn:relay.example.org:3478?transport=udp', 'turns:relay.example.org:5349'], username: `${exp}:${g.grant.id}`, credential: turnCredential('coturn-shared-secret', exp, g.grant.id).credential },
        { urls: ['stun:relay.example.org:3478'] },
      ],
    });
    expect(r.text).not.toContain('coturn-shared-secret');
    expect((await call(h.port, 'POST', '/v1/turn-credentials')).status).toBe(401);
    await cleanup();
    const off = await harness();
    expect((await call(off.port, 'POST', '/v1/turn-credentials', { token: off.grants.issue({ ttlSeconds: 600 }).token })).json).toEqual({ error: 'turn-not-configured' });
  });
});

describe('operations', () => {
  it('answers health always and readiness from the relay and the state folder', { timeout: 10000 }, async () => {
    const h = await harness();
    expect((await call(h.port, 'GET', '/healthz')).json).toEqual({ ok: true });
    expect((await call(h.port, 'GET', '/readyz')).json).toEqual({ ok: true, checks: { relay: true, state: true, grants: true } });
    h.ready.relay = false;
    const r = await call(h.port, 'GET', '/readyz');
    expect(r.status).toBe(503);
    expect(r.json).toEqual({ ok: false, checks: { relay: false, state: true, grants: true } });
    expect((await call(h.port, 'POST', '/healthz')).status).toBe(405);
  });

  it('never logs a secret, a token, a full handle or a blob', { timeout: 10000 }, async () => {
    const h = await harness({ RELAY_TURN_SECRET: 'coturn-shared-secret-xyz', RELAY_TURN_URLS: 'turn:relay.example.org:3478' });
    const { token } = h.grants.issue({ ttlSeconds: 3600 });
    const content = Buffer.from('a project secret nobody should log').toString('base64');
    await call(h.port, 'PUT', `/v1/records/${HANDLE}`, { token, body: { ttlSeconds: 60, blob: content } });
    await call(h.port, 'GET', `/v1/records/${HANDLE}`);
    await call(h.port, 'DELETE', `/v1/records/${HANDLE}`, { token });
    const turn = await call(h.port, 'POST', '/v1/turn-credentials', { token });
    await call(h.port, 'PUT', `/v1/records/${OTHER}`, { token: `${token}x`, body: { ttlSeconds: 60, blob: content } });
    // a careless call site: the logger itself must still catch it
    const careless = createLogger({ write: (l) => h.lines.push(l) });
    careless.addSecret(h.config.grantSecret);
    careless.info('oops', { token, authorization: `Bearer ${token}`, note: `grant was ${token}`, handle: HANDLE, blob: content, secretValue: h.config.grantSecret, nested: { credential: turn.json.credential, text: `secret ${h.config.grantSecret}` } });
    const all = h.lines.join('\n');
    expect(h.lines.length).toBeGreaterThan(5);
    for (const leak of [token, token.split('.')[2]!, h.config.grantSecret, 'coturn-shared-secret-xyz', HANDLE, OTHER, content, turn.json.credential]) expect(all).not.toContain(leak);
    expect(all).toContain(handleHash(HANDLE).slice(0, 8));
    expect(all).toContain(`${HANDLE.slice(0, 4)}…`);
  });
});

describe('second fix pass: forwarded addresses, revoked records, TURN credential life (items 7 and 8)', () => {
  it('believes X-Forwarded-For only from a listed proxy, and keys IPv6 clients by their /64', { timeout: 10000 }, async () => {
    // the socket is 127.0.0.1, which is not the listed proxy: the header is ignored and every request is one client
    const direct = await harness({ RELAY_RATE_PER_ADDRESS_PER_MINUTE: '2', RELAY_TRUST_PROXY: 'true', RELAY_TRUSTED_PROXIES: '172.30.77.10' });
    for (const ip of ['203.0.113.1', '203.0.113.2']) expect((await call(direct.port, 'GET', `/v1/records/${HANDLE}`, { headers: { 'x-forwarded-for': ip } })).status).toBe(404);
    expect((await call(direct.port, 'GET', `/v1/records/${HANDLE}`, { headers: { 'x-forwarded-for': '203.0.113.3' } })).json).toEqual({ error: 'rate-limited', scope: 'address' });
    await cleanup();
    // from the listed proxy the header names the client; two hosts of one /64 share a limit, another /64 does not
    const proxied = await harness({ RELAY_RATE_PER_ADDRESS_PER_MINUTE: '2', RELAY_TRUST_PROXY: 'true', RELAY_TRUSTED_PROXIES: '127.0.0.1' });
    for (const ip of ['2001:db8:1:2::1', '2001:db8:1:2::2']) expect((await call(proxied.port, 'GET', `/v1/records/${HANDLE}`, { headers: { 'x-forwarded-for': ip } })).status).toBe(404);
    expect((await call(proxied.port, 'GET', `/v1/records/${HANDLE}`, { headers: { 'x-forwarded-for': '2001:db8:1:2::3' } })).status).toBe(429);
    expect((await call(proxied.port, 'GET', `/v1/records/${HANDLE}`, { headers: { 'x-forwarded-for': '2001:db8:1:3::1' } })).status).toBe(404);
  });

  it('answers a revoked grant\'s record as missing without reading its file', { timeout: 10000 }, async () => {
    const h = await harness();
    const g = h.grants.issue({ ttlSeconds: 3600 });
    expect((await call(h.port, 'PUT', `/v1/records/${HANDLE}`, { token: g.token, body: { ttlSeconds: 900, blob: blob(10) } })).status).toBe(201);
    h.grants.revoke(g.grant.id);
    const read = vi.spyOn(fs.promises, 'readFile');
    try {
      expect((await call(h.port, 'GET', `/v1/records/${HANDLE}`)).status).toBe(404);
      expect(read.mock.calls.filter(([f]) => String(f).includes(handleHash(HANDLE)))).toHaveLength(0);
    } finally { read.mockRestore(); }
  });

  it('TURN credentials from the default period last at most twenty minutes', { timeout: 10000 }, async () => {
    const h = await harness({ RELAY_TURN_SECRET: 'coturn-shared-secret', RELAY_TURN_URLS: 'turn:relay.example.org:3478' });
    expect(h.config.turnTtlSeconds).toBe(600);
    const r = await call(h.port, 'POST', '/v1/turn-credentials', { token: h.grants.issue({ ttlSeconds: 86400 }).token });
    expect(r.status).toBe(200);
    expect(r.json.ttlSeconds).toBeGreaterThan(600);
    expect(r.json.ttlSeconds).toBeLessThanOrEqual(1200);
  });
});

describe('third fix pass: a proxy the API cannot believe, or that cannot see clients (items 3 and 4)', () => {
  it('counts and logs once a forwarded address from an untrusted socket, and a private client named by the trusted proxy', { timeout: 10000 }, async () => {
    // trust on, Caddy listed at its fixed address, but the request arrives from loopback (an upgraded deployment whose
    // network was not recreated): the header is ignored, counted every time, logged once
    const stale = await harness({ RELAY_TRUST_PROXY: 'true', RELAY_TRUSTED_PROXIES: '172.30.77.10' });
    for (const ip of ['203.0.113.1', '203.0.113.2']) await call(stale.port, 'GET', `/v1/records/${HANDLE}`, { headers: { 'x-forwarded-for': ip } });
    expect(stale.metrics.value('relay_proxy_warnings_total', { event: 'untrusted', front: 'api' })).toBe(2);
    expect(stale.lines.filter((l) => l.includes('not in RELAY_TRUSTED_PROXIES'))).toHaveLength(1);
    await cleanup();
    // the trusted proxy names the Docker gateway as the client (IPv6 clients of 443 through the userland proxy): used
    // for the limits, as it is what the proxy said, and reported
    const gateway = await harness({ RELAY_TRUST_PROXY: 'true', RELAY_TRUSTED_PROXIES: '127.0.0.1' });
    await call(gateway.port, 'GET', `/v1/records/${HANDLE}`, { headers: { 'x-forwarded-for': '172.30.77.1' } });
    expect(gateway.metrics.value('relay_proxy_warnings_total', { event: 'private', front: 'api' })).toBe(1);
    expect(gateway.lines.filter((l) => l.includes('named a private address'))).toHaveLength(1);
  });
});
