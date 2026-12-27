import { afterEach, describe, expect, it } from 'vitest';
import type { SharedProjectId } from '../../../../shared/collab/ids.js';
import { newOpaqueId } from '../../core/envelope.js';
import { cryptoRandom } from '../../core/identity.js';
import { Caps, LOOPBACK_LAN, makeDevice, makePerson, testRoot, waitFor } from '../../binding/__tests__/harness.js';
import { RoomTestEngine, stopAll, tapFrames } from './harness.js';

/**
 * A restricted conversation on three real in-process engines over loopback (package 3B; A24, and presence): a host (an
 * owner), a maintainer listed in a restricted scope, and a contributor who is not. Every frame the contributor's peer
 * node receives (messages on the session's channels and the answers to its requests) and every reply, event and log line
 * its engine sends its service are captured from before it joins. Nothing of the restricted conversation is in any of
 * them: not the scope, the conversation, its title, a message or its id, a reply, a reaction, a mention of the
 * contributor, the document, the task or the decision in it; the contributor's unread counts, mentions and conversation
 * list are those of the public room alone; no notice is said for the mention of them; presence about the restricted
 * document reaches the host but is dropped for the contributor, while presence about a public document reaches them.
 *
 * Caps: at most 6 libp2p nodes in this file (Caps; it makes 3), no engine process, every engine stopped in afterEach even
 * on failure, the test limited by its timeout, 127.0.0.1 only, no multicast.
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

const none = { people: [], agents: [] };

describe('a restricted conversation reaches nobody outside it (A24)', () => {
  it('gives an excluded member\'s engine nothing of it, in any frame or event, and drops presence about what it hides', { timeout: 180_000 }, async () => {
    const owner = makePerson('Owner'), board = makePerson('Board member'), outsider = makePerson('Outsider');
    const [ownerDev, boardDev, outsiderDev] = await Promise.all([makeDevice(owner), makeDevice(board), makeDevice(outsider)]);
    const a = await RoomTestEngine.start('host', testRoot('a24-a'), caps);
    const m = await RoomTestEngine.start('board', testRoot('a24-m'), caps);
    const x = await RoomTestEngine.start('outsider', testRoot('a24-x'), caps);
    for (const e of [a, m, x]) await e.ok('net.configure', LOOPBACK_LAN);
    await a.provide(ownerDev);
    await m.provide(boardDev);
    await x.provide(outsiderDev);
    // from before the outsider joins: its snapshot, its catch-up and everything live after
    const frames = tapFrames(x.internals.node!);
    const { projectId } = await a.ok('project.create', { name: 'Harbour trust' });
    const pid = projectId as SharedProjectId;
    for (const [e, role] of [[m, 'maintainer'], [x, 'contributor']] as const) {
      const inv = await a.ok('project.invite', { projectId, role, internet: false });
      await e.ok('project.join', { text: inv.text });
      await waitFor(() => e.replica(projectId).state === 'connected', 20_000, `${e.name} connected`);
    }

    // the public room: the outsider sees it (so the capture below is not empty for want of anything)
    const hello = await a.ok('room.post', { projectId, conversationId: 'main', parentId: null, body: 'Public hello to all.', mentions: none, refs: [] });
    await until(async () => (await x.ok('room.messages', { projectId, conversationId: 'main' })).messages.some((v) => v.messageId === hello.messageId), 15_000, 'the public post on the outsider');
    await a.ok('room.settings.set', { projectId, presenceFocus: true });

    // a restricted scope listing the board member, with its conversation, a document, a task and a decision
    const scopeId = newOpaqueId(cryptoRandom, 'scope');
    await a.ok('project.submit', { projectId, type: 'scope.set', payload: { scopeId, label: 'Board only', restricted: true, overrides: [{ personId: board.key.personId, add: [], remove: [] }] } });
    const conv = await a.ok('room.conversation.create', { projectId, scopeId, title: 'Board minutes', requestKey: 'board-minutes-1' });
    const docId = newOpaqueId(cryptoRandom, 'doc');
    await a.ok('project.submit', { projectId, type: 'resource.declare', payload: { resourceId: docId, kind: 'doc', name: 'Board pack.md', scopeId } });
    const publicDoc = newOpaqueId(cryptoRandom, 'doc');
    await a.ok('project.submit', { projectId, type: 'resource.declare', payload: { resourceId: publicDoc, kind: 'doc', name: 'Reading list.md', scopeId: 'project' } });
    await until(async () => (await m.ok('room.conversations', { projectId })).conversations.some((c) => c.conversationId === conv.conversationId), 15_000, 'the conversation on the board member');
    const secret = await m.ok('room.post', { projectId, conversationId: conv.conversationId, parentId: null, body: 'Merger terms attached, @Outsider must not know.', mentions: { people: [outsider.key.personId], agents: [] }, refs: [{ type: 'document', id: docId }] });
    const secretReply = await a.ok('room.post', { projectId, conversationId: conv.conversationId, parentId: secret.messageId, body: 'Agreed terms.', mentions: none, refs: [] });
    await a.ok('room.react', { projectId, messageId: secret.messageId, emoji: 'vault', on: true });
    const task = await a.ok('room.task.create', { projectId, scopeId, title: 'Prepare the board pack', body: '', status: 'open', priority: 'high', owner: { kind: 'person', personId: board.key.personId }, dependsOn: [], criteria: [], links: [{ type: 'message', id: secret.messageId }] });
    const decision = await a.ok('room.decision.propose', { projectId, scopeId, statement: 'Approve the merger.', links: [] });
    await until(async () => (await m.ok('room.thread', { projectId, messageId: secret.messageId })).replies.length === 1 && (await m.ok('room.tasks', { projectId })).tasks.length === 1, 15_000, 'the board member has it all');

    // presence: the board member looks at the restricted document, then at the public one
    expect(await m.ok('room.presence.set', { projectId, state: 'active', focus: { kind: 'document', id: docId } })).toMatchObject({ sent: true, focusSent: true });
    const focusOf = async (e: RoomTestEngine) => (await e.ok('room.presence', { projectId: pid })).presence.people.find((p) => p.personId === board.key.personId)?.devices.find((d) => d.deviceId === boardDev.device.deviceId)?.focus ?? null;
    await until(async () => (await focusOf(a))?.id === docId, 15_000, 'the host sees the board member\'s focus');
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(await focusOf(x)).toBeNull();
    await m.ok('room.presence.set', { projectId, state: 'active', focus: { kind: 'document', id: publicDoc } });
    await until(async () => (await focusOf(x))?.id === publicDoc, 15_000, 'the outsider sees focus on the public document');

    // one more public post, so the outsider's stream is known to have caught up past everything above
    const last = await m.ok('room.post', { projectId, conversationId: 'main', parentId: null, body: 'Public goodbye.', mentions: none, refs: [] });
    await until(async () => (await x.ok('room.messages', { projectId, conversationId: 'main' })).messages.some((v) => v.messageId === last.messageId), 15_000, 'the last public post on the outsider');
    await new Promise((resolve) => setTimeout(resolve, 300));

    // nothing of it, in any form, anywhere the outsider's engine was given or said anything
    const markers = [scopeId, conv.conversationId, 'Board only', 'Board minutes', 'Merger terms', 'must not know', 'Agreed terms', secret.messageId, secretReply.messageId, 'vault', docId, 'Board pack', task.taskId, 'Prepare the board pack', decision.decisionId, 'Approve the merger'];
    const everything = [frames.join('\n'), JSON.stringify(x.sent), JSON.stringify(x.events), x.logs.join('\n')].join('\n');
    expect(frames.length).toBeGreaterThan(10);
    expect(everything).toContain('Public goodbye');
    for (const marker of markers) expect([marker, everything.includes(marker)]).toEqual([marker, false]);
    // its counts, mentions, conversations, tasks and decisions are the public room's alone; no notice was said for the mention
    expect((await x.ok('room.unread', { projectId })).unread).toEqual({ total: 2, mentions: 0, conversations: [{ conversationId: 'main', unread: 2, mentions: 0 }] });
    expect((await x.ok('room.mentions', { projectId })).messages).toEqual([]);
    expect((await x.ok('room.conversations', { projectId })).conversations.map((c) => c.conversationId)).toEqual(['main']);
    expect([(await x.ok('room.tasks', { projectId })).tasks, (await x.ok('room.decisions', { projectId })).decisions]).toEqual([[], []]);
    expect(x.events.filter((e) => e.event === 'room-notice')).toEqual([]);
    // asking for the hidden message by its id answers exactly as for one that never existed
    const absent = `${boardDev.device.deviceId}:cnever00000000000000000000000000000`;
    const [hiddenAnswer, absentAnswer] = await Promise.all([x.request('room.thread', { projectId, messageId: secret.messageId }), x.request('room.thread', { projectId, messageId: absent })]);
    expect(hiddenAnswer).toEqual(absentAnswer);
    // the board member, mentioned nowhere, has its task notice; the host, which holds everything, sees all of it
    expect(m.events.some((e) => e.event === 'room-notice' && e.notice === 'assigned' && e.id === task.taskId)).toBe(true);
    expect((await a.ok('room.conversations', { projectId })).conversations.map((c) => c.conversationId).sort()).toEqual([conv.conversationId, 'main'].sort());
  });
});
