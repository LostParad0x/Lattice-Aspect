import { describe, expect, it } from 'vitest';
import { PROJECT_SCOPE } from '../../../../shared/collab/ids.js';
import { SYNC_LIMITS } from '../../../../shared/collab/sync.js';
import { CollabStoreError } from '../../store/paths.js';
import type { MemoryReplicaStore } from '../replica.js';
import { World, randomId, type ReplicaHandle } from './sim.js';

// Write after close (2026-11-22). The full test run reported an unhandled rejection: a replica wrote a command's state to
// its store from a transport deadline after the binding had stopped the session and closed the store. In the engine an
// unhandled rejection ends the process, so leaving a project at the wrong moment would have ended the engine. Each test
// here failed with that rejection before the fix: once stopped or closed, nothing reaches the store, and a store that
// refuses a write while the session runs is a fault the page shows, never a rejection nobody handles.

/** Runs `fn` with this file's own listener for unhandled rejections in place of the runner's, and returns what it heard. */
async function unhandledDuring(fn: () => Promise<void>): Promise<unknown[]> {
  const heard: unknown[] = [];
  const saved = process.listeners('unhandledRejection');
  process.removeAllListeners('unhandledRejection');
  const listener = (reason: unknown) => { heard.push(reason); };
  process.on('unhandledRejection', listener);
  try {
    await fn();
    // Node reports a rejection nobody handled after the microtasks run out: two turns of the event loop are enough
    for (let i = 0; i < 2; i++) await new Promise((resolve) => setImmediate(resolve));
  } finally {
    process.off('unhandledRejection', listener);
    for (const l of saved) process.on('unhandledRejection', l as (...args: unknown[]) => void);
  }
  return heard;
}

/** The store as the binding's is once closed: every write throws as package 1C's does, and each attempt is counted. */
function closeStore(store: MemoryReplicaStore, error = () => new CollabStoreError('unknown-store', 'The project store is closed.')): { writes: number } {
  const seen = { writes: 0 };
  const refuse = () => { seen.writes++; throw error(); };
  Object.assign(store, { saveMeta: refuse, replaceCopy: refuse, appendItems: refuse, putCommand: refuse, deleteCommand: refuse });
  return seen;
}

/** A host and one joined contributor on the simulated network. */
async function joined(seed: string): Promise<{ w: World; g: ReplicaHandle }> {
  const w = new World(seed);
  w.createHost(w.person('Owner'));
  const g = await w.join('guest', w.person('Guest'), 'contributor');
  return { w, g };
}

/** Submits an ordinary command and returns its key. */
const declare = (w: World, g: ReplicaHandle, name: string): string =>
  g.session.submit('resource.declare', { resourceId: randomId(w.random, 'res'), kind: 'doc', name, scopeId: PROJECT_SCOPE }).commandKey;
const durabilityOf = (g: ReplicaHandle, key: string) => g.session.commands.find((c) => c.key === key)?.durability;

/** Loses every request the guest sends the host, so a command waits for an answer that never comes. */
const loseRequestsFrom = (w: World, g: ReplicaHandle) => { w.net.filter = (c) => !(c.from === g.node.localPeer && c.kind === 'req'); };

describe('a replica writes nothing after it was stopped or closed', () => {
  it('a command still waiting when the session is stopped and its store closed: the transport giving up writes nothing', async () => {
    const { w, g } = await joined('close-stop');
    loseRequestsFrom(w, g);
    const key = declare(w, g, 'Waiting.md');
    await w.net.run(20);
    expect(durabilityOf(g, key)).toBe('sent');
    let store = { writes: -1 };
    // the binding's order: the session stopped, then its store closed
    const heard = await unhandledDuring(async () => {
      g.stopTicks();
      g.session.stop();
      g.session.close();
      store = closeStore(g.store);
      await w.net.run(SYNC_LIMITS.requestTimeoutMs + 1_000);
    });
    expect(heard).toEqual([]);
    expect(store.writes).toBe(0);
    expect(g.session.state).toBe('stopped');
    // stopping again changes nothing
    g.session.stop();
    expect(g.session.state).toBe('stopped');
  });

  it('a request whose deadline passes after close: the deadline, run from a timer, writes nothing', async () => {
    const { w, g } = await joined('close-deadline');
    loseRequestsFrom(w, g);
    const key = declare(w, g, 'Deadline.md');
    await w.net.run(20);
    expect(durabilityOf(g, key)).toBe('sent');
    let store = { writes: -1 };
    const heard = await unhandledDuring(async () => {
      g.stopTicks();
      // closed without a stop: the connection stays up, so the request waits out its deadline on the transport's timer
      g.session.close();
      store = closeStore(g.store);
      await w.net.run(SYNC_LIMITS.requestTimeoutMs + 1_000);
    });
    expect(heard).toEqual([]);
    expect(store.writes).toBe(0);
  });

  it('an answer that arrives after close is not recorded', async () => {
    const { w, g } = await joined('close-answer');
    const key = declare(w, g, 'Answered.md');
    let store = { writes: -1 };
    const heard = await unhandledDuring(async () => {
      g.stopTicks();
      g.session.close();
      store = closeStore(g.store);
      await w.net.run(2_000);
    });
    expect(heard).toEqual([]);
    expect(store.writes).toBe(0);
    // nothing recorded, in memory either: on disk it stays sent, and the next session sends the same bytes again
    expect(durabilityOf(g, key)).toBe('sent');
  });

  it('a store that refuses a write while the session runs is a fault the page shows, not an unhandled rejection', async () => {
    const { w, g } = await joined('close-refused');
    // the command's own event is held back, so its answer reaches the session through the request's continuation
    w.net.filter = (c) => !(c.to === g.node.localPeer && c.channel === 'events');
    let store = { writes: -1 };
    const heard = await unhandledDuring(async () => {
      const key = declare(w, g, 'Refused.md');
      expect(durabilityOf(g, key)).toBe('sent');
      // the store goes read-only after the command was sent: recording its answer fails
      store = closeStore(g.store, () => new CollabStoreError('read-only', 'The project store is read-only.'));
      await w.net.run(300);
    });
    g.stopTicks();
    expect(heard).toEqual([]);
    expect(store.writes).toBeGreaterThan(0);
    expect(g.session.status().lastError).toMatchObject({ code: 'replica-fault' });
    expect(g.session.status().lastError?.detail).toContain('read-only');
  });
});
