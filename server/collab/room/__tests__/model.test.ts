import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PROJECT_SCOPE, targetKey } from '../../../../shared/collab/ids.js';
import type { LogEvent } from '../../../../shared/collab/protocol.js';
import { recordIdOf } from '../../../../shared/collab/room.js';
import { projectEvents, recipientView } from '../../core/projection.js';
import { answer, brief, opaque, team, type Who } from '../../core/__tests__/fixtures.js';
import { ProjectStore } from '../../store/project-store.js';
import { RoomRows } from '../../store/room-rows.js';
import { RoomModel, type ModelOutput } from '../model.js';

/**
 * The room's read side (package 3B, server/collab/room/model.ts) fed with real events: the core's deterministic harness
 * makes them through the host, the core's projection narrows them to one member, and a model on a temporary project
 * store applies them, as the engine service does on the host and on a replica. It proves: a message delivered twice,
 * reordered or replayed after a reconnect is one message (A21's message half); edits keep earlier versions and deletes
 * take the content; threads, reactions, unread counts, mentions and read receipts; a scope taken away takes its rows; a
 * restricted conversation leaves the excluded member's rows, counts, mentions and thread sizes exactly as without it
 * (A24 on the read side); notices and the agent seam; malformed payloads are not applied.
 *
 * Caps: temporary folders only, every store closed in afterEach; no process, no network.
 */

const PID = `sp_${'3b'.repeat(16)}`;
const stores: ProjectStore[] = [];
afterEach(() => { for (const s of stores.splice(0)) s.close(); });

type Team = ReturnType<typeof team>;
const empty = { people: [], agents: [] };

async function modelFor(personId: string): Promise<RoomModel> {
  const s = await ProjectStore.open(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'collab-3b-model-')), 'collab'), PID);
  stores.push(s);
  return new RoomModel(new RoomRows(s.database), personId);
}

/** What one member is sent of the log, as the host projects it. */
function received(t: Team, who: Who, from = 0): LogEvent[] {
  return projectEvents(t.state(), t.id(who), t.h.log.events(from, 100_000), t.h.log.registry).flatMap((p) => (p.kind === 'event' ? [p.event] : []));
}

/** Applies events in one transaction, as the engine's catch-up does; returns what applying asked for. */
function feed(m: RoomModel, events: readonly LogEvent[]): ModelOutput[] {
  const out: ModelOutput[] = [];
  m.rows.transaction(() => { for (const e of events) out.push(...m.apply(e)); });
  return out;
}

function madeBy(r: ReturnType<Team['h']['send']>): string {
  const o = answer(r);
  if (!('status' in o) || o.status !== 'accepted') throw new Error(`not accepted: ${JSON.stringify(o)}`);
  return recordIdOf(o.commandKey);
}
const post = (t: Team, who: Who, body: string, extra: Record<string, unknown> = {}) => madeBy(t.h.send(who, 'room.message.post', { conversationId: 'main', parentId: null, body, mentions: empty, refs: [], ...extra }));

describe('one message whatever arrives again (A21, the message half)', () => {
  it('applies a duplicate, a reordered duplicate and a replay after a reconnect as one message on the device', { timeout: 10_000 }, async () => {
    const t = team('room-model-dupes');
    const a = post(t, t.who.owner, 'First.');
    const b = post(t, t.who.contributor, 'Second.', { mentions: { people: [t.id(t.who.owner)], agents: [] } });
    const events = received(t, t.who.owner);
    const m = await modelFor(t.id(t.who.owner));
    const first = feed(m, events);
    // delivered again, in another order, and then the whole stream again after a "reconnect"
    const again = feed(m, [...events].reverse());
    const replay = feed(m, events);
    expect(m.counts()).toMatchObject({ message: 2 });
    expect(m.rootsPage('main', null, 10).messages.map((v) => v.messageId)).toEqual([b, a]);
    expect(first.filter((o) => o.kind === 'notice')).toEqual([{ kind: 'notice', notice: 'mention', id: b, conversationId: 'main', revision: 1 }]);
    // nothing was said a second time: no change, no notice
    expect([...again, ...replay]).toEqual([]);
  });
});

describe('history, threads, reactions, unread and read receipts', () => {
  it('keeps earlier versions of an edited message, takes the content of a deleted one, counts threads and reactions', { timeout: 10_000 }, async () => {
    const t = team('room-model-history');
    const root = post(t, t.who.owner, 'Root, first words.');
    expect(brief(t.h.send(t.who.owner, 'room.message.edit', { messageId: root, body: 'Root, second words.', people: [t.id(t.who.contributor)], refs: [] }))).toBe('accepted');
    const r1 = post(t, t.who.contributor, 'Reply one.', { parentId: root });
    const r2 = post(t, t.who.maintainer, 'Reply two.', { parentId: root });
    expect(brief(t.h.send(t.who.maintainer, 'room.message.delete', { messageId: r2 }))).toBe('accepted');
    for (const w of [t.who.contributor, t.who.maintainer]) expect(brief(t.h.send(w, 'room.message.react', { messageId: root, emoji: '+1', on: true }))).toBe('accepted');
    expect(brief(t.h.send(t.who.maintainer, 'room.message.react', { messageId: root, emoji: '+1', on: false }))).toBe('accepted');
    const m = await modelFor(t.id(t.who.contributor));
    feed(m, received(t, t.who.contributor));
    const [view] = m.rootsPage('main', null, 10).messages;
    expect(view).toMatchObject({ messageId: root, body: 'Root, second words.', edited: 1, replies: 1, mentionsMe: true, reactions: [{ emoji: '+1', people: [t.id(t.who.contributor)], mine: true }] });
    expect(m.versions(m.message(root)!)).toEqual([{ body: 'Root, first words.', at: expect.any(Number) }]);
    expect(m.repliesPage(root, 0, 10).messages.map((v) => [v.messageId, v.body, v.deleted])).toEqual([[r1, 'Reply one.', false], [r2, '', true]]);
    expect(JSON.stringify(m.repliesPage(root, 0, 10))).not.toContain('Reply two');
  });

  it('counts unread and mentions per conversation from this person\'s place; their own markers move it, others\' show as read', { timeout: 10_000 }, async () => {
    const t = team('room-model-unread');
    expect(brief(t.h.send(t.who.owner, 'room.settings.set', { readReceipts: true }))).toBe('accepted');
    const mine = post(t, t.who.contributor, 'Mine.');
    post(t, t.who.owner, 'For you.', { mentions: { people: [t.id(t.who.contributor)], agents: [] } });
    const last = post(t, t.who.maintainer, 'Another.');
    const m = await modelFor(t.id(t.who.contributor));
    feed(m, received(t, t.who.contributor));
    expect(m.unread()).toEqual({ total: 2, mentions: 1, conversations: [{ conversationId: 'main', unread: 2, mentions: 1 }] });
    expect(m.rootsPage('main', null, 10).messages.find((v) => v.messageId === mine)!.delivery).toBe('delivered');
    // The owner read up to the last message: this person's own message shows as read
    const from = t.state().head.seq;
    expect(brief(t.h.send(t.who.owner, 'room.read.mark', { conversationId: 'main', messageId: last }))).toBe('accepted');
    // and this person's marker from another of their devices moves their place here
    expect(brief(t.h.send(t.who.contributor, 'room.read.mark', { conversationId: 'main', messageId: last }))).toBe('accepted');
    feed(m, received(t, t.who.contributor, from));
    expect(m.rootsPage('main', null, 10).messages.find((v) => v.messageId === mine)!.delivery).toBe('read');
    expect(m.unread().total).toBe(0);
  });
});

describe('access: what a person may see now is all a device keeps', () => {
  it('drops a scope\'s conversation, messages, tasks and decisions the moment its person no longer holds it', { timeout: 10_000 }, async () => {
    const t = team('room-model-access');
    const scopeId = opaque('scope-a');
    expect(brief(t.h.send(t.who.owner, 'scope.set', { scopeId, label: 'Team A', restricted: true, overrides: [{ personId: t.id(t.who.maintainer), add: [], remove: [] }] }))).toBe('accepted');
    const conversationId = opaque('conv-a');
    expect(brief(t.h.send(t.who.owner, 'room.conversation.create', { conversationId, scopeId, title: 'Team A talk' }))).toBe('accepted');
    post(t, t.who.maintainer, 'Inside A.', { conversationId });
    madeBy(t.h.send(t.who.maintainer, 'room.task.create', { scopeId, title: 'A task', body: '', status: 'open', priority: 'high', owner: null, dependsOn: [], criteria: [], links: [] }));
    post(t, t.who.owner, 'Public.');
    const m = await modelFor(t.id(t.who.maintainer));
    feed(m, received(t, t.who.maintainer));
    m.rows.transaction(() => m.reconcileScopes(recipientView(t.state(), t.id(t.who.maintainer)).held));
    expect(m.counts()).toMatchObject({ conversation: 1, message: 2, task: 1 });
    // The owner takes the maintainer out of the scope
    expect(brief(t.h.send(t.who.owner, 'scope.set', { scopeId, label: 'Team A', restricted: true, overrides: [] }))).toBe('accepted');
    let dropped = 0;
    m.rows.transaction(() => { dropped = m.reconcileScopes(recipientView(t.state(), t.id(t.who.maintainer)).held); });
    expect(dropped).toBe(3);
    expect(m.counts()).toMatchObject({ conversation: 0, message: 1, task: 0 });
    expect(JSON.stringify(m.conversations([{ id: PROJECT_SCOPE, restricted: false }], 'Book'))).not.toContain('Team A');
  });
});

describe('a restricted conversation on the excluded member\'s device (A24, read side)', () => {
  it('leaves their rows, unread counts, mentions, thread sizes and outputs exactly as if nothing happened there', { timeout: 15_000 }, async () => {
    const story = async (hidden: boolean) => {
      const t = team('room-model-a24');
      const scopeId = opaque('scope-hidden');
      expect(brief(t.h.send(t.who.owner, 'scope.set', { scopeId, label: 'Hidden', restricted: true, overrides: [{ personId: t.id(t.who.maintainer), add: [], remove: [] }] }))).toBe('accepted');
      const conversationId = opaque('conv-hidden');
      expect(brief(t.h.send(t.who.owner, 'room.conversation.create', { conversationId, scopeId, title: 'Hidden talk' }))).toBe('accepted');
      const root = post(t, t.who.owner, 'Public root.');
      if (hidden) {
        const secret = post(t, t.who.maintainer, 'Secret, @Contributor.', { conversationId, mentions: { people: [t.id(t.who.contributor)], agents: [] } });
        post(t, t.who.owner, 'Secret reply.', { conversationId, parentId: secret });
        expect(brief(t.h.send(t.who.owner, 'room.message.react', { messageId: secret, emoji: 'x', on: true }))).toBe('accepted');
      }
      post(t, t.who.maintainer, 'Public reply.', { parentId: root });
      const m = await modelFor(t.id(t.who.contributor));
      const outputs = feed(m, received(t, t.who.contributor));
      const view = { conversations: m.conversations([{ id: PROJECT_SCOPE, restricted: false }], 'Book'), unread: m.unread(), mentions: m.mentionsPage(null, 50).messages.length, roots: m.rootsPage('main', null, 50).messages.map((v) => [v.body, v.replies]), counts: m.counts() };
      return { view, outputs: outputs.map((o) => ({ ...o, id: o.kind === 'change' && o.id ? 'id' : null })) };
    };
    const quiet = await story(false), busy = await story(true);
    expect(busy.view).toEqual(quiet.view);
    expect(busy.outputs).toEqual(quiet.outputs);
    expect(JSON.stringify(busy)).not.toContain('Secret');
  });
});

describe('tasks, decisions, notices and the agent seam', () => {
  it('follows a task\'s revision and owner, tells this person when a task is given to them, keeps both superseded decisions', { timeout: 10_000 }, async () => {
    const t = team('room-model-tasks');
    const task = madeBy(t.h.send(t.who.owner, 'room.task.create', { scopeId: PROJECT_SCOPE, title: 'Draft chapter one', body: 'About the harbour.', status: 'open', priority: 'normal', owner: null, dependsOn: [], criteria: ['2,000 words'], links: [] }));
    const rev = () => t.state().revisions[targetKey({ type: 'task', id: task })]!;
    const send = (type: string, payload: unknown) => { const c = t.h.command(t.who.owner, type, payload); c.target = { ...c.target, expectedRevision: rev() }; return brief(t.h.submit(t.h.envelope(t.who.owner, c), t.who.owner.device.deviceId)); };
    expect(send('room.task.assign', { taskId: task, owner: { kind: 'person', personId: t.id(t.who.contributor) } })).toBe('accepted');
    expect(send('room.task.update', { taskId: task, set: { status: 'in-progress' } })).toBe('accepted');
    const a = madeBy(t.h.send(t.who.owner, 'room.decision.propose', { scopeId: PROJECT_SCOPE, statement: 'British spelling.', links: [] }));
    expect(brief(t.h.send(t.who.owner, 'room.decision.accept', { decisionId: a }))).toBe('accepted');
    const b = madeBy(t.h.send(t.who.owner, 'room.decision.propose', { scopeId: PROJECT_SCOPE, statement: 'American spelling.', links: [{ type: 'decision', id: a }] }));
    expect(brief(t.h.send(t.who.owner, 'room.decision.accept', { decisionId: b }))).toBe('accepted');
    expect(brief(t.h.send(t.who.owner, 'room.decision.supersede', { decisionId: a, by: b }))).toBe('accepted');
    const m = await modelFor(t.id(t.who.contributor));
    const out = feed(m, received(t, t.who.contributor));
    expect(m.task(task)).toMatchObject({ status: 'in-progress', owner: { kind: 'person', personId: t.id(t.who.contributor) }, revision: rev(), criteria: ['2,000 words'] });
    expect(out.filter((o) => o.kind === 'notice')).toEqual([{ kind: 'notice', notice: 'assigned', id: task, conversationId: null, revision: 2 }]);
    expect([m.decision(a), m.decision(b)].map((d) => [d!.statement, d!.status, d!.supersededBy, d!.supersedes, d!.acceptedBy])).toEqual([
      ['British spelling.', 'superseded', b, [], t.id(t.who.owner)], ['American spelling.', 'accepted', null, [a], t.id(t.who.owner)],
    ]);
  });

  it('hands the agent seam a message that mentions agents of this device\'s person, once, and nothing for anyone else\'s', { timeout: 10_000 }, async () => {
    const t = team('room-model-seam');
    for (const w of [t.who.owner, t.who.maintainer]) expect(brief(t.h.send(w, 'agent.offer', { localAgentId: 'orion', label: 'Orion', runtime: 'claude' }))).toBe('accepted');
    // two agents named Orion, told apart by their owners
    const ownersOrion = { personId: t.id(t.who.owner), deviceId: t.who.owner.device.deviceId, localAgentId: 'orion' };
    const maintainersOrion = { personId: t.id(t.who.maintainer), deviceId: t.who.maintainer.device.deviceId, localAgentId: 'orion' };
    const id = post(t, t.who.contributor, 'Orion, both of you.', { mentions: { people: [], agents: [ownersOrion, maintainersOrion] } });
    const ownerModel = await modelFor(t.id(t.who.owner)), contributorModel = await modelFor(t.id(t.who.contributor));
    const seams = (o: ModelOutput[]) => o.filter((x) => x.kind === 'agents');
    expect(seams(feed(ownerModel, received(t, t.who.owner)))).toEqual([{ kind: 'agents', messageId: id, conversationId: 'main', scopeId: PROJECT_SCOPE, agents: [ownersOrion] }]);
    expect(seams(feed(ownerModel, received(t, t.who.owner)))).toEqual([]);
    expect(seams(feed(contributorModel, received(t, t.who.contributor)))).toEqual([]);
  });

  it('applies nothing that does not fit its shape, from a host that sends it', { timeout: 10_000 }, async () => {
    const t = team('room-model-hostile');
    post(t, t.who.owner, 'Fine.');
    const [good] = received(t, t.who.owner).filter((e) => e.type === 'room.message.post');
    const m = await modelFor(t.id(t.who.contributor));
    const bad: LogEvent[] = [
      { ...good!, payload: { ...(good!.payload as object), mentions: 'everyone' } },
      { ...good!, target: { type: 'message', id: 'not-a-record' }, payload: { ...(good!.payload as object) } },
      { ...good!, payload: { ...(good!.payload as object), body: 'x'.repeat(9000) } },
      { ...good!, type: 'room.message.react', payload: { messageId: 'nope', emoji: 'x', on: 'yes' } },
    ];
    expect(feed(m, bad)).toEqual([]);
    expect([m.skipped, m.counts().message]).toEqual([4, 0]);
  });
});

// Package T2 (the live trial): a member who joined before anything was said was told "Earlier messages are not on this PC".
describe("a member's copy says history is partial only when it is", () => {
  it('nothing missing: complete; an event about a record never received: partial, said once', { timeout: 10_000 }, async () => {
    const t = team('room-model-gap');
    const first = post(t, t.who.owner, 'Before the member caught up.');
    const at = t.h.log.events(0, 100_000).at(-1)!.seq;
    const reply = post(t, t.who.owner, 'A reply.', { parentId: first });
    const task = madeBy(t.h.send(t.who.owner, 'room.task.create', { scopeId: PROJECT_SCOPE, title: 'Later task', body: '', status: 'open', priority: 'normal', owner: null, dependsOn: [], criteria: [], links: [] }));
    void reply; void task;
    // a member whose copy holds everything from the start: complete, whatever it applies
    const whole = await modelFor(t.id(t.who.contributor));
    whole.detectGaps = true;
    feed(whole, received(t, t.who.contributor));
    expect(whole.history()).toBe('complete');
    // a member whose copy starts after the first post: the reply names a message it never received
    const late = await modelFor(t.id(t.who.contributor));
    late.detectGaps = true;
    const out = feed(late, received(t, t.who.contributor, at));
    expect(late.history()).toBe('partial');
    expect(out.filter((o) => o.kind === 'change' && o.change === 'history')).toHaveLength(1);
    // the host reads its whole log and is never told this
    const host = await modelFor(t.id(t.who.owner));
    feed(host, received(t, t.who.owner, at));
    expect(host.history()).toBe('complete');
  });
});
