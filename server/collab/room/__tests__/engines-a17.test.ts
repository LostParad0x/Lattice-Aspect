import { afterEach, describe, expect, it } from 'vitest';
import type { CollabEvent } from '../../../../shared/collab/ipc.js';
import type { SharedProjectId } from '../../../../shared/collab/ids.js';
import { Caps, LOOPBACK_LAN, makeDevice, makePerson, testRoot, waitFor } from '../../binding/__tests__/harness.js';
import { RoomTestEngine, stopAll } from './harness.js';

/**
 * A non-Git writing project end to end on two real in-process engines over loopback (package 3B; A17, and A21's message
 * half): conversation, threads, reactions, edits, tasks and decisions flow both ways and read back the same on both
 * devices; a post retried with its request key is one message; two edits against one revision leave one refused with the
 * task as it is now; a claim is held by one; a superseded decision keeps both; a mention and an assignment become notices
 * for the person concerned; a mention of an agent reaches the seam on its owner's device only; then both engines stop and
 * start again from their data folders and every record is still there, once, and new ones flow both ways.
 *
 * Caps: at most 6 libp2p nodes in this file (Caps; it makes 4: two engines, both again after the restart), no engine
 * process, every engine stopped in afterEach even on failure, the test limited by its timeout, 127.0.0.1 only, no
 * multicast (nearby is a stand-in that sends nothing).
 */

const caps = new Caps(6);
afterEach(async () => { await stopAll(); }, 30_000);

async function until(check: () => Promise<boolean>, ms: number, what: string): Promise<void> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error(`Timed out after ${ms} ms waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

const addressesOf = async (e: RoomTestEngine) => (await e.ok('net.status', {})).listen.filter((l) => l.startsWith('/ip4/127.0.0.1/tcp/'));

/** What both devices must agree on: every record and its shared fields (not this device's own marks such as delivery). */
async function shared(e: RoomTestEngine, projectId: SharedProjectId) {
  const roots = (await e.ok('room.messages', { projectId, conversationId: 'main', limit: 100 })).messages.filter((m) => m.delivery !== 'queued' && m.delivery !== 'accepted');
  const threads = await Promise.all(roots.filter((m) => m.replies > 0).map(async (m) => (await e.ok('room.thread', { projectId, messageId: m.messageId })).replies.map((r) => [r.messageId, r.body, r.parentId])));
  const tasks = (await e.ok('room.tasks', { projectId, limit: 100 })).tasks.map((t) => [t.taskId, t.title, t.status, t.owner, t.revision]);
  const decisions = (await e.ok('room.decisions', { projectId, limit: 100 })).decisions.map((d) => [d.decisionId, d.statement, d.status, d.supersededBy, d.supersedes, d.acceptedBy]);
  return {
    roots: roots.map((m) => [m.messageId, m.body, m.edited, m.replies, m.deleted, m.author.personId, m.reactions.map((r) => [r.emoji, r.people])]),
    threads, tasks, decisions,
  };
}

const notices = (e: RoomTestEngine) => e.events.filter((x): x is Extract<CollabEvent, { event: 'room-notice' }> => x.event === 'room-notice');

describe('a non-Git project\'s room on two engines (A17)', () => {
  it('conversation, tasks and decisions flow both ways, read back the same, and survive both engines restarting', { timeout: 180_000 }, async () => {
    const owner = makePerson('Owner'), guest = makePerson('Guest');
    const ownerDev = await makeDevice(owner), guestDev = await makeDevice(guest);
    const rootA = testRoot('room-a'), rootB = testRoot('room-b');
    let a = await RoomTestEngine.start('host', rootA, caps);
    let b = await RoomTestEngine.start('member', rootB, caps);
    for (const e of [a, b]) await e.ok('net.configure', LOOPBACK_LAN);
    await a.provide(ownerDev);
    await b.provide(guestDev);
    const { projectId } = await a.ok('project.create', { name: 'Field notes' });
    const inv = await a.ok('project.invite', { projectId, role: 'contributor', internet: false });
    await b.ok('project.join', { text: inv.text });
    await waitFor(() => b.replica(projectId).state === 'connected', 20_000, 'member connected');

    // the member posts, mentioning the owner; the same request key again is the same message, made once
    const body = { projectId, conversationId: 'main', parentId: null, body: 'Draft of the harbour chapter is up, @Owner.', mentions: { people: [owner.key.personId], agents: [] }, refs: [], requestKey: 'post-harbour-1' } as const;
    const p1 = await b.ok('room.post', body);
    expect((await b.ok('room.post', body)).messageId).toBe(p1.messageId);
    await until(async () => (await a.ok('room.messages', { projectId, conversationId: 'main' })).messages.some((m) => m.messageId === p1.messageId), 15_000, 'the post on the host');
    expect((await a.ok('room.unread', { projectId })).unread).toMatchObject({ total: 1, mentions: 1 });
    await waitFor(() => notices(a).some((n) => n.notice === 'mention' && n.id === p1.messageId), 5_000, 'a mention notice on the host');

    // The owner answers in the thread and reacts; the member edits its post
    const reply = await a.ok('room.post', { projectId, conversationId: 'main', parentId: p1.messageId, body: 'Reading it now.', mentions: { people: [], agents: [] }, refs: [] });
    await a.ok('room.react', { projectId, messageId: p1.messageId, emoji: 'eyes', on: true });
    await until(async () => (await b.ok('room.thread', { projectId, messageId: p1.messageId })).replies.some((r) => r.messageId === reply.messageId), 15_000, 'the reply on the member');
    await b.ok('room.edit', { projectId, messageId: p1.messageId, body: 'Draft of the harbour chapter is up (v2), @Owner.', people: [owner.key.personId], refs: [] });

    // tasks: the owner makes one, the member claims it against its revision; two edits against one revision leave one refused
    const t1 = await a.ok('room.task.create', { projectId, scopeId: 'project', title: 'Check the tide tables', body: 'Against the 1931 almanac.', status: 'open', priority: 'normal', owner: null, dependsOn: [], criteria: ['Every date checked'], links: [{ type: 'message', id: p1.messageId }] });
    await until(async () => !!(await b.request('room.task', { projectId, taskId: t1.taskId }) as { ok: boolean }).ok, 15_000, 'the task on the member');
    const seen = (await b.ok('room.task', { projectId, taskId: t1.taskId })).task;
    const claim = await b.ok('room.task.claim', { projectId, taskId: t1.taskId, expectedRevision: seen.revision, agent: null });
    expect([claim.durability, claim.current?.owner]).toEqual(['accepted', { kind: 'person', personId: guest.key.personId }]);
    const r = claim.current!.revision;
    await until(async () => (await a.ok('room.task', { projectId, taskId: t1.taskId })).task.revision === r, 15_000, 'the claim on the host');
    const ownerEdit = await a.ok('room.task.update', { projectId, taskId: t1.taskId, expectedRevision: r, set: { status: 'in-progress' } });
    const guestEdit = await b.ok('room.task.update', { projectId, taskId: t1.taskId, expectedRevision: r, set: { title: 'Check the tides' } });
    expect([ownerEdit.durability, guestEdit.durability, guestEdit.code]).toEqual(['accepted', 'rejected', 'revision-conflict']);
    // refused with the task as it is now, so the page can reconcile
    await until(async () => (await b.ok('room.task', { projectId, taskId: t1.taskId })).task.status === 'in-progress', 15_000, 'the owner\'s edit on the member');
    // a task given to the member becomes a notice on the member's device
    const t2 = await a.ok('room.task.create', { projectId, scopeId: 'project', title: 'Write the epilogue', body: '', status: 'open', priority: 'low', owner: { kind: 'person', personId: guest.key.personId }, dependsOn: [t1.taskId], criteria: [], links: [] });
    await waitFor(() => notices(b).some((n) => n.notice === 'assigned' && n.id === t2.taskId), 15_000, 'an assignment notice on the member');

    // decisions: the member proposes, the owner accepts, then supersedes it with another; both stay
    const d1 = await b.ok('room.decision.propose', { projectId, scopeId: 'project', statement: 'Dates in day-month-year.', links: [] });
    await until(async () => (await a.ok('room.decisions', { projectId })).decisions.some((d) => d.decisionId === d1.decisionId), 15_000, 'the proposal on the host');
    expect((await a.ok('room.decision.accept', { projectId, decisionId: d1.decisionId })).current?.status).toBe('accepted');
    const d2 = await a.ok('room.decision.propose', { projectId, scopeId: 'project', statement: 'Dates as the almanac writes them.', links: [{ type: 'decision', id: d1.decisionId }] });
    await a.ok('room.decision.accept', { projectId, decisionId: d2.decisionId });
    expect((await a.ok('room.decision.supersede', { projectId, decisionId: d1.decisionId, by: d2.decisionId })).current).toMatchObject({ status: 'superseded', supersededBy: d2.decisionId, statement: 'Dates in day-month-year.' });

    // a mention of the member's agent reaches the seam on the member's device, never the host's
    await b.ok('project.submit', { projectId, type: 'agent.offer', payload: { localAgentId: 'scout', label: 'Scout', runtime: 'codex' } });
    const scout = { personId: guest.key.personId, deviceId: guestDev.device.deviceId, localAgentId: 'scout' };
    await until(async () => (await a.ok('room.presence', { projectId })).presence.agents.some((x) => x.ref.localAgentId === 'scout'), 15_000, 'the offer on the host');
    const ask = await a.ok('room.post', { projectId, conversationId: 'main', parentId: null, body: 'Scout, find the 1931 almanac.', mentions: { people: [], agents: [scout] }, refs: [] });
    await waitFor(() => b.events.some((x) => x.event === 'room-agent-mention' && x.messageId === ask.messageId), 15_000, 'the seam on the member');
    expect(b.events.filter((x) => x.event === 'room-agent-mention')).toEqual([{ kind: 'event', event: 'room-agent-mention', projectId, messageId: ask.messageId, conversationId: 'main', scopeId: 'project', agents: [scout] }]);
    expect(a.events.some((x) => x.event === 'room-agent-mention')).toBe(false);

    // both devices read the same room
    await until(async () => JSON.stringify(await shared(a, projectId)) === JSON.stringify(await shared(b, projectId)), 15_000, 'both devices agree');
    const before = await shared(a, projectId);
    expect(before.roots.length).toBe(2);
    expect(before.threads).toEqual([[[reply.messageId, 'Reading it now.', p1.messageId]]]);
    expect(before.tasks.map((t) => t[0])).toEqual([t1.taskId, t2.taskId]);
    expect(before.decisions.map((d) => [d[0], d[2]])).toEqual([[d1.decisionId, 'superseded'], [d2.decisionId, 'accepted']]);
    expect(before.roots.find((m) => m[0] === p1.messageId)).toEqual([p1.messageId, 'Draft of the harbour chapter is up (v2), @Owner.', 1, 1, false, guest.key.personId, [['eyes', [owner.key.personId]]]]);

    // both engines stop and start again from their data folders
    await b.stop();
    await a.stop();
    a = await RoomTestEngine.start('host again', rootA, caps);
    b = await RoomTestEngine.start('member again', rootB, caps);
    for (const e of [a, b]) await e.ok('net.configure', LOOPBACK_LAN);
    await a.provide(ownerDev);
    await b.provide(guestDev);
    await b.ok('project.retry', { projectId, addrs: await addressesOf(a) });
    await waitFor(() => b.replica(projectId).state === 'connected', 20_000, 'member reconnected');
    // every record is still there, once, on both
    expect(await shared(a, projectId)).toEqual(before);
    expect(await shared(b, projectId)).toEqual(before);
    // the old mention is not said again after the restart
    expect(notices(a)).toEqual([]);

    // and new ones flow both ways
    const after1 = await a.ok('room.post', { projectId, conversationId: 'main', parentId: null, body: 'Back after the restart.', mentions: { people: [], agents: [] }, refs: [] });
    const after2 = await b.ok('room.post', { projectId, conversationId: 'main', parentId: null, body: 'Me too.', mentions: { people: [], agents: [] }, refs: [] });
    await until(async () => {
      const [x, y] = await Promise.all([shared(a, projectId), shared(b, projectId)]);
      return JSON.stringify(x) === JSON.stringify(y) && x.roots.length === 4;
    }, 15_000, 'new posts on both');
    const ids = (await shared(b, projectId)).roots.map((m) => m[0]);
    expect(ids.filter((id) => id === after1.messageId).length + ids.filter((id) => id === after2.messageId).length).toBe(2);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
