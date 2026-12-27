import { afterEach, describe, expect, it, vi } from 'vitest';
import { addressKind } from '../../reach/addresses.js';
import { packInviteCode, readInviteCode } from '../../projects/compact.js';
import { parseInvitationText } from '../../session/invitation.js';
import { StandInRouter } from '../../reach/__tests__/standin-router.js';
import { CODE_ANSWER_MS, CODE_COMPARE_SLOTS, decodeAnswer } from '../invite-code.js';
import type * as InviteCode from '../invite-code.js';

type InviteCodeModule = typeof InviteCode;

// Every constant-time comparison of a proof, with when it was made, so the test can see the work the host did for each
// code and when that work ended (the engines run in this process, so they use this module).
const compared = vi.hoisted(() => ({ at: [] as number[] }));
vi.mock('../invite-code.js', async (original) => {
  const real = await original<InviteCodeModule>();
  return { ...real, sameProof: (a: Uint8Array, b: Uint8Array) => { compared.at.push(performance.now()); return real.sameProof(a, b); } };
});
import { Caps, LOOPBACK_LAN, TestEngine, everything, freePort, makeDevice, makePerson, stopAll, testRoot, waitFor } from './harness.js';

/**
 * Package Z3: the short invite code with two real engines in process and a stand-in router on loopback that really
 * forwards. The code carries only where to reach the host and a secret; the joiner learns everything else from the host,
 * after both have proved they know it.
 *
 * What it proves: a guest given nothing but the code (28 characters) reads the invitation from the host through the
 * router's forwarded port, sees the right project and inviter, and joins; a used code, a wrong one and an expired one are
 * each refused in the same words as one that never existed, the host taking the same time to answer each; a device at the
 * code's address that does not hold the secret cannot pose as the host, and learns nothing of the secret.
 *
 * Caps: at most 5 libp2p nodes (Caps), 3 at once; one stand-in router (closed in afterEach); only 127.0.0.1; nearby
 * discovery a stand-in; no PowerShell; no request to a real router.
 */

const caps = new Caps(5);
const routers: StandInRouter[] = [];
afterEach(async () => { await stopAll(); for (const r of routers.splice(0)) await r.close(); }, 30_000);
const classifyAddress = (a: string) => (a === '127.0.0.1' ? 'public' as const : addressKind(a));
const firewall = async () => 'profile=Private\nenabled=True\n';

describe('the short invite code', () => {
  it('a guest given only the code joins through the router; used, wrong and expired codes read as unknown, in the same time', { timeout: 120_000 }, async () => {
    const r = await StandInRouter.start({ pcp: true, forward: true, external: '127.0.0.1' });
    routers.push(r);
    const shift = { ms: 0 };
    const owner = makePerson('Owner'), guest = makePerson('Guest');
    const a = await TestEngine.start('host', testRoot('z3a'), caps, { portMapper: r.deps(), classifyAddress, firewall, now: () => Date.now() + shift.ms });
    const b = await TestEngine.start('guest', testRoot('z3b'), caps, { portMapper: null });
    await a.ok('net.configure', { ...LOOPBACK_LAN, map: true, members: true });
    await b.ok('net.configure', LOOPBACK_LAN);
    const ownerDev = await makeDevice(owner);
    await a.provide(ownerDev);
    await b.provide(await makeDevice(guest));
    const { projectId } = await a.ok('project.create', { name: 'Garden plans' });
    const inv = await a.ok('project.invite', { projectId, role: 'contributor', internet: false, inviteCode: true });
    const code = inv.inviteCode!;
    expect(code).toMatch(/^([0-9A-HJKMNP-TV-Z]{4}-){6}[0-9A-HJKMNP-TV-Z]{4}$/);
    expect(code.replace(/-/g, '')).toHaveLength(28);
    const status = await a.ok('net.status', {});
    const ext = r.mapping(Number(/\/tcp\/(\d+)/.exec(status.listen[0]!)![1]))!.externalPort;
    const read = readInviteCode(code);
    expect(read && read.ok && read.endpoints).toEqual([{ ip: '127.0.0.1', port: ext }]);

    // nothing but the code goes to the guest
    const fetched = await b.ok('invitation.fetch', { code: code.toLowerCase().replace(/-/g, ' ') });
    const parsed = parseInvitationText(fetched.text, Date.now());
    if (!parsed.ok) throw new Error('the fetched invitation does not read');
    expect(parsed.payload).toMatchObject({ projectId, projectLabel: 'Garden plans', role: 'contributor', inviter: { personId: owner.key.personId, deviceId: ownerDev.device.deviceId }, host: { peerId: ownerDev.device.deviceId } });
    expect(parsed.payload.code).toBe(inv.code);
    expect(r.forwarded).toBeGreaterThan(0);
    await b.ok('project.join', { text: fetched.text });
    await waitFor(() => b.replica(projectId).state === 'connected', 20_000, 'the guest connected');

    // three refusals: the code once used, a code with another secret at the same address, an expired one; each the same
    // words, each answered by the host after the same delay. What protects the codes is the host's side: whatever the
    // code, the same comparisons, all done within the fixed delay, and the answer sent when the delay ends, never sooner.
    // That is what is checked, at the host. The guest's own round trip (its scrypt, the dial through the router, the
    // channel) is measured too, but only as at least the delay: on a loaded PC its spread is the guest's and the
    // machine's, not the host's (1,040 ms in one full check on 2026-11-25, with a 400 ms tolerance).
    const host = a.internals as unknown as { onCode(peer: string, body: Uint8Array): Promise<Uint8Array> };
    const answering = host.onCode.bind(host);
    const seen: Array<{ ok: boolean | undefined; compares: number; workMs: number; answerMs: number }> = [];
    host.onCode = async (peer, body) => {
      const from = compared.at.length, t0 = performance.now();
      const out = await answering(peer, body);
      const answerMs = performance.now() - t0, mine = compared.at.slice(from);
      seen.push({ ok: decodeAnswer(out)?.ok, compares: mine.length, workMs: mine.length ? mine[mine.length - 1]! - t0 : 0, answerMs });
      return out;
    };
    const timed = async (c: string) => { const t = Date.now(); const out = await b.request('invitation.fetch', { code: c }); return { out, ms: Date.now() - t }; };
    const used = await timed(code);
    const wrong = await timed(packInviteCode([{ ip: '127.0.0.1', port: ext }], new Uint8Array(10).fill(9))!);
    const inv2 = await a.ok('project.invite', { projectId, role: 'viewer', internet: false, inviteCode: true, lifetimeMs: 60_000 });
    shift.ms = 2 * 60_000;
    const expired = await timed(inv2.inviteCode!);
    for (const x of [used, wrong, expired]) expect(x.out).toEqual({ ok: false, code: 'invitation-unknown', message: 'That invite code does not lead to an open invitation. Check it, or ask for a new one.' });
    for (const x of [used, wrong, expired]) expect(x.ms).toBeGreaterThanOrEqual(CODE_ANSWER_MS);
    // the host answered each of the three once, as a refusal, after comparing the attempt against the same number of
    // codes (the open ones, padded with stand-ins: none is open here, so all stand-ins)
    expect(seen.map((s) => [s.ok, s.compares])).toEqual([[false, CODE_COMPARE_SLOTS], [false, CODE_COMPARE_SLOTS], [false, CODE_COMPARE_SLOTS]]);
    for (const s of seen) {
      // the work was over well inside the delay, so the delay and not the work decided when the answer went
      expect(s.workMs).toBeLessThan(CODE_ANSWER_MS);
      // and no answer went before the delay (less a little: Node starts a timer from the time its loop last read, which
      // can be some milliseconds behind this clock; an answer that skipped the delay would come in a few)
      expect(s.answerMs).toBeGreaterThanOrEqual(CODE_ANSWER_MS - 25);
      // nor long after it: the spread below allows 400 ms, more than the delay itself, so a path that waited 150 ms more
      // for one kind of code is caught here (measured at the host: 301 to 316 ms alone and beside other tests)
      expect(s.answerMs).toBeLessThan(CODE_ANSWER_MS + 150);
    }
    // the host's own answer times differ only by how late its timer fired: a path that waited longer for one kind of code
    // (a deliberate delay, a lookup of a used code) would show here
    const hostTimes = seen.map((s) => s.answerMs);
    console.log(`[invite-code timing] host ${JSON.stringify(hostTimes.map(Math.round))} ms, work ${JSON.stringify(seen.map((s) => Math.round(s.workMs)))} ms, guest ${JSON.stringify([used.ms, wrong.ms, expired.ms])} ms`);
    expect(Math.max(...hostTimes) - Math.min(...hostTimes)).toBeLessThan(400);
  });

  it('a device at the code\'s address that does not hold the secret cannot pose as the host, and learns nothing of it', { timeout: 60_000 }, async () => {
    const real = await TestEngine.start('host', testRoot('z3c'), caps, { portMapper: null });
    const port = await freePort();
    await real.ok('net.configure', { ...LOOPBACK_LAN, lan: { listen: [`/ip4/127.0.0.1/tcp/${port}`], allowWildcard: false } });
    await real.provide(await makeDevice(makePerson('Owner')));
    const { projectId } = await real.ok('project.create', { name: 'Plan' });
    const inv = await real.ok('project.invite', { projectId, role: 'contributor', internet: false, inviteCode: true });
    const secret = (readInviteCode(inv.inviteCode!) as { secret: Uint8Array }).secret;
    // another device (with a project and an open invitation of its own, so it lets strangers in) at another address
    const impostor = await TestEngine.start('impostor', testRoot('z3d'), caps, { portMapper: null });
    const iport = await freePort();
    await impostor.ok('net.configure', { ...LOOPBACK_LAN, lan: { listen: [`/ip4/127.0.0.1/tcp/${iport}`], allowWildcard: false } });
    await impostor.provide(await makeDevice(makePerson('Impostor')));
    const own = await impostor.ok('project.create', { name: 'Lure' });
    await impostor.ok('project.invite', { projectId: own.projectId, role: 'contributor', internet: false, inviteCode: true });
    const guest = await TestEngine.start('guest', testRoot('z3e'), caps, { portMapper: null });
    await guest.ok('net.configure', LOOPBACK_LAN);
    await guest.provide(await makeDevice(makePerson('Guest')));
    // the real code's secret, pointing at the impostor (as a code changed on its way, or an address now someone else's)
    const pointed = packInviteCode([{ ip: '127.0.0.1', port: iport }], secret)!;
    expect(await guest.request('invitation.fetch', { code: pointed })).toMatchObject({ ok: false, code: 'invitation-unknown' });
    expect(guest.internals.runtimes.size).toBe(0);
    const hex = Buffer.from(secret).toString('hex'), b64 = Buffer.from(secret).toString('base64url');
    for (const e of [impostor, guest]) { const all = everything(e); expect(all.includes(hex) || all.includes(b64)).toBe(false); }
    // and the real code still works at the real address
    expect(await guest.request('invitation.fetch', { code: inv.inviteCode! })).toMatchObject({ ok: true });
  });
});
