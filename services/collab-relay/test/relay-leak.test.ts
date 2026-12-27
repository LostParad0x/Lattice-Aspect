// Caps (test/helpers.ts): one libp2p node in this file (the relay), at most 2 HTTP servers at once (the WebSocket front;
// the TCP front is not HTTP), raw sockets at most 50 at once (2000 in total, in batches), all on 127.0.0.1, each one
// awaited until it closes or destroyed after 5 seconds, all destroyed in afterEach; the test has its own time limit.
//
// Second fix pass, item 3: an admitted socket whose upgrade fails used to leave its entry in the relay's client map for
// ever (it was removed only on `connection:close`, and a failed upgrade never opens), and to count against the
// grantless share for ten seconds. Thousands of failed upgrades, over TCP and over WebSockets from a thousand forwarded
// addresses, must leave every map the relay keeps empty again.
import type net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, rawSocket, rawSocketsOpen, startTestRelay, testConfig, until } from './helpers.js';

afterEach(cleanup, 15000);

const TOTAL = 2000, AT_ONCE = 50;
/** A length prefix far over multistream-select's limit: libp2p fails the upgrade on the first bytes. */
const BAD_MSS = Buffer.from([0xff, 0xff, 0xff, 0xff, 0x7f]);
/** An unmasked WebSocket frame from a client, which the WebSocket server must refuse: the upgrade fails at once. */
const BAD_FRAME = Buffer.from([0x82, 0x03, 0x01, 0x02, 0x03]);

function failOne(port: number, ws: boolean, client: string): Promise<void> {
  return new Promise((resolve) => {
    const s: net.Socket = rawSocket(port, () => {
      if (!ws) { s.write(BAD_MSS); return; }
      s.write(`GET / HTTP/1.1\r\nHost: relay.example.org\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nX-Forwarded-For: ${client}\r\n\r\n`);
      s.once('data', () => s.write(BAD_FRAME));
    });
    const timer = setTimeout(() => { s.destroy(); }, 5000);
    s.once('close', () => { clearTimeout(timer); resolve(); });
  });
}

describe('failed upgrades leave nothing behind', () => {
  it('2000 failed upgrades, then every map is empty', { timeout: 90000 }, async () => {
    const config = testConfig({
      RELAY_WS_PORT: '0', RELAY_TRUST_PROXY: 'true', RELAY_TRUSTED_PROXIES: '127.0.0.1',
      RELAY_CONNECTIONS_PER_SECOND_PER_HOST: '10000', RELAY_PENDING_PER_CLIENT: '100', RELAY_PENDING_MAX: '200', RELAY_PENDING_RESERVED: '0',
      RELAY_UNBOUND_PER_ADDRESS: '1000', RELAY_UNBOUND_SHARE_PERCENT: '100', RELAY_MAX_CONNECTIONS: '1000',
    });
    const { relay, metrics } = await startTestRelay(config);
    for (let i = 0; i < TOTAL; i += AT_ONCE) {
      const batch: Promise<void>[] = [];
      for (let j = i; j < i + AT_ONCE; j++) {
        const ws = j % 2 === 1;
        batch.push(failOne(ws ? relay.wsPort()! : relay.tcpPort()!, ws, j % 4 === 1 ? `2001:db8:${(j % 4000).toString(16)}::1` : `203.0.${Math.floor(j / 250)}.${j % 250}`));
      }
      await Promise.all(batch);
    }
    expect(rawSocketsOpen()).toBe(0);
    // the unmasked frames were WebSocket protocol errors; before this pass each one was an uncaught exception that ended
    // the process (vitest reported a thousand of them), now each is counted and its socket closed
    expect(metrics.value('relay_websocket_errors_total')).toBeGreaterThanOrEqual(TOTAL / 2 * 0.95);
    // nearly every one reached libp2p and was admitted by its gater before the upgrade failed
    expect(metrics.value('relay_inbound_admitted_total')).toBeGreaterThanOrEqual(TOTAL * 0.95);
    await until(() => {
      const s = relay.sizes();
      return s.gatePendingTotal === 0 && s.gatePendingClients === 0 && s.gateGatedTotal === 0 && s.gateGatedClients === 0 && s.wsClients === 0 && s.wsLive === 0 && s.tcpClients === 0 && s.tcpLive === 0 && s.connections === 0;
    }, 10000, 'the per-socket maps to empty');
    // the rate buckets refill within a second at this rate and the housekeeping sweep (every 5 s) drops full ones
    await until(() => relay.sizes().gateRateBuckets === 0, 12000, 'the rate buckets to be dropped');
    const s = relay.sizes();
    for (const k of ['gateRecentClients', 'bindings', 'waiters', 'pendingPairs', 'liveFrom', 'liveTo', 'exchanged', 'budgets']) expect(s[k], k).toBe(0);
  });
});
