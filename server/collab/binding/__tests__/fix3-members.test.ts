import fs from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import type { SharedProjectId } from '../../../../shared/collab/ids.js';
import { projectPaths } from '../../store/paths.js';
import { Caps, LOOPBACK_LAN, TestEngine, declare, makeDevice, makePerson, resourceId, stopAll, testRoot, waitFor, type Person } from './harness.js';

/**
 * The engine binding's third fix pass (package 2D), the items about who a project belongs to, each failing before its fix:
 * - item 1: a hosted project is never forgotten while any active member other than this device's person holds it (the
 *   person handed ownership on and left, or left as the last owner with the project archived), and leave and close of
 *   such a project say how many members are left without their host;
 * - item 6: a member removed and invited again joins again with the new invitation, its unsent drafts kept.
 *
 * Caps: at most 6 libp2p nodes in this file (Caps; it makes 4: two engines in each test), no engine process, every engine
 * stopped in afterEach even on failure, each test limited by its timeout, only 127.0.0.1 listened on, nearby discovery a
 * stand-in that sends nothing.
 */

const caps = new Caps(6);
afterEach(async () => { await stopAll(); }, 30_000);

async function pair(name: string) {
  const a = await TestEngine.start('host', testRoot(`${name}-a`), caps), b = await TestEngine.start('guest', testRoot(`${name}-b`), caps);
  for (const e of [a, b]) await e.ok('net.configure', LOOPBACK_LAN);
  const owner = makePerson('Owner'), guest = makePerson('Guest');
  await a.provide(await makeDevice(owner));
  await b.provide(await makeDevice(guest));
  return { a, b, owner, guest };
}

/** A project hosted by `a` and joined by `b` as a contributor, connected. */
async function shared(a: TestEngine, b: TestEngine, name: string): Promise<SharedProjectId> {
  const { projectId } = await a.ok('project.create', { name });
  const inv = await a.ok('project.invite', { projectId, role: 'contributor', internet: false });
  await b.ok('project.join', { text: inv.text });
  await waitFor(() => b.replica(projectId).state === 'connected', 20_000, `the guest joined ${name}`);
  return projectId;
}

async function acceptedOnReplica(b: TestEngine, projectId: string, commandKey: string): Promise<void> {
  await waitFor(() => b.replica(projectId).commands.find((x) => x.key === commandKey)?.durability === 'accepted', 15_000, 'the guest\'s command accepted');
}

const memberStatus = (a: TestEngine, projectId: string, p: Person) => a.host_(projectId).state.members[p.key.personId]?.status;

describe('a hosted project that other members hold (item 1)', () => {
  it('is never forgotten while another member is active, whatever the owner did; leave and close say who is left without a host', { timeout: 120_000 }, async () => {
    const { a, b, owner, guest } = await pair('hosted');
    const rootA = a.root;

    // the proved sequence: ownership offered and accepted, then the old owner leaves (allowed: no longer the last owner)
    const handed = await shared(a, b, 'Handed on');
    expect(await a.ok('project.submit', { projectId: handed, type: 'ownership.offer', payload: { to: guest.key.personId } })).toMatchObject({ durability: 'accepted' });
    const accepted = await b.ok('project.submit', { projectId: handed, type: 'ownership.accept', payload: {} });
    await acceptedOnReplica(b, handed, accepted.commandKey);
    await waitFor(() => a.host_(handed).state.members[guest.key.personId]?.role === 'owner', 10_000, 'the guest is the owner');
    expect(await a.ok('project.submit', { projectId: handed, type: 'member.leave', payload: {} })).toMatchObject({ durability: 'accepted' });
    expect(memberStatus(a, handed, owner)).toBe('left');
    expect(Object.values(a.host_(handed).state.members).filter((m) => m.status === 'active').map((m) => m.personId)).toEqual([guest.key.personId]);
    // before the fix: { ok: true, forgotten: true }, deleting the only host log of the guest's live project
    const refused = await a.request('project.forget', { projectId: handed, confirm: handed });
    expect(refused).toMatchObject({ ok: false, code: 'has-members', otherMembers: 1 });
    expect((refused as { message: string }).message).toMatch(/Move hosting to another device first, or, if the project is no longer needed, delete it for everyone/);
    // with every option the op takes, still refused
    expect(await a.request('project.forget', { projectId: handed, confirm: handed, strand: [] })).toMatchObject({ ok: false, code: 'has-members', otherMembers: 1 });
    expect(fs.existsSync(projectPaths(rootA, handed).db)).toBe(true);
    expect(a.internals.runtimes.has(handed)).toBe(true);

    // the last owner leaving with the project archived, one other member remaining: the same
    const archived = await shared(a, b, 'Archived as left');
    expect(await a.ok('project.submit', { projectId: archived, type: 'member.leave', payload: { outcome: 'archive' } })).toMatchObject({ durability: 'accepted' });
    expect(memberStatus(a, archived, owner)).toBe('left');
    expect(await a.request('project.forget', { projectId: archived, confirm: archived })).toMatchObject({ ok: false, code: 'has-members', otherMembers: 1 });

    // a project nobody else holds (made now: closing the last open project lets the identity go)
    const alone = await a.ok('project.create', { name: 'Alone' });
    // close and leave go through, and say how many members are left without their host
    expect(await a.request('project.close', { projectId: archived })).toEqual({ ok: true, closed: true, otherMembers: 1 });
    expect(await a.request('project.leave', { projectId: handed })).toEqual({ ok: true, left: true, otherMembers: 1 });
    // left while closed: read from the store, and a closed project is no more forgettable than an open one
    expect(await a.request('project.leave', { projectId: archived })).toEqual({ ok: true, left: false, otherMembers: 1 });
    expect(await a.request('project.forget', { projectId: archived, confirm: archived })).toMatchObject({ ok: false, code: 'has-members', otherMembers: 1 });
    expect(fs.existsSync(projectPaths(rootA, archived).db)).toBe(true);

    // the project nobody else holds: no count in the answer, and it can be forgotten
    expect(await a.request('project.close', { projectId: alone.projectId })).toEqual({ ok: true, closed: true });
    expect(await a.ok('project.forget', { projectId: alone.projectId, confirm: alone.projectId })).toMatchObject({ forgotten: true });
    // and the guest's own copies stay forgettable by the guest (a replica is never the project's only record)
    expect(await b.ok('project.forget', { projectId: archived, confirm: archived })).toMatchObject({ forgotten: true });
  });
});

describe('a member removed and invited again (item 6)', () => {
  it('joins again with the new invitation, keeping its drafts as drafts, instead of answering exists', { timeout: 120_000 }, async () => {
    const { a, b, guest } = await pair('rejoin');
    const projectId = await shared(a, b, 'Come back');
    // a draft: a command the host refuses (no such scope), kept with the host's reason
    const draft = await b.ok('project.submit', { projectId, type: 'resource.declare', payload: { resourceId: resourceId(), kind: 'doc', name: 'Draft kept.md', scopeId: 'no-such-scope' } });
    await waitFor(() => b.replica(projectId).commands.find((x) => x.key === draft.commandKey)?.durability === 'rejected', 15_000, 'the draft refused');
    const fine = await b.ok('project.submit', declare(projectId, 'Accepted.md'));
    await acceptedOnReplica(b, projectId, fine.commandKey);

    // removed: the copy ends with access-removed, closed and recorded
    expect(await a.ok('project.submit', { projectId, type: 'member.remove', payload: { personId: guest.key.personId } })).toMatchObject({ durability: 'accepted' });
    await waitFor(() => !b.internals.runtimes.has(projectId), 20_000, 'the removed copy closed');
    expect((await b.ok('project.list', {})).projects).toEqual([expect.objectContaining({ projectId, open: false, ended: expect.objectContaining({ state: 'access-removed' }) })]);

    // invited again: before the fix the join answered `exists` and the person had to forget the project (and its drafts)
    const again = await a.ok('project.invite', { projectId, role: 'contributor', internet: false });
    const joined = await b.request('project.join', { text: again.text });
    expect(joined).toMatchObject({ ok: true, projectId, keptDrafts: 1 });
    await waitFor(() => b.replica(projectId).state === 'connected', 20_000, 'the guest joined again');
    expect(a.host_(projectId).state.members[guest.key.personId]?.status).toBe('active');
    expect((await b.ok('project.list', {})).projects).toEqual([expect.objectContaining({ projectId, open: true, active: true, ended: null })]);

    // what is kept: the draft, as a draft, with what was asked and the host's reason, and no signed bytes; the accepted
    // command is not (it is in the project), and the old redeem is not (it was how the old membership joined)
    const kept = b.replica(projectId).commands.filter((c) => c.durability === 'rejected');
    expect(kept).toHaveLength(1);
    expect(kept[0]).toMatchObject({ key: draft.commandKey, command: null, signature: null, payload: expect.objectContaining({ name: 'Draft kept.md' }), reason: expect.objectContaining({ code: 'unknown-scope' }) });
    expect(b.replica(projectId).commands.some((c) => c.key === fine.commandKey)).toBe(false);
    expect((await b.ok('project.status', { projectId })).status.drafts).toBe(1);
    // and it works as a member again
    const after = await b.ok('project.submit', declare(projectId, 'Back again.md'));
    await acceptedOnReplica(b, projectId, after.commandKey);
    expect(Object.values(a.host_(projectId).state.resources).map((r) => r.name).sort()).toEqual(['Accepted.md', 'Back again.md']);
  });
});
