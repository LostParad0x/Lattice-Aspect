import { describe, expect, it } from 'vitest';
import { PROJECT_SCOPE, agentKey, type AgentRef } from '../../../../shared/collab/ids.js';
import { AGENT_COMMAND_TYPES, type AgentTerms } from '../../../../shared/collab/agents.js';
import type { LogEvent } from '../../../../shared/collab/protocol.js';
import { coreRegistry } from '../commands.js';
import { agentsExt } from '../commands-agents.js';
import { projectEvents } from '../projection.js';
import { answer, brief, opaque, team, type Who } from './fixtures.js';

/**
 * Package 5A's command types through the core's host, deterministically (seeded random source, fake clock, in-memory
 * store; no file, socket or timer): only an agent's owner sets its terms; an assignment is checked against the terms, the
 * grants and the concurrency bounds and plans once per initiating event; only the agent's device claims, once, within
 * capacity, with the requester's access checked again; reports move the run only along allowed steps, a late attempt's
 * result is kept without moving it; a stop before the claim stops at once, after it waits for the device; a retry keeps
 * the operation id; usage detail reaches others only as its owner shares it.
 *
 * Caps: no process, no network, no file; every test has its own timeout.
 */

type Team = ReturnType<typeof team>;
const hex = (n: number) => n.toString(16).padStart(32, '0');
let counter = 0;
const ids = () => { counter += 1; return { runId: `run_${hex(counter)}`, operationId: `op_${hex(counter)}` }; };
const H = 'a'.repeat(64);

function setup(seed: string) {
  const t = team(seed);
  const alpha: AgentRef = { personId: t.id(t.who.owner), deviceId: t.who.owner.device.deviceId, localAgentId: 'alpha' };
  expect(brief(t.h.send(t.who.owner, 'agent.offer', { localAgentId: 'alpha', label: 'Alpha', runtime: 'claude' }))).toBe('accepted');
  return { t, alpha };
}

const terms = (agent: AgentRef, over: Partial<AgentTerms> = {}): AgentTerms => ({ agent, provider: 'anthropic', capacity: 1, scopes: [PROJECT_SCOPE], categories: ['discussion', 'research', 'editing'], paused: false, usageShare: 'summary', maxTurns: 20, maxHops: 1, ...over });

function assignBody(agent: AgentRef, over: Record<string, unknown> = {}) {
  return {
    ...ids(), agent, category: 'research', scopeId: PROJECT_SCOPE, taskId: null, expectedTaskRevision: null, dependsOn: [],
    source: { kind: 'none', ref: null, hash: null }, brief: 'Find the 1931 almanac.', budget: { turns: 5 }, output: { kind: 'conversation', id: 'main' },
    initiating: { kind: 'request', id: `req-${counter}` }, discussionOnly: false, parentRunId: null, grantId: null, idempotent: false, ...over,
  };
}

const receipt = (over: Record<string, unknown> = {}) => ({ stage: 'progress', inputHash: H, outputHash: null, externalId: null, at: 1, observation: '', cancellation: null, usage: null, output: null, ...over });
const reportBody = (runId: string, status: string, attempt = 1, over: Record<string, unknown> = {}) => ({ runId, attempt, status, reason: null, receipt: receipt(over) });
const membersGrant = (t: Team) => t.h.send(t.who.owner, 'grant.set', { grantId: opaque('grant-members'), grantee: { kind: 'members' }, agents: ['alpha'], actions: ['agent.run'], scopes: [PROJECT_SCOPE], duration: { kind: 'membership' }, expiresAt: null });
const runOf = (t: Team, runId: string) => agentsExt(t.state()).runs[runId];

describe('agent command types are registered once', () => {
  it('registers the six types once each', { timeout: 10_000 }, () => {
    const types = coreRegistry().types();
    for (const type of AGENT_COMMAND_TYPES) expect(types.filter((x) => x === type)).toHaveLength(1);
  });
});

describe('offers: only the owner sets an agent\'s terms', () => {
  it('another member, whatever their role, and an agent cannot widen an offer', { timeout: 20_000 }, () => {
    const { t, alpha } = setup('agents-terms');
    expect(brief(t.h.send(t.who.owner, 'agent.terms.set', terms(alpha)))).toBe('accepted');
    // a maintainer and a contributor naming the owner's agent are refused; the terms stay as the owner set them
    expect(brief(t.h.send(t.who.maintainer, 'agent.terms.set', terms(alpha, { categories: ['deploy'], capacity: 8 })))).toBe('rejected:not-allowed');
    expect(brief(t.h.send(t.who.contributor, 'agent.terms.set', terms(alpha, { paused: false, maxTurns: 200 })))).toBe('rejected:not-allowed');
    // the owner's own agent cannot change them either (a person's decision)
    const asAgent: Who = { ...t.who.owner, agent: alpha };
    expect(brief(t.h.send(asAgent, 'agent.terms.set', terms(alpha, { capacity: 8 })))).toBe('rejected:not-allowed');
    expect(agentsExt(t.state()).terms[agentKey(alpha)]).toMatchObject({ capacity: 1, maxTurns: 20, categories: ['discussion', 'research', 'editing'] });
    // a scope the owner does not hold, or an agent not offered, is refused
    expect(brief(t.h.send(t.who.owner, 'agent.terms.set', terms(alpha, { scopes: ['nowhere'] })))).toBe('rejected:unknown-scope');
    expect(brief(t.h.send(t.who.owner, 'agent.terms.set', terms({ ...alpha, localAgentId: 'ghost' })))).toBe('rejected:unknown-agent');
  });
});

describe('assignments', () => {
  it('are checked against the terms and the device owner\'s grant, and plan once per initiating event', { timeout: 20_000 }, () => {
    const { t, alpha } = setup('agents-assign');
    // no terms yet: nothing is taken
    expect(brief(t.h.send(t.who.contributor, 'agent.assign', assignBody(alpha)))).toBe('rejected:not-allowed');
    expect(brief(t.h.send(t.who.owner, 'agent.terms.set', terms(alpha)))).toBe('accepted');
    // another member needs the device owner's grant, whatever their role
    expect(brief(t.h.send(t.who.maintainer, 'agent.assign', assignBody(alpha)))).toBe('rejected:not-allowed');
    expect(brief(membersGrant(t))).toBe('accepted');
    // the terms bound the kind of work, the scope and the budget
    expect(brief(t.h.send(t.who.contributor, 'agent.assign', assignBody(alpha, { category: 'testing' })))).toBe('rejected:not-allowed');
    expect(brief(t.h.send(t.who.contributor, 'agent.assign', assignBody(alpha, { budget: { turns: 50 } })))).toBe('rejected:limit');
    // a reviewer may discuss but not edit: an editing run is refused for them, a research run is not
    expect(brief(t.h.send(t.who.reviewer, 'agent.assign', assignBody(alpha, { category: 'editing' })))).toBe('rejected:not-allowed');
    const msg = { kind: 'message', id: 'msg-1' };
    const first = assignBody(alpha, { initiating: msg });
    expect(brief(t.h.send(t.who.contributor, 'agent.assign', first))).toBe('accepted');
    const run = runOf(t, first.runId)!;
    expect(run).toMatchObject({ requester: t.id(t.who.contributor), status: 'accepted', attempt: 1, inc: t.h.incarnationId, epoch: 1, grant: opaque('grant-members') });
    // the same event for the same agent plans once, from anyone and with any new run id
    expect(brief(t.h.send(t.who.maintainer, 'agent.assign', assignBody(alpha, { initiating: msg })))).toBe('rejected:exists');
    // pausing the agent stops new work
    expect(brief(t.h.send(t.who.owner, 'agent.terms.set', terms(alpha, { paused: true })))).toBe('accepted');
    expect(brief(t.h.send(t.who.contributor, 'agent.assign', assignBody(alpha)))).toBe('rejected:not-allowed');
  });
});

describe('claims, reports, cancellation and retries', () => {
  it('only the agent\'s device claims, once, within capacity; reports move along allowed steps', { timeout: 20_000 }, () => {
    const { t, alpha } = setup('agents-claim');
    expect(brief(t.h.send(t.who.owner, 'agent.terms.set', terms(alpha)))).toBe('accepted');
    expect(brief(membersGrant(t))).toBe('accepted');
    const a = assignBody(alpha), b = assignBody(alpha);
    expect(brief(t.h.send(t.who.contributor, 'agent.assign', a))).toBe('accepted');
    expect(brief(t.h.send(t.who.contributor, 'agent.assign', b))).toBe('accepted');
    // the requester's own device cannot claim someone else's agent
    expect(brief(t.h.send(t.who.contributor, 'agent.run.claim', { runId: a.runId, attempt: 1 }))).toBe('rejected:not-allowed');
    expect(brief(t.h.send(t.who.owner, 'agent.run.claim', { runId: a.runId, attempt: 1 }))).toBe('accepted');
    // a second claim of the same attempt (a duplicate delivery with a new command) starts nothing
    expect(brief(t.h.send(t.who.owner, 'agent.run.claim', { runId: a.runId, attempt: 1 }))).toBe('rejected:no-change');
    // capacity 1: the second run waits its turn
    expect(brief(t.h.send(t.who.owner, 'agent.run.claim', { runId: b.runId, attempt: 1 }))).toBe('rejected:limit');
    expect(brief(t.h.send(t.who.owner, 'agent.run.report', reportBody(a.runId, 'running', 1, { stage: 'started' })))).toBe('accepted');
    expect(brief(t.h.send(t.who.contributor, 'agent.run.report', reportBody(a.runId, 'completed')))).toBe('rejected:not-allowed');
    expect(brief(t.h.send(t.who.owner, 'agent.run.report', reportBody(a.runId, 'completed', 1, { stage: 'finished', output: 'Found it.' })))).toBe('accepted');
    expect(brief(t.h.send(t.who.owner, 'agent.run.report', reportBody(a.runId, 'running')))).toBe('rejected:no-change');
    expect(runOf(t, a.runId)!.status).toBe('completed');
    expect(brief(t.h.send(t.who.owner, 'agent.run.claim', { runId: b.runId, attempt: 1 }))).toBe('accepted');
  });

  it('a stop before the claim stops at once; after it, it waits for the device to confirm', { timeout: 20_000 }, () => {
    const { t, alpha } = setup('agents-cancel');
    expect(brief(t.h.send(t.who.owner, 'agent.terms.set', terms(alpha, { capacity: 2 })))).toBe('accepted');
    expect(brief(membersGrant(t))).toBe('accepted');
    const a = assignBody(alpha), b = assignBody(alpha);
    for (const x of [a, b]) expect(brief(t.h.send(t.who.contributor, 'agent.assign', x))).toBe('accepted');
    // a member with no part in the run cannot stop it
    expect(brief(t.h.send(t.who.reviewer, 'agent.run.cancel', { runId: a.runId }))).toBe('rejected:not-allowed');
    expect(brief(t.h.send(t.who.contributor, 'agent.run.cancel', { runId: a.runId }))).toBe('accepted');
    expect(runOf(t, a.runId)).toMatchObject({ status: 'stopped', cancel: false });
    expect(brief(t.h.send(t.who.owner, 'agent.run.claim', { runId: b.runId, attempt: 1 }))).toBe('accepted');
    expect(brief(t.h.send(t.who.contributor, 'agent.run.cancel', { runId: b.runId }))).toBe('accepted');
    expect(runOf(t, b.runId)).toMatchObject({ status: 'starting', cancel: true });
    expect(brief(t.h.send(t.who.contributor, 'agent.run.cancel', { runId: b.runId }))).toBe('rejected:no-change');
    expect(brief(t.h.send(t.who.owner, 'agent.run.report', reportBody(b.runId, 'stopped', 1, { stage: 'stop-confirmed', cancellation: 'confirmed' })))).toBe('accepted');
    expect(runOf(t, b.runId)!.status).toBe('stopped');
  });

  it('a retry keeps the operation id; an unknown outcome is retried only when the destination dedupes; a late result is kept', { timeout: 20_000 }, () => {
    const { t, alpha } = setup('agents-retry');
    expect(brief(t.h.send(t.who.owner, 'agent.terms.set', terms(alpha, { capacity: 2 })))).toBe('accepted');
    expect(brief(membersGrant(t))).toBe('accepted');
    const a = assignBody(alpha), b = assignBody(alpha, { idempotent: true });
    for (const x of [a, b]) expect(brief(t.h.send(t.who.contributor, 'agent.assign', x))).toBe('accepted');
    for (const x of [a, b]) {
      expect(brief(t.h.send(t.who.owner, 'agent.run.claim', { runId: x.runId, attempt: 1 }))).toBe('accepted');
      expect(brief(t.h.send(t.who.owner, 'agent.run.report', reportBody(x.runId, 'outcome-unknown', 1, { stage: 'reconciled' })))).toBe('accepted');
    }
    expect(brief(t.h.send(t.who.contributor, 'agent.run.retry', { runId: a.runId }))).toBe('rejected:not-allowed');
    expect(brief(t.h.send(t.who.contributor, 'agent.run.retry', { runId: b.runId }))).toBe('accepted');
    expect(runOf(t, b.runId)).toMatchObject({ attempt: 2, status: 'accepted', op: b.operationId });
    // the first attempt's result arrives after the retry: accepted, attributed, the run unchanged
    const late = t.h.send(t.who.owner, 'agent.run.report', reportBody(b.runId, 'completed', 1, { stage: 'finished', output: 'Done after all.' }));
    expect(brief(late)).toBe('accepted');
    expect(runOf(t, b.runId)!.status).toBe('accepted');
  });

  it('a removed member\'s accepted work is refused at the claim, and they can ask for nothing more', { timeout: 20_000 }, () => {
    const { t, alpha } = setup('agents-removed');
    expect(brief(t.h.send(t.who.owner, 'agent.terms.set', terms(alpha)))).toBe('accepted');
    expect(brief(membersGrant(t))).toBe('accepted');
    const a = assignBody(alpha);
    expect(brief(t.h.send(t.who.contributor, 'agent.assign', a))).toBe('accepted');
    expect(brief(t.h.send(t.who.owner, 'member.remove', { personId: t.id(t.who.contributor) }))).toBe('accepted');
    const refused = answer(t.h.send(t.who.owner, 'agent.run.claim', { runId: a.runId, attempt: 1 }));
    expect(refused).toMatchObject({ status: 'rejected', code: 'not-allowed' });
    expect((refused as { detail: string }).detail).toMatch(/no longer in the project/);
    // the agent's device declines it, so it ends as failed
    expect(brief(t.h.send(t.who.owner, 'agent.run.report', { ...reportBody(a.runId, 'failed', 1, { stage: 'declined' }), reason: 'access' }))).toBe('accepted');
    expect(brief(t.h.send(t.who.contributor, 'agent.assign', assignBody(alpha)))).toBe('refused:not-member');
    // a revoked grant does the same for a member still in the project
    const b = assignBody(alpha);
    expect(brief(t.h.send(t.who.maintainer, 'agent.assign', b))).toBe('accepted');
    expect(brief(t.h.send(t.who.owner, 'grant.revoke', { grantId: opaque('grant-members') }))).toBe('accepted');
    expect(brief(t.h.send(t.who.owner, 'agent.run.claim', { runId: b.runId, attempt: 1 }))).toBe('rejected:not-allowed');
  });

  it('usage detail reaches other members only as the agent\'s owner shares it', { timeout: 20_000 }, () => {
    const { t, alpha } = setup('agents-usage');
    expect(brief(t.h.send(t.who.owner, 'agent.terms.set', terms(alpha, { usageShare: 'summary' })))).toBe('accepted');
    expect(brief(membersGrant(t))).toBe('accepted');
    const a = assignBody(alpha);
    expect(brief(t.h.send(t.who.contributor, 'agent.assign', a))).toBe('accepted');
    expect(brief(t.h.send(t.who.owner, 'agent.run.claim', { runId: a.runId, attempt: 1 }))).toBe('accepted');
    expect(brief(t.h.send(t.who.owner, 'agent.run.report', reportBody(a.runId, 'completed', 1, { stage: 'finished', usage: { kind: 'measured', tokensIn: 1200, tokensOut: 300, durationMs: 4000 } })))).toBe('accepted');
    const events = t.h.store.readEvents(0, 1000) as LogEvent[];
    const seen = (who: Who) => projectEvents(t.state(), t.id(who), events, coreRegistry()).flatMap((x) => (x.kind === 'event' && x.event.type === 'agent.run.report' ? [(x.event.payload as { receipt: { usage: unknown } }).receipt.usage] : []));
    expect(seen(t.who.owner)).toEqual([{ kind: 'measured', tokensIn: 1200, tokensOut: 300, durationMs: 4000 }]);
    expect(seen(t.who.contributor)).toEqual([{ kind: 'measured', tokensIn: null, tokensOut: null, durationMs: 4000 }]);
    expect(brief(t.h.send(t.who.owner, 'agent.terms.set', terms(alpha, { usageShare: 'none' })))).toBe('accepted');
    expect(seen(t.who.contributor)).toEqual([null]);
  });
});
