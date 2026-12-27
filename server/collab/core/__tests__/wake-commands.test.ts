import { describe, expect, it } from 'vitest';
import { PROJECT_SCOPE, type AgentRef } from '../../../../shared/collab/ids.js';
import type { AgentTerms } from '../../../../shared/collab/agents.js';
import { recordIdOf } from '../../../../shared/collab/room.js';
import { agentsExt } from '../commands-agents.js';
import { answer, brief, opaque, team, type Who } from './fixtures.js';

/**
 * Room wake-ups (list 2, 2026-11-23; docs/collab/WAKE.md) at the core: an owner's run of their own agent in answer to a
 * message is that message's author's request. So a member's message makes the member the requester, and the host checks
 * their access with the owner's grant at the assignment and again at the claim (a removed member or a revoked grant leaves
 * nothing to start); the owner's own message needs no grant; a message the host does not index, a deleted one and an
 * agent's own are refused; and a member asking for the owner's agent in answer to someone's message is checked as before.
 * Each case fails if the rule in commands-agents.ts is taken out (the requester would be the owner, needing no grant).
 *
 * Caps: no process, no network, no file; every test has its own timeout.
 */

type Team = ReturnType<typeof team>;
const hex = (n: number) => n.toString(16).padStart(32, '0');
let counter = 1000;
const ids = () => { counter += 1; return { runId: `run_${hex(counter)}`, operationId: `op_${hex(counter)}` }; };

function setup(seed: string) {
  const t = team(seed);
  const alpha: AgentRef = { personId: t.id(t.who.owner), deviceId: t.who.owner.device.deviceId, localAgentId: 'alpha' };
  expect(brief(t.h.send(t.who.owner, 'agent.offer', { localAgentId: 'alpha', label: 'Alpha', runtime: 'claude' }))).toBe('accepted');
  const terms: AgentTerms = { agent: alpha, provider: 'anthropic', capacity: 2, scopes: [PROJECT_SCOPE], categories: ['discussion'], paused: false, usageShare: 'summary', maxTurns: 5, maxHops: 0 };
  expect(brief(t.h.send(t.who.owner, 'agent.terms.set', terms))).toBe('accepted');
  return { t, alpha };
}

/** A message in the project's conversation; its id, as every device knows it. */
function post(t: Team, who: Who, body: string, agents: AgentRef[] = []): string {
  const o = answer(t.h.send(who, 'room.message.post', { conversationId: 'main', parentId: null, body, mentions: { people: [], agents }, refs: [] }));
  if (!('status' in o) || o.status !== 'accepted') throw new Error(`not accepted: ${JSON.stringify(o)}`);
  return recordIdOf(o.commandKey);
}

/** A discussion run of the owner's agent in answer to one message (what agents.wake sends). */
const runBody = (alpha: AgentRef, messageId: string) => ({
  ...ids(), agent: alpha, category: 'discussion', scopeId: PROJECT_SCOPE, taskId: null, expectedTaskRevision: null, dependsOn: [], source: { kind: 'none', ref: null, hash: null },
  brief: 'Woken by a message.', budget: { turns: 3 }, output: { kind: 'conversation', id: 'main' }, initiating: { kind: 'message', id: messageId }, discussionOnly: true, parentRunId: null, grantId: null, idempotent: false,
});
/** The owner's own device asks for it. */
const wake = (t: Team, alpha: AgentRef, messageId: string) => { const body = runBody(alpha, messageId); return { body, result: t.h.send(t.who.owner, 'agent.assign', body) }; };
const membersGrant = (t: Team, name: string) => t.h.send(t.who.owner, 'grant.set', { grantId: opaque(name), grantee: { kind: 'members' }, agents: ['alpha'], actions: ['agent.run'], scopes: [PROJECT_SCOPE], duration: { kind: 'membership' }, expiresAt: null });

describe('a wake-up in answer to a message is that message\'s author\'s request', () => {
  it('a member\'s message: refused without the owner\'s grant; with it, the member is the requester and the grant is recorded', { timeout: 20_000 }, () => {
    const { t, alpha } = setup('wake-member');
    const ask = post(t, t.who.contributor, 'Alpha, what do you make of the almanac?', [alpha]);
    // without the rule the owner would be the requester and need no grant: this would be accepted
    expect(brief(wake(t, alpha, ask).result)).toBe('rejected:not-allowed');
    expect(brief(membersGrant(t, 'grant-wake'))).toBe('accepted');
    const second = wake(t, alpha, ask);
    expect(brief(second.result)).toBe('accepted');
    expect(agentsExt(t.state()).runs[second.body.runId]).toMatchObject({ requester: t.id(t.who.contributor), grant: opaque('grant-wake'), category: 'discussion', status: 'accepted' });
    // one plan per message and agent: a second wake-up for the same message is the same run
    expect(brief(wake(t, alpha, ask).result)).toBe('rejected:exists');
  });

  it('the owner\'s own message needs no grant; the requester stays the owner', { timeout: 20_000 }, () => {
    const { t, alpha } = setup('wake-owner');
    const mine = post(t, t.who.owner, 'Alpha, a word please.', [alpha]);
    const w = wake(t, alpha, mine);
    expect(brief(w.result)).toBe('accepted');
    expect(agentsExt(t.state()).runs[w.body.runId]).toMatchObject({ requester: t.id(t.who.owner), grant: null });
  });

  it('a message the host does not index, a deleted one and an agent\'s own wake nothing', { timeout: 20_000 }, () => {
    const { t, alpha } = setup('wake-refused');
    expect(brief(membersGrant(t, 'grant-refused'))).toBe('accepted');
    expect(brief(wake(t, alpha, `${t.who.contributor.device.deviceId}:never-posted-1`).result)).toBe('rejected:unknown-resource');
    const gone = post(t, t.who.contributor, 'Alpha? Never mind.', [alpha]);
    expect(brief(t.h.send(t.who.contributor, 'room.message.delete', { messageId: gone }))).toBe('accepted');
    expect(brief(wake(t, alpha, gone).result)).toBe('rejected:unknown-resource');
    // the owner's agent itself posts (as a shared run's reply does): it wakes no agent, its own owner's included
    const byAgent = post(t, { ...t.who.owner, agent: alpha }, 'Alpha here.', []);
    expect(brief(wake(t, alpha, byAgent).result)).toBe('rejected:not-allowed');
  });

  it('a removed member\'s or a revoked grant\'s wake-up is refused at the claim', { timeout: 20_000 }, () => {
    const { t, alpha } = setup('wake-claim');
    expect(brief(membersGrant(t, 'grant-claim'))).toBe('accepted');
    const fromReviewer = post(t, t.who.reviewer, 'Alpha, please look.', [alpha]);
    const fromContributor = post(t, t.who.contributor, 'Alpha, me too.', [alpha]);
    const a = wake(t, alpha, fromReviewer), b = wake(t, alpha, fromContributor);
    expect([brief(a.result), brief(b.result)]).toEqual(['accepted', 'accepted']);
    // the grant is revoked: the reviewer's wake-up has nothing to start
    expect(brief(t.h.send(t.who.owner, 'grant.revoke', { grantId: opaque('grant-claim') }))).toBe('accepted');
    expect(brief(t.h.send(t.who.owner, 'agent.run.claim', { runId: a.body.runId, attempt: 1 }))).toBe('rejected:not-allowed');
    // a new grant, then the contributor is removed: theirs has nothing to start either
    expect(brief(membersGrant(t, 'grant-claim-2'))).toBe('accepted');
    expect(brief(t.h.send(t.who.owner, 'member.remove', { personId: t.id(t.who.contributor) }))).toBe('accepted');
    expect(brief(t.h.send(t.who.owner, 'agent.run.claim', { runId: b.body.runId, attempt: 1 }))).toBe('rejected:not-allowed');
  });

  it('a member asking for the owner\'s agent in answer to someone else\'s message is checked as their own request, as before', { timeout: 20_000 }, () => {
    const { t, alpha } = setup('wake-unchanged');
    expect(brief(membersGrant(t, 'grant-unchanged'))).toBe('accepted');
    const maintainerSaid = post(t, t.who.maintainer, 'And another thing.', []);
    const body = runBody(alpha, maintainerSaid);
    expect(brief(t.h.send(t.who.contributor, 'agent.assign', body))).toBe('accepted');
    // the sender, not the message's author, asked: the contributor is the requester, under the members' grant
    expect(agentsExt(t.state()).runs[body.runId]).toMatchObject({ requester: t.id(t.who.contributor), grant: opaque('grant-unchanged') });
  });
});
