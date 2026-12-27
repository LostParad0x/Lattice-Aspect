// Caps (test/helpers.ts): no libp2p node, no HTTP server, no socket: pure functions, timers and files in a temporary
// folder only, every test with its own time limit, everything removed in afterEach.
//
// Second fix pass (2026-11-22): the pieces under the fixes, each on its own: client keys and address blocks (items 1, 7
// and 9), the front's gate (item 1), the sliding and persisted budget book (item 4), the stop message parser that
// matches a relayed connection by both ends (item 5), and the configuration checks (items 7 and 8).
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { generateKeyPair } from '@libp2p/crypto/keys';
import { peerIdFromPrivateKey } from '@libp2p/peer-id';
import { BudgetBook } from '../src/budgets.js';
import { ConfigError, loadConfig, SETTINGS } from '../src/config.js';
import { FrontGate, type Ticket } from '../src/front-gate.js';
import { cidrRange, clientKey, inAny, isPrivateAddress, parseCidr } from '../src/net-addr.js';
import { stopMessageSource } from '../src/relay.js';
import { coturnConfig } from '../src/turn.js';
import { forwardedClient } from '../src/ws-front.js';
import { checkYamuxGuard, RELAY_YAMUX_MAX_WINDOW, relayYamux } from '../src/yamux-guard.js';
import { cleanup, sleep, tempDir } from './helpers.js';

afterEach(cleanup, 15000);

describe('client keys and address blocks', () => {
  it('keys IPv4 by address and IPv6 by its /64, mapped IPv4 as IPv4', { timeout: 5000 }, () => {
    expect(clientKey('203.0.113.7')).toBe('203.0.113.7');
    expect(clientKey('::ffff:203.0.113.7')).toBe('203.0.113.7');
    expect(clientKey('2001:db8:1:2::1')).toBe('2001:db8:1:2::/64');
    expect(clientKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd')).toBe('2001:db8:1:2::/64');
    expect(clientKey('2001:db8:1:3::1')).not.toBe(clientKey('2001:db8:1:2::1'));
    expect(clientKey(undefined)).toBe('unknown');
  });

  it('matches addresses against blocks and writes coturn ranges for IPv4 and IPv6 blocks (item 9)', { timeout: 5000 }, () => {
    const blocks = ['127.0.0.1', '::1', '172.30.77.0/24'].map((b) => parseCidr(b)!);
    expect(inAny(blocks, '127.0.0.1')).toBe(true);
    expect(inAny(blocks, '::ffff:127.0.0.1')).toBe(true);
    expect(inAny(blocks, '172.30.77.10')).toBe(true);
    expect(inAny(blocks, '172.30.78.10')).toBe(false);
    expect(inAny(blocks, '::2')).toBe(false);
    expect(parseCidr('2001:db8::/129')).toBeUndefined();
    expect(parseCidr('not-an-address')).toBeUndefined();
    expect(cidrRange('198.51.100.0/24')).toBe('198.51.100.0-198.51.100.255');
    expect(cidrRange('2001:db8:7::/48')).toBe('2001:db8:7::-2001:db8:7:ffff:ffff:ffff:ffff:ffff');
    expect(cidrRange('2001:db8::7')).toBe('2001:db8::7');
    const conf = coturnConfig({ secret: 'coturn-shared-secret', turnUrls: ['turn:relay.example.org:3478'], extraDenied: ['2001:db8:7::/48', '203.0.113.0/30'] }).split('\n');
    expect(conf).toContain('denied-peer-ip=64:ff9b:1::-64:ff9b:1:ffff:ffff:ffff:ffff:ffff');
    expect(conf).toContain('denied-peer-ip=2001:db8:7::-2001:db8:7:ffff:ffff:ffff:ffff:ffff');
    expect(conf).toContain('denied-peer-ip=203.0.113.0-203.0.113.3');
  });
});

describe('the fronts\' gate (item 1)', () => {
  const gate = (over: Partial<ConstructorParameters<typeof FrontGate>[0]> = {}) => new FrontGate({ perClient: 2, max: 6, reserved: 2, deadlineMs: 3000, ratePerSecond: 1000, recentMs: 60_000, recentMax: 3, ...over });

  it('limits sockets still in the handshake per client and in total, and keeps the reserved places for recent grant holders', { timeout: 5000 }, () => {
    const g = gate();
    const t = [g.admit('a', () => {}), g.admit('a', () => {})];
    expect(g.admit('a', () => {})).toBe('pending-client');
    t.push(g.admit('b', () => {}), g.admit('b', () => {}));
    // four of six taken; two are reserved: a stranger is refused, a client that recently presented a grant is not
    expect(g.admit('c', () => {})).toBe('pending-full');
    g.rememberGrant('member');
    const m1 = g.admit('member', () => {}), m2 = g.admit('member', () => {});
    expect(typeof m1).toBe('object');
    expect(typeof m2).toBe('object');
    expect(g.admit('member', () => {})).toBe('pending-client');
    g.rememberGrant('member2');
    expect(g.admit('member2', () => {})).toBe('pending-full');
    // every way a socket ends releases its place, once
    for (const x of [...t, m1, m2]) if (typeof x !== 'string') { x.gated(); x.end(); x.upgraded(); x.end(); }
    expect(g.sizes()).toMatchObject({ gatePendingClients: 0, gatePendingTotal: 0, gateGatedClients: 0, gateGatedTotal: 0 });
  });

  it('times a socket out at the deadline and remembers at most recentMax grant holders', { timeout: 5000 }, async () => {
    const g = gate({ deadlineMs: 200 });
    let timedOut = 0;
    g.admit('a', () => { timedOut++; });
    const upgraded = g.admit('a', () => { timedOut++; });
    if (typeof upgraded !== 'string') upgraded.upgraded();
    await sleep(350);
    expect(timedOut).toBe(1);
    expect(g.pendingTotal()).toBe(0);
    // accepted longer ago than the deadline: refused at once
    expect(g.admit('b', () => {}, Date.now() - 500)).toBe('handshake-timeout');
    for (const k of ['m1', 'm2', 'm3', 'm4']) g.rememberGrant(k);
    expect(g.isRecent('m1')).toBe(false);
    expect(g.isRecent('m4')).toBe(true);
    expect(g.sizes().gateRecentClients).toBe(3);
  });
});

describe('the budget book (item 4)', () => {
  const W = 3_600_000;

  it('gives nothing extra across a window boundary: a budget spent just before it is still spent just after', { timeout: 5000 }, () => {
    let t = 10 * W - 1000;
    const book = new BudgetBook({ file: path.join(tempDir(), 'budgets.json'), windowMs: W, now: () => t });
    book.add('g', 1000);
    t += 2000; // a fixed window would have reset here
    expect(book.used('g')).toBe(1000);
    t += W - 2000 - W / 20; // still inside one window of the charge (counting the oldest slot in full)
    expect(book.used('g')).toBe(1000);
    t += W / 10; // past a whole window and one slot: freed
    expect(book.used('g')).toBe(0);
    book.prune();
    expect(book.size).toBe(0);
  });

  it('survives a restart, rounding up in the service\'s favour, and keeps its size bounded', { timeout: 5000 }, () => {
    let t = 5 * W;
    const file = path.join(tempDir(), 'budgets.json');
    const a = new BudgetBook({ file, windowMs: W, now: () => t, maxEntries: 2 });
    a.add('g1', 100_000); a.add('g2', 5); a.add('g3', 7);
    expect(a.size).toBe(2);
    a.save();
    t += 1000;
    const b = new BudgetBook({ file, windowMs: W, now: () => t });
    expect(b.load()).toEqual({ loaded: 2 });
    expect(b.used('g1')).toBe(0);
    expect(b.used('g2')).toBe(1024 * 1024);
    expect(b.used('g3')).toBe(1024 * 1024);
    // the window changed between runs: all of it counts now
    const c = new BudgetBook({ file, windowMs: W / 2, now: () => t });
    expect(c.load()).toEqual({ loaded: 2 });
    expect(c.used('g2')).toBe(1024 * 1024);
    // no file yet: an empty book
    const d = new BudgetBook({ file: path.join(tempDir(), 'missing.json'), windowMs: W });
    expect(d.load()).toEqual({ loaded: 0 });
  });
});

describe('matching a relayed connection by both ends (item 5)', () => {
  it('reads the dialer out of the relay\'s StopMessage', { timeout: 5000 }, async () => {
    const id = peerIdFromPrivateKey(await generateKeyPair('Ed25519')).toMultihash().bytes;
    const peer = [0x0a, id.length, ...id];
    // StopMessage { type: CONNECT (0), peer: Peer { id }, limit: Limit { duration: 60 } }
    const body = [0x08, 0x00, 0x12, peer.length, ...peer, 0x1a, 0x02, 0x08, 0x3c];
    expect(stopMessageSource(Uint8Array.from([body.length, ...body]))).toEqual(id);
    expect(stopMessageSource(Uint8Array.from([body.length, ...body.slice(0, 4)]))).toBeUndefined();
    expect(stopMessageSource(Uint8Array.from([2, 0x08, 0x00]))).toBeUndefined();
  });
});

describe('configuration (items 7 and 8)', () => {
  const base = { RELAY_STATE_DIR: '', RELAY_GRANT_SECRET: 'a'.repeat(43) } as NodeJS.ProcessEnv;

  it('refuses to trust a forwarded address without a proxy list, and accepts addresses and blocks in it', { timeout: 5000 }, () => {
    const dir = tempDir();
    expect(() => loadConfig({ ...base, RELAY_STATE_DIR: dir, RELAY_TRUST_PROXY: 'true' })).toThrow(ConfigError);
    expect(() => loadConfig({ ...base, RELAY_STATE_DIR: dir, RELAY_TRUST_PROXY: 'true', RELAY_TRUSTED_PROXIES: 'caddy' })).toThrow(/RELAY_TRUSTED_PROXIES entries/);
    const c = loadConfig({ ...base, RELAY_STATE_DIR: dir, RELAY_TRUST_PROXY: 'true', RELAY_TRUSTED_PROXIES: '127.0.0.1,::1,172.30.77.0/24' });
    expect(c.trustedProxies).toHaveLength(3);
    expect(() => loadConfig({ ...base, RELAY_STATE_DIR: dir, RELAY_TURN_DENIED_PEERS: '2001:db8::/48,203.0.113.7' })).not.toThrow();
    expect(() => loadConfig({ ...base, RELAY_STATE_DIR: dir, RELAY_PENDING_MAX: '8', RELAY_PENDING_RESERVED: '8' })).toThrow(/RELAY_PENDING_RESERVED/);
  });

  it('has the second pass\'s defaults', { timeout: 5000 }, () => {
    const c = loadConfig({ ...base, RELAY_STATE_DIR: tempDir() });
    expect(c).toMatchObject({ pendingPerClient: 2, handshakeDeadlineMs: 3000, pendingMax: 48, pendingReserved: 16, recentGrantMinutes: 30, maxConnectionsPerPeer: 2, maxConnectionsPerGrant: undefined, grantSharePercent: 25, budgetSaveSeconds: 15, turnTtlSeconds: 600, trustProxy: false, trustedProxies: [] });
    expect(SETTINGS.RELAY_TURN_TTL_SECONDS.def).toBe('600');
  });
});

// Third fix pass (2026-11-22): the gate's byte allowance for strangers (item 2), the yamux frame guard (item 2), budgets
// across a clock step (item 7), trusted-proxy and numeric settings (item 5), and what the proxy watch reports (items 3
// and 4).
describe('third fix pass: bytes before a grant (item 2)', () => {
  const gate = () => new FrontGate({ perClient: 4, max: 8, reserved: 2, deadlineMs: 3000, ratePerSecond: 1000, recentMs: 60_000, recentMax: 3, unboundBytesPerSocket: 1000, unboundBytesTotal: 4000 });

  it('holds each socket to its allowance until it is bound, and refuses new sockets past the total, except recent grant holders', { timeout: 5000 }, () => {
    const g = gate();
    const t1 = g.admit('a', () => {}) as Ticket, t2 = g.admit('b', () => {}) as Ticket, t3 = g.admit('c', () => {}) as Ticket;
    expect(t1.meter(600)).toBe(true);
    expect(t1.meter(401)).toBe(false);
    expect(t1.meter(400)).toBe(true);
    expect(g.unboundBytes()).toBe(1000);
    // the open connection no longer counts as pending, but its bytes still count until it is bound
    t1.upgraded();
    expect(g.unboundBytes()).toBe(1000);
    t2.meter(1000); t3.meter(1000);
    // 3000 of 4000: past the general share (4000 × 6/8), a stranger is refused; a recent grant holder is not
    expect(g.admit('d', () => {})).toBe('unbound-bytes-full');
    g.rememberGrant('m');
    const m = g.admit('m', () => {}) as Ticket;
    expect(typeof m).toBe('object');
    m.meter(1000);
    expect(g.admit('m', () => {})).toBe('unbound-bytes-full');
    // bound: its bytes are released and it is never metered again; ended: the same
    t1.bound();
    expect(t1.meter(10_000)).toBe(true);
    t2.end(); t2.end();
    expect(g.unboundBytes()).toBe(2000);
    for (const t of [t1, t3, m]) t.end();
    expect(g.sizes()).toMatchObject({ gatePendingTotal: 0, gateUnboundBytes: 0 });
  });

  it('refuses a yamux data frame announced past the largest receive window as soon as its header is read', { timeout: 5000 }, () => {
    expect(() => checkYamuxGuard()).not.toThrow();
    expect(RELAY_YAMUX_MAX_WINDOW).toBe(1024 * 1024);
    // a muxer with the relay's settings on a stand-in connection: a frame of exactly the window waits for its bytes,
    // one byte more is refused at the header
    const noop = () => {};
    const log: (() => void) & { trace: () => void; error: () => void; enabled: boolean; newScope?: () => unknown } = Object.assign(() => {}, { trace: noop, error: noop, enabled: false });
    log.newScope = () => log;
    const make = () => {
      let aborted: Error | undefined;
      const conn = Object.assign(new EventTarget(), { log, direction: 'inbound', status: 'open', send: () => true, abort: (e: Error) => { aborted = e; }, close: async () => {} });
      const factory = (relayYamux({ maxInboundStreams: 20 }) as unknown as (c: unknown) => { createStreamMuxer(c: unknown): unknown })({});
      const muxer = factory.createStreamMuxer(conn) as { close(): Promise<void> };
      const feed = (len: number) => { const e = new Event('message') as Event & { data: unknown }; e.data = Uint8Array.from([0, 0, 0, 1, 0, 0, 0, 1, len >>> 24, (len >>> 16) & 255, (len >>> 8) & 255, len & 255]); conn.dispatchEvent(e); };
      return { feed, aborted: () => aborted, muxer };
    };
    const fits = make();
    fits.feed(RELAY_YAMUX_MAX_WINDOW);
    expect(fits.aborted()).toBeUndefined();
    const over = make();
    over.feed(RELAY_YAMUX_MAX_WINDOW + 1);
    expect(over.aborted()?.message).toMatch(/announced 1048577 bytes/);
    void fits.muxer.close().catch(() => {});
    void over.muxer.close().catch(() => {});
  });
});

describe('third fix pass: budgets across a clock step (item 7)', () => {
  const W = 3_600_000;

  it('clamps an entry dated after now to the current slot, so it ages out one window from now', { timeout: 5000 }, () => {
    let t = 10 * W;
    const book = new BudgetBook({ file: path.join(tempDir(), 'budgets.json'), windowMs: W, now: () => t });
    book.add('g', 5000);
    // the clock steps back two windows: what was spent still counts (never below the truth)...
    t -= 2 * W;
    expect(book.used('g')).toBe(5000);
    // ...and is gone one window and a slot later, not two windows later when real time catches up
    t += W + W / 10;
    expect(book.used('g')).toBe(0);
  });

  it('reads a saved entry dated in the future as now', { timeout: 5000 }, () => {
    let t = 10 * W;
    const file = path.join(tempDir(), 'budgets.json');
    const a = new BudgetBook({ file, windowMs: W, now: () => t });
    a.add('g', 5000);
    a.save();
    t -= 3 * W;
    const b = new BudgetBook({ file, windowMs: W, now: () => t });
    expect(b.load()).toEqual({ loaded: 1 });
    expect(b.used('g')).toBe(1024 * 1024);
    t += W + W / 10;
    expect(b.used('g')).toBe(0);
  });
});

describe('third fix pass: settings refused at start (item 5)', () => {
  const base = { RELAY_STATE_DIR: '', RELAY_GRANT_SECRET: 'a'.repeat(43) } as NodeJS.ProcessEnv;
  const load = (over: Record<string, string>) => loadConfig({ ...base, RELAY_STATE_DIR: tempDir(), ...over } as NodeJS.ProcessEnv);
  const problem = (over: Record<string, string>) => { try { load(over); return ''; } catch (e) { return (e as ConfigError).problems.join('\n'); } };

  it('refuses /0 and wide trusted-proxy blocks unless told, naming the setting', { timeout: 5000 }, () => {
    const trust = { RELAY_TRUST_PROXY: 'true' };
    expect(problem({ ...trust, RELAY_TRUSTED_PROXIES: '0.0.0.0/0' })).toMatch(/^RELAY_TRUSTED_PROXIES must not hold \/0/);
    expect(problem({ ...trust, RELAY_TRUSTED_PROXIES: '::/0' })).toMatch(/RELAY_TRUSTED_PROXIES must not hold \/0/);
    expect(problem({ ...trust, RELAY_TRUSTED_PROXIES: '0.0.0.0/0', RELAY_TRUSTED_PROXIES_ALLOW_WIDE: 'true' })).toMatch(/must not hold \/0/);
    expect(problem({ ...trust, RELAY_TRUSTED_PROXIES: '10.0.0.0/8' })).toMatch(/RELAY_TRUSTED_PROXIES block "10.0.0.0\/8" is wider than an IPv4 \/16/);
    expect(problem({ ...trust, RELAY_TRUSTED_PROXIES: '2001:db8::/32' })).toMatch(/wider than an IPv6 \/48/);
    expect(load({ ...trust, RELAY_TRUSTED_PROXIES: '10.0.0.0/8', RELAY_TRUSTED_PROXIES_ALLOW_WIDE: 'true' }).trustedProxies).toHaveLength(1);
    expect(load({ ...trust, RELAY_TRUSTED_PROXIES: '172.30.0.0/16,2001:db8:1::/48,127.0.0.1' }).trustedProxies).toHaveLength(3);
  });

  it('refuses zero, negative and absurd numbers, and port 0 on a public address, naming the setting', { timeout: 5000 }, () => {
    expect(problem({ RELAY_MAX_RELAYED_PER_PEER: '0' })).toMatch(/^RELAY_MAX_RELAYED_PER_PEER must be a whole number from 1/);
    expect(problem({ RELAY_MAX_CONNECTIONS: '-5' })).toMatch(/^RELAY_MAX_CONNECTIONS must be a whole number/);
    expect(problem({ RELAY_TURN_BPS_CAPACITY: '0' })).toMatch(/^RELAY_TURN_BPS_CAPACITY must be a whole number from 1000/);
    expect(problem({ RELAY_GRANT_BUDGET_BYTES: String(2 ** 50) })).toMatch(/^RELAY_GRANT_BUDGET_BYTES must be a whole number/);
    expect(problem({ RELAY_UNBOUND_MAX_BYTES: '100' })).toMatch(/^RELAY_UNBOUND_MAX_BYTES must be a whole number from 16384/);
    expect(problem({ RELAY_TCP_PORT: '0' })).toMatch(/^RELAY_TCP_PORT is 0 \(any free port\), which is only accepted with RELAY_LISTEN_HOST on loopback/);
    expect(problem({ RELAY_HTTP_PORT: '' })).toMatch(/RELAY_HTTP_PORT must be set/);
    expect(problem({ RELAY_TCP_PORT: '0', RELAY_LISTEN_HOST: '127.0.0.1' })).toBe('');
  });

  it('has the third pass\'s defaults', { timeout: 5000 }, () => {
    expect(load({})).toMatchObject({ unboundMaxBytes: 131072, unboundBytesTotal: 16 * 1024 * 1024, trustedProxiesAllowWide: false, turnBpsCapacity: 50_000_000 });
  });
});

describe('third fix pass: what the proxy watch reports (items 3 and 4)', () => {
  const req = (remoteAddress: string, xff?: string) => ({ socket: { remoteAddress }, headers: xff ? { 'x-forwarded-for': xff } : {} }) as unknown as Parameters<typeof forwardedClient>[0];
  const caddy = [parseCidr('172.30.77.10')!];

  it('reports a forwarded header from an untrusted address, and a private client named by the trusted proxy', { timeout: 5000 }, () => {
    const seen: string[] = [];
    const watch = (e: string) => { seen.push(e); };
    // trust on, the socket is the Compose gateway (Caddy not at its fixed address): ignored and reported
    expect(forwardedClient(req('172.30.77.1', '203.0.113.5'), true, caddy, watch)).toBe('172.30.77.1');
    // from Caddy, a public client: believed, nothing to report
    expect(forwardedClient(req('172.30.77.10', '203.0.113.5'), true, caddy, watch)).toBe('203.0.113.5');
    // from Caddy, the gateway as the client (Docker's userland proxy in front of Caddy, IPv6 on 443): used, and reported
    expect(forwardedClient(req('172.30.77.10', '172.30.77.1'), true, caddy, watch)).toBe('172.30.77.1');
    expect(forwardedClient(req('::ffff:172.30.77.10', 'fd00::1'), true, caddy, watch)).toBe('fd00::1');
    // trust off: the header is not looked at, nothing reported
    expect(forwardedClient(req('172.30.77.1', '203.0.113.5'), false, caddy, watch)).toBe('172.30.77.1');
    // no header from an untrusted address: nothing to report
    expect(forwardedClient(req('198.51.100.7'), true, caddy, watch)).toBe('198.51.100.7');
    expect(seen).toEqual(['untrusted', 'private', 'private']);
    expect(isPrivateAddress('203.0.113.5')).toBe(false);
    expect(isPrivateAddress('2001:db8::1')).toBe(false);
  });
});
