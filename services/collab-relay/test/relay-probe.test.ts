// Caps (test/helpers.ts): at most 5 libp2p nodes in this file (it starts 3: a relay, a reserved grant holder and a
// prober without a grant), no HTTP server, no raw socket, everything on 127.0.0.1, every test with its own time limit,
// everything stopped in afterEach.
//
// Second fix pass, item 6: the relay server looks a destination's reservation up before it asks the gater, so a dialer
// without a grant was told NO_RESERVATION (204) for a peer id with no reservation and PERMISSION_DENIED (202) for one
// with a reservation: a probe for who uses the relay. Now a grantless hop stream is refused before the server reads it.
import { afterEach, describe, expect, it } from 'vitest';
import { generateKeyPair } from '@libp2p/crypto/keys';
import { peerIdFromPrivateKey } from '@libp2p/peer-id';
import { GRANT_PROTOCOL, presentGrant } from '../src/wire.js';
import { cleanup, rawConnect, rawReserve, startPeer, startTestRelay, testConfig, until } from './helpers.js';

afterEach(cleanup, 15000);

const DENIED = 202;

describe('a grantless dialer cannot tell reserved peers from others', () => {
  it('reserved and unreserved peer ids get the same answer in the same time', { timeout: 30000 }, async () => {
    const config = testConfig({ RELAY_GRANT_WAIT_MS: '400', RELAY_UNBOUND_IDLE_SECONDS: '30', RELAY_UNBOUND_MAX_AGE_SECONDS: '60' });
    const { relay, grants, metrics, tcpAddr } = await startTestRelay(config);
    const member = await startPeer();
    await member.start();
    expect(await presentGrant(() => member.dialProtocol(tcpAddr, GRANT_PROTOCOL), grants.issue({ ttlSeconds: 600 }).token)).toMatchObject({ ok: true });
    expect(await rawReserve(member, tcpAddr)).toBe(100);
    await until(() => relay.node.services.relay.reservations.has(member.peerId), 3000, 'the reservation');

    const prober = await startPeer();
    await prober.start();
    const nobody = peerIdFromPrivateKey(await generateKeyPair('Ed25519'));
    const answers: { reserved: boolean; status: number; ms: number }[] = [];
    for (let i = 0; i < 3; i++) {
      answers.push({ reserved: true, ...(await rawConnect(prober, tcpAddr, member.peerId)) });
      answers.push({ reserved: false, ...(await rawConnect(prober, tcpAddr, nobody)) });
    }
    console.log('grantless probe answers', JSON.stringify(answers.map((a) => ({ reserved: a.reserved, status: a.status, ms: Math.round(a.ms) }))));
    expect(answers.every((a) => a.status === DENIED)).toBe(true);
    // the same wait for a late grant either way; no lookup decides the time
    const mean = (r: boolean) => answers.filter((a) => a.reserved === r).reduce((n, a) => n + a.ms, 0) / 3;
    expect(Math.abs(mean(true) - mean(false))).toBeLessThan(100);
    expect(Math.min(...answers.map((a) => a.ms))).toBeGreaterThanOrEqual(config.grantWaitMs - 50);
    expect(metrics.value('relay_hop_refused_total', { reason: 'no-grant' })).toBe(6);
    expect(metrics.value('relay_connections_refused_total', { reason: 'dialer-grant' })).toBe(0);
  });
});
