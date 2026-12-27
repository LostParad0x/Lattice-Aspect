import { generateKeyPair } from '@libp2p/crypto/keys';
import { afterEach, describe, expect, it } from 'vitest';
import { createPeerNode, type PeerNode } from '../../net/index.js';
import type { SessionTransport } from '../../session/transport.js';
import { ProjectMux, type DocsLane } from '../mux.js';
import { Caps, quietNearby, waitFor } from './harness.js';

/**
 * The project's door at the multiplexer (the door follow-on to package Z3). A device that is open for a project but not
 * past its door (the host's `passedDoor`: still to prove an invitation or present a member's delegation) reaches the
 * `control` channel alone. Two real peer nodes on loopback; the host's project is a stand-in whose door the test opens.
 *
 * What it proves, lane by lane (events, presence, docs, blobs, tunnel, call, and the hosting part of blobs): a message is
 * delivered to no handler, a request is answered `not-held` with no handler called, and the host can send it nothing
 * there and no lane lists it; the control channel still reaches the door. Once the device passes the door every lane
 * delivers. Strikes are counted for every refused frame (the ban is set out of reach so one test can try every lane).
 *
 * Caps: 2 libp2p nodes, both stopped in afterEach; only 127.0.0.1; nearby discovery a stand-in; each test has a time limit.
 */

const caps = new Caps(2);
const nodes: PeerNode[] = [];
afterEach(async () => { await Promise.allSettled(nodes.splice(0).map((n) => n.stop())); }, 30_000);
const P = `sp_${'5'.repeat(32)}`;
const bytes = (s: string) => new TextEncoder().encode(s);
const text = (b: Uint8Array) => new TextDecoder().decode(b);

async function node(allow: (peer: string) => boolean): Promise<PeerNode> {
  caps.node('a peer node');
  const n = await createPeerNode({ privateKey: await generateKeyPair('Ed25519'), allow, nearby: quietNearby, reconnect: { baseMs: 100, maxMs: 500, maxAttempts: 3 } });
  nodes.push(n);
  return n;
}

describe('the door at the multiplexer', () => {
  it('a device not past the door reaches control alone; every lane delivers nothing to or from it until it passes', { timeout: 60_000 }, async () => {
    let muxA: ProjectMux | null = null, muxB: ProjectMux | null = null;
    const a = await node((peer) => muxA?.allow(peer) ?? false);
    const b = await node((peer) => muxB?.allow(peer) ?? false);
    muxA = new ProjectMux({ node: a, limits: { strikesToBan: 1000 } });
    muxB = new ProjectMux({ node: b });
    const passed = new Set<string>();
    const host: SessionTransport = muxA.attach(P, { acceptsOpen: true, admits: () => true, passed: (peer) => passed.has(peer) });
    const heard: string[] = [];
    for (const ch of ['control', 'events', 'presence'] as const) {
      host.onMessage(ch, (_p, body) => heard.push(`${ch}:${text(body)}`));
      host.onRequest(ch, (_p, _id, body) => { heard.push(`${ch}?${text(body)}`); return bytes('answered'); });
    }
    const lanes: Record<string, DocsLane> = {
      docs: muxA.docsLane(P)!, blobs: muxA.blobsLane(P, 'source')!, work: muxA.blobsLane(P, 'work')!, tunnel: muxA.tunnelLane(P)!, call: muxA.callLane(P)!,
    };
    for (const [name, lane] of Object.entries(lanes)) {
      lane.onMessage((_p, body) => heard.push(`${name}:${text(body)}`));
      lane.onRequest((_p, _id, body) => { heard.push(`${name}?${text(body)}`); return bytes('answered'); });
    }
    const hosting = muxA.hostingLane(P)!;
    hosting.onRequest((_p, _id, body) => { heard.push(`hosting?${text(body)}`); return bytes('answered'); });
    await a.setMode({ mode: 'lan', listen: ['/ip4/127.0.0.1/tcp/0'] });
    const addr = a.listenAddresses().find((x) => x.startsWith('/ip4/127.0.0.1/'))!;

    const guest = muxB.attach(P, { acceptsOpen: false, admits: (peer) => peer === a.peerId });
    const g = { docs: muxB.docsLane(P)!, blobs: muxB.blobsLane(P, 'source')!, work: muxB.blobsLane(P, 'work')!, tunnel: muxB.tunnelLane(P)!, call: muxB.callLane(P)! };
    const gHosting = muxB.hostingLane(P)!;
    await b.setMode({ mode: 'lan', listen: ['/ip4/127.0.0.1/tcp/0'] });
    await guest.connect!(a.peerId, [addr]);
    await waitFor(() => muxA!.atDoor(P).includes(b.peerId), 5_000, 'the guest open at the door');

    // the door: control still reaches the host's session
    expect(text(await guest.request(a.peerId, 'control', 'door', bytes('door'), { timeoutMs: 5_000 }))).toBe('answered');
    await guest.send(a.peerId, 'control', bytes('door message'));
    await waitFor(() => heard.includes('control:door message'), 5_000, 'the door message');
    // every other channel and lane: nothing delivered, every request refused with no handler called
    // (a refused request is answered as a project not held, which closes the project on the guest's side: it opens again
    // before each try, as a stranger would)
    const before = muxA.counters.strikes;
    const reopen = () => guest.connect!(a.peerId, [addr]);
    const tries: Array<[string, () => Promise<unknown>, () => Promise<unknown>]> = [
      ...(['events', 'presence'] as const).map((ch): [string, () => Promise<unknown>, () => Promise<unknown>] => [ch, () => guest.send(a.peerId, ch, bytes('m')), () => guest.request(a.peerId, ch, `r-${ch}`, bytes('q'), { timeoutMs: 5_000 })]),
      ...Object.entries(g).map(([name, lane]): [string, () => Promise<unknown>, () => Promise<unknown>] => [name, () => lane.send(a.peerId as never, bytes('m')), () => lane.request(a.peerId as never, `r-${name}`, bytes('q'), 5_000)]),
      ['hosting', async () => undefined, () => gHosting.request(a.peerId, 'r-hosting', bytes('q'), 5_000)],
    ];
    for (const [name, send, ask] of tries) {
      await reopen();
      await send();
      await new Promise((r) => setTimeout(r, 50)); // a message is one-way: let it arrive (or not) before the request
      await expect(ask(), name).rejects.toThrow();
    }
    await new Promise((r) => setTimeout(r, 300));
    expect(heard.filter((h) => !h.startsWith('control'))).toEqual([]);
    // a strike for each refused frame: at least the eight requests (a presence message may be coalesced away before it is sent)
    expect(muxA.counters.strikes - before).toBeGreaterThanOrEqual(8);
    await reopen();
    // nothing goes to it either, and no lane lists it as a peer, nor does the project's peer list
    for (const lane of Object.values(lanes)) {
      expect(lane.peers()).toEqual([]);
      await expect(lane.send(b.peerId as never, bytes('x'))).rejects.toThrow();
    }
    await expect(host.send(b.peerId, 'events', bytes('x'))).rejects.toThrow();
    expect(muxA.peersOf(P)).toEqual([]);

    // past the door: every lane delivers
    passed.add(b.peerId);
    expect(muxA.atDoor(P)).toEqual([]);
    expect(muxA.peersOf(P).map((p) => p.peer)).toEqual([b.peerId]);
    for (const [name, lane] of Object.entries(g)) expect(text(await lane.request(a.peerId as never, `ok-${name}`, bytes('q'), 5_000)), name).toBe('answered');
    expect(text(await guest.request(a.peerId, 'events', 'ok-events', bytes('q'), { timeoutMs: 5_000 }))).toBe('answered');
    expect(heard.filter((h) => !h.startsWith('control')).sort()).toEqual(['blobs?q', 'call?q', 'docs?q', 'events?q', 'tunnel?q', 'work?q']);
  });
});
