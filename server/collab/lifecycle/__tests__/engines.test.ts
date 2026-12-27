import fs from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import type { SharedProjectId } from '../../../../shared/collab/ids.js';
import { Caps, LOOPBACK_LAN, declare, makeDevice, makePerson, testRoot, waitFor } from '../../binding/__tests__/harness.js';
import { checkBackup, restoreBackup } from '../backup.js';
import { backupFile, exportFile, incomingFile, keptFile, newId, writeWhole } from '../files.js';
import { LifecycleTestEngine, stopAll, until } from './harness.js';

/**
 * Each lifecycle action's effect on other engines over loopback (package 7B; BRIEF.md 14), three real in-process engines
 * (a host, a member, a third person):
 * - leaving the live session: the host sees the member away; membership kept;
 * - ownership offered by the host's person and accepted on the member's device: roles change, the host authority and the
 *   grants do not, and the history says how it changed hands;
 * - archive from the new owner's device: read-only on the host (a change is refused `project-closed`) and shown archived
 *   on every copy; restored by the owner;
 * - a viewer leaves keeping its refused draft: the host records the leave, the draft is in a file on its device, the copy
 *   stops syncing; it then removes its copy, and restores the host's backup where the copy was;
 * - stopping hosting a second project: members told in the project before the host closes it; moving hosting is
 *   refused here with the way to it;
 * - delete with an export, by the owner from a member's device: the export is written first, the host takes nothing more,
 *   and the host's copy of a deleted project can be removed although members still hold copies.
 *
 * Caps: at most 6 libp2p nodes (makes 3), no engine process, every engine stopped in afterEach even on failure, 127.0.0.1
 * only, nearby a stand-in that sends nothing, the test bounded by its timeout; key derivation at the backup's floor.
 */

const caps = new Caps(6);
afterEach(async () => { await stopAll(); }, 30_000);
const PASS = 'a long passphrase for the test backup';

describe('the lifecycle across engines', () => {
  it('leave session, ownership, archive and restore, leave with drafts, stop hosting, backup and restore, delete with export', { timeout: 240_000 }, async () => {
    const owner = makePerson('Owner'), guest = makePerson('Guest'), third = makePerson('Third');
    const ownerDev = await makeDevice(owner), guestDev = await makeDevice(guest), thirdDev = await makeDevice(third);
    const rootA = testRoot('7b-a'), rootB = testRoot('7b-b'), rootC = testRoot('7b-c');
    const a = await LifecycleTestEngine.start('host', rootA, caps);
    const b = await LifecycleTestEngine.start('member', rootB, caps);
    const c = await LifecycleTestEngine.start('third', rootC, caps);
    for (const e of [a, b, c]) await e.ok('net.configure', LOOPBACK_LAN);
    await a.provide(ownerDev); await b.provide(guestDev); await c.provide(thirdDev);
    const { projectId } = await a.ok('project.create', { name: 'Field notes' });
    const join = async (e: LifecycleTestEngine, id: SharedProjectId, role: 'contributor' | 'viewer') => {
      const inv = await a.ok('project.invite', { projectId: id, role, internet: false });
      await e.ok('project.join', { text: inv.text });
      await waitFor(() => { try { return e.replica(id).state === 'connected'; } catch { return false; } }, 20_000, `${e.name} connected`);
    };
    await join(b, projectId, 'contributor');
    await join(c, projectId, 'viewer');
    const admin = async (e: LifecycleTestEngine, id = projectId) => (await e.ok('lifecycle.admin', { projectId: id })).admin;

    // leaving the live session: away, still a member
    const away = await b.ok('lifecycle.session.leave', { projectId });
    expect([away.presence, away.membershipKept, away.hosting]).toEqual(['away', true, 'another-device']);
    await until(async () => (await admin(a)).members.find((m) => m.personId === guest.key.personId)?.devices.some((d) => d.deviceId === guestDev.device.deviceId && d.connection === 'away') ?? false, 15_000, 'the host sees the member away');
    expect((await admin(a)).members.find((m) => m.personId === guest.key.personId)?.status).toBe('active');

    // ownership: offered on the host, accepted on the member's device; hosting and grants untouched
    const before = await admin(a);
    expect((await a.ok('lifecycle.ownership.offer', { projectId, to: guest.key.personId })).durability).toBe('accepted');
    await until(async () => (await admin(b)).transfer?.to === guest.key.personId, 15_000, 'the member sees the offer');
    expect((await b.ok('lifecycle.ownership.accept', { projectId })).durability).toBe('accepted');
    const after = await admin(a);
    expect(after.owners).toEqual([guest.key.personId]);
    expect(after.members.find((m) => m.personId === owner.key.personId)?.role).toBe('maintainer');
    expect([after.project.hostDeviceId, after.project.epoch]).toEqual([before.project.hostDeviceId, before.project.epoch]);
    expect(after.project.hostDeviceId).toBe(ownerDev.device.deviceId);
    expect(after.grants).toEqual(before.grants);
    const history = await a.ok('lifecycle.ownership', { projectId });
    expect(history.history.map((h) => h.type)).toEqual(['project.create', 'ownership.offer', 'ownership.accept']);
    expect(history.history.at(-1)).toMatchObject({ from: owner.key.personId, to: guest.key.personId, by: guest.key.personId });
    expect([history.hostDeviceId, history.historyFrom]).toEqual([ownerDev.device.deviceId, 'log']);

    // archive from the new owner's device: read-only for everyone, shown on every copy; then restored
    expect((await b.ok('lifecycle.archive', { projectId, note: 'Paused for the winter' })).durability).toBe('accepted');
    await until(async () => (await admin(a)).project.lifecycle === 'archived', 15_000, 'archived on the host');
    await until(async () => (await admin(c)).project.lifecycle === 'archived', 15_000, 'archived on the third copy');
    const closed = await a.ok('project.submit', declare(projectId, 'notes.md'));
    expect([closed.durability, closed.code]).toEqual(['rejected', 'project-closed']);
    expect((await a.request('lifecycle.restore', { projectId }) as { ok: boolean; durability?: string; code?: string }).code).toBe('not-allowed');
    expect((await b.ok('lifecycle.restore', { projectId })).durability).toBe('accepted');
    await until(async () => (await admin(c)).project.lifecycle === 'active', 15_000, 'active again on the third copy');
    expect((await a.ok('project.submit', declare(projectId, 'notes.md'))).durability).toBe('accepted');

    // the viewer makes a draft the host refuses, then leaves keeping it
    await c.ok('project.submit', declare(projectId, 'mine.md'));
    await waitFor(() => c.replica(projectId).commands.some((x) => x.type === 'resource.declare' && x.durability === 'rejected'), 15_000, 'the viewer\'s draft refused');
    const left = await c.ok('lifecycle.leave', { projectId, keepDrafts: true });
    expect([left.durability, left.code, left.left, left.stillHosting, left.keptDrafts.commands]).toEqual(['accepted', null, true, false, 1]);
    const kept = JSON.parse(fs.readFileSync(keptFile(rootC, projectId, left.keptDrafts.keptId!), 'utf8'));
    expect(kept.commands[0]).toMatchObject({ type: 'resource.declare', durability: 'rejected' });
    expect(JSON.stringify(kept)).not.toMatch(/signature/);
    await until(() => a.hostSession(projectId).state.members[third.key.personId]?.status === 'left', 15_000, 'the host records the leave');
    await until(async () => (await c.ok('project.list', {})).projects.find((p) => p.projectId === projectId)?.active === false, 15_000, 'the viewer stopped syncing');

    // the host's backup; the viewer removes its copy and restores the backup where the copy was
    const bk = (await a.ok('lifecycle.backup.create', { projectId, passphrase: PASS })).backup;
    expect(bk.headSeq).toBe(a.hostSession(projectId).state.head.seq);
    expect((await a.ok('lifecycle.backup.list', { projectId })).backups.map((x) => x.backupId)).toEqual([bk.backupId]);
    expect((await b.request('lifecycle.backup.create', { projectId, passphrase: PASS }) as { code?: string }).code).toBe('wrong-role');
    const removed = await c.ok('lifecycle.copy.remove', { projectId, confirm: projectId, keepDrafts: false });
    expect(removed.removed).toBe(true);
    expect(removed.notes[0]).toMatch(/this device only/);
    const incoming = newId('in');
    writeWhole(incomingFile(rootC, incoming), fs.readFileSync(backupFile(rootA, projectId, bk.backupId)));
    const wrong = await c.request('lifecycle.backup.restore', { projectId, incomingId: incoming, passphrase: 'not the passphrase, clearly' }) as { code?: string };
    expect(wrong.code).toBe('wrong-passphrase');
    expect(fs.existsSync(incomingFile(rootC, incoming))).toBe(false);
    const again = newId('in');
    writeWhole(incomingFile(rootC, again), fs.readFileSync(backupFile(rootA, projectId, bk.backupId)));
    const restored = await c.ok('lifecycle.backup.restore', { projectId, incomingId: again, passphrase: PASS });
    expect([restored.restored.headSeq, restored.restored.headHash]).toEqual([bk.headSeq, bk.headHash]);
    // and the same file into a folder of its own
    const elsewhere = testRoot('7b-restored');
    expect((await restoreBackup(elsewhere, checkBackup(fs.readFileSync(backupFile(rootA, projectId, bk.backupId)), PASS, { projectId }))).headSeq).toBe(bk.headSeq);

    // stopping hosting a second project: the member told in the project first; moving hosting is Move hosting's
    const { projectId: p2 } = await a.ok('project.create', { name: 'Second' });
    await join(b, p2, 'contributor');
    expect((await a.request('lifecycle.hosting.stop', { projectId: p2, mode: 'move' }) as { code?: string }).code).toBe('move-hosting');
    expect((await b.request('lifecycle.hosting.stop', { projectId: p2, mode: 'unavailable' }) as { code?: string }).code).toBe('wrong-role');
    const stopped = await a.ok('lifecycle.hosting.stop', { projectId: p2, mode: 'unavailable', note: 'Back on Monday' });
    expect([stopped.durability, stopped.stopped, stopped.peersConnected, stopped.otherMembers]).toEqual(['accepted', true, 1, 1]);
    await until(async () => (await admin(b, p2)).project.hosting === 'unavailable', 15_000, 'the member told the project is unavailable');
    expect((await admin(b, p2)).project.hostingNote).toBe('Back on Monday');
    expect((await a.ok('project.list', {})).projects.find((p) => p.projectId === p2)?.active).toBe(false);

    // delete with an export, by the owner from the member's device
    expect((await b.request('lifecycle.delete', { projectId, confirmName: 'Field Notes', retainDays: 7, export: true }) as { code?: string }).code).toBe('confirm-required');
    const del = await b.ok('lifecycle.delete', { projectId, confirmName: 'Field notes', retainDays: 7, export: true });
    expect(del.durability).toBe('accepted');
    const exported = JSON.parse(fs.readFileSync(exportFile(rootB, projectId, del.exportId!), 'utf8'));
    expect(exported).toMatchObject({ format: 'lattice-project-export', v: 1, manifest: { projectId, exportedBy: { personId: guest.key.personId } } });
    expect(JSON.stringify(exported)).not.toContain(guestDev.deviceKey);
    expect(del.devicesWithCopies).toBeGreaterThanOrEqual(1);
    expect(del.notes.join(' ')).toMatch(/not reached by this/);
    await until(async () => (await admin(a)).project.lifecycle === 'deleted', 15_000, 'deleted on the host');
    expect((await a.ok('project.submit', declare(projectId, 'late.md'))).code).toBe('project-closed');
    // the host's copy of a deleted project may go, although the member still holds one
    expect((await a.ok('lifecycle.copy.remove', { projectId, confirm: projectId, keepDrafts: false })).removed).toBe(true);
  });
});
