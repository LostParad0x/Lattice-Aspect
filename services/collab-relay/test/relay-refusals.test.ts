// Caps (test/helpers.ts): at most 5 libp2p nodes in this file (it starts 5: a relay and one peer, then a relay and two
// peers), no HTTP server, everything on 127.0.0.1, every test with its own time limit, everything stopped in afterEach.
import { afterEach, describe, expect, it } from 'vitest';
import { generateKeyPair } from '@libp2p/crypto/keys';
import { peerIdFromPrivateKey } from '@libp2p/peer-id';
import { GrantStore, newSecret } from '../src/grants.js';
import { GRANT_PROTOCOL, presentGrant } from '../src/wire.js';
import { cleanup, rawReserve, startPeer, startTestRelay, testConfig, until } from './helpers.js';

afterEach(cleanup, 15000);

const OK = 100, REFUSED = 200, DENIED = 202;

describe('relay refuses peers without a valid grant', () => {
  it('no grant, expired, revoked, foreign, bound to another peer, malformed: refused; a valid one reserves; revoking it hangs up', { timeout: 30000 }, async () => {
    const config = testConfig({ RELAY_GRANT_PRESENT_TIMEOUT_MS: '500' });
    const { relay, grants, metrics, tcpAddr } = await startTestRelay(config);
    const x = await startPeer();
    await x.start();
    const present = (token: string) => presentGrant(() => x.dialProtocol(tcpAddr, GRANT_PROTOCOL), token);

    // fix pass, item 1: a presentation that never arrives is reset at the deadline, not held open
    const stalled = await x.dialProtocol(tcpAddr, GRANT_PROTOCOL);
    await until(() => stalled.status !== 'open', 3000, 'the stalled presentation to be reset');
    await until(() => metrics.value('relay_grant_presentations_total', { result: 'timeout' }) === 1, 2000, 'the timeout to be counted');

    expect(await rawReserve(x, tcpAddr)).toBe(DENIED);

    const past = new GrantStore({ stateDir: config.stateDir, secret: config.grantSecret, now: () => Date.now() - 3_600_000 });
    expect(await present(past.issue({ ttlSeconds: 120 }).token)).toEqual({ v: 1, ok: false, error: 'expired' });
    expect(await rawReserve(x, tcpAddr)).toBe(DENIED);

    const revoked = grants.issue({ ttlSeconds: 600 });
    grants.revoke(revoked.grant.id);
    expect(await present(revoked.token)).toEqual({ v: 1, ok: false, error: 'revoked' });

    const foreign = new GrantStore({ stateDir: config.stateDir, secret: newSecret() });
    expect(await present(foreign.issue({ ttlSeconds: 600 }).token)).toEqual({ v: 1, ok: false, error: 'invalid' });

    const someoneElse = peerIdFromPrivateKey(await generateKeyPair('Ed25519')).toString();
    expect(await present(grants.issue({ ttlSeconds: 600, peers: [someoneElse] }).token)).toEqual({ v: 1, ok: false, error: 'peer-not-bound' });
    expect(await present('lsg1.not.atoken')).toEqual({ v: 1, ok: false, error: 'malformed' });
    expect(await rawReserve(x, tcpAddr)).toBe(DENIED);

    // a reservation that arrives first waits for the grant that follows it
    const good = grants.issue({ ttlSeconds: 600, peers: [x.peerId.toString()] });
    const reserving = rawReserve(x, tcpAddr);
    const reply = await present(good.token);
    expect(reply).toMatchObject({ v: 1, ok: true, grantId: good.grant.id, limits: { reservations: config.maxReservationsPerGrant } });
    expect(await reserving).toBe(OK);
    expect(relay.node.services.relay.reservations.has(x.peerId)).toBe(true);

    grants.revoke(good.grant.id);
    expect(await relay.sweepGrants()).toBe(1);
    await until(() => x.getConnections(relay.peerId).length === 0, 5000, 'the relay to hang up on a revoked grant');
    expect(relay.node.services.relay.reservations.has(x.peerId)).toBe(false);
    expect(await present(good.token)).toEqual({ v: 1, ok: false, error: 'revoked' });
    expect(await rawReserve(x, tcpAddr)).toBe(DENIED);

    // second fix pass, item 6: hop streams from a peer without a grant are refused before the relay server reads them
    expect(metrics.value('relay_hop_refused_total', { reason: 'no-grant' }) + metrics.value('relay_hop_refused_total', { reason: 'grant-ended' })).toBe(4);
    expect(metrics.value('relay_grant_presentations_total', { result: 'accepted' })).toBe(1);
  });

  it('enforces reservations per grant and in total', { timeout: 30000 }, async () => {
    const config = testConfig({ RELAY_MAX_RESERVATIONS: '1' });
    const { grants, metrics, tcpAddr } = await startTestRelay(config);
    const [a, b] = [await startPeer(), await startPeer()];
    await a.start(); await b.start();
    const g1 = grants.issue({ ttlSeconds: 600, limits: { reservations: 1 } });
    const g2 = grants.issue({ ttlSeconds: 600 });

    expect(await presentGrant(() => a.dialProtocol(tcpAddr, GRANT_PROTOCOL), g1.token)).toMatchObject({ ok: true, limits: { reservations: 1 } });
    expect(await rawReserve(a, tcpAddr)).toBe(OK);
    // renewing the reservation one already holds is allowed
    expect(await rawReserve(a, tcpAddr)).toBe(OK);

    expect(await presentGrant(() => b.dialProtocol(tcpAddr, GRANT_PROTOCOL), g1.token)).toMatchObject({ ok: true });
    expect(await rawReserve(b, tcpAddr)).toBe(DENIED);
    expect(metrics.value('relay_reservations_refused_total', { reason: 'grant-full' })).toBe(1);

    expect(await presentGrant(() => b.dialProtocol(tcpAddr, GRANT_PROTOCOL), g2.token)).toMatchObject({ ok: true });
    expect(await rawReserve(b, tcpAddr)).toBe(REFUSED);

    // fix pass, item 1: a grant binds at most its number of peer ids at once
    const g3 = grants.issue({ ttlSeconds: 600, limits: { devices: 1 } });
    expect(await presentGrant(() => a.dialProtocol(tcpAddr, GRANT_PROTOCOL), g3.token)).toMatchObject({ ok: true, limits: { devices: 1 } });
    expect(await presentGrant(() => b.dialProtocol(tcpAddr, GRANT_PROTOCOL), g3.token)).toEqual({ v: 1, ok: false, error: 'grant-peers-full' });
    expect(await presentGrant(() => a.dialProtocol(tcpAddr, GRANT_PROTOCOL), g1.token)).toMatchObject({ ok: true });

    // when a peer leaves, its binding and reservation go with it and free the slot
    await a.hangUp(tcpAddr);
    await until(async () => (await rawReserve(b, tcpAddr)) === OK, 5000, 'the freed slot');
  });
});
