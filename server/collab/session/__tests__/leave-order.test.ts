import { describe, expect, it } from 'vitest';
import { World, outboxSettled, randomId } from './sim.js';
import { PROJECT_SCOPE } from '../../../../shared/collab/ids.js';

/**
 * Package W1, package 7B's finding fixed in the replica: a member's own command that the host accepted and that itself
 * ended the member's access (a leave) is recorded as accepted on the member's device, whichever arrives first, the host's
 * access-removed notice or the command's answer. Another command waiting behind it is refused for the removal, as before.
 *
 * Deterministic: the simulated network with every message taking exactly the same time, so messages arrive in the order
 * they were sent. The host sends the notice while it handles the command, before the answer leaves, so the first order
 * is the one 7B saw; the second order loses the notice, so the answer arrives first and the removal is learnt afterwards
 * (from the host's refusal when the member's device asks again).
 */

const EVEN = { drop: 0, duplicate: 0, minDelayMs: 2, maxDelayMs: 2 };

async function leaving(seed: string, loseNotice: boolean) {
  const w = new World(seed, EVEN);
  w.createHost(w.person('Owner'));
  const M = await w.join('member', w.person('Member'), 'contributor');
  await w.net.run(1000);
  const member = M.node.localPeer, host = w.hostNode.localPeer;
  if (loseNotice) w.net.filter = (c) => !(c.from === host && c.to === member && c.kind === 'msg' && c.channel === 'control' && Buffer.from(c.bytes).toString('utf8').includes('access-removed'));
  const since = w.net.captured.length;
  const leave = M.session.submit('member.leave', {});
  // queued behind the leave: refused for the removal, never sent as the member's after it
  const after = M.session.submit('resource.declare', { resourceId: randomId(w.random, 'res'), kind: 'doc', name: 'After leaving.md', scopeId: PROJECT_SCOPE });
  await w.net.settle(() => M.session.state === 'access-removed' && outboxSettled(M), 60_000);
  const toMember = w.net.captured.slice(since).filter((c) => c.from === host && c.to === member && c.channel === 'control');
  return { w, M, leave, after, toMember };
}

describe('a member\'s own leave, on its own device (package W1)', () => {
  it('the notice before the answer: the leave is accepted, the command behind it refused', async () => {
    const { w, M, leave, after, toMember } = await leaving('w1-leave-notice-first', false);
    // the order 7B found: the access-removed notice left the host before the command's answer
    const notice = toMember.findIndex((c) => c.kind === 'msg' && Buffer.from(c.bytes).toString('utf8').includes('access-removed'));
    const answer = toMember.findIndex((c) => c.kind === 'res');
    expect(notice).toBeGreaterThanOrEqual(0);
    expect(answer).toBeGreaterThan(notice);
    expect(M.session.commands.find((e) => e.key === leave.commandKey)).toMatchObject({ durability: 'accepted', reason: null });
    expect(M.session.commands.find((e) => e.key === after.commandKey)).toMatchObject({ durability: 'rejected', reason: { code: 'not-member' } });
    expect(w.host.status().members.find((m) => m.personId === M.person.key.personId)?.status).not.toBe('active');
    expect(w.host.state.resources).toEqual({});
    await w.net.run(5000);
    expect(w.net.link(M.node.localPeer, w.hostNode.localPeer)).toBeUndefined();
  }, 60_000);

  it('the answer before the notice: the leave is accepted, the command behind it refused', async () => {
    const { w, M, leave, after, toMember } = await leaving('w1-leave-answer-first', true);
    expect(toMember.some((c) => c.kind === 'msg' && Buffer.from(c.bytes).toString('utf8').includes('access-removed'))).toBe(false);
    expect(M.session.commands.find((e) => e.key === leave.commandKey)).toMatchObject({ durability: 'accepted', reason: null });
    expect(M.session.commands.find((e) => e.key === after.commandKey)).toMatchObject({ durability: 'rejected' });
    expect(M.session.status().lastError?.code).toBe('not-member');
    expect(w.host.state.resources).toEqual({});
  }, 60_000);
});
