// Caps (test/helpers.ts): at most 5 libp2p nodes in this file (it starts 4 relays, one per test, each stopped in
// afterEach before the next starts), at most 2 HTTP servers at once (one relay's WebSocket front), at most 2 raw sockets
// at once, all on 127.0.0.1, each test sends at most 48 MiB and stops after 4 seconds of sending whatever happens,
// every test with its own time limit, everything stopped in afterEach.
//
// Third fix pass, item 2: one socket could make the relay hold about 100 MiB before Noise. libp2p's WebSocket server used
// the `ws` default maxPayload of 100 MiB, and `ws` keeps a frame's bytes until the whole frame has arrived: one upgraded
// socket sent a 60 MB frame header and then 48 MB, and the process's external memory went from 6 MB to 146 MB. Now the
// fronts count every byte a socket sends before it has a grant (closing it at RELAY_UNBOUND_MAX_BYTES) and the `ws`
// server keeps at most WS_MAX_PAYLOAD of a frame. Each layer is tested alone: the first test with the defaults, the second
// with the fronts' allowance opened wide, so only maxPayload stands between the frame and the memory.
import type net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, rawSocket, rawSocketsOpen, startTestRelay, testConfig, until, upgradeFrom } from './helpers.js';

afterEach(cleanup, 15000);

const MiB = 1024 * 1024;
const held = () => { const m = process.memoryUsage(); return m.external + m.arrayBuffers; };

/** A masked binary WebSocket frame header announcing `length` bytes, as a client must send it. */
function frameHeader(length: number): Buffer {
  const h = Buffer.alloc(14);
  h[0] = 0x82;
  h[1] = 0x80 | 127;
  h.writeBigUInt64BE(BigInt(length), 2);
  h.writeUInt32BE(0x01020304, 10);
  return h;
}

/**
 * Writes up to `total` bytes on a socket, with backpressure, for at most `ms`, while sampling the process's external
 * memory every 20 ms. Returns what was written, the peak rise in memory, and whether the relay closed the socket.
 */
async function pushAndMeasure(s: net.Socket, total: number, ms: number) {
  const base = held();
  let peak = 0, written = 0, closed = false;
  s.once('close', () => { closed = true; });
  const sampler = setInterval(() => { peak = Math.max(peak, held() - base); }, 20);
  const chunk = Buffer.alloc(64 * 1024, 0x5a);
  const end = Date.now() + ms;
  try {
    while (written < total && !closed && Date.now() < end) {
      const ok = s.write(chunk);
      written += chunk.length;
      // wait for the socket to drain, at most 200 ms (a closed socket never drains; the loop then sees `closed`)
      if (!ok) await new Promise<void>((resolve) => { const done = () => { clearTimeout(t); s.off('drain', done); resolve(); }; const t = setTimeout(done, 200); s.once('drain', done); });
    }
    // let the relay take what is in flight
    await new Promise((r) => setTimeout(r, 300));
    peak = Math.max(peak, held() - base);
  } finally {
    clearInterval(sampler);
  }
  return { written, peak, closed };
}

/** Upgrades a raw socket through the WebSocket front and waits for the 101 answer. */
async function upgraded(port: number, client: string): Promise<net.Socket> {
  const s = upgradeFrom(port, client);
  s.pause();
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('no 101 answer')), 5000);
    s.once('data', (d: Buffer) => { clearTimeout(t); s.resume(); if (d.toString().startsWith('HTTP/1.1 101')) resolve(); else reject(new Error(`unexpected answer ${d.toString().slice(0, 40)}`)); });
    s.resume();
  });
  return s;
}

describe('memory one stranger can make the relay hold', () => {
  it('the reviewer\'s sequence: a 60 MB frame header and 48 MB of payload are cut off at the socket\'s allowance', { timeout: 30000 }, async () => {
    const config = testConfig({ RELAY_TCP_PORT: '', RELAY_WS_PORT: '0', RELAY_TRUST_PROXY: 'true', RELAY_TRUSTED_PROXIES: '127.0.0.1' });
    const { relay, metrics } = await startTestRelay(config);
    const s = await upgraded(relay.wsPort()!, '203.0.113.9');
    s.write(frameHeader(60_000_000));
    const r = await pushAndMeasure(s, 48 * MiB, 4000);
    console.log(`defaults: wrote ${(r.written / MiB).toFixed(1)} MiB before the relay closed the socket; peak rise in external memory ${(r.peak / MiB).toFixed(1)} MiB`);
    expect(r.closed).toBe(true);
    expect(r.peak).toBeLessThan(16 * MiB);
    expect(metrics.value('relay_inbound_refused_total', { reason: 'unbound-bytes' })).toBe(1);
    await until(() => relay.sizes().gateUnboundBytes === 0 && relay.sizes().wsLive === 0, 3000, 'the socket\'s bytes to be released');
  });

  it('with the fronts\' allowance opened wide, the WebSocket server refuses the 60 MB frame at its header', { timeout: 30000 }, async () => {
    const config = testConfig({
      RELAY_TCP_PORT: '', RELAY_WS_PORT: '0', RELAY_TRUST_PROXY: 'true', RELAY_TRUSTED_PROXIES: '127.0.0.1',
      RELAY_UNBOUND_MAX_BYTES: String(16 * MiB), RELAY_UNBOUND_BYTES_TOTAL: String(64 * MiB), RELAY_HANDSHAKE_DEADLINE_MS: '10000',
    });
    const { relay, metrics } = await startTestRelay(config);
    const s = await upgraded(relay.wsPort()!, '203.0.113.10');
    s.write(frameHeader(60_000_000));
    const r = await pushAndMeasure(s, 48 * MiB, 4000);
    console.log(`maxPayload alone: wrote ${(r.written / MiB).toFixed(1)} MiB before the socket closed; peak rise in external memory ${(r.peak / MiB).toFixed(1)} MiB`);
    expect(r.closed).toBe(true);
    expect(r.peak).toBeLessThan(16 * MiB);
    // ws answers an over-long frame with close code 1009 and an error, which the relay counts and survives
    expect(metrics.value('relay_websocket_errors_total')).toBe(1);
    expect(metrics.value('relay_inbound_refused_total', { reason: 'unbound-bytes' })).toBe(0);
  });

  it('the TCP front before Noise: a stalled maximum-size Noise message and what follows it are cut off at the allowance', { timeout: 30000 }, async () => {
    const config = testConfig({ RELAY_HANDSHAKE_DEADLINE_MS: '10000' });
    const { relay, metrics } = await startTestRelay(config);
    const s = rawSocket(relay.tcpPort()!);
    await new Promise<void>((resolve) => s.once('connect', () => resolve()));
    // multistream-select's header and a proposal for Noise, then a Noise message announcing its largest length (65 535)
    const mss = (text: string) => { const b = Buffer.from(`${text}\n`); return Buffer.concat([Buffer.from([b.length]), b]); };
    s.write(Buffer.concat([mss('/multistream/1.0.0'), mss('/noise'), Buffer.from([0xff, 0xff])]));
    const r = await pushAndMeasure(s, 8 * MiB, 4000);
    console.log(`TCP before Noise: wrote ${(r.written / MiB).toFixed(1)} MiB before the socket closed; peak rise in external memory ${(r.peak / MiB).toFixed(1)} MiB`);
    expect(r.closed).toBe(true);
    expect(r.peak).toBeLessThan(16 * MiB);
    // libp2p may refuse the bytes itself (they are not a Noise message) before the allowance is reached; either way the
    // relay held no more than the allowance for it
    expect(metrics.value('relay_inbound_refused_total', { reason: 'unbound-bytes' }) + metrics.value('relay_inbound_admitted_total')).toBeGreaterThanOrEqual(1);
    await until(() => relay.sizes().gateUnboundBytes === 0 && relay.sizes().tcpLive === 0, 3000, 'the socket\'s bytes to be released');
    expect(rawSocketsOpen()).toBe(0);
  });

  it('a forwarded address from a proxy that is not trusted is ignored, counted and logged once', { timeout: 20000 }, async () => {
    const lines: string[] = [];
    const config = testConfig({ RELAY_TCP_PORT: '', RELAY_WS_PORT: '0', RELAY_TRUST_PROXY: 'true', RELAY_TRUSTED_PROXIES: '172.30.77.10' });
    const { relay, metrics } = await startTestRelay(config, { lines });
    upgradeFrom(relay.wsPort()!, '203.0.113.11');
    upgradeFrom(relay.wsPort()!, '203.0.113.12');
    await until(() => metrics.value('relay_proxy_warnings_total', { event: 'untrusted', front: 'websocket' }) === 2, 3000, 'two untrusted forwarded addresses');
    expect(lines.filter((l) => l.includes('not in RELAY_TRUSTED_PROXIES'))).toHaveLength(1);
  });
});
