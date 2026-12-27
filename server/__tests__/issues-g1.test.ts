import { describe, expect, it } from 'vitest';
import { effectiveMembership, type BuildRecord } from '../../shared/issues.js';
import { agent, issuesApp, key, owner } from './issues-fixture.js';

/**
 * G1, the integration package (2026-11-20; docs/issues/notes/G1.md): what closes the gaps between the merged packages. The
 * build list a write through the store never leaves stale; an issue asserted into a build by the owner through the
 * reconciliation path, labelled manual; bounded, paged reads of builds, receipts and observations, with the runtime view
 * naming builds outside a page; observed sessions as the source of an issue; the owner's own fix report and source.
 */

const system: BuildRecord['recordedBy'] = { kind: 'collector', id: 'release-controller', label: 'release controller', via: 'release-controller' };
const capture = (f: ReturnType<typeof issuesApp>, title = 'Drop-down does not open') => f.h.ctx.issues!.create({ idempotencyKey: key(), projectId: 'aos', title, description: '', type: 'bug', priority: 'none', labels: [], status: 'inbox', acceptance: [] }, owner).issue;
const manualBuild = (f: ReturnType<typeof issuesApp>, n: number) => f.h.ctx.issues!.recordBuild('aos', { idempotencyKey: key(), buildId: `bld-g1-${String(n).padStart(4, '0')}`, builtAt: new Date(Date.UTC(2026, 10, 20, n)).toISOString(), source: { commit: `${n}`.padStart(40, 'a'), dirty: false }, components: [], artifacts: [], ancestry: [], issues: [] }, owner).build;

describe('the build list', () => {
  it('a build written through the store after the list was read is found (the cache belongs to the store)', () => {
    const f = issuesApp(), svc = f.h.ctx.issues!;
    capture(f);
    expect(svc.listBuilds('aos')).toEqual([]);
    svc.store.writeBuild({ schema: 1, id: 'b_g1', buildId: 'build-g1-store', projectId: 'aos', number: 7, label: 'B7', builtAt: new Date().toISOString(), recordedAt: new Date().toISOString(), provenance: 'observed', recordedBy: system, source: {}, components: [], artifacts: [], ancestry: [], membership: [], corrections: [], verification: [] });
    expect(svc.build('aos', 'B7').buildId).toBe('build-g1-store');
    expect(svc.listBuilds('aos').map((b) => b.label)).toEqual(['B7']);
  });
});

describe('asserting another issue into a build', () => {
  it('the owner asserts an issue the membership does not list: appended, attributed, labelled manual, never confirmed; an agent cannot', async () => {
    const f = issuesApp(), svc = f.h.ctx.issues!, issue = capture(f);
    svc.reportFix('aos', issue.id, { expectedRevision: 1, idempotencyKey: key(), changes: [], checks: [], taskIds: [] }, owner);
    const b = manualBuild(f, 1);
    expect(effectiveMembership(svc.build('aos', b.id)).map((m) => m.issueId)).not.toContain(issue.id);
    const r = await f.req('POST', `/api/issues/projects/aos/builds/${b.id}/reconcile`, { issueId: issue.id, certainty: 'confirmed', note: 'Cherry-picked onto this build as 9c1d.' });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    const after = svc.build('aos', b.id);
    expect(after.membership).toEqual(b.membership);
    expect(after.corrections).toEqual([expect.objectContaining({ issueId: issue.id, certainty: 'manual', basis: 'manual', by: expect.objectContaining({ kind: 'owner' }) })]);
    expect(effectiveMembership(after).find((m) => m.issueId === issue.id)).toMatchObject({ certainty: 'manual' });
    expect(() => svc.reconcileBuild('aos', b.id, { issueId: issue.id, certainty: 'manual', note: 'x' }, agent())).toThrow(/Only the owner/);
  });
});

describe('bounded, paged reads', () => {
  it('builds, receipts and observations come newest first a page at a time; the runtime view names builds outside a page', async () => {
    const f = issuesApp(), svc = f.h.ctx.issues!;
    capture(f);
    const builds = [1, 2, 3].map((n) => manualBuild(f, n));
    const p1 = await f.req('GET', '/api/issues/projects/aos/builds?limit=2');
    expect(p1.json.builds.map((b: BuildRecord) => b.label)).toEqual(['B3', 'B2']);
    expect(p1.json.page).toEqual({ total: 3, nextCursor: '2' });
    const p2 = await f.req('GET', '/api/issues/projects/aos/builds?limit=2&cursor=2');
    expect(p2.json).toMatchObject({ builds: [{ label: 'B1' }], page: { total: 3 } });
    expect(p2.json.page.nextCursor).toBeUndefined();
    // no limit: the default page, bounded; a limit past the bound is held to it
    expect((await f.req('GET', '/api/issues/projects/aos/builds')).json.builds).toHaveLength(3);
    expect(svc.buildsPage('aos', { limit: 100_000 }).builds).toHaveLength(3);
    for (const bad of ['?cursor=x', '?limit=-1', '?limit=2.5']) expect((await f.req('GET', `/api/issues/projects/aos/builds${bad}`)).status, bad).toBe(400);
    for (let i = 0; i < 3; i++) svc.recordReceipt('aos', { idempotencyKey: key(), receiptId: `rcp-g1-${i}`, projectId: 'aos', attemptId: 'att-g1', stage: 'install-delivered', instance: { id: 'desktop-local', label: 'desktop-local' }, expectedBuildId: builds[0]!.buildId, at: new Date(Date.UTC(2026, 10, 20, 10, i)).toISOString() } as never, owner);
    const r1 = await f.req('GET', '/api/issues/projects/aos/receipts?limit=2');
    expect(r1.json.receipts.map((r: { receiptId: string }) => r.receiptId)).toEqual(['rcp-g1-2', 'rcp-g1-1']);
    expect(r1.json.page).toEqual({ total: 3, nextCursor: '2' });
    expect((await f.req('GET', '/api/issues/projects/aos/observations')).json).toEqual({ observations: [], page: { total: 0 } });
    // a reader holding only the newest page of builds can still name B1, which the receipts expect
    expect((await f.req('GET', '/api/issues/projects/aos/runtime')).json.labels).toEqual({ [builds[0]!.buildId]: 'B1' });
    // reads only: nothing was written by any of them
    expect(svc.listBuilds('aos')).toHaveLength(3);
  });
});

describe('an observed session as the source of an issue', () => {
  const observed = { kind: 'observed', provider: 'claude', id: '5b0c2a9e-7d41-4c55-9a7e-2f1e0d3c4b5a', event: '18342:1' };
  it('a capture names the observed session and its event; the excerpt is the evidence; malformed references are refused', async () => {
    const f = issuesApp(), svc = f.h.ctx.issues!;
    const made = await f.req('POST', '/api/issues', { idempotencyKey: key(), projectId: 'aos', title: 'From a transcript', type: 'bug', conversation: observed });
    expect(made.status, JSON.stringify(made.json)).toBe(201);
    const issue = svc.get('aos', made.json.detail.issue.id);
    expect(issue.source.conversation).toEqual(observed);
    expect(issue.links).toEqual([expect.objectContaining({ kind: 'message', ref: { sessionId: observed.id, provider: 'claude', event: '18342:1' } })]);
    const ev = await f.req('POST', `/api/issues/aos/${issue.id}/evidence/text`, { idempotencyKey: key(), kind: 'message-excerpt', name: 'Message · Claude', text: 'It crashed when I opened the picker.', message: { conversationKind: 'observed', id: observed.id, provider: 'claude', event: '18342:1', label: 'Fix the picker' } });
    expect(ev.status, JSON.stringify(ev.json)).toBeLessThan(300);
    expect(svc.get('aos', issue.id).evidence.at(-1)!.origin).toEqual({ kind: 'message', conversationKind: 'observed', conversationId: observed.id, provider: 'claude', event: '18342:1', label: 'Fix the picker' });
    for (const conversation of [{ ...observed, provider: undefined }, { ...observed, id: 'a b' }, { ...observed, seq: 3 }, { kind: 'managed', id: 'a'.repeat(32), provider: 'claude' }, { kind: 'managed', id: observed.id }]) {
      const r = await f.req('POST', '/api/issues', { idempotencyKey: key(), projectId: 'aos', title: 'Refused', conversation });
      expect(r.status, JSON.stringify(conversation)).toBe(400);
    }
    // a managed conversation's reference is as it was
    expect((await f.req('POST', '/api/issues', { idempotencyKey: key(), projectId: 'aos', title: 'Managed', conversation: { kind: 'managed', id: 'b'.repeat(32), seq: 4 } })).status).toBe(201);
  });
});

describe('the owner\'s own fix report and source', () => {
  it('a report from the page is kept as his report: Testing, no check recorded, verification not passed; setting the source leaves earlier evidence stale', async () => {
    const f = issuesApp(), svc = f.h.ctx.issues!, issue = capture(f);
    const r = await f.req('POST', `/api/issues/aos/${issue.id}/report`, { expectedRevision: 1, idempotencyKey: key(), cause: 'Mouse-down closed it.', changes: [{ kind: 'file', path: 'client/src/Picker.tsx' }], proposedVerification: 'Open the picker.', releaseNote: 'The picker stays open.', checks: [], taskIds: [] });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    const d = svc.detail('aos', issue.id);
    expect(d.issue.status).toBe('testing');
    expect(d.issue.attempts.at(-1)).toMatchObject({ state: 'reported', reportedBy: { kind: 'owner' }, cause: 'Mouse-down closed it.' });
    expect(d.issue.verifications).toEqual([]);
    expect(d.verification.state).toBe('unverified');
    expect(svc.store.checks()).toEqual([]);
    const attemptId = d.issue.currentAttemptId!;
    const first = { commit: 'c'.repeat(40), dirty: false, fingerprint: 'fp-owner-source-1' };
    expect((await f.req('POST', `/api/issues/aos/${issue.id}/attempts/${attemptId}/source`, { expectedRevision: d.issue.revision, source: first })).status).toBe(200);
    svc.recordVerification('aos', issue.id, { expectedRevision: svc.get('aos', issue.id).revision, idempotencyKey: key(), kind: 'check', method: 'npx vitest run', result: 'passed', evidenceIds: [] }, agent());
    const second = { commit: 'd'.repeat(40), dirty: true, fingerprint: 'fp-owner-source-2' };
    expect((await f.req('POST', `/api/issues/aos/${issue.id}/attempts/${attemptId}/source`, { expectedRevision: svc.get('aos', issue.id).revision, source: second })).status).toBe(200);
    const after = svc.detail('aos', issue.id);
    expect(after.issue.attempts.at(-1)!.source).toEqual(second);
    expect(after.verification.stale).toHaveLength(1);
    expect(after.verification.state).not.toBe('passed');
  });
});
