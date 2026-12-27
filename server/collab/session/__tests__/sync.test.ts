import { describe, expect, it } from 'vitest';
import { PROJECT_SCOPE } from '../../../../shared/collab/ids.js';
import { eventsFromHostSchema } from '../../../../shared/collab/sync.js';
import { dedupKeyOf } from '../../core/log.js';
import { World, copyMatchesHost, outboxSettled, randomId, seededFloat, type Faults, type ReplicaHandle } from './sim.js';

// Package 2C, synchronisation under faults: duplicate, reordered, delayed and dropped messages and acknowledgements
// converge to identical copies with no command accepted twice (A28); clock skew and commands older than the replay
// horizon (A29); work composed while partitioned survives restarts and is accepted once (A14, command half); a slow
// replica gets a snapshot, not a backlog; and eight replicas on one host with the host's queues inside their ceilings.

const ROUGH: Faults = { drop: 0.08, duplicate: 0.08, minDelayMs: 1, maxDelayMs: 40 };

const json = (bytes: Uint8Array) => JSON.parse(Buffer.from(bytes).toString('utf8')) as unknown;

function delivered(w: World, peer: string, since = 0) {
  return w.net.captured.filter((c) => c.to === peer && c.at >= since && c.channel === 'events').flatMap((c) => {
    const m = eventsFromHostSchema.safeParse(json(c.bytes));
    return m.success && m.data.t === 'deliver' ? m.data.items : [];
  });
}

/** A mix of commands a member makes: new resources, renames of its own, and an offered agent. */
function workload(w: World, h: ReplicaHandle, count: number, rnd: () => number): string[] {
  const mine: string[] = [], keys: string[] = [];
  for (let i = 0; i < count; i++) {
    const roll = rnd();
    let status;
    if (roll < 0.55 || mine.length === 0) {
      const id = randomId(w.random, 'res');
      mine.push(id);
      status = h.session.submit('resource.declare', { resourceId: id, kind: 'doc', name: `${h.name}-${i}.md`, scopeId: PROJECT_SCOPE });
    } else if (roll < 0.9) {
      status = h.session.submit('resource.update', { resourceId: mine[Math.floor(rnd() * mine.length)]!, name: `${h.name}-renamed-${i}.md` });
    } else {
      status = h.session.submit('agent.offer', { localAgentId: `agent-${i}`, label: `Agent ${i}`, runtime: 'codex' });
    }
    keys.push(status.commandKey);
  }
  return keys;
}

/**
 * Every command in the host's log by its outcome key (`<device>/<command>`), with how many events carry it. An event's
 * own key adds the command's hash, so the outcome key is taken out of it with the core's `dedupKeyOf`.
 */
function logCounts(w: World): Map<string, number> {
  const counts = new Map<string, number>();
  for (const e of w.host.log.events(0, 100_000)) if (e.commandKey) counts.set(dedupKeyOf(e.commandKey), (counts.get(dedupKeyOf(e.commandKey)) ?? 0) + 1);
  return counts;
}

describe('faults converge to one log with nothing accepted twice (A28)', () => {
  const SEEDS = 24;
  it(`over ${SEEDS} seeds of dropped, duplicated, delayed and reordered messages and lost connections`, async () => {
    const figures = { messages: 0, dropped: 0, duplicated: 0, resubscribes: 0, simulatedMs: 0 };
    for (let seed = 0; seed < SEEDS; seed++) {
      const w = new World(`a28-${seed}`);
      w.createHost(w.person('Owner'));
      const members = [await w.join('ana', w.person('Ana'), 'contributor'), await w.join('ben', w.person('Ben'), 'contributor'), await w.join('cy', w.person('Cy'), 'maintainer')];
      w.net.faults = ROUGH;
      const rnd = seededFloat(`a28-work-${seed}`);
      const keys = new Map<string, string[]>();
      for (let round = 0; round < 4; round++) {
        for (const m of members) keys.set(m.name, [...(keys.get(m.name) ?? []), ...workload(w, m, 3, rnd)]);
        w.host.submitLocal('resource.declare', { resourceId: randomId(w.random, 'res'), kind: 'doc', name: `host-${round}.md`, scopeId: PROJECT_SCOPE });
        // now and then a member's connection is lost mid-stream, with whatever was on the way
        if (rnd() < 0.5) {
          const m = members[Math.floor(rnd() * members.length)]!;
          w.net.sever(m.node.localPeer, w.hostNode.localPeer);
        }
        await w.net.run(150 + Math.floor(rnd() * 300));
      }
      w.net.faults = { drop: 0, duplicate: 0, minDelayMs: 1, maxDelayMs: 3 };
      const took = await w.net.settle(() => members.every((m) => m.session.state === 'connected' && outboxSettled(m) && copyMatchesHost(w, m)), 180_000);
      figures.simulatedMs += took;
      figures.messages += w.net.stats.messages;
      figures.dropped += w.net.stats.dropped;
      figures.duplicated += w.net.stats.duplicated;
      figures.resubscribes += members.reduce((n, m) => n + m.session.history.filter((s) => s === 'synchronising').length - 1, 0);

      const counts = logCounts(w);
      for (const m of members) {
        for (const key of keys.get(m.name)!) {
          const entry = m.session.commands.find((e) => e.key === key)!;
          // every command here is one the core accepts; each is in the log exactly once
          expect(entry.durability, `${seed} ${m.name} ${entry.type} ${JSON.stringify(entry.reason)}`).toBe('accepted');
          expect(counts.get(key)).toBe(1);
        }
      }
      expect([...counts.values()].every((n) => n === 1)).toBe(true);
      // and every member's copy is the same projection of the one log (they all see everything here)
      const copies = members.map((m) => JSON.stringify(m.session.copy?.resources.map((r) => [r.id, r.name]).sort()));
      expect(new Set(copies).size).toBe(1);
    }
    expect(figures.dropped).toBeGreaterThan(100);
    expect(figures.duplicated).toBeGreaterThan(100);
    expect(figures.resubscribes).toBeGreaterThan(0);
    console.info(`A28 figures over ${SEEDS} seeds: ${JSON.stringify(figures)}`);
  }, 120_000);
});

describe('clock skew and the replay horizon (A29)', () => {
  it('orders by arrival whatever the clocks say, and refuses a command older than the horizon without running it', async () => {
    const w = new World('a29');
    // a generation of a minute rather than a day, so the test moves less simulated time; the rule is the same
    w.createHost(w.person('Owner'), { limits: { basisGenerationMs: 60_000 } });
    const ahead = await w.join('ahead', w.person('Ahead'), 'contributor');
    const behind = await w.join('behind', w.person('Behind'), 'contributor');
    ahead.skewMs = 20 * 60_000;
    behind.skewMs = -20 * 60_000;
    const a = ahead.session.submit('resource.declare', { resourceId: randomId(w.random, 'res'), kind: 'doc', name: 'first.md', scopeId: PROJECT_SCOPE });
    await w.net.settle(() => outboxSettled(ahead));
    const b = behind.session.submit('resource.declare', { resourceId: randomId(w.random, 'res'), kind: 'doc', name: 'second.md', scopeId: PROJECT_SCOPE });
    await w.net.settle(() => outboxSettled(behind));
    const events = w.host.log.events(0, 1000);
    const ea = events.find((e) => e.commandKey && dedupKeyOf(e.commandKey) === a.commandKey)!, eb = events.find((e) => e.commandKey && dedupKeyOf(e.commandKey) === b.commandKey)!;
    expect(eb.seq).toBeGreaterThan(ea.seq); // arrival order
    expect(eb.issuedAt).toBeLessThan(ea.issuedAt); // although the clocks say the other way round

    // a member goes offline with two commands: one the host took (its answer lost), one it never saw
    const late = await w.join('late', w.person('Late'), 'contributor');
    const basisBefore = w.host.basis();
    const taken = late.session.submit('resource.declare', { resourceId: randomId(w.random, 'res'), kind: 'doc', name: 'taken.md', scopeId: PROJECT_SCOPE });
    await w.net.settle(() => logCounts(w).has(taken.commandKey), 10_000, 1);
    w.net.partition(late.node.localPeer, w.hostNode.localPeer);
    expect(late.session.commands.find((e) => e.key === taken.commandKey)!.durability).toBe('sent');
    const unseen = late.session.submit('resource.declare', { resourceId: randomId(w.random, 'res'), kind: 'doc', name: 'unseen.md', scopeId: PROJECT_SCOPE });
    expect(unseen.durability).toBe('local');
    // two generations pass on the host's clock: commands signed before them are past the horizon
    for (let g = 0; g < 2; g++) {
      w.host.submitLocal('resource.declare', { resourceId: randomId(w.random, 'res'), kind: 'doc', name: `gen-${g}.md`, scopeId: PROJECT_SCOPE });
      await w.net.run(w.host.limits.basisGenerationMs + 1000);
    }
    expect(w.host.basis()).toBe(basisBefore + 2);
    w.net.heal(late.node.localPeer, w.hostNode.localPeer);
    await w.net.settle(() => late.session.state === 'connected' && outboxSettled(late), 120_000);
    // the one the host took is accepted, once; the one it never saw is refused as too old and kept as a draft
    expect(late.session.commands.find((e) => e.key === taken.commandKey)!.durability).toBe('accepted');
    const draft = late.session.commands.find((e) => e.key === unseen.commandKey)!;
    expect(draft).toMatchObject({ durability: 'rejected', reason: { code: 'too-old' } });
    expect((draft.payload as { name: string }).name).toBe('unseen.md');
    const counts = logCounts(w);
    expect(counts.get(taken.commandKey)).toBe(1);
    expect(counts.has(unseen.commandKey)).toBe(false);
    expect(late.session.status().drafts).toBe(1);
    // a command made now carries the new basis and is taken
    const fresh = late.session.submit('resource.declare', { resourceId: randomId(w.random, 'res'), kind: 'doc', name: 'fresh.md', scopeId: PROJECT_SCOPE });
    await w.net.settle(() => outboxSettled(late));
    expect(late.session.commands.find((e) => e.key === fresh.commandKey)!.durability).toBe('accepted');
  }, 60_000);
});

describe('work composed while partitioned survives restarts and is accepted once (A14, command half)', () => {
  it('keeps pending state honest through partition, restarts of every installation, and reconnection', async () => {
    const w = new World('a14');
    w.createHost(w.person('Owner'));
    const p = await w.join('p', w.person('Pat'), 'contributor');
    const q = await w.join('q', w.person('Quinn'), 'contributor');
    // one command whose answer is lost on the way back: the host took it, the replica cannot know
    const inFlight = p.session.submit('resource.declare', { resourceId: randomId(w.random, 'res'), kind: 'doc', name: 'in-flight.md', scopeId: PROJECT_SCOPE });
    await w.net.settle(() => logCounts(w).has(inFlight.commandKey), 10_000, 1);
    for (const m of [p, q]) w.net.partition(m.node.localPeer, w.hostNode.localPeer);
    const composed = new Map<string, string[]>();
    for (const m of [p, q]) {
      composed.set(m.name, [0, 1, 2].map((i) => m.session.submit('resource.declare', { resourceId: randomId(w.random, 'res'), kind: 'doc', name: `${m.name}-offline-${i}.md`, scopeId: PROJECT_SCOPE }).commandKey));
    }
    await w.net.run(3000);
    const honest = (m: ReplicaHandle) => {
      const s = m.session.status();
      for (const key of composed.get(m.name)!) expect(s.commands.find((c) => c.commandKey === key)!.durability).toBe('local');
      return s;
    };
    expect(honest(p).pending).toEqual({ saved: 3, sent: 1 });
    expect(honest(q).pending).toEqual({ saved: 3, sent: 0 });
    expect(p.session.commands.find((e) => e.key === inFlight.commandKey)!.durability).toBe('sent');

    // every installation restarts from its store before the partition heals
    w.restartReplica('p');
    w.restartReplica('q');
    w.restartHost();
    for (const m of [p, q]) w.net.partition(m.node.localPeer, w.hostNode.localPeer);
    await w.net.run(3000);
    const p2 = w.replicas.get('p')!, q2 = w.replicas.get('q')!;
    expect(honest(p2).pending).toEqual({ saved: 3, sent: 1 });
    expect(honest(q2).pending).toEqual({ saved: 3, sent: 0 });
    expect(p2.session.state).toBe('waiting-for-host');

    w.net.healAll();
    await w.net.settle(() => [p2, q2].every((m) => m.session.state === 'connected' && outboxSettled(m) && copyMatchesHost(w, m)), 120_000);
    const counts = logCounts(w);
    for (const m of [p2, q2]) for (const key of composed.get(m.name)!) {
      expect(m.session.commands.find((e) => e.key === key)!.durability).toBe('accepted');
      expect(counts.get(key)).toBe(1);
    }
    expect(counts.get(inFlight.commandKey)).toBe(1);
    expect(p2.session.commands.find((e) => e.key === inFlight.commandKey)!.durability).toBe('accepted');
  }, 60_000);
});

describe('bounded queues', () => {
  it('a replica that stops acknowledging gets a fresh snapshot, never an unbounded backlog, and catches up', async () => {
    const ceiling = 50;
    const w = new World('slow');
    w.createHost(w.person('Owner'), { limits: { memberQueueItems: ceiling } });
    const slow = await w.join('slow', w.person('Slow'), 'viewer');
    const joinedAt = w.net.clock.now;
    w.net.filter = (c) => !(c.from === slow.node.localPeer && c.channel === 'events');
    for (let i = 0; i < 300; i++) w.host.submitLocal('resource.declare', { resourceId: randomId(w.random, 'res'), kind: 'doc', name: `bulk-${i}.md`, scopeId: PROJECT_SCOPE });
    await w.net.run(5000);
    const status = w.host.status();
    expect(status.queues.maxQueued).toBeLessThanOrEqual(ceiling);
    expect(status.queues.queued).toBeLessThanOrEqual(ceiling);
    w.net.filter = null;
    await w.net.settle(() => copyMatchesHost(w, slow) && slow.session.state === 'connected', 60_000);
    const items = delivered(w, slow.node.localPeer, joinedAt);
    const events = items.filter((i) => i.k === 'event').length, snapshots = items.filter((i) => i.k === 'snap-begin').length;
    expect(snapshots).toBeGreaterThanOrEqual(1);
    expect(events).toBeLessThan(300);
    expect(w.host.status().queues.maxQueued).toBeLessThanOrEqual(ceiling);
  }, 60_000);

  it('a member sending faster than its rate is refused for a moment and its commands still go through, in order', async () => {
    const w = new World('rate');
    w.createHost(w.person('Owner'), { limits: { commandsPerSecond: 2, commandBurst: 3 } });
    const m = await w.join('fast', w.person('Fast'), 'contributor');
    const keys = workload(w, m, 12, seededFloat('rate'));
    await w.net.settle(() => outboxSettled(m), 60_000);
    expect(keys.every((k) => m.session.commands.find((e) => e.key === k)!.durability === 'accepted')).toBe(true);
    const order = w.host.log.events(0, 1000).flatMap((e) => (e.commandKey && keys.includes(dedupKeyOf(e.commandKey)) ? [dedupKeyOf(e.commandKey)] : []));
    expect(order).toEqual(keys);
  }, 60_000);

  it('eight replicas on one host with a mixed workload stay consistent within the queue ceiling', async () => {
    const w = new World('eight', { drop: 0.02, duplicate: 0.02, minDelayMs: 1, maxDelayMs: 20 });
    w.createHost(w.person('Owner'));
    const started = performance.now();
    const members: ReplicaHandle[] = [];
    for (let i = 0; i < 8; i++) members.push(await w.join(`m${i}`, w.person(`Member ${i}`), i % 4 === 3 ? 'reviewer' : 'contributor'));
    const joinedMs = w.net.clock.now;
    const before = { ...w.net.stats };
    const rnd = seededFloat('eight-work');
    let commands = 0;
    for (let round = 0; round < 5; round++) {
      for (const m of members) {
        if (m.session.copy?.members.find((x) => x.personId === m.person.key.personId)?.role === 'reviewer') {
          m.session.setPresence(rnd() < 0.5 ? 'active' : 'away');
          continue;
        }
        workload(w, m, 4, rnd);
        commands += 4;
        m.session.setPresence('active', { scopeId: PROJECT_SCOPE, resourceId: null });
      }
      w.host.submitLocal('resource.declare', { resourceId: randomId(w.random, 'res'), kind: 'doc', name: `round-${round}.md`, scopeId: PROJECT_SCOPE });
      await w.net.run(200);
    }
    w.net.faults = { drop: 0, duplicate: 0, minDelayMs: 1, maxDelayMs: 3 };
    const took = await w.net.settle(() => members.every((m) => outboxSettled(m) && copyMatchesHost(w, m)), 180_000);
    const wallMs = Math.round(performance.now() - started);
    for (const m of members) expect(m.session.commands.every((e) => e.durability === 'accepted')).toBe(true);
    const counts = logCounts(w);
    expect([...counts.values()].every((n) => n === 1)).toBe(true);
    const status = w.host.status();
    expect(status.queues.maxQueued).toBeLessThanOrEqual(status.queues.ceiling);
    expect(status.peers.every((p) => p.phase === 'live')).toBe(true);
    const figures = {
      replicas: 8, commands, events: w.host.state.head.seq, maxQueued: status.queues.maxQueued, ceiling: status.queues.ceiling,
      messages: w.net.stats.messages - before.messages, bytes: w.net.stats.bytes - before.bytes, dropped: w.net.stats.dropped - before.dropped,
      simulatedSettleMs: took, simulatedWorkloadMs: w.net.clock.now - joinedMs, wallMs,
    };
    console.info(`Eight replicas: ${JSON.stringify(figures)}`);
  }, 120_000);
});
