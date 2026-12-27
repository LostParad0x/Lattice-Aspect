import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RELAY_V2_HOP_CODEC, RELAY_V2_STOP_CODEC } from '@libp2p/circuit-relay-v2';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig, type RelayConfig } from '../../../../services/collab-relay/src/config.js';
import { GrantStore, newSecret } from '../../../../services/collab-relay/src/grants.js';
import { createApi } from '../../../../services/collab-relay/src/http.js';
import { createLogger } from '../../../../services/collab-relay/src/log.js';
import { Metrics } from '../../../../services/collab-relay/src/metrics.js';
import { RecordStore } from '../../../../services/collab-relay/src/records.js';
import { startRelay, type Relay } from '../../../../services/collab-relay/src/relay.js';
import { ensureStateDir, loadOrCreateIdentity, statePaths } from '../../../../services/collab-relay/src/state.js';
import { parseInvitationText } from '../../session/index.js';
import { openRecord } from '../rendezvous.js';
import { Caps, TestEngine, copyMatchesHost, declare, eventsPerCommand, everything, makeDevice, makePerson, stopAll, testRoot, waitFor } from './harness.js';

/**
 * Two engines in relay-only mode through package 2B's relay, run in this process with grants issued here (package 2D;
 * A06 and A07 at system level), and the rendezvous record of an internet invitation against 2B's HTTP service.
 *
 * Caps: at most 6 libp2p nodes in this file (Caps; it makes 4: the relay, two engines, the relay again after its
 * restart), one HTTP server, no engine process, everything stopped in afterEach even on failure, the test limited by its
 * timeout, only 127.0.0.1 listened on, no multicast.
 */

const caps = new Caps(6);
const stops: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  await stopAll();
  for (const stop of stops.splice(0).reverse()) await Promise.race([stop().catch(() => undefined), new Promise((r) => setTimeout(r, 5_000))]);
}, 40_000);

interface RelayRun { relay: Relay; address: string; observed: Uint8Array[]; lines: string[] }

/** 2B's relay on loopback, with every byte it reads on relayed streams kept (after its own hop decryption). */
async function startTestRelay(config: RelayConfig, grants: GrantStore): Promise<RelayRun> {
  caps.node('the relay');
  const lines: string[] = [];
  const log = createLogger({ level: 'debug', write: (l) => { lines.push(l); } });
  log.addSecret(config.grantSecret);
  const { key } = await loadOrCreateIdentity(config.stateDir);
  const relay = await startRelay({ config, grants, privateKey: key, log, metrics: new Metrics() });
  stops.push(() => relay.stop());
  const observed: Uint8Array[] = [];
  const record = (stream: { addEventListener(type: 'message', listener: (event: { data: Uint8Array | { subarray(): Uint8Array } }) => void): void }) => {
    stream.addEventListener('message', (event) => { observed.push(event.data instanceof Uint8Array ? event.data.slice() : event.data.subarray().slice()); });
  };
  relay.node.use(RELAY_V2_HOP_CODEC, (stream, connection, next) => { record(stream); next(stream, connection); });
  relay.node.use(RELAY_V2_STOP_CODEC, (stream, connection, next) => { record(stream); next(stream, connection); });
  const address = relay.node.getMultiaddrs().map(String).find((a) => a.startsWith('/ip4/127.0.0.1/tcp/'))!;
  return { relay, address: address.includes('/p2p/') ? address : `${address}/p2p/${relay.peerId.toString()}`, observed, lines };
}

function containsBytes(chunks: Uint8Array[], needle: string): boolean {
  const all = Buffer.concat(chunks.map((c) => Buffer.from(c)));
  return all.includes(Buffer.from(needle, 'utf8'));
}

const relayConfig = (dir: string, secret: string, port = 0) => loadConfig({
  RELAY_STATE_DIR: dir, RELAY_GRANT_SECRET: secret, RELAY_LISTEN_HOST: '127.0.0.1', RELAY_TCP_PORT: String(port), RELAY_WS_PORT: '',
  RELAY_HTTP_HOST: '127.0.0.1', RELAY_HTTP_PORT: '0', RELAY_METRICS_PORT: '', RELAY_GRANT_WAIT_MS: '3000', RELAY_CONNECTIONS_PER_SECOND_PER_HOST: '100',
} as NodeJS.ProcessEnv);

describe('two engines through a relay that requires grants', () => {
  it('refuses without a grant, joins and exchanges relay-only with grants, survives the relay restarting, and keeps rendezvous records sealed', { timeout: 150_000 }, async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-2d-relay-'));
    ensureStateDir(stateDir);
    const secret = newSecret();
    let config = relayConfig(stateDir, secret);
    const grants = new GrantStore({ stateDir, secret: config.grantSecret });
    let run = await startTestRelay(config, grants);
    const relayPort = Number(/\/tcp\/(\d+)/.exec(run.address)![1]);

    // the rendezvous service, on loopback
    const apiLines: string[] = [];
    const apiLog = createLogger({ level: 'debug', write: (l) => { apiLines.push(l); } });
    apiLog.addSecret(config.grantSecret);
    const records = new RecordStore(statePaths(stateDir).records);
    records.open();
    const api = createApi({ config, grants, records, log: apiLog, metrics: new Metrics(), ready: () => ({ relay: true, state: true, grants: true }) });
    await new Promise<void>((resolve, reject) => { api.once('error', reject); api.listen(0, '127.0.0.1', () => resolve()); });
    stops.push(() => new Promise<void>((resolve) => { api.closeAllConnections(); api.close(() => resolve()); }));
    const apiBase = `http://127.0.0.1:${(api.address() as { port: number }).port}`;

    const grantA = grants.issue({ label: 'host', ttlSeconds: 3600 }).token;
    const grantB = grants.issue({ label: 'guest', ttlSeconds: 3600 }).token;
    const owner = makePerson('Owner'), guest = makePerson('Guest');
    const ownerDev = await makeDevice(owner), guestDev = await makeDevice(guest);
    const a = await TestEngine.start('host', testRoot('a'), caps);
    const b = await TestEngine.start('guest', testRoot('b'), caps);
    // the relay named the way a person may paste it, `/ipfs/` for `/p2p/`: 2A reports it in its own form, so the binding
    // must know it by the relay's peer id to present the grant again after a reconnect (review item 9)
    const relayOnly = (grant: string | null) => ({ lan: null, relays: [run.address.replace('/p2p/', '/ipfs/')], relayOnly: true, rendezvous: apiBase, grant });

    await a.ok('net.configure', relayOnly(grantA));
    await a.provide(ownerDev);
    const { projectId } = await a.ok('project.create', { name: 'Through the relay' });
    // relay-only opens no listener of its own; the host's grant is accepted and its reservation taken
    await waitFor(() => a.internals.node?.diagnostics().relays[0]?.state === 'reserved', 20_000, 'host reservation');
    const hostStatus = await a.ok('net.status', {});
    expect(hostStatus.mode).toBe('relay-only');
    expect(hostStatus.listen.every((l) => l.includes('p2p-circuit'))).toBe(true);
    expect(hostStatus.relays[0]).toMatchObject({ state: 'reserved', grant: 'accepted' });

    // an invitation over the internet: a sealed record under a random handle the text carries
    const inv = await a.ok('project.invite', { projectId, role: 'contributor', internet: true });
    expect(inv.rendezvous).toBe(true);
    const payload = parseInvitationText(inv.text, Date.now());
    if (!payload.ok) throw new Error('the invitation does not read');
    const handle = payload.payload.host.rendezvous!;
    expect(handle).toMatch(/^[A-Za-z0-9_-]{32}$/);
    const fetched = await fetch(`${apiBase}/v1/records/${handle}`);
    expect(fetched.status).toBe(200);
    const blob = (await fetched.json() as { blob: string }).blob;
    // the service holds bytes it cannot read: no peer id, no relay address, nothing without the invitation's secret
    const raw = Buffer.from(blob, 'base64');
    for (const visible of [ownerDev.device.deviceId, run.address, 'p2p-circuit', 'addrs']) expect(raw.includes(Buffer.from(visible))).toBe(false);
    const ids = { projectId, invitationId: payload.payload.invitationId, handle };
    expect(openRecord({ ...ids, secret: 'A'.repeat(43) }, blob)).toBeNull();
    expect(openRecord({ ...ids, secret: payload.payload.secret }, blob)).toMatchObject({ v: 1, peerId: ownerDev.device.deviceId });

    // the guest without a grant: it finds the host through the record but the relay carries nothing for it
    await b.ok('net.configure', relayOnly(null));
    await b.provide(guestDev);
    await b.ok('project.join', { text: inv.text });
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    expect(b.replica(projectId).state).not.toBe('connected');
    expect(['connecting', 'waiting-for-host']).toContain(b.replica(projectId).state);
    expect(a.host_(projectId).state.members[guest.key.personId]).toBeUndefined();
    expect((await b.ok('net.status', {})).relays[0]?.grant).toBe('none');

    // with its grant, the same join goes through: relay-only on both sides, the route says relay
    await b.ok('net.configure', relayOnly(grantB));
    await waitFor(() => b.replica(projectId).state === 'connected', 30_000, 'guest joined through the relay');
    expect((await b.ok('project.status', { projectId })).status.peers).toEqual([{ deviceId: ownerDev.device.deviceId, personId: null, route: 'relay' }]);
    await waitFor(() => a.events.some((e) => e.event === 'peer-state' && e.deviceId === guestDev.device.deviceId && e.connection === 'connected' && e.route === 'relay'), 10_000, 'host sees the guest through the relay');
    // the invitation used: its record is deleted
    await waitFor(() => a.events.some((e) => e.event === 'invitation-state' && e.invitationId === inv.invitationId && e.state === 'used'), 10_000, 'invitation used');
    await waitFor(() => records.size === 0, 10_000, 'record deleted');
    expect((await fetch(`${apiBase}/v1/records/${handle}`)).status).toBe(404);

    // commands both ways through the relay; the relay never reads their content (A06)
    const marker = `MARKER-${Date.now().toString(36)}-plaintext`;
    const fromGuest = await b.ok('project.submit', declare(projectId, `${marker}-guest.md`));
    await waitFor(() => b.replica(projectId).commands.find((x) => x.key === fromGuest.commandKey)?.durability === 'accepted', 20_000, 'guest command accepted');
    const fromHost = await a.ok('project.submit', declare(projectId, `${marker}-host.md`));
    expect(fromHost.durability).toBe('accepted');
    await waitFor(() => copyMatchesHost(a.host_(projectId), b.replica(projectId), guest.key.personId), 20_000, 'copy equal through the relay');
    expect(run.observed.length).toBeGreaterThan(0);
    expect(containsBytes(run.observed, marker)).toBe(false);

    // A07: the relay stops in the middle of an exchange and starts again (same identity, same port, same grants);
    // commands made while it is down are accepted once each when it is back, and nothing is lost or doubled
    const during: string[] = [];
    for (let i = 0; i < 3; i++) during.push((await b.ok('project.submit', declare(projectId, `before-stop-${i}.md`))).commandKey);
    await run.relay.stop();
    for (let i = 0; i < 3; i++) during.push((await b.ok('project.submit', declare(projectId, `while-down-${i}.md`))).commandKey);
    const hostWhileDown = await a.ok('project.submit', declare(projectId, 'host-while-down.md'));
    await waitFor(() => b.replica(projectId).state !== 'connected', 15_000, 'the guest notices the relay went');
    config = relayConfig(stateDir, secret, relayPort);
    for (let attempt = 0; ; attempt++) {
      try { run = await startTestRelay(config, grants); break; }
      // a port Windows has not let go of yet: no node is left running by a start that could not listen, so it is not counted
      catch (error) { if (attempt >= 5 || !/EADDRINUSE/.test(String(error))) throw error; caps.made--; await new Promise((r) => setTimeout(r, 500)); }
    }
    await waitFor(() => b.replica(projectId).state === 'connected', 60_000, 'the guest reconnected through the restarted relay');
    // both grants were shown again on the new connections to the restarted relay
    for (const e of [a, b]) expect((await e.ok('net.status', {})).relays[0]).toMatchObject({ grant: 'accepted' });
    await waitFor(() => during.every((key) => b.replica(projectId).commands.find((x) => x.key === key)?.durability === 'accepted'), 30_000, 'every command accepted after the restart');
    await waitFor(() => copyMatchesHost(a.host_(projectId), b.replica(projectId), guest.key.personId), 20_000, 'copy equal after the restart');
    const counts = eventsPerCommand(a.host_(projectId));
    for (const key of [...during, fromGuest.commandKey, fromHost.commandKey, hostWhileDown.commandKey]) expect(counts.get(key)).toBe(1);

    // the grants are secrets: in no reply, event or log line of either engine, nor in the relay's or the service's logs
    for (const e of [a, b]) {
      const all = everything(e);
      expect(all.includes(grantA)).toBe(false);
      expect(all.includes(grantB)).toBe(false);
      expect(all.includes(ownerDev.deviceKey) || all.includes(guestDev.deviceKey)).toBe(false);
    }
    const relayLog = [...run.lines, ...apiLines].join('\n');
    expect(relayLog.includes(grantA) || relayLog.includes(grantB)).toBe(false);
    expect(relayLog.includes(handle)).toBe(false);
  });
});
