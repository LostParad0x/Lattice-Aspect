import { afterEach, describe, expect, it } from 'vitest';
import { Caps, LOOPBACK_LAN, TestEngine, declare, makeDevice, makePerson, stopAll, testRoot, waitFor } from './harness.js';

/**
 * Write after close (2026-11-22): a member leaves a project while a command waits for the host's answer. The binding stops
 * the session, detaches the project's transport and closes its store; the request the session sent is still waiting on the
 * peer node, and when it gives up (the node stops, or the request's deadline passes) the session's continuation used to
 * write the command's state to the closed store, an unhandled rejection that ends the engine process. This failed with
 * that rejection before the fix.
 *
 * Caps: at most 2 libp2p nodes in this file (Caps; it makes 2), no engine process, everything stopped in afterEach even
 * on failure, the test limited by its timeout, only 127.0.0.1 listened on, nearby discovery a stand-in that sends nothing.
 */

const caps = new Caps(2);
const held: Array<() => void> = [];
afterEach(async () => {
  for (const release of held.splice(0)) release();
  await stopAll();
}, 30_000);

const REQUEST_MS = 2_500;

describe('leaving a project with a command in flight', () => {
  it('writes nothing to the closed store when the waiting request gives up, so nothing goes unhandled', { timeout: 60_000 }, async () => {
    const owner = makePerson('Owner'), guest = makePerson('Guest');
    const ownerDev = await makeDevice(owner), guestDev = await makeDevice(guest);
    const a = await TestEngine.start('host', testRoot('inflight-a'), caps);
    const b = await TestEngine.start('guest', testRoot('inflight-b'), caps, { sessionLimits: { dialBackoffMs: 200, dialBackoffMaxMs: 1_500, stallMs: 2_000, requestTimeoutMs: REQUEST_MS } });
    for (const e of [a, b]) await e.ok('net.configure', LOOPBACK_LAN);
    await a.provide(ownerDev);
    await b.provide(guestDev);
    const { projectId } = await a.ok('project.create', { name: 'In flight' });
    const inv = await a.ok('project.invite', { projectId, role: 'contributor', internet: false });
    await b.ok('project.join', { text: inv.text });
    await waitFor(() => b.replica(projectId).state === 'connected', 20_000, 'joined');

    // the host takes the guest's next requests and never answers them (released after the test)
    const host = a.host_(projectId) as unknown as { onControlRequest: (peer: string, body: Uint8Array) => Uint8Array | Promise<Uint8Array> };
    host.onControlRequest = () => new Promise<Uint8Array>((resolve) => { held.push(() => resolve(new Uint8Array())); });
    const cmd = await b.ok('project.submit', declare(projectId, 'Waiting.md'));
    await waitFor(() => b.replica(projectId).commands.find((c) => c.key === cmd.commandKey)?.durability === 'sent' && held.length > 0, 10_000, 'the command sent and waiting');

    const heard: unknown[] = [];
    const saved = process.listeners('unhandledRejection');
    process.removeAllListeners('unhandledRejection');
    const listener = (reason: unknown) => { heard.push(reason); };
    process.on('unhandledRejection', listener);
    try {
      expect(await b.ok('project.leave', { projectId })).toMatchObject({ left: true });
      // past the request's deadline, whichever way the transport gives up on it
      await new Promise((resolve) => setTimeout(resolve, REQUEST_MS + 1_500));
    } finally {
      process.off('unhandledRejection', listener);
      for (const l of saved) process.on('unhandledRejection', l as (...args: unknown[]) => void);
    }
    expect(heard).toEqual([]);
    // the guest's engine still answers, and said nothing went wrong
    expect(await b.ok('project.list', {})).toMatchObject({ projects: [expect.objectContaining({ projectId, active: false, open: false })] });
    expect(b.events.filter((e) => e.event === 'collab-error')).toEqual([]);
  });
});
