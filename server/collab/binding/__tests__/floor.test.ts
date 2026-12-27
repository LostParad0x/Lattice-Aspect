import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { StandInProtector } from '../../../__tests__/fixtures/stand-in-protector.js';
import type { CollabEvent } from '../../../../shared/collab/ipc.js';
import { IdentityService } from '../../identity/service.js';
import { confirmFloorRaise, provideIdentity, reportFloorTooLow } from '../service-side.js';
import { Caps, LOOPBACK_LAN, TestEngine, declare, eventsPerCommand, makeDevice, makePerson, stopAll, testRoot, waitFor } from './harness.js';

/**
 * `floor-too-low` from host to identity service and back (package 2D): a person restores their key on a new device and
 * that device carries the restore's revocation floor to a project; the host then refuses the person's earlier device as
 * below the floor; its engine says so (`floor-too-low`, with the number and the person-signed statement that set it); the
 * service side reports what a re-issue would do and, once the person confirms, asks the identity service to re-issue above
 * it (the core's `reissueAboveFloor`, through `IdentityService.raiseFloor`) and hands the engine the new delegation; the
 * replica sends the command it composed meanwhile again with its original bytes, and it is accepted once.
 *
 * Caps: at most 6 libp2p nodes in this file (Caps; it makes 3), no engine process, every engine stopped in afterEach
 * even on failure, the test limited by its timeout, only 127.0.0.1 listened on, no multicast. Identity keys sit behind the
 * secret store's stand-in for DPAPI in temporary folders.
 */

const caps = new Caps(6);
const dirs: string[] = [];
afterEach(async () => {
  await stopAll();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
}, 30_000);

const identity = (user: string) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-2d-identity-'));
  dirs.push(dataDir);
  return new IdentityService({ dataDir, protector: new StandInProtector(user), backupCost: { logN: 14, r: 8, p: 1 }, log: () => {} });
};

describe('a delegation below a restore\'s floor', () => {
  it('is refused by the host, raised by the identity service, and the waiting command is accepted once with its own bytes', { timeout: 90_000 }, async () => {
    const hostPerson = makePerson('Host');
    const hostDev = await makeDevice(hostPerson);
    const laptopId = identity('user-a');
    await laptopId.create({ displayName: 'Pat' });
    const desktopId = identity('user-b');

    const a = await TestEngine.start('host', testRoot('a'), caps);
    const laptop = await TestEngine.start('laptop', testRoot('laptop'), caps);
    for (const e of [a, laptop]) await e.ok('net.configure', LOOPBACK_LAN);
    await a.provide(hostDev);
    caps.node('the laptop\'s peer node');
    expect(await provideIdentity(laptopId, laptop)).toMatchObject({ ok: true });
    const { projectId } = await a.ok('project.create', { name: 'Floor' });
    const inv = await a.ok('project.invite', { projectId, role: 'contributor', internet: false });
    await laptop.ok('project.join', { text: inv.text });
    await waitFor(() => laptop.replica(projectId).state === 'connected', 20_000, 'laptop joined');
    const personId = laptopId.publicIdentity()!.personId!;

    // the person restores their key on a desktop from a backup: a new device, delegated above the restore's floor
    const backup = await laptopId.backup('correct horse battery staple');
    await desktopId.restore({ file: backup.bytes, passphrase: 'correct horse battery staple' });
    const floorStatement = desktopId.revocationsSince(0).statements.at(-1)!.statement;
    const desktop = await TestEngine.start('desktop', testRoot('desktop'), caps);
    await desktop.ok('net.configure', LOOPBACK_LAN);
    caps.node('the desktop\'s peer node');
    expect(await provideIdentity(desktopId, desktop)).toMatchObject({ ok: true });
    const hostAddrs = (await a.ok('net.status', {})).listen.filter((l) => l.startsWith('/ip4/127.0.0.1/tcp/'));
    // the host's gate lets a device it has never seen through only while an invitation is open (fix pass, misfit D);
    // the desktop presents its person's delegation and does not use it
    await a.ok('project.invite', { projectId, role: 'viewer', internet: false });
    await desktop.ok('project.join', { projectId, host: { peerId: hostDev.device.deviceId, addrs: hostAddrs } });
    await waitFor(() => desktop.replica(projectId).state === 'connected', 20_000, 'desktop joined as the second device');

    // the desktop carries the restore's floor to the project; the host now knows the laptop's delegation is below it
    const carried = await desktop.ok('project.submit', { projectId, type: 'device.revoke', payload: { revocation: floorStatement } });
    await waitFor(() => desktop.replica(projectId).commands.find((x) => x.key === carried.commandKey)?.durability === 'accepted', 15_000, 'floor carried');
    await waitFor(() => laptop.replica(projectId).state === 'floor-too-low', 15_000, 'laptop refused below the floor');
    const event = await (async () => { await waitFor(() => laptop.events.some((e) => e.event === 'floor-too-low'), 5_000, 'floor-too-low event'); return laptop.events.find((e) => e.event === 'floor-too-low') as Extract<CollabEvent, { event: 'floor-too-low' }>; })();
    expect(event).toMatchObject({ projectId, personId, deviceId: laptopId.publicIdentity()!.deviceId });
    expect(event.floor).toBeGreaterThan(0);
    // with the person-signed statement that set the floor: the replica checked it before saying anything (review item 3)
    expect(event.statement).toEqual(floorStatement);

    // a command composed while refused waits on the laptop, saved, not sent
    const waiting = await laptop.ok('project.submit', declare(projectId, 'Written while refused.md'));
    expect(waiting.durability).toBe('local');

    // step one, for the page: what a re-issue would do; nothing changes, and the laptop stays refused
    const before = laptopId.revocationsSince(0).statements.length;
    const report = await reportFloorTooLow(laptopId, event);
    expect(report).toMatchObject({ projectId, floor: event.floor, confirm: { personId, deviceId: laptopId.publicIdentity()!.deviceId } });
    expect(laptopId.revocationsSince(0).statements).toHaveLength(before);
    // without the person's confirmation, nothing is re-issued
    await expect(confirmFloorRaise(laptopId, laptop, { statement: event.statement, confirm: undefined as never })).rejects.toMatchObject({ code: 'CONFIRM_REQUIRED' });
    expect(laptopId.revocationsSince(0).statements).toHaveLength(before);
    expect(laptop.replica(projectId).state).toBe('floor-too-low');

    // step two: the person confirms (the identity route); the identity service re-issues above that floor, the engine gets it
    expect(await confirmFloorRaise(laptopId, laptop, { statement: event.statement, confirm: report.confirm })).toMatchObject({ engine: 'updated' });
    await waitFor(() => laptop.replica(projectId).state === 'connected', 20_000, 'laptop back with the re-issued delegation');
    await waitFor(() => laptop.replica(projectId).commands.find((x) => x.key === waiting.commandKey)?.durability === 'accepted', 15_000, 'waiting command accepted');
    const counts = eventsPerCommand(a.host_(projectId));
    expect(counts.get(waiting.commandKey)).toBe(1);
    // its event is the very bytes signed while refused: the key the event carries is that command's own
    const own = a.host_(projectId).log.events(0, 10_000).find((e) => e.commandKey?.startsWith(`${waiting.commandKey}#`));
    expect(own).toBeTruthy();
    // the re-issued floor follows the waiting command into the project, so the restore's own device is now below it in turn
    await waitFor(() => desktop.replica(projectId).state === 'floor-too-low', 15_000, 'the restored device is below the re-issued floor');
    expect(laptop.replica(projectId).state).toBe('connected');
  });
});
