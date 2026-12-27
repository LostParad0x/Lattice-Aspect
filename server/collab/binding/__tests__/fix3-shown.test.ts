import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { PersonId } from '../../../../shared/collab/ids.js';
import type { MemberRow } from '../../../../shared/collab/sync.js';
import { parseInvitationText } from '../../session/index.js';
import { KEYS_FILE } from '../keys.js';
import { displayLabel, peoplePage } from '../people.js';
import { Caps, LOOPBACK_LAN, TestEngine, makeDevice, makePerson, stopAll, testRoot, waitFor } from './harness.js';

/**
 * The engine binding's third fix pass (package 2D), the two items the coordinator added, each failing before its fix:
 * - item 7: an invitation's text and code are given out once: a repeat of its request key, in the same run or after a
 *   restart, answers `already-shown` with the invitation's id, and neither memory nor keys.json keeps the text, the code
 *   or the secret;
 * - item 8: project.status lists the members the local person may see, by person id, role and a self-chosen label cleaned
 *   for display, with each device's connection, a page at a time; nothing about members the person may not see.
 *
 * Caps: at most 6 libp2p nodes in this file (Caps; it makes 4: one engine twice in the first test, two in the second), no
 * engine process, every engine stopped in afterEach even on failure, each test limited by its timeout, only 127.0.0.1
 * listened on, nearby discovery a stand-in that sends nothing.
 */

const caps = new Caps(6);
afterEach(async () => { await stopAll(); }, 30_000);

const ch = (...codes: number[]) => String.fromCharCode(...codes);

describe('an invitation\'s text is shown once (item 7)', () => {
  it('answers a repeat of its key already-shown with the id, never the text, the code or the secret, in memory or on disk', { timeout: 60_000 }, async () => {
    const root = testRoot('shown-once');
    const device = await makeDevice(makePerson('Owner'));
    let e = await TestEngine.start('engine', root, caps);
    await e.ok('net.configure', LOOPBACK_LAN);
    await e.provide(device);
    const { projectId } = await e.ok('project.create', { name: 'Once' });
    const body = { projectId, role: 'viewer' as const, internet: false, requestKey: 'invite-key-once' };

    // two at once with one key: one of them receives the text, the other only the id
    const both = await Promise.all([e.request('project.invite', body), e.request('project.invite', body)]);
    const first = both.find((r) => r.ok) as Extract<(typeof both)[number], { ok: true }>;
    expect(first).toBeTruthy();
    const secret = (() => { const p = parseInvitationText(first.text, Date.now()); if (!p.ok) throw new Error('unreadable invitation'); return p.payload.secret; })();
    const shown = { ok: false, code: 'already-shown', message: expect.any(String), invitationId: first.invitationId };
    expect(both.filter((r) => !r.ok)).toEqual([shown]);
    // and again later in the run: the same; before the fix the text and code came back each time
    const again = await e.request('project.invite', body);
    expect(again).toEqual(shown);
    // what the binding keeps for the key is the id only
    const kept = (e.internals as unknown as { keyRuns: Map<string, { result: Promise<unknown> }> }).keyRuns.get('invite-key-once');
    expect(await kept!.result).toEqual({ ok: true, invitationId: first.invitationId });
    const onDisk = fs.readFileSync(path.join(root, KEYS_FILE), 'utf8');
    for (const s of [first.text, first.code, first.code.replace(/ /g, ''), secret]) expect(onDisk.includes(s)).toBe(false);
    expect(onDisk.includes(first.invitationId)).toBe(true);
    // the invitation is one, and open
    expect(Object.keys(e.host_(projectId).state.invitations)).toEqual([first.invitationId]);

    // after a restart: the same answer, the invitation left as it is
    await e.stop();
    e = await TestEngine.start('engine again', root, caps);
    await e.ok('net.configure', LOOPBACK_LAN);
    await e.provide(device);
    expect(await e.request('project.invite', body)).toEqual(shown);
    expect(e.host_(projectId).state.invitations[first.invitationId]?.status).toBe('open');
    // nothing the engine sent after the first answer carries the text or the code
    const afterFirst = JSON.stringify(e.sent);
    expect(afterFirst.includes(first.text) || afterFirst.includes(first.code)).toBe(false);
  });
});

describe('member names in project.status (item 8)', () => {
  it('lists the members the local person may see, labels cleaned for display, devices with their connection', { timeout: 90_000 }, async () => {
    const a = await TestEngine.start('host', testRoot('people-a'), caps), b = await TestEngine.start('guest', testRoot('people-b'), caps);
    for (const x of [a, b]) await x.ok('net.configure', LOOPBACK_LAN);
    // a label with a direction override, a zero-width space, a bell and a line break in it
    const tricky = `Gu${ch(0x202e)}est${ch(0x200b, 0x7)}${ch(0x2028)}  name`;
    const owner = makePerson('Owner'), guest = makePerson(tricky);
    const ownerDev = await makeDevice(owner), guestDev = await makeDevice(guest);
    await a.provide(ownerDev);
    await b.provide(guestDev);
    const { projectId } = await a.ok('project.create', { name: 'Names' });
    const inv = await a.ok('project.invite', { projectId, role: 'contributor', internet: false });
    await b.ok('project.join', { text: inv.text });
    await waitFor(() => b.replica(projectId).state === 'connected', 20_000, 'the guest joined');
    await waitFor(() => (b.replica(projectId).status().members.length === 2), 10_000, 'the guest sees both members');

    const expected = [
      { personId: owner.key.personId, role: 'owner', status: 'active', label: 'Owner', labelChosenBy: 'self' },
      { personId: guest.key.personId, role: 'contributor', status: 'active', label: 'Guest name', labelChosenBy: 'self' },
    ].sort((x, y) => (x.personId < y.personId ? -1 : 1));
    // before the fix: a count only, no `people`
    const onHost = (await a.ok('project.status', { projectId })).status;
    expect(onHost.people?.map(({ devices: _d, ...rest }) => rest)).toEqual(expected);
    expect(onHost.peopleNext).toBeNull();
    const hostSide = onHost.people!.find((p) => p.personId === guest.key.personId)!;
    expect(hostSide.devices).toEqual([{ deviceId: guestDev.device.deviceId, connection: 'connected' }]);
    expect(onHost.people!.find((p) => p.personId === owner.key.personId)!.devices).toEqual([{ deviceId: ownerDev.device.deviceId, connection: 'connected' }]);
    const onReplica = (await b.ok('project.status', { projectId })).status;
    expect(onReplica.people?.map(({ devices: _d, ...rest }) => rest)).toEqual(expected);
    expect(onReplica.people!.find((p) => p.personId === guest.key.personId)!.devices).toEqual([{ deviceId: guestDev.device.deviceId, connection: 'connected' }]);
    // the raw label never leaves the engine in a status answer
    expect(JSON.stringify(onHost).includes(ch(0x202e)) || JSON.stringify(onReplica).includes(ch(0x202e))).toBe(false);

    // the host's own person leaves (as the last owner, archiving it): the person may see no member any more, so the host
    // lists nobody, though it still hosts the project for the guest
    expect(await a.ok('project.submit', { projectId, type: 'member.leave', payload: { outcome: 'archive' } })).toMatchObject({ durability: 'accepted' });
    expect((await a.ok('project.status', { projectId })).status).toMatchObject({ people: [], peopleNext: null });
  });

  it('cleans labels and pages a long list (units)', { timeout: 10_000 }, () => {
    expect(displayLabel(`${ch(0x2066)}Alice${ch(0x2069)} ${ch(0x200f)}(admin)${ch(0x0)}`)).toBe('Alice (admin)');
    expect([...displayLabel('x'.repeat(500))]).toHaveLength(120);
    const rows: MemberRow[] = Array.from({ length: 70 }, (_, i) => ({
      personId: `pp_${String(i).padStart(4, '0')}` as PersonId, label: `Person ${i}`, role: 'viewer', status: 'active',
      devices: Array.from({ length: 20 }, (_d, j) => ({ deviceId: `dev${i}-${j}` as never, connection: 'away' as const, focus: { scopeId: 'secret-scope' as never, resourceId: 'r' } })),
    }));
    const one = peoplePage(rows, null, undefined);
    expect(one.people).toHaveLength(64);
    expect(one.peopleNext).toBe('pp_0063');
    expect(one.people[0]!.devices).toHaveLength(16);
    expect(JSON.stringify(one).includes('secret-scope')).toBe(false);
    const two = peoplePage(rows, null, one.peopleNext!);
    expect(two.people.map((p) => p.personId)).toEqual(rows.slice(64).map((r) => r.personId));
    expect(two.peopleNext).toBeNull();
    // only the visible ones
    expect(peoplePage(rows, new Set(['pp_0003']), undefined).people.map((p) => p.personId)).toEqual(['pp_0003']);
  });
});
