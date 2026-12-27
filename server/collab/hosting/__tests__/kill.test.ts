import { describe, expect, it } from 'vitest';
import type { MoveStep } from '../../../../shared/collab/hosting.js';
import { HostingWorld, type Install } from './world.js';

/**
 * Package 7A: "Move hosting" from A to B with C connected, with the process of one of them killed at each step of the
 * state machine and started again from its stores two seconds later. Whatever the step, the result is the same: one host
 * at every moment (B at the end), every command C made accepted exactly once (none lost, none twice), C following B, and
 * A retired, also after another restart. C keeps making changes before, during and after the move.
 */

type Side = 'source' | 'destination';
const stepOf = (i: Install, side: Side): MoveStep | null => {
  const r = i.hostingStore.load();
  return (side === 'source' ? r?.source?.step : r?.destination?.step) ?? null;
};

const CASES: Array<{ name: string; who: 'A' | 'B'; side: Side; step: MoveStep }> = [
  { name: 'A while checking the destination', who: 'A', side: 'source', step: 'preflight' },
  { name: 'A while copying the project', who: 'A', side: 'source', step: 'transferring' },
  { name: 'A after the destination verified its copy', who: 'A', side: 'source', step: 'verified' },
  { name: 'A after writing its fence', who: 'A', side: 'source', step: 'fenced' },
  { name: 'B while taking the copy', who: 'B', side: 'destination', step: 'transferring' },
  { name: 'B after verifying its copy', who: 'B', side: 'destination', step: 'verified' },
  { name: 'B after accepting hosting, before opening as host', who: 'B', side: 'destination', step: 'accepted' },
  { name: 'A after B accepted', who: 'A', side: 'source', step: 'retired' },
];

async function moveWithKill(seed: string, kill: (typeof CASES)[number] | null, faults = false) {
  const w = new HostingWorld(seed, faults ? { drop: 0.03, duplicate: 0.03, minDelayMs: 1, maxDelayMs: 8 } : undefined);
  const owner = w.person('Owner'), guest = w.person('Guest');
  w.addDevice(owner);
  w.create('A', owner);
  await w.second('B', owner, 1, 'A');
  await w.join('C', guest, 'contributor', 'A');
  await w.ready('B');
  const A = w.get('A'), B = w.get('B'), C = w.get('C');
  // a project with some history, and the standby holding part of it
  for (let n = 0; n < 6; n++) w.declare('C', `before ${n}`);
  await w.net.settle(() => C.hn.replica!.commands.every((c) => c.durability === 'accepted'), 30_000);

  // C keeps working all through: a change every 400 ms for the next 12 s of simulated time
  let made = 0;
  const stopWork = w.net.every(400, () => {
    if (made >= 30 || !C.up || !C.hn.replica) return;
    try { w.declare('C', `work ${made++}`); } catch { /* not joined at this instant */ }
  });

  const moved = await w.drive(A.hn.moveTo(B.node.localPeer));
  expect(moved.ok).toBe(true);
  if (kill) {
    const victim = w.get(kill.who);
    await w.net.settle(() => stepOf(victim, kill.side) === kill.step, 60_000, 5);
    w.kill(kill.who);
    await w.net.run(2000);
    w.boot(kill.who);
  }
  await w.net.settle(() => made >= 30, 60_000);
  stopWork();
  const a = () => w.get('A'), b = () => w.get('B');
  await w.net.settle(() => b().hn.role === 'host' && a().hn.role === 'retired' && C.hn.replica?.state === 'connected' && C.hn.replica.hostPeer === B.node.localPeer
    && C.hn.replica.commands.every((c) => c.durability === 'accepted'), 120_000);

  expect(w.twoHosts).toEqual([]);
  expect(w.host().name).toBe('B');
  expect(b().hn.host!.state.authority).toMatchObject({ epoch: 2, hostDeviceId: B.node.localPeer });
  // every command C made, accepted exactly once in the new host's log
  const counts = w.keyCounts('B');
  const mine = C.hn.replica!.commands.filter((c) => c.type === 'resource.declare');
  expect(mine.length).toBe(36);
  for (const c of mine) expect(counts.get(c.key)).toBe(1);
  // nothing twice at all
  for (const n of counts.values()) expect(n).toBe(1);
  // the old host stays retired after a restart, and follows B
  w.restart('A');
  await w.net.settle(() => a().hn.replica?.state === 'connected', 30_000);
  expect(a().hn.role).toBe('retired');
  expect(a().hn.host).toBeNull();
  expect(w.host().name).toBe('B');
  // a change after all of it still lands once
  const last = w.declare('C', 'last') as { commandKey: string };
  await w.net.settle(() => C.hn.replica!.commands.find((c) => c.key === last.commandKey)?.durability === 'accepted', 30_000);
  expect(w.keyCounts('B').get(last.commandKey)).toBe(1);
  return w;
}

describe('moving hosting with a process killed at each step', () => {
  for (const c of CASES) {
    it(`survives killing ${c.name}`, { timeout: 60_000 }, async () => {
      await moveWithKill(`kill-${c.who}-${c.step}`, c);
    });
  }

  it('moves with no kill over a lossy network (3% dropped, 3% duplicated)', { timeout: 60_000 }, async () => {
    await moveWithKill('lossy-move', null, true);
  });

  it('survives killing B after verifying its copy over a lossy network', { timeout: 60_000 }, async () => {
    await moveWithKill('lossy-kill', CASES[5]!, true);
  });
});
