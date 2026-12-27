// Caps (test/helpers.ts): at most 5 libp2p nodes in this file (it starts 4: a relay, a destination that pushes bytes, a
// dialer and a second destination), no HTTP server, no raw socket, everything on 127.0.0.1, the test with its own time
// limit, everything stopped in afterEach.
//
// Third fix pass, item 1: the destination could spend the dialer's budget. Every byte on the stop stream was charged to
// the dialer's grant, the destination's included: a destination that pushed 90 112 bytes nobody asked for had the
// dialer charged 101 545, its budget spent and its relayed connection reset, while the destination was charged 0. Now
// each direction is charged to the grant of the end that sent it, and both ends are told when a budget runs out.
import { afterEach, describe, expect, it } from 'vitest';
import { GRANT_PROTOCOL, NOTICE_PROTOCOL, presentGrant, readFrame, type RelayNotice } from '../src/wire.js';
import { cleanup, sleep, startPeer, startTestRelay, testConfig, until } from './helpers.js';

afterEach(cleanup, 15000);

const PUSH = '/lattice-test/push/1';
const SINK = '/lattice-test/sink/1';
const BUDGET = 100000;

describe('who pays for relayed bytes', () => {
  it('a destination pushing bytes at a dialer pays for them itself, and spending its own budget leaves the dialer\'s untouched', { timeout: 50000 }, async () => {
    const config = testConfig({ RELAY_GRANT_BUDGET_BYTES: String(BUDGET), RELAY_GRANT_WAIT_MS: '8000' });
    const { relay, grants, metrics, tcpAddr } = await startTestRelay(config);

    // the destination: on every push stream it sends 11 × 8 KiB (90 112 bytes) unasked, then 16 × 8 KiB more for every
    // chunk the dialer sends, which takes it past its own budget
    const a = await startPeer({ listenVia: tcpAddr });
    await a.handle(PUSH, async (stream) => {
      try {
        for (let i = 0; i < 11; i++) { stream.send(new Uint8Array(8192)); await sleep(5); }
        for await (const _ of stream) for (let i = 0; i < 16; i++) { stream.send(new Uint8Array(8192)); await sleep(5); }
      } catch { /* reset by the relay */ }
    }, { runOnLimitedConnection: true });
    const startingA = a.start();
    await sleep(50);
    const ga = grants.issue({ ttlSeconds: 600 }), gb = grants.issue({ ttlSeconds: 600 }), gc = grants.issue({ ttlSeconds: 600 });
    expect(await presentGrant(() => a.dialProtocol(tcpAddr, GRANT_PROTOCOL), ga.token)).toMatchObject({ ok: true });
    await startingA;
    await until(() => a.getMultiaddrs().some((m) => m.toString().includes('/p2p-circuit')), 10000, 'the destination\'s relayed address');
    const circuitA = a.getMultiaddrs().find((m) => m.toString().includes('/p2p-circuit'))!;

    // the dialer listens for the relay's notices
    const b = await startPeer();
    const notices: RelayNotice[] = [];
    await b.handle(NOTICE_PROTOCOL, async (stream) => { try { notices.push((await readFrame(stream, 3000)) as RelayNotice); } catch { /* not a whole frame */ } }, { runOnLimitedConnection: true });
    await b.start();
    expect(await presentGrant(() => b.dialProtocol(tcpAddr, GRANT_PROTOCOL), gb.token)).toMatchObject({ ok: true });

    // the reviewer's sequence: the dialer opens the push stream and only reads
    const stream = await b.dialProtocol(circuitA, PUSH, { runOnLimitedConnection: true, signal: AbortSignal.timeout(8000) });
    let got = 0;
    void (async () => { try { for await (const c of stream) got += c.byteLength; } catch { /* reset */ } })();
    await until(() => got === 90112, 8000, 'the pushed bytes');
    const bAfterPush = await presentGrant(() => b.dialProtocol(tcpAddr, GRANT_PROTOCOL), gb.token);
    const aAfterPush = await presentGrant(() => a.dialProtocol(tcpAddr, GRANT_PROTOCOL), ga.token);
    const used = (r: Awaited<ReturnType<typeof presentGrant>>) => (r.ok ? r.budgetUsed : -1);
    console.log(`after the destination pushed 90112 bytes: dialer charged ${used(bAfterPush)}, destination charged ${used(aAfterPush)} (budget ${BUDGET})`);
    // the dialer pays only for its own half of the relayed connection's handshake and identify
    expect(used(bAfterPush)).toBeGreaterThan(0);
    expect(used(bAfterPush)).toBeLessThan(16384);
    expect(used(aAfterPush)).toBeGreaterThanOrEqual(90112);
    expect(b.getConnections(a.peerId)).toHaveLength(1);

    // one byte from the dialer makes the destination push past its own budget: the relayed connection is reset
    stream.send(Uint8Array.of(1));
    await until(() => b.getConnections(a.peerId).length === 0, 8000, 'the destination\'s spent budget to reset the relayed connection');
    expect(metrics.value('relay_budget_resets_total', { side: 'destination' })).toBe(1);
    expect(metrics.value('relay_budget_resets_total', { side: 'dialer' })).toBe(0);
    expect(got).toBeLessThan(BUDGET);
    // the dialer is told whose budget ran out (the destination does not speak the notice protocol: its notice fails)
    await until(() => notices.length >= 1, 5000, 'the notice to the dialer');
    expect(notices[0]).toEqual({ v: 1, event: 'relayed-connection-reset', reason: 'peer-budget-spent', peer: a.peerId.toString() });
    await until(() => metrics.value('relay_notices_total', { reason: 'budget-spent', result: 'failed' }) === 1, 5000, 'the notice to the destination to fail');

    // the dialer's budget is untouched by all of it
    const bAfterReset = await presentGrant(() => b.dialProtocol(tcpAddr, GRANT_PROTOCOL), gb.token);
    console.log(`after the reset: dialer charged ${used(bAfterReset)}, bytes the dialer received ${got}`);
    expect(used(bAfterReset)).toBeLessThan(16384);

    // dialing the spent destination again is refused, and the dialer is told why
    await expect(b.dialProtocol(circuitA, PUSH, { runOnLimitedConnection: true, signal: AbortSignal.timeout(8000) })).rejects.toThrow();
    expect(metrics.value('relay_connections_refused_total', { reason: 'destination-budget-spent' })).toBe(1);
    await until(() => notices.length >= 2, 5000, 'the notice about the refusal');
    expect(notices[1]).toEqual({ v: 1, event: 'relayed-connection-refused', reason: 'peer-budget-spent', peer: a.peerId.toString() });

    // and the dialer still relays to anyone else
    const c = await startPeer({ listenVia: tcpAddr });
    let sunk = 0;
    await c.handle(SINK, async (s) => { try { for await (const x of s) sunk += x.byteLength; } catch { /* reset */ } }, { runOnLimitedConnection: true });
    const startingC = c.start();
    await sleep(50);
    expect(await presentGrant(() => c.dialProtocol(tcpAddr, GRANT_PROTOCOL), gc.token)).toMatchObject({ ok: true });
    await startingC;
    await until(() => c.getMultiaddrs().some((m) => m.toString().includes('/p2p-circuit')), 10000, 'the second destination\'s relayed address');
    const toC = await b.dialProtocol(c.getMultiaddrs().find((m) => m.toString().includes('/p2p-circuit'))!, SINK, { runOnLimitedConnection: true, signal: AbortSignal.timeout(8000) });
    toC.send(new Uint8Array(8192));
    await until(() => sunk === 8192, 5000, 'the bytes to the second destination');
    expect(relay.sizes().liveFrom).toBeGreaterThanOrEqual(1);
  });
});
