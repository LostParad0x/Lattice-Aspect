import { describe, expect, it } from 'vitest';
import { DEFAULT_CALL_CHOICES, IDLE_CAPTURE, type CallCapture, type CallChoices } from '../../../../shared/collab/call.js';
import { HostCall, ReplicaCall, decodeCall, encodeCall, type CallLane, type CallSink } from '../core.js';
import { callDownSchema } from '../../../../shared/collab/call.js';

/**
 * The call's signalling on each side of the channel (package 6A, core.ts), over an in-memory channel and a fake clock: the
 * host's checks (who may be in the call, one screen, recording only when allowed, eight at most), a revoked member taken
 * out and every peer told, a member rejoining after its link to the host came back with exactly the capture its page last
 * set (a camera it stopped stays stopped), and an agent's utterance announced once. Caps: no process, network or file.
 */

const dev = (c: string) => `12D3KooW${'A'.repeat(43)}${c}`;
const person = (c: string) => `pid1_${'p'.repeat(42)}${c}`;
const HOST = dev('h'), B = dev('b'), C = dev('c');

interface Rec { changes: number; signals: unknown[]; left: Array<[string, string]>; utterances: unknown[] }
const sink = (): CallSink & { rec: Rec } => {
  const rec: Rec = { changes: 0, signals: [], left: [], utterances: [] };
  return { rec, change: () => { rec.changes++; }, signal: (e) => { rec.signals.push(e); }, left: (d, r) => { rec.left.push([d, r]); }, utterance: (e) => { rec.utterances.push(e); } };
};

/** One host and its members on an in-memory channel: a member reaches only the host, as on the real one. */
class Net {
  up = new Map<string, boolean>();
  hostReq: ((peer: string, body: Uint8Array) => Uint8Array) | null = null;
  memberMsg = new Map<string, (peer: string, body: Uint8Array) => void>();
  strikes: string[] = [];
  sent: Array<{ to: string; body: unknown }> = [];
  hostLane(): CallLane {
    return {
      peers: () => [...this.up].filter(([, v]) => v).map(([k]) => k),
      send: async (peer, body) => {
        if (!this.up.get(peer)) throw new Error('not connected');
        this.sent.push({ to: peer, body: decodeCall(body, callDownSchema) });
        queueMicrotask(() => this.memberMsg.get(peer)?.(HOST, body));
      },
      request: async () => { throw new Error('the host asks nothing'); },
      strike: (peer) => { this.strikes.push(peer); },
    };
  }
  memberLane(self: string): CallLane {
    return {
      peers: () => (this.up.get(self) ? [HOST] : []),
      send: async () => { throw new Error('members send nothing unasked'); },
      request: async (_peer, _id, body) => {
        if (!this.up.get(self)) throw new Error('not connected');
        return this.hostReq!(self, body);
      },
      strike: (peer) => { this.strikes.push(peer); },
    };
  }
}

const flush = () => new Promise((r) => setTimeout(r, 0));
const capture = (over: Partial<CallCapture>): CallCapture => ({ ...IDLE_CAPTURE, audio: 'on', ...over });

function world() {
  let now = 1_000;
  const net = new Net();
  const allowed = new Map<string, boolean>([[HOST, true], [B, true], [C, true]]);
  let choices: CallChoices = { ...DEFAULT_CALL_CHOICES };
  const hostSink = sink();
  const host = new HostCall({
    self: HOST, now: () => now, sink: hostSink, lane: () => net.hostLane(), turn: () => null,
    access: {
      member: (d) => (allowed.get(d) ? { personId: person(d.slice(-1)), label: `Person ${d.slice(-1)}`, deviceLabel: null } : null),
      choices: () => ({ choices, by: { captions: null, transcript: null, recording: choices.recording ? person('h') : null, mediaToAgents: null } }),
      agentOffered: (a) => a.localAgentId === 'scout',
    },
  });
  net.hostReq = (peer, body) => host.onRequest(peer, body);
  const member = (self: string) => {
    const s = sink();
    const r = new ReplicaCall({ self, hostPeer: () => HOST, lane: () => net.memberLane(self), sink: s, now: () => now, retryMs: 1_000 });
    net.memberMsg.set(self, (peer, body) => r.onMessage(peer, body));
    net.up.set(self, true);
    return { r, s };
  };
  return { net, host, hostSink, member, allowed, setChoices: (c: Partial<CallChoices>) => { choices = { ...choices, ...c }; }, tick: (ms = 0) => { now += ms; host.tick(); }, advance: (ms: number) => { now += ms; } };
}

describe('the host\'s checks', () => {
  it('takes members who may take part, refuses one who may not, and says nothing of the call to them', async () => {
    const w = world();
    const b = w.member(B), c = w.member(C);
    w.allowed.set(C, false);
    expect((await b.r.join(capture({})))).toEqual({ ok: true });
    expect(await c.r.join(capture({}))).toMatchObject({ ok: false, code: 'not-allowed' });
    expect(c.r.wanted).toBe(false);
    w.tick();
    await flush();
    // the roster went to B (and the host's own page), never to C
    expect(w.net.sent.filter((s) => s.to === C)).toEqual([]);
    expect(b.r.roster.map((p) => p.deviceId)).toEqual([B]);
    expect(c.r.roster).toEqual([]);
  });

  it('one shared screen at a time, recording only while the room allows it, and eight people at most', async () => {
    const w = world();
    const b = w.member(B), c = w.member(C);
    await b.r.join(capture({ screen: true }));
    expect(await c.r.join(capture({ screen: true }))).toMatchObject({ ok: false, code: 'screen-busy' });
    expect(await c.r.join(capture({}))).toEqual({ ok: true });
    expect(await c.r.setCapture(capture({ screen: true }))).toMatchObject({ ok: false, code: 'screen-busy' });
    expect(c.r.capture.screen).toBe(false);
    expect(await c.r.setCapture(capture({ recording: true }))).toMatchObject({ ok: false, code: 'recording-off' });
    w.setChoices({ recording: true });
    w.tick();
    expect(await c.r.setCapture(capture({ recording: true }))).toEqual({ ok: true });
    // the room turns recording off: every recording stops, and the recorder's own side follows
    w.setChoices({ recording: false });
    w.tick();
    await flush();
    expect(w.host.participants.get(C)!.capture.recording).toBe(false);
    expect(c.r.capture.recording).toBe(false);
    // eight at most
    const many = Array.from({ length: 7 }, (_, i) => dev(String.fromCharCode(113 + i)));
    const w2 = world();
    for (const d of [...many, dev('z')]) w2.allowed.set(d, true);
    for (const d of many) expect(w2.host.handle(d, { t: 'join', capture: capture({}) })).toEqual({ ok: true });
    expect(w2.host.handle(HOST, { t: 'join', capture: capture({}) })).toEqual({ ok: true });
    expect(w2.host.handle(dev('z'), { t: 'join', capture: capture({}) })).toMatchObject({ ok: false, code: 'full' });
  });

  it('forwards a signal only between two participants, with the sender the host saw, and refuses one to anyone else alike', async () => {
    const w = world();
    const b = w.member(B), c = w.member(C);
    await b.r.join(capture({}));
    const offer = { sid: 'sess-0001', type: 'offer' as const, sdp: 'v=0 fake', candidate: null };
    // C is not in the call: refused as a device that does not exist would be
    expect(await b.r.signal(C, offer)).toMatchObject({ ok: false, code: 'not-in-call' });
    expect(await b.r.signal(dev('x'), offer)).toMatchObject({ ok: false, code: 'not-in-call' });
    await c.r.join(capture({}));
    expect(await b.r.signal(C, offer)).toEqual({ ok: true });
    await flush();
    expect(c.s.rec.signals).toEqual([{ from: B, ...offer }]);
    // a malformed signal (an offer with no SDP) and a non-member's are refused; a malformed frame strikes its sender
    expect(await b.r.signal(C, { ...offer, sdp: null })).toMatchObject({ ok: false, code: 'invalid' });
    expect(w.host.onRequest(B, new TextEncoder().encode('{"t":"signal"')));
    expect(w.net.strikes).toContain(B);
    // the host's own page takes part the same way
    expect(w.host.handle(HOST, { t: 'join', capture: capture({}) })).toEqual({ ok: true });
    expect(await b.r.signal(HOST, offer)).toEqual({ ok: true });
    expect(w.hostSink.rec.signals).toEqual([{ from: B, ...offer }]);
  });

  it('a member who loses the call scope is refused, taken out, and told, and every other participant is told it left', async () => {
    const w = world();
    const b = w.member(B), c = w.member(C);
    w.host.handle(HOST, { t: 'join', capture: capture({}) });
    await b.r.join(capture({}));
    await c.r.join(capture({}));
    w.allowed.set(C, false);
    // C's next signal is refused at once, and C is out
    expect(await c.r.signal(B, { sid: 'sess-0002', type: 'offer', sdp: 'v=0', candidate: null })).toMatchObject({ ok: false, code: 'not-allowed' });
    await flush();
    expect(w.host.participants.has(C)).toBe(false);
    expect(b.s.rec.left).toContainEqual([C, 'access-removed']);
    expect(w.hostSink.rec.left).toContainEqual([C, 'access-removed']);
    expect(c.s.rec.left).toContainEqual([C, 'access-removed']);
    expect([c.r.joined, c.r.wanted, c.r.refusal?.code]).toEqual([false, false, 'not-allowed']);
    // the same on the host's tick, without C sending anything
    const w2 = world();
    const b2 = w2.member(B), c2 = w2.member(C);
    await b2.r.join(capture({})); await c2.r.join(capture({}));
    w2.allowed.set(C, false);
    w2.tick();
    await flush();
    expect(b2.s.rec.left).toContainEqual([C, 'access-removed']);
    expect(c2.r.joined).toBe(false);
    // and C no longer receives the roster when it changes
    const before = w2.net.sent.filter((s) => s.to === C).length;
    await b2.r.setCapture(capture({ audio: 'muted' }));
    expect(w2.net.sent.filter((s) => s.to === C).length).toBe(before);
  });
});

describe('a member\'s reconnect', () => {
  it('rejoins with exactly what its page last set: a camera the person stopped stays stopped', async () => {
    const w = world();
    const b = w.member(B);
    await b.r.join(capture({ camera: true }));
    await b.r.setCapture(capture({ camera: false })); // the person stopped the camera
    // the link to the host goes: the host lets B go, B's side says reconnecting
    w.net.up.set(B, false);
    w.tick();
    b.r.tick();
    await flush();
    expect(w.host.participants.has(B)).toBe(false);
    expect([b.r.link, b.r.joined, b.r.wanted]).toEqual(['reconnecting', false, true]);
    expect(b.s.rec.left).toContainEqual([B, 'host-lost']);
    // it comes back: B joins again by itself, camera off as the person left it
    w.net.up.set(B, true);
    b.r.tick();
    await flush(); await flush();
    expect(b.r.joined).toBe(true);
    expect(w.host.participants.get(B)!.capture).toEqual(capture({ camera: false }));
  });

  it('does not rejoin a call the person left, nor one it was taken out of, and stops after a final refusal', async () => {
    const w = world();
    const b = w.member(B);
    await b.r.join(capture({}));
    await b.r.leave();
    w.net.up.set(B, false); w.tick(); b.r.tick();
    w.net.up.set(B, true); b.r.tick();
    await flush(); await flush();
    expect(w.host.participants.has(B)).toBe(false);
    // a join asked while disconnected waits, and goes once the host is back
    w.net.up.set(B, false); b.r.tick();
    expect(await b.r.join(capture({}))).toMatchObject({ ok: false, code: 'not-connected' });
    expect(b.r.wanted).toBe(true);
    w.net.up.set(B, true); b.r.tick();
    await flush(); await flush();
    expect(w.host.participants.has(B)).toBe(true);
    // the host's call fills meanwhile after a drop: the rejoin is refused as full and not tried again
    w.net.up.set(B, false); w.tick(); b.r.tick();
    for (let i = 0; i < 8; i++) { const d = dev(String.fromCharCode(113 + i)); w.allowed.set(d, true); w.host.handle(d, { t: 'join', capture: capture({}) }); }
    w.net.up.set(B, true); b.r.tick();
    await flush(); await flush();
    expect([b.r.joined, b.r.wanted, b.r.refusal?.code]).toEqual([false, false, 'full']);
  });

  it('takes messages from its host only, and strikes anything else', () => {
    const w = world();
    const b = w.member(B);
    b.r.onMessage(C, encodeCall({ t: 'left', deviceId: B, reason: 'access-removed' }));
    b.r.onMessage(HOST, new TextEncoder().encode('not json'));
    expect(w.net.strikes).toEqual([C, HOST]);
    expect(b.r.refusal).toBeNull();
  });
});

describe('agents in a call (the seam)', () => {
  it('one attributed stream per utterance: only the offering device announces it, and a repeat after a reconnect is said once', async () => {
    const w = world();
    const b = w.member(B), c = w.member(C);
    await b.r.join(capture({})); await c.r.join(capture({}));
    const scout = { personId: person('b'), deviceId: B, localAgentId: 'scout' };
    const utt = `utt_${'1'.repeat(32)}`;
    expect(await b.r.utterance(utt, scout, 'start')).toEqual({ ok: true });
    expect(await b.r.utterance(utt, scout, 'start')).toEqual({ ok: true });
    await flush();
    expect(c.s.rec.utterances).toEqual([{ from: B, utteranceId: utt, agent: scout, state: 'start' }]);
    expect(b.s.rec.utterances).toEqual([]);
    // C cannot speak for B's agent, nor B for an agent not offered
    expect(await c.r.utterance(`utt_${'2'.repeat(32)}`, scout, 'start')).toMatchObject({ ok: false, code: 'not-allowed' });
    expect(await b.r.utterance(`utt_${'3'.repeat(32)}`, { ...scout, localAgentId: 'ghost' }, 'start')).toMatchObject({ ok: false, code: 'not-allowed' });
  });
});
