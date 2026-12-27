import { afterEach, describe, expect, it } from 'vitest';
import type { CollabEvent } from '../../../../shared/collab/ipc.js';
import { IDLE_CAPTURE, type CallCapture } from '../../../../shared/collab/call.js';
import { Caps, LOOPBACK_LAN, makeDevice, makePerson, testRoot, waitFor } from '../../binding/__tests__/harness.js';
import { coturnAccepts } from '../turn.js';
import { CallTestEngine, stopAll, tapCall } from './harness.js';

/**
 * The shared call's signalling between three real in-process engines over loopback (package 6A): the owner hosts, a
 * contributor and a viewer join the project. The call's scope is `discuss` in the whole project, which a viewer does not
 * hold by default. Proven here: the viewer is refused and receives nothing of the call (no roster, no signal, not a
 * frame on the call channel naming a participant); offers and answers go between the two who may be in the call, with
 * the sender the host saw; once the viewer is given the scope it joins, and when it is taken away again its next signal is
 * refused and both other participants are told it left; TURN credentials come from the host's secret for a member with the
 * scope, verify against coturn's scheme and expire, and a member without the scope gets none; the room's choices are a
 * signed command only owners and maintainers set, and choices this build cannot carry out cannot be turned on.
 *
 * Caps: at most 6 libp2p nodes in this file (makes 3), no engine process, every engine stopped in afterEach even on
 * failure, the test limited by its timeout, 127.0.0.1 only, no multicast (nearby is a stand-in that sends nothing).
 */

const caps = new Caps(6);
afterEach(async () => { await stopAll(); }, 30_000);

async function until(check: () => Promise<boolean>, ms: number, what: string): Promise<void> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error(`Timed out after ${ms} ms waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

const mic = (over: Partial<CallCapture> = {}): CallCapture => ({ ...IDLE_CAPTURE, audio: 'on', ...over });
const signals = (e: CallTestEngine) => e.events.filter((x): x is Extract<CollabEvent, { event: 'call-signal' }> => x.event === 'call-signal');
const lefts = (e: CallTestEngine) => e.events.filter((x): x is Extract<CollabEvent, { event: 'call-left' }> => x.event === 'call-left');
const SECRET = 'host-turn-shared-secret-0123456789';

describe('the shared call between engines', () => {
  it('reaches only members with the call scope, refuses a revoked one and tells its peers, and issues TURN only to members who may call', { timeout: 180_000 }, async () => {
    const owner = makePerson('Owner'), guest = makePerson('Guest'), watcher = makePerson('Watcher');
    const ownerDev = await makeDevice(owner), guestDev = await makeDevice(guest), watcherDev = await makeDevice(watcher);
    const a = await CallTestEngine.start('host', testRoot('call-a'), caps);
    const b = await CallTestEngine.start('guest', testRoot('call-b'), caps);
    const c = await CallTestEngine.start('watcher', testRoot('call-c'), caps);
    for (const e of [a, b, c]) await e.ok('net.configure', LOOPBACK_LAN);
    await a.provide(ownerDev); await b.provide(guestDev); await c.provide(watcherDev);
    const { projectId } = await a.ok('project.create', { name: 'Harbour survey' });
    const invB = await a.ok('project.invite', { projectId, role: 'contributor', internet: false });
    await b.ok('project.join', { text: invB.text });
    const invC = await a.ok('project.invite', { projectId, role: 'viewer', internet: false });
    await c.ok('project.join', { text: invC.text });
    await waitFor(() => b.replica(projectId).state === 'connected' && c.replica(projectId).state === 'connected', 30_000, 'both members connected');
    const tapped = tapCall(c.internals.node!);
    // the host offers its TURN server to the project's call
    await a.ok('call.configure', { stun: ['stun:stun.example.org:3478'], turn: { urls: ['turn:turn.example.org:3478'], secret: SECRET, ttlSeconds: 120 }, offer: true });

    const A = ownerDev.device.deviceId, B = guestDev.device.deviceId, C = watcherDev.device.deviceId;
    await until(async () => (await b.ok('call.view', { projectId })).view.link === 'connected', 10_000, 'the guest\'s call link');

    // the viewer may not take part: refused, and told nothing of the call
    expect(await c.request('call.join', { projectId, capture: mic() })).toMatchObject({ ok: false, code: 'not-allowed' });
    expect(await c.request('call.ice', { projectId })).toMatchObject({ ok: true, turn: 'none' });

    // The owner (on the host) and the guest join; each sees the other
    await a.ok('call.join', { projectId, capture: mic() });
    await b.ok('call.join', { projectId, capture: mic({ camera: true }) });
    await until(async () => (await a.ok('call.view', { projectId })).view.participants.length === 2, 10_000, 'two in the call on the host');
    await until(async () => (await b.ok('call.view', { projectId })).view.participants.map((p) => p.deviceId).sort().join() === [A, B].sort().join(), 10_000, 'the roster on the guest');
    expect((await b.ok('call.view', { projectId })).view.participants.find((p) => p.deviceId === B)?.capture.camera).toBe(true);

    // an offer from the guest reaches the host's page with the sender the host saw; the answer comes back
    const offer = { sid: 'peer-0001', type: 'offer' as const, sdp: 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n', candidate: null };
    await b.ok('call.signal', { projectId, to: A, ...offer });
    await waitFor(() => signals(a).some((s) => s.from === B && s.sid === 'peer-0001' && s.type === 'offer'), 10_000, 'the offer on the host');
    await a.ok('call.signal', { projectId, to: B, sid: 'peer-0001', type: 'answer', sdp: 'v=0 answer', candidate: null });
    await b.ok('call.signal', { projectId, to: A, sid: 'peer-0001', type: 'candidate', sdp: null, candidate: { candidate: 'candidate:1 1 udp 2122260223 127.0.0.1 50000 typ host', sdpMid: '0', sdpMLineIndex: 0 } });
    await waitFor(() => signals(b).some((s) => s.from === A && s.type === 'answer'), 10_000, 'the answer on the guest');
    await waitFor(() => signals(a).some((s) => s.type === 'candidate'), 10_000, 'the candidate on the host');
    // nothing reached the viewer: no signal, no roster naming anyone in the call
    expect(signals(c)).toEqual([]);
    expect((await c.ok('call.view', { projectId })).view.participants).toEqual([]);
    expect(tapped.filter((f) => f.includes(A) || f.includes(B))).toEqual([]);
    // a signal to the viewer is refused like one to a device that does not exist
    expect(await b.request('call.signal', { projectId, to: C, ...offer })).toMatchObject({ ok: false, code: 'not-in-call' });

    // TURN: the guest gets credentials from the host's secret; they verify against coturn's scheme and expire
    const ice = await b.ok('call.ice', { projectId });
    expect(ice.turn).toBe('project');
    const turn = ice.iceServers.find((s) => s.urls[0]!.startsWith('turn:'))!;
    expect(turn.username).toMatch(/^\d+:[0-9a-f]{24}$/);
    expect(coturnAccepts(SECRET, turn.username!, turn.credential!, Date.now())).toBe('ok');
    expect(coturnAccepts(SECRET, turn.username!, turn.credential!, ice.expiresAt!)).toBe('expired');
    expect(ice.expiresAt! - Date.now()).toBeLessThanOrEqual(120_000);
    expect(JSON.stringify(b.events)).not.toContain(SECRET);
    expect(b.logs.join('\n')).not.toContain(SECRET);

    // the room's choices: a signed command; the guest (contributor) may not set them; captions cannot be turned on
    const bySubmit = await b.ok('project.submit', { projectId, type: 'call.choices.set', payload: { recording: true } });
    await until(async () => (await b.ok('project.commands', { projectId })).commands.some((x) => x.commandKey === bySubmit.commandKey && x.durability === 'rejected'), 10_000, 'the guest\'s choice refused');
    const captions = await a.ok('project.submit', { projectId, type: 'call.choices.set', payload: { captions: true } });
    expect([captions.durability, captions.code]).toEqual(['rejected', 'not-allowed']);
    const rec = await a.ok('project.submit', { projectId, type: 'call.choices.set', payload: { recording: true } });
    expect(rec.durability).toBe('accepted');
    await until(async () => (await b.ok('call.view', { projectId })).view.choices.recording, 10_000, 'recording allowed on the guest');
    expect((await b.ok('call.view', { projectId })).view.choicesBy.recording).toBe(owner.key.personId);
    await b.ok('call.capture', { projectId, capture: mic({ camera: true, recording: true }) });
    await until(async () => !!(await a.ok('call.view', { projectId })).view.participants.find((p) => p.deviceId === B)?.capture.recording, 10_000, 'the guest\'s recording shown on the host');

    // the viewer is given the scope (contributor): it joins and is offered to the others
    await a.ok('project.submit', { projectId, type: 'member.role.set', payload: { personId: watcher.key.personId, role: 'contributor' } });
    await until(async () => (await c.request('call.join', { projectId, capture: mic() })).ok === true, 15_000, 'the watcher joins once it may');
    await until(async () => (await b.ok('call.view', { projectId })).view.participants.length === 3, 10_000, 'three in the call on the guest');
    await b.ok('call.signal', { projectId, to: C, ...offer, sid: 'peer-0002' });
    await waitFor(() => signals(c).some((s) => s.from === B && s.sid === 'peer-0002'), 10_000, 'the offer on the watcher');

    // the scope is taken away again: the watcher's next signal is refused, and both others are told it left
    await a.ok('project.submit', { projectId, type: 'member.role.set', payload: { personId: watcher.key.personId, role: 'viewer' } });
    await waitFor(() => lefts(b).some((l) => l.deviceId === C && l.reason === 'access-removed'), 15_000, 'the guest told the watcher left');
    await waitFor(() => lefts(a).some((l) => l.deviceId === C && l.reason === 'access-removed'), 15_000, 'the host told the watcher left');
    await waitFor(() => lefts(c).some((l) => l.deviceId === C && l.reason === 'access-removed'), 15_000, 'the watcher told it was taken out');
    expect(await c.request('call.signal', { projectId, to: B, ...offer, sid: 'peer-0003' })).toMatchObject({ ok: false });
    const cv = (await c.ok('call.view', { projectId })).view;
    expect([cv.joined, cv.wanted, cv.refusal?.code]).toEqual([false, false, 'not-allowed']);
    expect(await c.request('call.ice', { projectId })).toMatchObject({ ok: true, turn: 'none' });
    expect(signals(b).some((s) => s.sid === 'peer-0003')).toBe(false);

    // the guest leaves: the host is told, and the call goes on with the owner alone
    await b.ok('call.leave', { projectId });
    await waitFor(() => lefts(a).some((l) => l.deviceId === B && l.reason === 'left'), 10_000, 'the host told the guest left');
    expect((await a.ok('call.view', { projectId })).view.participants.map((p) => p.deviceId)).toEqual([A]);
  });
});
