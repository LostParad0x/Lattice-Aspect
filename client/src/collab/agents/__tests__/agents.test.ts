import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Package P3's Agents tab, with the routes stood in at the request boundary (client/src/api.ts request and approvalToken),
 * as 3A's tests do: the client tests run in Node with no DOM, so flows are driven through their step functions and each
 * screen is rendered as markup.
 */
const h = vi.hoisted(() => ({ calls: [] as Array<{ method: string; url: string; body: unknown; headers?: Record<string, string> }>, answers: [] as Array<(c: { method: string; url: string; body: unknown }) => unknown> }));
vi.mock('../../../api', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('../../../api');
  return {
    ...actual,
    approvalToken: async () => 'tok-1',
    request: async (method: string, url: string, body?: unknown, headers?: Record<string, string>) => {
      const c = { method, url, body, ...(headers ? { headers } : {}) };
      h.calls.push(c);
      const next = h.answers.shift();
      if (!next) throw new Error(`no stand-in answer for ${method} ${url}`);
      return next(c);
    },
  };
});

import { RUN_STATES, type OfferView, type RunView, type UsageView } from '@shared/collab/agents';
import type { CollabPersonView } from '@shared/collab/api';
import { agentsApi } from '../api';
import { askPlan, assignBody, emptyWork, offerAgent, offerable, pauseTerms, saveTerms, termsEditable, termsFrom, termsProblems, withdrawAgent, workProblems } from '../flows';
import { OfferCard, RunRow, UsageList, WorkFormView } from '../AgentsView';
import { CANCELLABLE, PLAN_WORDS, RUN_TONE, retryOffered, runMeaning, unknownOutcome, usageLines } from '../words';

const PROJECT = 'sp_' + 'ab'.repeat(16);
const ME = 'pid1_' + 'M'.repeat(43), ADA = 'pid1_' + 'A'.repeat(43);
const MY_DEV = '12D3KooW' + 'D'.repeat(44), ADA_DEV = '12D3KooW' + 'E'.repeat(44);
const HASH = 'a'.repeat(64);
const reply = (v: unknown) => () => v;
const html = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el);
const noop = () => undefined;
const people = new Map<string, CollabPersonView>([
  [ME, { personId: ME, role: 'owner', status: 'active', label: 'Robin', labelChosenBy: 'self', labelHint: {}, you: true, devices: [{ deviceId: MY_DEV, connection: 'connected', thisDevice: true }] }],
  [ADA, { personId: ADA, role: 'contributor', status: 'active', label: 'Ada', labelChosenBy: 'self', labelHint: {}, you: false, devices: [{ deviceId: ADA_DEV, connection: 'connected', thisDevice: false }] }],
]);

const offer = (over: Partial<OfferView> = {}): OfferView => ({
  ref: { personId: ME, deviceId: MY_DEV, localAgentId: 'orion' }, label: 'Orion', runtime: 'claude', termsSet: true, provider: 'claude', capacity: 2,
  scopes: ['project'], categories: ['discussion', 'research', 'editing'], paused: false, usageShare: 'summary', maxTurns: 30, maxHops: 1,
  available: true, active: 1, queued: 0, mine: true, here: true, ...over,
});
const run = (over: Partial<RunView> = {}): RunView => ({
  runId: 'run_' + '1'.repeat(32), operationId: 'op_' + '2'.repeat(32), attempt: 1, agent: { personId: ADA, deviceId: ADA_DEV, localAgentId: 'kepler' }, agentLabel: 'Kepler',
  requester: ME, requestedBy: null, category: 'research', scopeId: 'project', taskId: null, expectedTaskRevision: null, dependsOn: [],
  source: { kind: 'commit', ref: 'abc1234def', hash: HASH }, brief: 'Find the failing test', budget: { turns: 10 }, output: { kind: 'conversation', id: null },
  initiating: { kind: 'request', id: 'req-1' }, discussionOnly: false, parentRunId: null, hop: 0, grantId: null, authority: { incarnationId: 'inc_' + '3'.repeat(32), epoch: 1 },
  idempotent: false, status: 'running', state: 'running', outcome: 'pending', link: 'connected', cancelRequested: false, cancellation: null, waiting: null, reason: null,
  result: null, outputHash: null, externalId: null, usage: null, receipts: 2, revision: 3, createdAt: Date.now() - 60_000, updatedAt: Date.now() - 30_000, ...over,
});

beforeEach(() => { h.calls.length = 0; h.answers.length = 0; });
afterEach(() => { expect(h.answers.length, 'every stand-in answer was used').toBe(0); });

describe('run states', () => {
  it('every state the engine shows has a tone and a sentence; a stop stays requested until confirmed', () => {
    for (const s of RUN_STATES) {
      expect(RUN_TONE[s]).toBeTruthy();
      expect(runMeaning({ state: s, waiting: null, reason: null, cancellation: null }, 'device 12ab…').length).toBeGreaterThan(5);
    }
    expect(runMeaning({ state: 'cancel-requested', waiting: null, reason: null, cancellation: null }, 'device x')).toMatch(/until device x confirms/);
    expect(runMeaning({ state: 'stopped', waiting: null, reason: null, cancellation: 'confirmed' }, 'this PC')).toMatch(/confirmed/);
    expect(runMeaning({ state: 'disconnected', waiting: null, reason: null, cancellation: null }, 'device x')).toMatch(/nothing was started again/i);
    expect(CANCELLABLE.has('cancel-requested')).toBe(false);
    expect(CANCELLABLE.has('completed')).toBe(false);
  });

  it('an unknown outcome is explained with what to check; a retry is offered only when the destination dedupes', () => {
    const u = unknownOutcome(run({ state: 'outcome-unknown', externalId: 'gh-42' }), 'device 12ab…');
    expect(u.what).toMatch(/not known/);
    expect(u.check.join(' ')).toMatch(/records below/);
    expect(u.check.join(' ')).toMatch(/gh-42/);
    expect(u.retry).toMatch(/not offered/);
    expect(retryOffered(run({ state: 'outcome-unknown' }))).toBe(false);
    expect(retryOffered(run({ state: 'outcome-unknown', idempotent: true }))).toBe(true);
    expect(unknownOutcome(run({ state: 'outcome-unknown', idempotent: true }), 'x').retry).toMatch(/can’t do the work twice/);
    expect(retryOffered(run({ state: 'failed' }))).toBe(true);
    expect(retryOffered(run({ state: 'completed' }))).toBe(false);
  });

  it('a run row shows its device, its source snapshot, its state in words and the unknown outcome explained; untrusted text stays text', () => {
    const m = html(createElement(RunRow, { run: run({ state: 'outcome-unknown', brief: '<img src=x onerror=alert(1)>' }), people, me: ME, thisDevice: MY_DEV, open: true, receipts: null, canCancel: true, onToggle: noop, onCancel: noop, onRetry: noop, onReceipts: noop }));
    expect(m).toContain('Outcome unknown');
    expect(m).toMatch(/Runs on/);
    expect(m).toContain('Commit abc1234def (aaaaaaaaaa)');
    expect(m).toContain('Before trying again, check');
    expect(m).not.toContain('<img src=x');
    expect(m).toContain('&lt;img src=x');
    expect(m).not.toMatch(/>Retry</);
    const asked = html(createElement(RunRow, { run: run({ state: 'cancel-requested', cancelRequested: true }), people, me: ME, thisDevice: MY_DEV, open: true, receipts: null, canCancel: true, onToggle: noop, onCancel: noop, onRetry: noop, onReceipts: noop }));
    expect(asked).toContain('Stop requested');
    expect(asked).toMatch(/Waiting for device .* to confirm the stop/);
    expect(asked).not.toContain('Ask to stop');
  });
});

describe('offered agents and their terms', () => {
  it('only the owner on the PC that runs it gets live controls; others see the terms read-only', () => {
    expect(termsEditable(offer())).toBe(true);
    expect(termsEditable(offer({ here: false }))).toBe(false);
    expect(termsEditable(offer({ mine: false, here: false }))).toBe(false);
    const mine = html(createElement(OfferCard, { offer: offer(), people, me: ME, thisDevice: MY_DEV, onEdit: noop, onPause: noop, onAsk: noop }));
    expect(mine).toContain('Change what it may do');
    expect(mine).toContain('Pause');
    const theirs = html(createElement(OfferCard, { offer: offer({ ref: { personId: ADA, deviceId: ADA_DEV, localAgentId: 'kepler' }, label: 'Kepler', mine: false, here: false }), people, me: ME, thisDevice: MY_DEV, onEdit: noop, onPause: noop, onAsk: noop }));
    expect(theirs).not.toContain('Change what it may do');
    expect(theirs).toContain('Only its owner can change what it may do');
    expect(theirs).toContain('Ada');
    expect(theirs).toContain('Research');
    const unset = html(createElement(OfferCard, { offer: offer({ termsSet: false }), people, me: ME, thisDevice: MY_DEV, onEdit: noop, onPause: noop, onAsk: noop }));
    expect(unset).toContain('Not set up');
    expect(unset).toContain('Set what it may do');
    expect(unset).not.toContain('Ask for work');
  });

  it('a first offer is cautious; the form refuses impossible terms; saving sends the owner\'s terms with the token and request key', async () => {
    const t = termsFrom(offer({ termsSet: false, runtime: 'Claude Code' }));
    expect(t).toMatchObject({ provider: 'claude', capacity: 1, scopes: ['project'], paused: false, usageShare: 'summary' });
    expect(t.categories).not.toContain('publish');
    expect(termsProblems({ ...t, capacity: 0, categories: [] })).toHaveLength(2);
    h.answers.push(reply({ commandKey: 'k', durability: 'accepted', code: null }), reply({ commandKey: 'k2', durability: 'sent', code: null }));
    await saveTerms(agentsApi, PROJECT, offer(), { ...t, categories: ['research', 'discussion'] }, 'key-12345678');
    await pauseTerms(agentsApi, PROJECT, offer(), true, 'key-87654321');
    expect(h.calls[0]).toMatchObject({ method: 'POST', url: `/api/collab/projects/${PROJECT}/agents/orion/offer`, headers: { 'x-agentic-os-approval': 'tok-1' } });
    expect(h.calls[0]!.body).toMatchObject({ categories: ['discussion', 'research'], requestKey: 'key-12345678' });
    expect(h.calls[0]!.body).not.toHaveProperty('agent');
    expect(h.calls[1]!.body).toMatchObject({ paused: true, capacity: 2 });
  });
});

describe('package W1: offering one of my agents and withdrawing it', () => {
  it('offers only my unarchived agents not already offered from this PC and not made for a shared run; sends only the id', async () => {
    const local = [
      { id: 'orion', key: 'k1', title: 'Orion', provider: 'claude' },
      { id: 'kepler', key: 'k2', title: 'Kepler', provider: 'codex' },
      { id: 'old', key: 'k3', title: 'Old', provider: 'codex', archivedAt: '2026-11-01T00:00:00Z' },
      { id: 'run-1', key: `shared-run:${PROJECT}:run_x:1`, title: 'Shared run', provider: 'claude' },
    ];
    // orion is offered from this PC already; Ada's kepler is someone else's and does not hide mine
    const offers = [offer(), offer({ ref: { personId: ADA, deviceId: ADA_DEV, localAgentId: 'kepler' }, mine: false, here: false })];
    expect(offerable(local, offers).map((a) => a.id)).toEqual(['kepler']);
    h.answers.push(reply({ commandKey: 'k', durability: 'accepted', code: null }), reply({ commandKey: 'k2', durability: 'accepted', code: null }));
    await offerAgent(agentsApi, PROJECT, { id: 'kepler' }, 'key-offer-001');
    await withdrawAgent(agentsApi, PROJECT, offer(), 'key-withdraw-01');
    expect(h.calls[0]).toMatchObject({ method: 'POST', url: `/api/collab/projects/${PROJECT}/agents/offer`, body: { localAgentId: 'kepler', requestKey: 'key-offer-001' }, headers: { 'x-agentic-os-approval': 'tok-1' } });
    expect(h.calls[1]).toMatchObject({ method: 'POST', url: `/api/collab/projects/${PROJECT}/agents/orion/withdraw`, body: { requestKey: 'key-withdraw-01' } });
    const card = html(createElement(OfferCard, { offer: offer(), people, me: ME, thisDevice: MY_DEV, onEdit: noop, onPause: noop, onAsk: noop, onWithdraw: noop }));
    expect(card).toContain('Withdraw');
    expect(html(createElement(OfferCard, { offer: offer(), people, me: ME, thisDevice: MY_DEV, onEdit: noop, onPause: noop, onAsk: noop }))).not.toContain('Withdraw');
  });
});

describe('asking for work', () => {
  it('who will answer is asked first, and only a plan that takes the work lets it be sent', async () => {
    const f = { ...emptyWork(), agent: offer().ref, category: 'research' as const, brief: 'Look at the flaky test' };
    expect(workProblems({ ...f, brief: '' }, offer())).toContain('Say what the work is.');
    expect(workProblems({ ...f, category: 'deploy' }, offer())[0]).toMatch(/not offered for this kind of work/);
    expect(workProblems({ ...f, turns: 99 }, offer())[0]).toMatch(/at most 30 replies/);
    h.answers.push(reply({ entries: [{ ref: f.agent, label: 'Orion', answer: 'queued', detail: 'Two runs ahead.' }] }), reply({ entries: [{ ref: f.agent, label: 'Orion', answer: 'no-grant', detail: 'Needs a grant.' }] }));
    expect((await askPlan(agentsApi, PROJECT, f)).sends).toBe(true);
    expect((await askPlan(agentsApi, PROJECT, f)).sends).toBe(false);
    expect(h.calls[0]).toMatchObject({ url: `/api/collab/projects/${PROJECT}/agents/plan`, body: { agents: [f.agent], category: 'research', scopeId: 'project' } });
    expect(PLAN_WORDS['no-grant'].sends).toBe(false);
    const markup = html(createElement(WorkFormView, { offers: [offer()], form: f, problems: [], plan: { entries: [{ ref: f.agent, label: 'Orion', answer: 'no-grant', detail: 'Needs a grant.' }], sends: false }, planBusy: false, refusal: null, onForm: noop }));
    expect(markup).toContain('Who will answer');
    expect(markup).toContain('Needs its owner’s grant');
    expect(markup).toContain('Nothing will be sent');
  });

  it('the request is a direct request with nothing the form did not say; a retry of the send reuses its request key', async () => {
    const f = { ...emptyWork(), agent: offer().ref, category: 'discussion' as const, brief: '  Summarise the brief  ' };
    const body = assignBody(f, 'req-abc');
    expect(body).toMatchObject({ brief: 'Summarise the brief', discussionOnly: true, idempotent: false, grantId: null, parentRunId: null, initiating: { kind: 'request', id: 'req-abc' }, source: { kind: 'none' } });
    h.answers.push(reply({ runId: 'run_x', operationId: 'op_x', commandKey: 'k', durability: 'sent', code: null, current: null }), reply({ commandKey: 'k', durability: 'accepted', code: null, current: null }), reply({ commandKey: 'k', durability: 'accepted', code: null, current: null }));
    await agentsApi.assign(PROJECT, body, 'same-key-1234');
    await agentsApi.cancel(PROJECT, 'run_' + '1'.repeat(32), 'cancel-key-1');
    await agentsApi.retry(PROJECT, 'run_' + '1'.repeat(32), 'retry-key-12');
    expect(h.calls.map((c) => c.url)).toEqual([`/api/collab/projects/${PROJECT}/runs`, `/api/collab/projects/${PROJECT}/runs/run_${'1'.repeat(32)}/cancel`, `/api/collab/projects/${PROJECT}/runs/run_${'1'.repeat(32)}/retry`]);
    expect(h.calls.every((c) => c.headers?.['x-agentic-os-approval'] === 'tok-1')).toBe(true);
    expect((h.calls[0]!.body as { requestKey: string }).requestKey).toBe('same-key-1234');
  });
});

describe('usage', () => {
  const u = (over: Partial<UsageView>): UsageView => ({ personId: ADA, agents: 1, capacity: 2, runs: { active: 0, completed: 3, failed: 1, stopped: 0, unknown: 0 }, shared: 'detail', measured: { runs: 2, tokensIn: 12_000, tokensOut: 3_000, durationMs: 90_000 }, estimated: { runs: 1, tokensIn: 500, tokensOut: 100, durationMs: 4_000 }, unavailable: 1, ...over });
  it('measured, estimated and unavailable stay apart; nothing is shared when the owner shares none; tokens only with detail', () => {
    const detail = usageLines(u({}));
    expect(detail.some((l) => l.startsWith('Measured (2 runs)') && l.includes('tokens'))).toBe(true);
    expect(detail.some((l) => l.startsWith('Estimated (1 run)'))).toBe(true);
    expect(detail.some((l) => /usage unavailable/.test(l))).toBe(true);
    expect(detail.join(' ')).not.toMatch(/total|combined|allowance/i);
    expect(usageLines(u({ shared: 'summary' })).join(' ')).not.toMatch(/tokens/);
    const none = usageLines(u({ shared: 'none', measured: null, estimated: null }));
    expect(none.join(' ')).toMatch(/shares no usage/);
    expect(none.join(' ')).not.toMatch(/Measured|Estimated/);
    const m = html(createElement(UsageList, { people: [u({}), u({ personId: ME, shared: 'none', measured: null, estimated: null })], names: people, me: ME }));
    expect(m).toContain('Ada');
    expect(m).toContain('Robin');
  });
});
