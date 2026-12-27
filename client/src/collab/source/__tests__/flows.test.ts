import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const calls: Array<{ method: string; url: string; body?: unknown; headers?: Record<string, string> }> = [];
  const answers: Array<(c: { method: string; url: string; body?: unknown }) => unknown> = [];
  const tokens = { n: 0 };
  return { calls, answers, tokens };
});
vi.mock('../../../api', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('../../../api');
  return {
    ...actual,
    approvalToken: async () => `tok-${++h.tokens.n}`,
    request: async (method: string, url: string, body?: unknown, headers?: Record<string, string>) => {
      const c = { method, url, body, ...(headers ? { headers } : {}) };
      h.calls.push(c);
      const next = h.answers.shift();
      if (!next) throw new Error(`no stand-in answer for ${method} ${url}`);
      return next(c);
    },
  };
});

import { ApiError } from '../../../api';
import { sourceApi } from '../api';
import { actionsFor, branchProblem, integrateBlocker, issueProblem, rightsOf, sourceRefusalOf, textProblem, writtenWords } from '../flows';
import { BEN, PROJECT, pid, summary } from './fixtures';

/**
 * The source tab's steps (package P2) with the service's request stood in: what each change sends and with which proof,
 * what a refusal becomes, and who is offered what (only the host integrates; nobody approves their own proposal).
 */

const ok = (v: unknown) => () => v;
const refuse = (status: number, code: string, message: string, payload: Record<string, unknown> = {}) => () => { throw new ApiError(message, status, code, undefined, { error: message, code, ...payload }); };
const written = { commandKey: 'k', durability: 'accepted', code: null };
const P = pid(1);

beforeEach(() => { h.calls.length = 0; h.answers.length = 0; });

describe('what each change sends', () => {
  it('every change carries this start\'s approval token, a request key, and goes to its own route', async () => {
    h.answers.push(ok({ ...written, proposalId: P, stale: false, notes: [] }), ok({ ...written }), ok({ ...written, threadId: 'th_' + '0'.repeat(32) }), ok({ ...written, commit: 'c'.repeat(40) }), ok({ commit: 'c'.repeat(40), branch: 'lattice/x', worktree: null, notes: [] }));
    await sourceApi.propose(PROJECT, { from: { kind: 'branch', branch: 'feature/cache' }, title: 'T', body: '', links: { task: null, issue: 'LA-1' }, requestKey: 'key-00000001' });
    await sourceApi.review(PROJECT, P, { rev: 2, verdict: 'approve', body: '', requestKey: 'key-00000002' });
    await sourceApi.comment(PROJECT, P, { body: 'Hm', at: { rev: 2, anchor: { path: 'a.ts', line: 3, side: 'new' } }, requestKey: 'key-00000003' });
    await sourceApi.integrate(PROJECT, P, 2, 'key-00000004');
    await sourceApi.fetchProposal(PROJECT, P, { rev: 2, branch: 'lattice/x' });
    const base = `/api/collab/projects/${PROJECT}/source`, prop = `${base}/proposals/${encodeURIComponent(P)}`;
    expect(h.calls.map((c) => `${c.method} ${c.url}`)).toEqual([`POST ${base}/proposals`, `POST ${prop}/reviews`, `POST ${prop}/comments`, `POST ${prop}/integrate`, `POST ${prop}/fetch`]);
    for (const c of h.calls) expect(c.headers?.['x-agentic-os-approval']).toMatch(/^tok-/);
    expect(h.calls[0]!.body).toEqual({ from: { kind: 'branch', branch: 'feature/cache' }, title: 'T', body: '', links: { task: null, issue: 'LA-1' }, requestKey: 'key-00000001' });
    expect(h.calls[3]!.body).toEqual({ rev: 2, requestKey: 'key-00000004' });
  });
  it('a 403 drops the token, so the next change asks for this start\'s token again; nothing is resent by itself', async () => {
    h.answers.push(refuse(403, 'FORBIDDEN', 'This action requires the current Lattice Aspect page.'));
    await expect(sourceApi.withdraw(PROJECT, P, 'key-00000005')).rejects.toBeInstanceOf(ApiError);
    expect(h.calls).toHaveLength(1);
    const before = h.tokens.n;
    h.answers.push(ok(written));
    await sourceApi.withdraw(PROJECT, P, 'key-00000005');
    expect(h.tokens.n).toBe(before + 1);
    expect(h.calls[1]!.headers?.['x-agentic-os-approval']).toBe(`tok-${before + 1}`);
  });
  it('reads carry no token and ask only what they show', async () => {
    h.answers.push(ok({ proposals: [], next: null }), ok({ rev: 2, text: '', next: null, binary: 0 }));
    await sourceApi.proposals(PROJECT, { status: 'open', limit: 50 });
    await sourceApi.diff(PROJECT, P, 2, 98_304);
    expect(h.calls[0]).toEqual({ method: 'GET', url: `/api/collab/projects/${PROJECT}/source/proposals?status=open&limit=50`, body: undefined });
    expect(h.calls[1]!.url).toMatch(/\/diff\?rev=2&offset=98304$/);
    expect(h.calls.every((c) => !c.headers)).toBe(true);
  });
});

describe('refusals', () => {
  it('a rebase that did not apply keeps each file\'s base, current and proposed versions; a bad entry is dropped', () => {
    const conflicts = [
      { path: 'src/a.ts', base: { blob: 'a'.repeat(40), kept: 'f'.repeat(64) }, current: { blob: 'b'.repeat(40), kept: null }, proposed: null },
      { path: '../outside', base: null, current: null, proposed: null },
    ];
    let r;
    try { refuse(409, 'CONFLICT', 'The rebase did not apply.', { conflicts })(); } catch (e) { r = sourceRefusalOf(e); }
    expect(r!.code).toBe('CONFLICT');
    expect(r!.conflicts).toHaveLength(1);
    expect(r!.conflicts![0]!.path).toBe('src/a.ts');
  });
  it('a refusal says what happened and what to do; the service\'s own sentence is kept as text', () => {
    let r;
    try { refuse(409, 'MISSING_HISTORY', 'base 1234 not in checkout <b>x</b>')(); } catch (e) { r = sourceRefusalOf(e); }
    expect(r).toMatchObject({ code: 'MISSING_HISTORY', title: expect.stringMatching(/history/), next: expect.stringMatching(/Pull or fetch/), message: 'base 1234 not in checkout <b>x</b>' });
    expect(sourceRefusalOf(new TypeError('Failed to fetch')).title).toMatch(/did not answer/);
  });
  it('an answer still on its way to the host is said as pending, never as done', () => {
    expect(writtenWords({ durability: 'sent' })).toEqual({ text: expect.stringMatching(/Not accepted yet/), pending: true });
    expect(writtenWords({ durability: 'accepted' }).pending).toBe(false);
  });
});

describe('who is offered what', () => {
  const host = rightsOf({ memberRole: 'maintainer', thisDeviceHosts: true });
  const memberMaintainer = rightsOf({ memberRole: 'maintainer', thisDeviceHosts: false });
  const contributor = rightsOf({ memberRole: 'contributor', thisDeviceHosts: false });
  const reviewer = rightsOf({ memberRole: 'reviewer', thisDeviceHosts: false });
  const viewer = rightsOf({ memberRole: 'viewer', thisDeviceHosts: false });
  const open = summary();
  it('integration is offered on the host only; a maintainer elsewhere is told only the host integrates', () => {
    expect(actionsFor(host, open, 'pid1_other', true).integrate).toBe('yes');
    expect(actionsFor(memberMaintainer, open, 'pid1_other', true).integrate).toBe('host-only');
    expect(actionsFor(contributor, open, 'pid1_other', true).integrate).toBe('no');
    expect(actionsFor(host, summary({ status: 'integrated' }), 'pid1_other', true).integrate).toBe('no');
  });
  it('nobody approves their own proposal; reviewers review; viewers only read', () => {
    expect(actionsFor(contributor, open, BEN, true).approve).toBe('own');
    expect(actionsFor(reviewer, open, 'pid1_other', true)).toMatchObject({ approve: 'yes', review: true, integrate: 'no', reject: false, withdraw: false });
    expect(actionsFor(viewer, open, 'pid1_other', true)).toMatchObject({ approve: 'no', review: false, rebase: false });
  });
  it('the author withdraws and revises; a rebase is the author\'s or an integrator\'s, and needs the checkout attached', () => {
    expect(actionsFor(contributor, open, BEN, true)).toMatchObject({ withdraw: true, revise: true, rebase: true });
    expect(actionsFor(contributor, open, BEN, false)).toMatchObject({ revise: false, rebase: false, fetch: false });
    expect(actionsFor(memberMaintainer, open, 'pid1_other', true)).toMatchObject({ withdraw: false, revise: false, rebase: true, reject: true });
  });
  it('why integrate waits, in order: an integration being finished, stale, changes asked, not approved, content not here', () => {
    expect(integrateBlocker(summary(), true)).toMatch(/being finished/);
    expect(integrateBlocker(summary({ stale: true }), false)).toMatch(/rebase/);
    expect(integrateBlocker(summary({ changesRequested: 1 }), false)).toMatch(/asked for changes/);
    expect(integrateBlocker(summary({ ready: false }), false)).toMatch(/approvals/);
    expect(integrateBlocker(summary({ content: 'missing' }), false)).toMatch(/content/);
    expect(integrateBlocker(summary(), false)).toBeNull();
  });
});

describe('what the person types, checked as typed', () => {
  it('branch names, issue keys and comment text follow the routes\' rules', () => {
    expect(branchProblem('feature/cache')).toBeNull();
    expect(branchProblem('')).toMatch(/Name the branch/);
    for (const bad of ['-x', 'a..b', 'a/', 'a.', 'a b', 'a@{1}']) expect(branchProblem(bad), bad).not.toBeNull();
    expect(issueProblem('LA-42')).toBeNull();
    expect(issueProblem('has space')).not.toBeNull();
    expect(textProblem('', 10, true)).toMatch(/Write something/);
    expect(textProblem('x'.repeat(11), 10, false)).toMatch(/At most 10/);
    expect(textProblem('a\u0007', 10, false)).toMatch(/control characters/);
    expect(textProblem('line one\nline two\ttab', 100, true)).toBeNull();
  });
});
