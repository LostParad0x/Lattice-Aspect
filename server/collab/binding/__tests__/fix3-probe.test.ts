import { generateKeyPair } from '@libp2p/crypto/keys';
import { afterEach, describe, expect, it } from 'vitest';
import { createPeerNode, type PeerNode } from '../../net/index.js';
import { FrameType, decodeProjectFrame, encodeProjectFrame } from '../frames.js';
import { ProjectMux } from '../mux.js';
import { Caps, quietNearby, waitFor } from './harness.js';

/**
 * The engine binding's third fix pass (package 2D), item 2: a peer cannot tell which project ids this engine holds. Every
 * open it will not answer `opened` (a project held as a replica, a hosted one that does not admit the peer, one not held
 * at all) and every data frame for a project the peer is not open for get the same answer, `not-held`, by the same
 * path; and asking costs a strike, once per project id in a strike window, so probing many ids is banned while a member
 * asking again for one project it lost is not.
 *
 * Caps: at most 6 libp2p nodes in this file (Caps; it makes 2), every node stopped in afterEach even on failure, the test
 * limited by its timeout, only 127.0.0.1 listened on, nearby discovery a stand-in that sends nothing.
 */

const caps = new Caps(6);
const nodes: PeerNode[] = [];
afterEach(async () => { await Promise.allSettled(nodes.splice(0).map((n) => n.stop())); }, 30_000);

const id = (c: string) => `sp_${c.repeat(32)}`;
const HOSTED = id('1'), REPLICA = id('2'), CLOSED_TO_PEER = id('3'), UNKNOWN = id('4');
const PROBES = [id('5'), id('6'), id('7'), id('8')];

async function node(allow: (peer: string) => boolean): Promise<PeerNode> {
  caps.node('a peer node');
  const n = await createPeerNode({ privateKey: await generateKeyPair('Ed25519'), allow, nearby: quietNearby, reconnect: { baseMs: 100, maxMs: 500, maxAttempts: 3 } });
  nodes.push(n);
  return n;
}

describe('which projects an engine holds (item 2)', () => {
  it('answers every open and frame the peer has no business with identically, and charges a strike per project id probed', { timeout: 60_000 }, async () => {
    let muxA: ProjectMux | null = null;
    const a = await node((peer) => muxA?.allow(peer) ?? false);
    const b = await node(() => true);
    // six strikes to a ban here, so every answer below is read before the ban closes the connection
    muxA = new ProjectMux({ node: a, limits: { openDeadlineMs: 20_000, strikesToBan: 6 } });
    // the stranger is let in by a hosted project (a host's door admits strangers); a replica slot admits only its host; a
    // hosted project that does not admit this peer
    muxA.attach(HOSTED, { acceptsOpen: true, admits: () => true });
    muxA.attach(REPLICA, { acceptsOpen: false, admits: (peer) => peer === 'the-host' });
    muxA.attach(CLOSED_TO_PEER, { acceptsOpen: true, admits: () => false });
    await a.setMode({ mode: 'lan', listen: ['/ip4/127.0.0.1/tcp/0'] });
    await b.setMode({ mode: 'lan', listen: ['/ip4/127.0.0.1/tcp/0'] });
    const addr = a.listenAddresses().find((x) => x.startsWith('/ip4/127.0.0.1/'))!;
    await b.connect(a.peerId, [addr]);

    let n = 0;
    const open = async (projectId: string, timeoutMs = 5_000) => decodeProjectFrame(await b.request(a.peerId, 'control', `open.${++n}`, encodeProjectFrame(FrameType.open, projectId), { timeoutMs }));
    const data = async (projectId: string) => decodeProjectFrame(await b.request(a.peerId, 'control', `data.${++n}`, encodeProjectFrame(FrameType.data, projectId, new Uint8Array([1])), { timeoutMs: 5_000 }));
    const strip = (f: ReturnType<typeof decodeProjectFrame>) => (f.ok ? { type: f.type, reason: f.type === FrameType.close ? f.reason : null } : { bad: true });

    // before the fix: the replica's open answered `close:denied`, the unknown one `close:not-held`, and neither cost a strike
    const answers = [await open(REPLICA), await open(CLOSED_TO_PEER), await open(UNKNOWN)];
    expect(answers.map((f) => f.ok && f.projectId)).toEqual([REPLICA, CLOSED_TO_PEER, UNKNOWN]);
    expect(answers.map(strip)).toEqual(Array(3).fill({ type: FrameType.close, reason: 'not-held' }));
    await waitFor(() => muxA!.counters.strikes === 3, 5_000, 'a strike for each project probed');
    // asking again for the same ids costs nothing more in this window (a member asking again for one project it lost)
    for (let i = 0; i < 3; i++) expect(strip(await open(UNKNOWN))).toEqual({ type: FrameType.close, reason: 'not-held' });
    expect(muxA.counters.strikes).toBe(3);
    expect(muxA.counters.bans).toBe(0);

    // data for a project held here but not open with this peer, and for one not held: before the fix `not-open` and
    // `not-held`; now the same
    expect([strip(await data(REPLICA)), strip(await data(UNKNOWN))]).toEqual([{ type: FrameType.close, reason: 'not-held' }, { type: FrameType.close, reason: 'not-held' }]);
    await waitFor(() => muxA!.counters.strikes === 5, 5_000, 'the frames\' strikes');
    expect(muxA.counters.bans).toBe(0);
    // one more id probed is the sixth strike: the prober is banned and let go
    await open(PROBES[0]!, 1_500).catch(() => null);
    await waitFor(() => muxA!.counters.bans === 1, 5_000, 'the ban');
    expect(muxA.allow(b.peerId)).toBe(false);

    // the hosted project that admits the peer still opens for a peer that is not banned (nothing above changed the door):
    // a fresh mux on the same node, so the ban is not carried
    muxA.close();
    muxA = new ProjectMux({ node: a, limits: { openDeadlineMs: 20_000 } });
    muxA.attach(HOSTED, { acceptsOpen: true, admits: () => true });
    await waitFor(() => b.peer(a.peerId)?.state !== 'connected-direct', 5_000, 'the banned connection closed');
    await b.connect(a.peerId, [addr]);
    expect(strip(await open(HOSTED))).toEqual({ type: FrameType.opened, reason: null });
    // probing many ids reaches the ban by itself
    for (const p of PROBES) expect(strip(await open(p))).toEqual({ type: FrameType.close, reason: 'not-held' });
    await waitFor(() => muxA!.counters.strikes === 4, 5_000, 'four probes, four strikes');
    expect(muxA.counters.bans).toBe(0);
    await open(UNKNOWN, 1_500).catch(() => null);
    await waitFor(() => muxA!.counters.bans === 1, 5_000, 'the fifth id probed bans');
    muxA.close();
  });
});
