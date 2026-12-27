import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateKeyPair } from '@libp2p/crypto/keys';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../../../../services/collab-relay/src/config.js';
import { GrantStore, newSecret } from '../../../../services/collab-relay/src/grants.js';
import { createLogger } from '../../../../services/collab-relay/src/log.js';
import { Metrics } from '../../../../services/collab-relay/src/metrics.js';
import { startRelay } from '../../../../services/collab-relay/src/relay.js';
import { ensureStateDir, loadOrCreateIdentity } from '../../../../services/collab-relay/src/state.js';
import type { SharedProjectId } from '../../../../shared/collab/ids.js';
import { cryptoRandom } from '../../core/identity.js';
import { circuitAddress, createPeerNode, type GateContext, type PeerNode } from '../../net/index.js';
import { draftInvitation } from '../../session/index.js';
import { presentGrant } from '../relay-grant.js';
import { Caps, TestEngine, makeDevice, makePerson, quietNearby, stopAll, testRoot, waitFor } from './harness.js';

/**
 * The engine binding's third fix pass (package 2D), item 3: what is true today of a replica with relay-only settings. 2A
 * has no way yet to dial through a relay without reserving on it, so a replica that is still trying holds a reservation
 * and a circuit address at the relay: it can be reached there. This test pins exactly that, and that such a connection
 * from a stranger is refused at the gate (the binding's `allow` answers false for an inbound connection while no host is
 * open) and reaches no session. When 2A offers the option, binding/relay-dial.ts drops the reservation and this test's
 * first half changes with it.
 *
 * Caps: at most 6 libp2p nodes in this file (Caps; it makes 3: the relay, one engine, the stranger), no engine process,
 * no HTTP server, everything stopped in afterEach even on failure, the test limited by its timeout, only 127.0.0.1
 * listened on, no multicast.
 */

const caps = new Caps(6);
const stops: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  await stopAll();
  for (const stop of stops.splice(0).reverse()) await Promise.race([stop().catch(() => undefined), new Promise((r) => setTimeout(r, 5_000))]);
}, 40_000);

describe('a relay-only replica that is still trying (item 3)', () => {
  it('holds a reservation today, and a stranger reaching it through the relay is refused at the gate and reaches no session', { timeout: 90_000 }, async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-2d-fix3-relay-'));
    ensureStateDir(stateDir);
    const config = loadConfig({
      RELAY_STATE_DIR: stateDir, RELAY_GRANT_SECRET: newSecret(), RELAY_LISTEN_HOST: '127.0.0.1', RELAY_TCP_PORT: '0', RELAY_WS_PORT: '',
      RELAY_HTTP_HOST: '127.0.0.1', RELAY_HTTP_PORT: '0', RELAY_METRICS_PORT: '', RELAY_GRANT_WAIT_MS: '3000', RELAY_CONNECTIONS_PER_SECOND_PER_HOST: '100',
    } as NodeJS.ProcessEnv);
    const grants = new GrantStore({ stateDir, secret: config.grantSecret });
    caps.node('the relay');
    const relay = await startRelay({ config, grants, privateKey: (await loadOrCreateIdentity(config.stateDir)).key, log: createLogger({ level: 'error', write: () => {} }), metrics: new Metrics() });
    stops.push(() => relay.stop());
    const listened = relay.node.getMultiaddrs().map(String).find((a) => a.startsWith('/ip4/127.0.0.1/tcp/'))!;
    const relayAddr = listened.includes('/p2p/') ? listened : `${listened}/p2p/${relay.peerId.toString()}`;

    // the replica: relay-only with its grant, joining a project whose host is nowhere, so it keeps trying
    const b = await TestEngine.start('replica', testRoot('fix3-relay'), caps);
    await b.ok('net.configure', { lan: null, relays: [relayAddr], relayOnly: true, rendezvous: null, grant: grants.issue({ label: 'replica', ttlSeconds: 3600 }).token });
    const guestDev = await makeDevice(makePerson('Guest'));
    await b.provide(guestDev);
    // the gate's answers, as the node asks them (the binding's own `gate`, wrapped where the node's `allow` calls it)
    const engine = b.internals as unknown as { gate(peer: string, context: GateContext): boolean };
    const gate = engine.gate.bind(engine);
    const asked: Array<{ peer: string; direction: string; allowed: boolean }> = [];
    engine.gate = (peer, context) => { const allowed = gate(peer, context); asked.push({ peer, direction: context.direction, allowed }); return allowed; };

    const nowhere = await makeDevice(makePerson('Absent host'));
    const projectId = `sp_${Buffer.from(cryptoRandom(16)).toString('hex')}` as SharedProjectId;
    const inv = draftInvitation({
      random: cryptoRandom, projectId, inviter: { personId: nowhere.provide.personId, deviceId: nowhere.device.deviceId },
      host: { peerId: nowhere.device.deviceId, addrs: [circuitAddress(relayAddr, nowhere.device.deviceId)] }, role: 'viewer', now: Date.now(),
    });
    await b.ok('project.join', { text: inv.text });
    await waitFor(() => ['connecting', 'waiting-for-host'].includes(b.replica(projectId).state), 10_000, 'the replica trying');

    // what is true today: the node is in relay-only, holds a reservation, and has a circuit address at the relay
    await waitFor(() => b.internals.node?.diagnostics().relays[0]?.state === 'reserved', 20_000, 'the replica\'s reservation');
    const status = await b.ok('net.status', {});
    expect(status).toMatchObject({ mode: 'relay-only', reason: 'relay-only' });
    expect(status.listen.some((l) => l.includes('/p2p-circuit'))).toBe(true);

    // a stranger the relay serves dials the replica's circuit address
    caps.node('the stranger');
    const stranger: PeerNode = await createPeerNode({ privateKey: await generateKeyPair('Ed25519'), allow: () => true, nearby: quietNearby, reconnect: { baseMs: 100, maxMs: 500, maxAttempts: 2 } });
    stops.push(() => stranger.stop());
    await stranger.setMode({ mode: 'relay-only', relays: [relayAddr] });
    expect(await presentGrant(stranger, relay.peerId.toString(), grants.issue({ label: 'stranger', ttlSeconds: 3600 }).token)).toMatchObject({ ok: true });
    const replicaPeer = guestDev.device.deviceId;
    const outcome = await stranger.connect(replicaPeer, [circuitAddress(relayAddr, replicaPeer)]).then(() => 'connected', (e: { code?: string }) => e.code ?? 'failed');

    // refused at the gate: the binding was asked about the stranger's inbound connection and said no
    await waitFor(() => asked.some((a) => a.peer === stranger.peerId), 10_000, 'the gate asked about the stranger');
    expect(asked.filter((a) => a.peer === stranger.peerId).every((a) => a.direction === 'inbound' && !a.allowed)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(outcome === 'connected' ? stranger.peer(replicaPeer)?.state : outcome).not.toMatch(/^connected/);
    // and reached no session: no project has it open, and the service heard of no such peer
    const mux = (b.internals as unknown as { mux: { peersOf(p: string): unknown[]; projectsOf(peer: string): number } }).mux;
    expect(mux.peersOf(projectId)).toEqual([]);
    expect(mux.projectsOf(stranger.peerId)).toBe(0);
    expect(b.events.some((e) => e.event === 'peer-state' && e.deviceId === stranger.peerId)).toBe(false);
    expect(b.internals.node?.peer(stranger.peerId)?.state ?? 'closed').not.toMatch(/^connected/);
  });
});
