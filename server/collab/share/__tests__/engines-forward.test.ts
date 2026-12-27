import { afterEach, describe, expect, it } from 'vitest';
import type { CollabEvent } from '../../../../shared/collab/ipc.js';
import { Caps, LOOPBACK_LAN, makeDevice, makePerson, testRoot, waitFor } from '../../binding/__tests__/harness.js';
import { encodeFrame, type FrameHeader } from '../wire.js';
import { ShareTestEngine, stopAll, until } from './harness.js';

/**
 * An offered terminal between two members, through the project's host (package 6B): members reach each other only
 * through the host, which checks every frame it passes. The terminal runs on one member's device and another member
 * watches and types. Without a grant the host passes nothing (a watch is answered "not allowed" and never reaches the
 * device that runs it); a member who names someone else as the sender is refused; with the grants, output and input go
 * through, the input attributed to the member who typed as the host authenticated them; when the device that runs it
 * leaves, the watcher is told.
 *
 * Caps: at most 6 libp2p nodes in this file (makes 3), no engine process, every engine stopped in afterEach even on
 * failure, the test limited by its timeout, 127.0.0.1 only, no multicast (nearby is a stand-in that sends nothing).
 */

const caps = new Caps(6);
afterEach(async () => { await stopAll(); }, 30_000);

describe('an offered terminal between two members, through the host', () => {
  it('the host passes only what the grants allow, stamped with who sent it', { timeout: 180_000 }, async () => {
    const owner = makePerson('Owner'), runner = makePerson('Runner'), watcher = makePerson('Watcher');
    const [ownerDev, runnerDev, watcherDev] = await Promise.all([makeDevice(owner), makeDevice(runner), makeDevice(watcher)]);
    const a = await ShareTestEngine.start('fw-host', testRoot('fw-a'), caps);
    const b = await ShareTestEngine.start('fw-runner', testRoot('fw-b'), caps);
    const c = await ShareTestEngine.start('fw-watcher', testRoot('fw-c'), caps);
    for (const e of [a, b, c]) await e.ok('net.configure', LOOPBACK_LAN);
    await a.provide(ownerDev);
    await b.provide(runnerDev);
    await c.provide(watcherDev);
    const { projectId } = await a.ok('project.create', { name: 'Field station' });
    for (const e of [b, c]) {
      const inv = await a.ok('project.invite', { projectId, role: 'contributor', internet: false });
      await e.ok('project.join', { text: inv.text });
      await waitFor(() => e.replica(projectId).state === 'connected', 20_000, `${e.name} connected`);
    }
    const aPeer = a.internals.node!.peerId, bPeer = b.internals.node!.peerId;
    const atRunner: string[] = [];
    b.internals.node!.onMessage('tunnel', (_peer, body) => { atRunner.push(Buffer.from(body).toString('utf8')); });
    const atWatcher: string[] = [];
    c.internals.node!.onMessage('tunnel', (_peer, body) => { atWatcher.push(Buffer.from(body).toString('utf8')); });

    const { terminalId } = await b.ok('share.terminal.offer', { projectId, label: 'Sensors' });
    await until(async () => (await b.ok('share.list', { projectId })).terminals.length === 1, 10_000, 'the offer on the runner');
    await b.ok('share.terminal.feed', { projectId, terminalId, kind: 'out', data: 'reading-0042\r\n' });

    // without a grant: the host answers the watch itself; nothing reaches the runner, nothing of its output the watcher
    await c.lane(projectId).send(aPeer as never, encodeFrame({ k: 't.watch', s: terminalId, to: bPeer } as FrameHeader));
    await until(() => atWatcher.some((f) => f.includes('"t.closed"') && f.includes('not-allowed')), 10_000, 'the host refusing the watch');
    expect(atRunner.some((f) => f.includes('t.watch'))).toBe(false);
    expect(atWatcher.join('\n')).not.toContain('reading-0042');

    // the runner grants watching and typing to the watcher
    await b.ok('share.terminal.grant', { projectId, terminalId, personId: watcher.key.personId, access: 'input' });
    await until(async () => (await c.ok('share.list', { projectId })).terminals[0]?.mine === 'input', 10_000, 'the grant on the watcher');
    await c.ok('share.terminal.watch', { projectId, terminalId, on: true });
    await until(async () => (await c.ok('share.terminal.read', { projectId, terminalId })).data.includes('reading-0042'), 10_000, 'the paint on the watcher');
    await b.ok('share.terminal.feed', { projectId, terminalId, kind: 'out', data: 'reading-0043\r\n' });
    await until(async () => (await c.ok('share.terminal.read', { projectId, terminalId })).data.endsWith('reading-0043\r\n'), 10_000, 'live output on the watcher');

    // a member never names the sender: a frame claiming another sender is refused at the host and passed to nobody
    atRunner.length = 0;
    await c.lane(projectId).send(aPeer as never, encodeFrame({ k: 't.input', s: terminalId, d: 'forged\r', to: bPeer, from: aPeer, fp: owner.key.personId } as FrameHeader)).catch(() => undefined);
    // input control, then input: it reaches the runner attributed to the watcher's person and device
    await c.ok('share.terminal.control', { projectId, terminalId, take: true });
    await until(async () => (await b.ok('share.list', { projectId })).terminals[0]?.holder === watcher.key.personId, 10_000, 'control on the runner');
    await until(async () => (await c.ok('share.list', { projectId })).terminals[0]?.holder === watcher.key.personId, 10_000, 'control on the watcher');
    await c.ok('share.terminal.input', { projectId, terminalId, data: 'status\r' });
    const inputs = () => b.events.filter((x): x is Extract<CollabEvent, { event: 'share-terminal-input' }> => x.event === 'share-terminal-input');
    await waitFor(() => inputs().length >= 1, 10_000, 'the input on the runner');
    expect(inputs().map((x) => [x.data, x.personId, x.deviceId])).toEqual([['status\r', watcher.key.personId, watcherDev.device.deviceId]]);
    expect(atRunner.join('\n')).not.toContain('forged');

    // the runner leaves the project: the watcher is told its watch ended
    await b.ok('project.leave', { projectId });
    await until(async () => (await c.ok('share.terminal.read', { projectId, terminalId })).watch?.status === 'disconnected', 15_000, 'the watch ended on the watcher');
    expect(['stopped-sharing', 'host-lost']).toContain((await c.ok('share.terminal.read', { projectId, terminalId })).watch?.reason);
  });
});
