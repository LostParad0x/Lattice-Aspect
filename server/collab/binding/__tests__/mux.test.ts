import { generateKeyPair } from '@libp2p/crypto/keys';
import { peerIdFromPrivateKey } from '@libp2p/peer-id';
import { afterEach, describe, expect, it } from 'vitest';
import { createPeerNode, type PeerNode } from '../../net/index.js';
import type { SessionTransport } from '../../session/transport.js';
import { FrameType, decodeProjectFrame, encodeProjectFrame } from '../frames.js';
import { ProjectMux } from '../mux.js';
import { PROTOCOL_PREFIX } from '../../net/constants.js';
import { presentGrant } from '../relay-grant.js';
import { Caps, quietNearby, waitFor } from './harness.js';

/**
 * The multiplexer that gives each shared project its own transport over the engine's one peer node (package 2D). Two real
 * peer nodes on loopback; the projects are stand-ins that record what reaches them.
 *
 * Caps: at most 6 libp2p nodes in this file (Caps; it makes 6: two per test), every node
 * stopped in afterEach even on failure, each test
 * limited by its timeout, only 127.0.0.1 listened on, nearby discovery a stand-in that sends nothing.
 */

const caps = new Caps(6);
const nodes: PeerNode[] = [];
afterEach(async () => { await Promise.allSettled(nodes.splice(0).map((n) => n.stop())); }, 30_000);

const P1 = `sp_${'1'.repeat(32)}`, P2 = `sp_${'2'.repeat(32)}`, P3 = `sp_${'3'.repeat(32)}`, P4 = `sp_${'4'.repeat(32)}`;
const bytes = (s: string) => new TextEncoder().encode(s);
const text = (b: Uint8Array) => new TextDecoder().decode(b);

async function node(allow: (peer: string) => boolean): Promise<PeerNode> {
  caps.node('a peer node');
  const n = await createPeerNode({ privateKey: await generateKeyPair('Ed25519'), allow, nearby: quietNearby, reconnect: { baseMs: 100, maxMs: 500, maxAttempts: 3 } });
  nodes.push(n);
  return n;
}

/** A stand-in session: records connects, disconnects, messages and requests per channel. */
function session(t: SessionTransport) {
  const seen = { connects: [] as string[], disconnects: [] as Array<[string, string]>, messages: [] as Array<[string, string]>, requests: [] as string[] };
  t.onConnect((peer) => seen.connects.push(peer));
  t.onDisconnect((peer, reason) => seen.disconnects.push([peer, reason]));
  for (const channel of ['control', 'events', 'presence'] as const) {
    t.onMessage(channel, (_peer, body) => seen.messages.push([channel, text(body)]));
  }
  t.onRequest('control', (_peer, _id, body) => { seen.requests.push(text(body)); return bytes(`answer to ${text(body)}`); });
  return seen;
}

describe('projects over one peer node', () => {
  it('opens a project only where it admits the peer, keeps frames for other projects from every session, strikes and bans', { timeout: 60_000 }, async () => {
    let muxA: ProjectMux | null = null, muxB: ProjectMux | null = null;
    const a = await node((peer) => muxA?.allow(peer) ?? false);
    const b = await node((peer) => muxB?.allow(peer) ?? false);
    muxA = new ProjectMux({ node: a, limits: { openDeadlineMs: 5_000, lingerMs: 100 } });
    muxB = new ProjectMux({ node: b });
    // with no project attached, the gate refuses everyone
    expect(muxA.allow(b.peerId)).toBe(false);
    expect(muxB.allow(a.peerId)).toBe(false);

    const admitted = new Set<string>([b.peerId]);
    const hostP1 = session(muxA.attach(P1, { acceptsOpen: true, admits: (peer) => admitted.has(peer) }));
    const hostP2 = session(muxA.attach(P2, { acceptsOpen: true, admits: () => false }));
    expect(muxA.allow(b.peerId)).toBe(true);
    await a.setMode({ mode: 'lan', listen: ['/ip4/127.0.0.1/tcp/0'] });
    const addr = a.listenAddresses().find((x) => x.startsWith('/ip4/127.0.0.1/'))!;

    const tP1 = muxB.attach(P1, { acceptsOpen: false, admits: (peer) => peer === a.peerId });
    const tP2 = muxB.attach(P2, { acceptsOpen: false, admits: (peer) => peer === a.peerId });
    const guestP1 = session(tP1);
    session(tP2);
    await b.setMode({ mode: 'lan', listen: ['/ip4/127.0.0.1/tcp/0'] });

    // P1 admits the guest: both sessions hear of each other, and requests and messages carry the project's bytes only
    await tP1.connect!(a.peerId, [addr]);
    await waitFor(() => hostP1.connects.length === 1 && guestP1.connects.length === 1, 5_000, 'P1 open both sides');
    expect(text(await tP1.request(a.peerId, 'control', 'r1', bytes('hello P1'), { timeoutMs: 5_000 }))).toBe('answer to hello P1');
    await tP1.send(a.peerId, 'events', bytes('event for P1'));
    await waitFor(() => hostP1.messages.some(([c, m]) => c === 'events' && m === 'event for P1'), 5_000, 'P1 message');

    // P2 does not admit the guest: the open is refused (as `not-held`, the answer for any project the peer has no business
    // with, third fix pass) and charged one strike, and P2's session never hears of it
    await expect(tP2.connect!(a.peerId, [addr])).rejects.toMatchObject({ code: 'not-held' });
    expect(hostP2.connects).toEqual([]);
    await expect(tP2.send(a.peerId, 'events', bytes('x'))).rejects.toMatchObject({ code: 'not-connected' });
    await waitFor(() => muxA!.counters.strikes === 1, 5_000, 'the refused open\'s strike');

    // frames written straight onto the node for P2 (not admitted) and a malformed one never reach a session
    await b.send(a.peerId, 'events', encodeProjectFrame(FrameType.data, P2, bytes('sneaked into P2')));
    await b.send(a.peerId, 'control', bytes('not a project frame'));
    const answer = decodeProjectFrame(await b.request(a.peerId, 'control', 'raw-1', encodeProjectFrame(FrameType.data, P2, bytes('request into P2')), { timeoutMs: 5_000 }));
    expect(answer).toMatchObject({ ok: true, type: FrameType.close, projectId: P2, reason: 'not-held' });
    await waitFor(() => muxA!.counters.strikes === 4, 5_000, 'four strikes');
    expect(hostP2.messages).toEqual([]);
    expect(hostP2.requests).toEqual([]);
    expect(hostP1.messages.map(([, m]) => m)).toEqual(['event for P1']);
    expect(hostP1.requests).toEqual(['hello P1']);
    expect(muxA.counters.dropped).toBe(2);
    // four strikes is not yet a ban: P1 still works
    await tP1.send(a.peerId, 'events', bytes('still fine'));
    await waitFor(() => hostP1.messages.some(([, m]) => m === 'still fine'), 5_000, 'P1 still open');

    // the fifth strike bans: the peer is let go from every project and refused at the gate
    await b.send(a.peerId, 'events', encodeProjectFrame(FrameType.data, P3, bytes('one too many')));
    await waitFor(() => hostP1.disconnects.some(([p, r]) => p === b.peerId && r === 'banned'), 5_000, 'banned from P1');
    await waitFor(() => guestP1.disconnects.length > 0, 5_000, 'the guest heard it lost P1');
    expect(muxA.allow(b.peerId)).toBe(false);
    expect(muxA.counters.bans).toBe(1);
    await expect(tP1.connect!(a.peerId, [addr])).rejects.toBeTruthy();
    expect(hostP1.connects).toHaveLength(1);

    // detaching every project leaves a gate that refuses everyone
    muxA.detach(P1);
    muxA.detach(P2);
    admitted.clear();
    expect(muxA.allow(b.peerId)).toBe(false);
    muxA.close();
    muxB.close();
  });

  it('keeps presence latest-wins per project: one project\'s presence never replaces another\'s on the shared connection', { timeout: 30_000 }, async () => {
    let muxA: ProjectMux | null = null, muxB: ProjectMux | null = null;
    const a = await node((peer) => muxA?.allow(peer) ?? false);
    const b = await node((peer) => muxB?.allow(peer) ?? false);
    muxA = new ProjectMux({ node: a });
    muxB = new ProjectMux({ node: b });
    const host1 = session(muxA.attach(P1, { acceptsOpen: true, admits: () => true }));
    const host4 = session(muxA.attach(P4, { acceptsOpen: true, admits: () => true }));
    await a.setMode({ mode: 'lan', listen: ['/ip4/127.0.0.1/tcp/0'] });
    const addr = a.listenAddresses().find((x) => x.startsWith('/ip4/127.0.0.1/'))!;
    const t1 = muxB.attach(P1, { acceptsOpen: false, admits: (peer) => peer === a.peerId });
    const t4 = muxB.attach(P4, { acceptsOpen: false, admits: (peer) => peer === a.peerId });
    await b.setMode({ mode: 'lan', listen: ['/ip4/127.0.0.1/tcp/0'] });
    await t1.connect!(a.peerId, [addr]);
    await t4.connect!(a.peerId, [addr]);
    // a burst of presence for both projects, interleaved; only the latest of each needs to arrive, and both must
    const sends: Array<Promise<unknown>> = [];
    for (let i = 0; i < 20; i++) {
      sends.push(t1.send(a.peerId, 'presence', bytes(`p1-${i}`)).catch(() => 'failed'));
      sends.push(t4.send(a.peerId, 'presence', bytes(`p4-${i}`)).catch(() => 'failed'));
    }
    const outcomes = await Promise.all(sends);
    expect(outcomes).not.toContain('failed');
    await waitFor(() => host1.messages.some(([, m]) => m === 'p1-19') && host4.messages.some(([, m]) => m === 'p4-19'), 5_000, 'the latest presence of both projects');
    expect(host1.messages.every(([c, m]) => c === 'presence' && m.startsWith('p1-'))).toBe(true);
    expect(host4.messages.every(([c, m]) => c === 'presence' && m.startsWith('p4-'))).toBe(true);
    muxA.close();
    muxB.close();
  });

  // Misfit B of the fix pass: package 2A's public call for a bounded exchange with a CONFIGURED relay (the relay's grant,
  // 2B's /lattice/relay/1/grant) replaces the binding's reach inside the node. The real exchange is in relay.test.ts; here,
  // every refusal, made before anything is dialled.
  it('2A\'s exchangeWithRelay talks only to a relay the mode names, never on a collaboration protocol, within its bounds', async () => {
    const a = await node(() => false), b = await node(() => false);
    const grant = '/lattice/relay/1/grant', small = bytes('{}'), bounds = { maxReplyBytes: 4096, timeoutMs: 2000 };
    const code = (p: Promise<unknown>) => p.then(() => 'answered', (e: { code?: string }) => e.code ?? 'thrown');
    // off: nothing is contacted at all
    expect(await code(a.exchangeWithRelay(b.peerId, grant, small, bounds))).toBe('mode-off');
    await b.setMode({ mode: 'lan', listen: ['/ip4/127.0.0.1/tcp/0'] });
    const bAddr = `${b.listenAddresses().find((x) => x.startsWith('/ip4/127.0.0.1/'))!.split('/p2p/')[0]}/p2p/${b.peerId}`;
    await a.setMode({ mode: 'lan', listen: ['/ip4/127.0.0.1/tcp/0'], relays: [bAddr] });
    // a peer the mode does not name as a relay: refused, whatever it is
    const stranger = await generateKeyPair('Ed25519');
    expect(await code(a.exchangeWithRelay(peerIdFromPrivateKey(stranger).toString(), grant, small, bounds))).toBe('invalid-address');
    // and the binding's grant presentation says so in its own words, sending the grant nowhere
    expect(await presentGrant(a, peerIdFromPrivateKey(stranger).toString(), 'not-a-real-grant', 1000)).toEqual({ ok: false, code: 'not-a-relay' });
    // the collaboration channels' own protocols, and anything not shaped like a protocol, are not this call's
    for (const protocol of [`${PROTOCOL_PREFIX}control/1`, 'lattice/relay', '/has space', `/${'x'.repeat(130)}`]) expect(await code(a.exchangeWithRelay(b.peerId, protocol, small, bounds)), protocol).toBe('invalid-frame');
    // bounded: the request, the answer's limit and the deadline
    expect(await code(a.exchangeWithRelay(b.peerId, grant, new Uint8Array(64 * 1024 + 1), bounds))).toBe('invalid-frame');
    expect(await code(a.exchangeWithRelay(b.peerId, grant, small, { maxReplyBytes: 64 * 1024 + 1, timeoutMs: 2000 }))).toBe('invalid-frame');
    expect(await code(a.exchangeWithRelay(b.peerId, grant, small, { maxReplyBytes: 4096, timeoutMs: 60_001 }))).toBe('invalid-frame');
    // the named relay that does not speak the protocol: a coded failure within the deadline, never a hang
    const started = Date.now();
    expect(['dial-failed', 'connection-lost', 'deadline']).toContain(await code(a.exchangeWithRelay(b.peerId, grant, small, bounds)));
    expect(Date.now() - started).toBeLessThan(5000);
  }, 20_000);
});
