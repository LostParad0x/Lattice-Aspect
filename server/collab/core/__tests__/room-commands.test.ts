import { describe, expect, it } from 'vitest';
import type { Role } from '../../../../shared/collab/access.js';
import { PROJECT_SCOPE, targetKey } from '../../../../shared/collab/ids.js';
import { CORE_COMMAND_TYPES } from '../../../../shared/collab/commands.js';
import type { LogEvent } from '../../../../shared/collab/protocol.js';
import { ROOM_COMMAND_TYPES, ROOM_LIMITS, recordIdOf } from '../../../../shared/collab/room.js';
import { coreRegistry } from '../commands.js';
import { roomExt } from '../commands-room.js';
import { dedupKeyOf } from '../log.js';
import { projectEvents } from '../projection.js';
import { answer, brief, opaque, team, type Who } from './fixtures.js';

/**
 * Package 3B's command types through the core's host, deterministically (the core's harness: a seeded random source, a
 * fake clock, an in-memory store; no file, socket or timer). Who may post, edit, delete, react, mark read, manage tasks,
 * review them, propose, accept and supersede decisions and change the room's settings, role by role; stable ids; edits and
 * deletes that keep history; threads; scopes and per-recipient projection (A24 at the core's level); revision conflicts
 * and claims; superseded decisions; the bounded index.
 *
 * Caps: no process, no network, no file; every test has its own timeout.
 */

const ROLES: Role[] = ['owner', 'maintainer', 'contributor', 'reviewer', 'viewer'];
const empty = { people: [], agents: [] };

type Team = ReturnType<typeof team>;

/** Sends a command naming the revision of its target it was made against. */
function withRevision(t: Team, who: Who, type: string, payload: unknown, expectedRevision: number) {
  const command = t.h.command(who, type, payload);
  command.target = { ...command.target, expectedRevision };
  return t.h.submit(t.h.envelope(who, command), who.device.deviceId);
}

/** The id of the record an accepted command made (its device and command id). */
function madeBy(r: ReturnType<Team['h']['send']>): string {
  const o = answer(r);
  if (!('status' in o) || o.status !== 'accepted') throw new Error(`not accepted: ${JSON.stringify(o)}`);
  return recordIdOf(o.commandKey);
}

const post = (t: Team, who: Who, body: string, extra: Record<string, unknown> = {}) => t.h.send(who, 'room.message.post', { conversationId: 'main', parentId: null, body, mentions: empty, refs: [], ...extra });
const newTask = (t: Team, who: Who, extra: Record<string, unknown> = {}) => t.h.send(who, 'room.task.create', { scopeId: PROJECT_SCOPE, title: 'Write the outline', body: '', status: 'open', priority: 'normal', owner: null, dependsOn: [], criteria: ['Three sections'], links: [], ...extra });
const revisionOf = (t: Team, type: string, id: string) => t.state().revisions[targetKey({ type, id })] ?? 0;

/** A restricted scope listing only `members` (owners hold every scope), and a conversation in it. */
function restricted(t: Team, members: Who[], name = 'secret') {
  const scopeId = opaque(`scope-${name}`);
  expect(brief(t.h.send(t.who.owner, 'scope.set', { scopeId, label: `Restricted ${name}`, restricted: true, overrides: members.map((m) => ({ personId: t.id(m), add: [], remove: [] })) }))).toBe('accepted');
  const conversationId = opaque(`conv-${name}`);
  expect(brief(t.h.send(t.who.owner, 'room.conversation.create', { conversationId, scopeId, title: `Plans for ${name}` }))).toBe('accepted');
  return { scopeId, conversationId };
}

describe('the room command types are registered after the core', () => {
  it('registers each room type once, after the core types', { timeout: 10_000 }, () => {
    const types = coreRegistry().types();
    // other packages register theirs after the core too, so the room's are found in their own order, not at a fixed place
    expect(types.slice(CORE_COMMAND_TYPES.length).filter((t) => (ROOM_COMMAND_TYPES as readonly string[]).includes(t))).toEqual([...ROOM_COMMAND_TYPES]);
    expect(new Set(types).size).toBe(types.length);
  });
});

describe('who may do what in the room, role by role, through the host', () => {
  it('posting, reacting, editing and deleting one\'s own messages need discuss; viewers only under the policy', { timeout: 30_000 }, () => {
    const t = team('room-roles-discuss');
    const ownerMsg = madeBy(post(t, t.who.owner, 'Welcome.'));
    const got: Record<string, string[]> = {};
    for (const role of ROLES) {
      const who = t.who[role];
      const posted = post(t, who, `Hello from ${role}.`);
      const row = [brief(posted), brief(t.h.send(who, 'room.message.react', { messageId: ownerMsg, emoji: '+1', on: true }))];
      if (brief(posted) === 'accepted') {
        const mine = madeBy(posted);
        row.push(brief(t.h.send(who, 'room.message.edit', { messageId: mine, body: 'Edited.', people: [], refs: [] })), brief(t.h.send(who, 'room.message.delete', { messageId: mine })));
      }
      // nobody edits or deletes someone else's message, an owner included
      row.push(role === 'owner' ? 'skip' : brief(t.h.send(who, 'room.message.edit', { messageId: ownerMsg, body: 'Not mine.', people: [], refs: [] })));
      got[role] = row;
    }
    expect(got).toEqual({
      owner: ['accepted', 'accepted', 'accepted', 'accepted', 'skip'],
      maintainer: ['accepted', 'accepted', 'accepted', 'accepted', 'rejected:not-allowed'],
      contributor: ['accepted', 'accepted', 'accepted', 'accepted', 'rejected:not-allowed'],
      reviewer: ['accepted', 'accepted', 'accepted', 'accepted', 'rejected:not-allowed'],
      viewer: ['rejected:not-allowed', 'rejected:not-allowed', 'rejected:not-allowed'],
    });
    // The owner lets viewers discuss: the same viewer may post now
    expect(brief(t.h.send(t.who.owner, 'project.policy.set', { viewersDiscuss: true }))).toBe('accepted');
    expect(brief(post(t, t.who.viewer, 'Now I may.'))).toBe('accepted');
  });

  it('tasks: owners and maintainers manage, contributors under the policy, reviewers set review status only, viewers nothing', { timeout: 30_000 }, () => {
    const run = (policyOff: boolean) => {
      const t = team(`room-roles-tasks-${policyOff}`);
      if (policyOff) expect(brief(t.h.send(t.who.owner, 'project.policy.set', { contributorsManageTasks: false }))).toBe('accepted');
      const out: Record<string, string[]> = {};
      for (const role of ROLES) {
        const who = t.who[role];
        const own = newTask(t, who);
        const base = madeBy(newTask(t, t.who.owner));
        const rev = () => revisionOf(t, 'task', base);
        out[role] = [
          brief(own),
          brief(withRevision(t, who, 'room.task.update', { taskId: base, set: { title: `Renamed by ${role}` } }, rev())),
          brief(withRevision(t, who, 'room.task.review', { taskId: base, review: 'requested' }, rev())),
          brief(withRevision(t, who, 'room.task.claim', { taskId: base, agent: null }, rev())),
          brief(withRevision(t, who, 'room.task.release', { taskId: base }, rev())),
          brief(withRevision(t, who, 'room.task.assign', { taskId: base, owner: { kind: 'person', personId: t.id(t.who.owner) } }, rev())),
        ];
      }
      return out;
    };
    const manage = ['accepted', 'accepted', 'accepted', 'accepted', 'accepted', 'accepted'];
    const reviewOnly = ['rejected:not-allowed', 'rejected:not-allowed', 'accepted', 'rejected:not-allowed', 'rejected:not-allowed', 'rejected:not-allowed'];
    const none = Array(6).fill('rejected:not-allowed');
    expect(run(false)).toEqual({ owner: manage, maintainer: manage, contributor: manage, reviewer: reviewOnly, viewer: none });
    expect(run(true)).toEqual({ owner: manage, maintainer: manage, contributor: reviewOnly, reviewer: reviewOnly, viewer: none });
  });

  it('decisions: anyone who discusses proposes; owners and maintainers accept and supersede, or owners only; agents never accept', { timeout: 30_000 }, () => {
    const run = (decisionsBy: 'owners' | 'maintainers') => {
      const t = team(`room-roles-decisions-${decisionsBy}`);
      if (decisionsBy === 'owners') expect(brief(t.h.send(t.who.owner, 'room.settings.set', { decisionsBy: 'owners' }))).toBe('accepted');
      const out: Record<string, string[]> = {};
      for (const role of ROLES) {
        const who = t.who[role];
        const proposed = t.h.send(who, 'room.decision.propose', { scopeId: PROJECT_SCOPE, statement: `Use plain text (${role}).`, links: [] });
        const a = madeBy(t.h.send(t.who.owner, 'room.decision.propose', { scopeId: PROJECT_SCOPE, statement: 'First choice.', links: [] }));
        const accepted = t.h.send(who, 'room.decision.accept', { decisionId: a });
        out[role] = [brief(proposed), brief(accepted)];
      }
      return out;
    };
    expect(run('maintainers')).toEqual({
      owner: ['accepted', 'accepted'], maintainer: ['accepted', 'accepted'], contributor: ['accepted', 'rejected:not-allowed'],
      reviewer: ['accepted', 'rejected:not-allowed'], viewer: ['rejected:not-allowed', 'rejected:not-allowed'],
    });
    expect(run('owners').maintainer).toEqual(['accepted', 'rejected:not-allowed']);
    // an owner's own offered agent may post and propose for its owner, never accept or supersede
    const t = team('room-roles-agent');
    expect(brief(t.h.send(t.who.owner, 'agent.offer', { localAgentId: 'orion', label: 'Orion', runtime: 'claude' }))).toBe('accepted');
    const agent: Who = { ...t.who.owner, agent: { personId: t.id(t.who.owner), deviceId: t.who.owner.device.deviceId, localAgentId: 'orion' } };
    const d = madeBy(t.h.send(agent, 'room.decision.propose', { scopeId: PROJECT_SCOPE, statement: 'Drafted by an agent.', links: [] }));
    expect(brief(post(t, agent, 'Posted by an agent.'))).toBe('accepted');
    expect(brief(t.h.send(agent, 'room.decision.accept', { decisionId: d }))).toBe('rejected:not-allowed');
    expect(brief(t.h.send(t.who.owner, 'room.decision.accept', { decisionId: d }))).toBe('accepted');
  });

  it('the room\'s settings are an owner\'s; read markers are recorded only while read receipts are on, by anyone who reads', { timeout: 30_000 }, () => {
    const t = team('room-roles-settings');
    const msg = madeBy(post(t, t.who.owner, 'Read me.'));
    for (const role of ROLES.slice(1)) expect([role, brief(t.h.send(t.who[role], 'room.settings.set', { readReceipts: true }))]).toEqual([role, 'rejected:not-allowed']);
    // off by default: nobody's reading is recorded at all
    for (const role of ROLES) expect([role, brief(t.h.send(t.who[role], 'room.read.mark', { conversationId: 'main', messageId: msg }))]).toEqual([role, 'rejected:not-allowed']);
    expect(brief(t.h.send(t.who.owner, 'room.settings.set', { readReceipts: true }))).toBe('accepted');
    expect(brief(t.h.send(t.who.owner, 'room.settings.set', { readReceipts: true }))).toBe('rejected:no-change');
    for (const role of ROLES) expect([role, brief(t.h.send(t.who[role], 'room.read.mark', { conversationId: 'main', messageId: msg }))]).toEqual([role, 'accepted']);
    expect(roomExt(t.state()).settings).toEqual({ readReceipts: true, presenceFocus: false, decisionsBy: 'maintainers' });
  });
});

describe('stable ids: a message is the command that made it', () => {
  it('names a message by its device and command id; the same command delivered twice is one message and one event', { timeout: 10_000 }, () => {
    const t = team('room-stable');
    const command = t.h.command(t.who.contributor, 'room.message.post', { conversationId: 'main', parentId: null, body: 'Once.', mentions: empty, refs: [] });
    const envelope = t.h.envelope(t.who.contributor, command);
    const first = t.h.submit(envelope, t.who.contributor.device.deviceId);
    const again = t.h.submit(envelope, t.who.contributor.device.deviceId);
    expect([brief(first), brief(again), again.kind === 'outcome' && again.duplicate]).toEqual(['accepted', 'accepted', true]);
    const id = `${t.who.contributor.device.deviceId}:${command.commandId}`;
    expect(madeBy(first)).toBe(id);
    const events = t.h.log.events(0, 10_000).filter((e) => e.type === 'room.message.post');
    expect(events.map((e) => e.target)).toEqual([{ type: 'message', id }]);
    expect(events.map((e) => recordIdOf(dedupKeyOf(e.commandKey!)))).toEqual([id]);
    // nobody can make a record under another device's id: the target is worked out from the sender's own device
    const forged = t.h.command(t.who.maintainer, 'room.message.post', { conversationId: 'main', parentId: null, body: 'Me too.', mentions: empty, refs: [] });
    forged.target = { type: 'message', id };
    expect(brief(t.h.submit(t.h.envelope(t.who.maintainer, forged), t.who.maintainer.device.deviceId))).toBe('rejected:target-mismatch');
  });
});

describe('edits and deletes keep history', () => {
  it('an edit is a new event and a delete a tombstone; the post stays in the log, its content gone from every projection', { timeout: 10_000 }, () => {
    const t = team('room-history');
    const id = madeBy(post(t, t.who.maintainer, 'The original words.', { mentions: { people: [t.id(t.who.contributor)], agents: [] } }));
    expect(brief(t.h.send(t.who.maintainer, 'room.message.edit', { messageId: id, body: 'Second thoughts.', people: [], refs: [] }))).toBe('accepted');
    const stored = (): LogEvent[] => t.h.log.events(0, 10_000).filter((e) => e.type.startsWith('room.message'));
    const before = stored();
    expect(before.map((e) => (e.payload as { body: string }).body)).toEqual(['The original words.', 'Second thoughts.']);
    expect(brief(t.h.send(t.who.maintainer, 'room.message.delete', { messageId: id }))).toBe('accepted');
    expect(brief(t.h.send(t.who.maintainer, 'room.message.delete', { messageId: id }))).toBe('rejected:no-change');
    expect(brief(t.h.send(t.who.maintainer, 'room.message.edit', { messageId: id, body: 'Back again.', people: [], refs: [] }))).toBe('rejected:unknown-resource');
    // the log is unchanged: the same post and edit events, byte for byte, and the chain still opens (reopening replays it)
    expect(stored().slice(0, 2)).toEqual(before);
    expect(t.h.reopen().readOnlyReason).toBeNull();
    // what any member is sent of them now carries no content
    const projected = projectEvents(t.state(), t.id(t.who.contributor), stored(), t.h.log.registry).flatMap((p) => (p.kind === 'event' ? [p] : []));
    expect(projected.map((p) => [p.event.type, (p.event.payload as { body?: string }).body ?? null, p.redacted])).toEqual([
      ['room.message.post', '', true], ['room.message.edit', '', true], ['room.message.delete', null, false],
    ]);
    expect(JSON.stringify(projected)).not.toContain('original words');
    expect(JSON.stringify(projected)).not.toContain('Second thoughts');
    expect((projected[0]!.event.payload as { mentions: unknown }).mentions).toEqual(empty);
  });
});

describe('threads and reactions', () => {
  it('a reply answers a thread\'s first message in the same conversation; never a reply, never another conversation', { timeout: 10_000 }, () => {
    const t = team('room-threads');
    const root = madeBy(post(t, t.who.owner, 'Root.'));
    const reply = post(t, t.who.contributor, 'A reply.', { parentId: root });
    expect(brief(reply)).toBe('accepted');
    expect(brief(post(t, t.who.contributor, 'A reply to a reply.', { parentId: madeBy(reply) }))).toBe('rejected:not-allowed');
    const other = opaque('conv-other');
    expect(brief(t.h.send(t.who.owner, 'room.conversation.create', { conversationId: other, scopeId: PROJECT_SCOPE, title: 'Other' }))).toBe('accepted');
    expect(brief(post(t, t.who.contributor, 'Wrong place.', { conversationId: other, parentId: root }))).toBe('rejected:unknown-resource');
    expect(brief(t.h.send(t.who.reviewer, 'room.message.react', { messageId: root, emoji: '🎉', on: true }))).toBe('accepted');
    expect(brief(t.h.send(t.who.reviewer, 'room.message.react', { messageId: root, emoji: 'two words', on: true }))).toBe('rejected:invalid-payload');
    expect(roomExt(t.state()).messages[madeBy(reply)]).toMatchObject({ r: 1, c: 'main', d: 0 });
  });
});

describe('scopes: a restricted conversation reaches only those who hold it (A24, core level)', () => {
  it('gives an excluded member nothing of it: not the conversation, its title, a message, a reaction, an edit or a mention of them', { timeout: 10_000 }, () => {
    const t = team('room-scopes');
    const { scopeId, conversationId } = restricted(t, [t.who.maintainer]);
    const from = t.state().head.seq;
    const id = madeBy(t.h.send(t.who.maintainer, 'room.message.post', { conversationId, parentId: null, body: 'Hidden plans.', mentions: { people: [t.id(t.who.contributor)], agents: [] }, refs: [] }));
    expect(brief(t.h.send(t.who.owner, 'room.message.react', { messageId: id, emoji: 'ok', on: true }))).toBe('accepted');
    expect(brief(t.h.send(t.who.maintainer, 'room.message.post', { conversationId, parentId: id, body: 'Hidden reply.', mentions: empty, refs: [] }))).toBe('accepted');
    expect(brief(t.h.send(t.who.maintainer, 'room.message.edit', { messageId: id, body: 'Hidden, edited.', people: [], refs: [] }))).toBe('accepted');
    const all = t.h.log.events(0, 10_000);
    const contributor = projectEvents(t.state(), t.id(t.who.contributor), all, t.h.log.registry);
    const text = JSON.stringify(contributor);
    for (const secret of [scopeId, conversationId, 'Plans for secret', 'Hidden', id]) expect(text).not.toContain(secret);
    expect(contributor.filter((p) => p.kind === 'event' && p.event.seq > from)).toEqual([]);
    // the maintainer, who holds it, has every one of them
    expect(projectEvents(t.state(), t.id(t.who.maintainer), all, t.h.log.registry).filter((p) => p.kind === 'event' && p.event.seq > from).length).toBe(4);
  });

  it('sends an excluded member the same room events, revisions included, whether or not anything happened in the hidden conversation', { timeout: 10_000 }, () => {
    const story = (busy: boolean) => {
      const t = team('room-scopes-story');
      const { conversationId } = restricted(t, [t.who.maintainer]);
      expect(brief(t.h.send(t.who.owner, 'room.settings.set', { readReceipts: true }))).toBe('accepted');
      const pub = madeBy(post(t, t.who.owner, 'Public.'));
      if (busy) {
        const hidden = madeBy(t.h.send(t.who.maintainer, 'room.message.post', { conversationId, parentId: null, body: 'Hidden.', mentions: empty, refs: [] }));
        expect(brief(t.h.send(t.who.maintainer, 'room.read.mark', { conversationId, messageId: hidden }))).toBe('accepted');
        expect(brief(t.h.send(t.who.owner, 'room.read.mark', { conversationId, messageId: hidden }))).toBe('accepted');
      }
      for (const w of [t.who.maintainer, t.who.owner, t.who.contributor]) expect(brief(t.h.send(w, 'room.read.mark', { conversationId: 'main', messageId: pub }))).toBe('accepted');
      expect(brief(t.h.send(t.who.maintainer, 'room.message.react', { messageId: pub, emoji: 'ok', on: true }))).toBe('accepted');
      // what the wire would carry of each event for the contributor (2C strips the sequence and the chain; ids from the
      // seeded random source differ between the stories by how many were drawn, so they are compared by shape)
      return projectEvents(t.state(), t.id(t.who.contributor), t.h.log.events(0, 10_000), t.h.log.registry)
        .flatMap((p) => (p.kind === 'event' && p.event.type.startsWith('room.') ? [[p.event.type, p.event.target.type, p.event.revision, p.event.scopeId, p.event.actor.personId]] : []));
    };
    expect(story(true)).toEqual(story(false));
  });

  it('answers an excluded member\'s edit, reaction, reply or read marker on a hidden message exactly as for one that never existed', { timeout: 10_000 }, () => {
    const t = team('room-hidden-targets');
    const { conversationId } = restricted(t, [t.who.maintainer]);
    expect(brief(t.h.send(t.who.owner, 'room.settings.set', { readReceipts: true }))).toBe('accepted');
    const hidden = madeBy(t.h.send(t.who.maintainer, 'room.message.post', { conversationId, parentId: null, body: 'Hidden.', mentions: empty, refs: [] }));
    const absent = `${t.who.maintainer.device.deviceId}:cnever00000000000000000000000000000`;
    const tries = (messageId: string) => [
      t.h.send(t.who.contributor, 'room.message.edit', { messageId, body: 'x', people: [], refs: [] }),
      t.h.send(t.who.contributor, 'room.message.react', { messageId, emoji: 'x', on: true }),
      t.h.send(t.who.contributor, 'room.message.post', { conversationId: 'main', parentId: messageId, body: 'x', mentions: empty, refs: [] }),
      t.h.send(t.who.contributor, 'room.message.post', { conversationId: 'main', parentId: null, body: 'x', mentions: empty, refs: [{ type: 'message', id: messageId }] }),
    ].map((r) => { const o = answer(r) as { code?: string; detail?: string }; return [o.code, o.detail]; });
    expect(tries(hidden)).toEqual(tries(absent));
    const marker = (conv: string) => { const o = answer(t.h.send(t.who.contributor, 'room.read.mark', { conversationId: conv, messageId: hidden })) as { code?: string; detail?: string }; return [o.code, o.detail]; };
    expect(marker(conversationId)).toEqual(marker(opaque('conv-never')));
  });

  it('records a mention of someone outside the scope, and gives that person nothing; references cross no scope boundary', { timeout: 10_000 }, () => {
    const t = team('room-mentions-scope');
    const { conversationId } = restricted(t, [t.who.maintainer]);
    const hidden = madeBy(t.h.send(t.who.maintainer, 'room.message.post', { conversationId, parentId: null, body: '@Contributor should not hear this.', mentions: { people: [t.id(t.who.contributor)], agents: [] }, refs: [] }));
    expect(projectEvents(t.state(), t.id(t.who.contributor), t.h.log.events(0, 10_000), t.h.log.registry).some((p) => p.kind === 'event' && JSON.stringify(p.event).includes(hidden))).toBe(false);
    // a task everyone sees may not point at the hidden message, even for someone who holds it
    expect(brief(newTask(t, t.who.maintainer, { links: [{ type: 'message', id: hidden }] }))).toBe('rejected:not-allowed');
    // a person who is not a member, or an agent nobody offers, cannot be mentioned
    const stranger = team('room-mentions-stranger').id(team('room-mentions-stranger').who.owner);
    expect(brief(post(t, t.who.owner, 'Hi.', { mentions: { people: [stranger], agents: [] } }))).toBe('rejected:unknown-member');
    expect(brief(post(t, t.who.owner, 'Hi.', { mentions: { people: [], agents: [{ personId: t.id(t.who.owner), deviceId: t.who.owner.device.deviceId, localAgentId: 'orion' }] } }))).toBe('rejected:unknown-agent');
    expect(brief(t.h.send(t.who.owner, 'agent.offer', { localAgentId: 'orion', label: 'Orion', runtime: 'claude' }))).toBe('accepted');
    expect(brief(post(t, t.who.contributor, 'Orion, look.', { mentions: { people: [], agents: [{ personId: t.id(t.who.owner), deviceId: t.who.owner.device.deviceId, localAgentId: 'orion' }] } }))).toBe('accepted');
  });
});

describe('tasks: revisions and claims', () => {
  it('refuses the second of two edits made against the same revision; a change without a revision is refused', { timeout: 10_000 }, () => {
    const t = team('room-task-conflict');
    const id = madeBy(newTask(t, t.who.owner));
    const rev = revisionOf(t, 'task', id);
    expect(rev).toBe(1);
    const a = withRevision(t, t.who.maintainer, 'room.task.update', { taskId: id, set: { title: 'Maintainer\'s title' } }, rev);
    const b = withRevision(t, t.who.contributor, 'room.task.update', { taskId: id, set: { title: 'Contributor\'s title' } }, rev);
    expect([brief(a), brief(b)]).toEqual(['accepted', 'rejected:revision-conflict']);
    expect(revisionOf(t, 'task', id)).toBe(2);
    expect(brief(t.h.send(t.who.contributor, 'room.task.update', { taskId: id, set: { title: 'No revision' } }))).toBe('rejected:invalid-payload');
    // read again and resent against the current revision, it goes through
    expect(brief(withRevision(t, t.who.contributor, 'room.task.update', { taskId: id, set: { title: 'Contributor\'s title' } }, 2))).toBe('accepted');
  });

  it('of two claims, exactly one holds the task, whatever revision each was made against; only its owner releases it', { timeout: 10_000 }, () => {
    const t = team('room-task-claim');
    const id = madeBy(newTask(t, t.who.owner));
    const rev = revisionOf(t, 'task', id);
    const results = [t.who.maintainer, t.who.contributor].map((w) => brief(withRevision(t, w, 'room.task.claim', { taskId: id, agent: null }, rev)));
    // the second finds an owner before its stale revision is compared (the core compares revisions after a type's own checks)
    expect(results).toEqual(['accepted', 'rejected:not-allowed']);
    expect(brief(withRevision(t, t.who.contributor, 'room.task.claim', { taskId: id, agent: null }, revisionOf(t, 'task', id)))).toBe('rejected:not-allowed');
    expect(roomExt(t.state()).tasks[id]!.owner).toEqual({ kind: 'person', personId: t.id(t.who.maintainer) });
    expect(brief(withRevision(t, t.who.contributor, 'room.task.release', { taskId: id }, revisionOf(t, 'task', id)))).toBe('rejected:not-allowed');
    expect(brief(withRevision(t, t.who.maintainer, 'room.task.release', { taskId: id }, revisionOf(t, 'task', id)))).toBe('accepted');
    expect(brief(withRevision(t, t.who.contributor, 'room.task.claim', { taskId: id, agent: null }, revisionOf(t, 'task', id)))).toBe('accepted');
  });

  it('an owner must see the task, dependencies must be visible and never circular', { timeout: 10_000 }, () => {
    const t = team('room-task-rules');
    const { scopeId } = restricted(t, [t.who.maintainer], 'tasks');
    expect(brief(newTask(t, t.who.owner, { scopeId, owner: { kind: 'person', personId: t.id(t.who.contributor) } }))).toBe('rejected:not-allowed');
    const a = madeBy(newTask(t, t.who.owner)), b = madeBy(newTask(t, t.who.owner, { dependsOn: [a] }));
    expect(brief(withRevision(t, t.who.owner, 'room.task.update', { taskId: a, set: { dependsOn: [b] } }, revisionOf(t, 'task', a)))).toBe('rejected:not-allowed');
    expect(brief(withRevision(t, t.who.owner, 'room.task.update', { taskId: a, set: { dependsOn: [a] } }, revisionOf(t, 'task', a)))).toBe('rejected:not-allowed');
    const hidden = madeBy(newTask(t, t.who.maintainer, { scopeId }));
    expect(brief(newTask(t, t.who.contributor, { dependsOn: [hidden] }))).toBe('rejected:unknown-resource');
  });
});

describe('decisions: superseding keeps both', () => {
  it('a superseded decision keeps its statement and acceptance; the new one names it', { timeout: 10_000 }, () => {
    const t = team('room-decisions');
    const a = madeBy(t.h.send(t.who.contributor, 'room.decision.propose', { scopeId: PROJECT_SCOPE, statement: 'Chapters are files.', links: [] }));
    expect(brief(t.h.send(t.who.maintainer, 'room.decision.accept', { decisionId: a }))).toBe('accepted');
    const b = madeBy(t.h.send(t.who.contributor, 'room.decision.propose', { scopeId: PROJECT_SCOPE, statement: 'Chapters are documents.', links: [{ type: 'decision', id: a }] }));
    expect(brief(t.h.send(t.who.owner, 'room.decision.supersede', { decisionId: a, by: b }))).toBe('rejected:not-allowed');
    expect(brief(t.h.send(t.who.owner, 'room.decision.accept', { decisionId: b }))).toBe('accepted');
    expect(brief(t.h.send(t.who.contributor, 'room.decision.supersede', { decisionId: a, by: b }))).toBe('rejected:not-allowed');
    expect(brief(t.h.send(t.who.owner, 'room.decision.supersede', { decisionId: a, by: b }))).toBe('accepted');
    expect(brief(t.h.send(t.who.owner, 'room.decision.supersede', { decisionId: a, by: b }))).toBe('rejected:not-allowed');
    const ext = roomExt(t.state());
    expect([ext.decisions[a], ext.decisions[b]].map((d) => [d!.status, d!.by])).toEqual([['superseded', b], ['accepted', null]]);
    const events = t.h.log.events(0, 10_000).filter((e) => e.type.startsWith('room.decision'));
    expect(events.map((e) => [e.type, e.actor.personId])).toEqual([
      ['room.decision.propose', t.id(t.who.contributor)], ['room.decision.accept', t.id(t.who.maintainer)], ['room.decision.propose', t.id(t.who.contributor)],
      ['room.decision.accept', t.id(t.who.owner)], ['room.decision.supersede', t.id(t.who.owner)],
    ]);
    expect((events[0]!.payload as { statement: string }).statement).toBe('Chapters are files.');
  });
});

describe('what the host keeps is bounded, and replays the same', () => {
  it('keeps an index of the newest messages only, with their revisions; an older one is read, never changed', { timeout: 120_000 }, () => {
    const t = team('room-bounded');
    const first = madeBy(post(t, t.who.owner, 'The very first.'));
    for (let i = 0; i < ROOM_LIMITS.messagesIndexed + 64; i++) expect(brief(post(t, t.who.owner, `Message ${i}.`))).toBe('accepted');
    const ext = roomExt(t.state());
    expect(ext.indexed).toBeLessThanOrEqual(ROOM_LIMITS.messagesIndexed + 64);
    expect(Object.keys(ext.messages).length).toBe(ext.indexed);
    expect(ext.messages[first]).toBeUndefined();
    expect(Object.keys(t.state().revisions).filter((k) => k.startsWith('message:')).length).toBe(ext.indexed);
    expect(brief(t.h.send(t.who.owner, 'room.message.edit', { messageId: first, body: 'Too late.', people: [], refs: [] }))).toBe('rejected:unknown-resource');
    // replaying the log from the store reaches the same room state
    const before = JSON.stringify(roomExt(t.state()));
    t.h.reopen({ snapshotEvery: 1_000_000 });
    expect(JSON.stringify(roomExt(t.state()))).toBe(before);
  });
});
