import { describe, expect, it, vi } from 'vitest';
import { agent, importer, issuesApp, key, makeTeam, owner } from './issues-fixture.js';
import { mintCollector } from '../issues/collector.js';
import type { IssueService } from '../issues/service.js';
import { ISSUE_LIMITS, type SourceIdentity } from '../../shared/issues.js';

/**
 * Issues and Releases, lifecycle and verification (2026-11-19; assignment sections 3 and 4). Section 12 rows: fix report and
 * verification (a task's Done or a "fixed" report never implies verified, built or installed; failed and stale evidence stay
 * visible); source changes after checks (stale, the old evidence kept with its identity); plus the transition rules.
 */
const A: SourceIdentity = { commit: 'a1'.repeat(20), dirty: false, fingerprint: 'fp-source-a-0001' };
const B: SourceIdentity = { commit: 'b2'.repeat(20), dirty: false, fingerprint: 'fp-source-b-0002' };
const collector = mintCollector('check-isolated', 'npm run check:isolated');
const check = (id: string, source: SourceIdentity, result: 'passed' | 'failed') => ({ checkId: id, command: 'npm run check:isolated', exitCode: result === 'passed' ? 0 : 1, result, startedAt: new Date(Date.now() - 60_000).toISOString(), endedAt: new Date().toISOString(), source, collector: 'check-isolated', projectId: 'aos' });

function capture(svc: IssueService, title = 'Drop-down does not open') {
  return svc.create({ idempotencyKey: key(), projectId: 'aos', title, description: '', type: 'bug', priority: 'high', labels: [], status: 'inbox', acceptance: ['The drop-down opens on click'] }, owner).issue;
}
const rev = (svc: IssueService, id: string) => svc.get('aos', id).revision;

describe('fix report and verification', () => {
  it('a linked task becoming Done changes nothing on the issue: not closed, not verified, not built, not installed', async () => {
    const f = issuesApp(), svc = f.h.ctx.issues!;
    const issue = capture(svc);
    const team = makeTeam(f.h, 'aos', 'Fix crew');
    const task = f.h.ctx.rooms.teams.createTask(team, { key: key(), title: 'Fix the drop-down', kind: 'implement' });
    svc.link('aos', issue.id, { kind: 'task', expectedRevision: 1, teamId: team, taskId: task.id }, owner);
    f.h.ctx.rooms.teams.updateTask(team, task.id, { status: 'done' });
    expect(f.h.ctx.rooms.teams.snapshot(team).tasks.find((t) => t.id === task.id)!.status).toBe('done');
    const d = svc.detail('aos', issue.id);
    expect(d.issue.status).toBe('inbox');
    expect(d.verification.state).toBe('unverified');
    expect(d.availability).toEqual({ builds: [], instances: [] });
    expect(d.labels).toEqual([]);
    expect(d.tasks[0]).toMatchObject({ status: 'done', gone: false });
  });

  it('an agent\'s fix report moves it to Testing with agent-reported checks; an agent cannot close it on its own word', () => {
    const f = issuesApp(), svc = f.h.ctx.issues!;
    const issue = capture(svc);
    expect(() => svc.transition('aos', issue.id, { expectedRevision: 1, to: 'testing' }, agent())).toThrow(/by reporting its fix/);
    const r = svc.reportFix('aos', issue.id, { expectedRevision: 1, idempotencyKey: key(), cause: 'The menu closed on mouse-down.', changes: [{ kind: 'commit', sha: A.commit! }], source: A, checks: [{ command: 'npx vitest run voice', result: '12 passed', passed: true }], releaseNote: 'The voice drop-down opens again.', taskIds: [] }, agent());
    const d = svc.detail('aos', issue.id);
    expect(r.issue.status).toBe('testing');
    expect(d.verification).toMatchObject({ state: 'passed', provenance: 'agent-reported', label: 'Agent says checks passed. Needs verifying' });
    expect(d.labels).toEqual(['Fix reported', 'Agent says checks passed. Needs verifying']);
    expect(d.issue.releaseNote).toBe('The voice drop-down opens again.');
    expect(() => svc.transition('aos', issue.id, { expectedRevision: rev(svc, issue.id), to: 'closed', resolution: 'resolved' }, agent())).toThrow(/observed check/);
    expect(() => svc.recordVerification('aos', issue.id, { expectedRevision: rev(svc, issue.id), idempotencyKey: key(), kind: 'acceptance', method: 'accept', result: 'passed', evidenceIds: [] }, agent())).toThrow(/Only the owner/);
    expect(() => svc.transition('aos', issue.id, { expectedRevision: rev(svc, issue.id), to: 'closed', resolution: 'resolved' }, owner)).toThrow(/no verification that applies/);
    const closed = svc.transition('aos', issue.id, { expectedRevision: rev(svc, issue.id), to: 'closed', resolution: 'resolved', accept: { kind: 'acceptance', scope: 'Tried the drop-down in the desktop window' } }, owner);
    expect(closed).toMatchObject({ status: 'closed', resolution: 'resolved' });
    expect(closed.verifications.at(-1)).toMatchObject({ kind: 'acceptance', provenance: 'owner-accepted', scope: 'Tried the drop-down in the desktop window', performer: { id: 'owner' } });
  });

  it('an imported "fixed" report stays an imported report: not verified, not built, its claimed author kept apart', () => {
    const f = issuesApp(), svc = f.h.ctx.issues!;
    const issue = capture(svc);
    svc.reportFix('aos', issue.id, { expectedRevision: 1, idempotencyKey: key(), cause: 'Fixed.', changes: [], checks: [{ command: 'tests', result: 'fixed', passed: true }], taskIds: [] }, importer);
    const d = svc.detail('aos', issue.id);
    const attempt = d.issue.attempts[0]!;
    expect(attempt).toMatchObject({ state: 'reported', provenance: 'imported', reportedBy: { kind: 'import', claimedAuthor: { label: 'Codex on another PC' } } });
    expect(d.verification.provenance).toBe('imported');
    expect(d.labels).toEqual(['Fix reported (imported)', 'Imported report says checks passed. Needs verifying']);
    expect(d.labels.some((l) => /Verified|Included|Running/.test(l))).toBe(false);
    expect(() => svc.transition('aos', issue.id, { expectedRevision: rev(svc, issue.id), to: 'closed', resolution: 'resolved' }, importer)).toThrow(/only through a fix report/);
  });

  it('a failed observed check stays visible: a weaker pass does not outweigh it, and the owner\'s acceptance never turns it into a pass', () => {
    const f = issuesApp(), svc = f.h.ctx.issues!;
    const issue = capture(svc);
    svc.reportFix('aos', issue.id, { expectedRevision: 1, idempotencyKey: key(), source: A, changes: [], checks: [], taskIds: [] }, agent());
    svc.ingestObservedCheck(check('check-fail-0001', A, 'failed'), collector);
    expect(svc.detail('aos', issue.id).verification).toMatchObject({ state: 'failed', label: 'Verification failed' });
    svc.recordVerification('aos', issue.id, { expectedRevision: rev(svc, issue.id), idempotencyKey: key(), kind: 'check', method: 'reran it myself', result: 'passed', evidenceIds: [] }, agent());
    expect(svc.detail('aos', issue.id).verification.state).toBe('failed');
    svc.recordVerification('aos', issue.id, { expectedRevision: rev(svc, issue.id), idempotencyKey: key(), kind: 'acceptance', method: 'Accepted', scope: 'The flaky test is unrelated', result: 'passed', evidenceIds: [] }, owner);
    const v = svc.detail('aos', issue.id).verification;
    expect(v).toMatchObject({ state: 'failed', ownerAccepted: true, label: 'Check failed, but the owner accepted the behaviour' });
    expect(v.failed.map((x) => x.provenance)).toEqual(['observed-check']);
    // The owner may close it on his acceptance; the failed check is still on the record
    const closed = svc.transition('aos', issue.id, { expectedRevision: rev(svc, issue.id), to: 'closed', resolution: 'resolved' }, owner);
    expect(closed.verifications.some((x) => x.checkId === 'check-fail-0001' && x.result === 'failed')).toBe(true);
    // a later observed pass on the same source answers the failure
    const g = issuesApp(), s2 = g.h.ctx.issues!;
    const other = capture(s2);
    s2.reportFix('aos', other.id, { expectedRevision: 1, idempotencyKey: key(), source: A, changes: [], checks: [], taskIds: [] }, agent());
    s2.ingestObservedCheck(check('check-fail-0002', A, 'failed'), collector);
    s2.ingestObservedCheck({ ...check('check-pass-0003', A, 'passed'), endedAt: new Date(Date.now() + 5000).toISOString() }, collector);
    expect(s2.detail('aos', other.id).verification).toMatchObject({ state: 'passed', provenance: 'observed-check', label: 'Verified by an observed check' });
    expect(s2.detail('aos', other.id).verification.failed).toHaveLength(1);
  });
});

describe('source changes after checks', () => {
  it('verification of the earlier source goes stale and is kept with its original identity; a check of the new source applies', () => {
    const f = issuesApp(), svc = f.h.ctx.issues!;
    const issue = capture(svc);
    svc.reportFix('aos', issue.id, { expectedRevision: 1, idempotencyKey: key(), source: A, changes: [], checks: [], taskIds: [] }, agent());
    svc.ingestObservedCheck(check('check-a-0001', A, 'passed'), collector);
    expect(svc.detail('aos', issue.id).verification).toMatchObject({ state: 'passed', provenance: 'observed-check' });
    expect(svc.detail('aos', issue.id).labels).toContain('Verified, waiting for a build');
    const attempt = svc.get('aos', issue.id).attempts[0]!;
    svc.setAttemptSource('aos', issue.id, attempt.id, { expectedRevision: rev(svc, issue.id), source: B }, agent());
    const stale = svc.detail('aos', issue.id).verification;
    expect(stale.state).toBe('stale');
    expect(stale.stale.map((v) => [v.checkId, v.source?.fingerprint])).toEqual([['check-a-0001', A.fingerprint]]);
    expect(svc.get('aos', issue.id).attempts[0]!.sourceHistory.map((h) => h.source.fingerprint)).toEqual([A.fingerprint]);
    expect(svc.detail('aos', issue.id).labels).not.toContain('Verified, waiting for a build');
    svc.ingestObservedCheck(check('check-b-0002', B, 'passed'), collector);
    const fresh = svc.detail('aos', issue.id).verification;
    expect(fresh).toMatchObject({ state: 'passed', provenance: 'observed-check' });
    expect(fresh.stale.map((v) => v.checkId)).toEqual(['check-a-0001']);
  });
});

describe('transitions', () => {
  it('blocked, cancelled and duplicate carry their reasons; reopening keeps every attempt and starts a new one', () => {
    const f = issuesApp(), svc = f.h.ctx.issues!;
    const one = capture(svc, 'One'), two = capture(svc, 'Two'), three = capture(svc, 'Three');
    expect(() => svc.transition('aos', one.id, { expectedRevision: 1, to: 'blocked' }, owner)).toThrow(/blocked on/);
    expect(svc.transition('aos', one.id, { expectedRevision: 1, to: 'blocked', reason: 'Needs the new installer' }, owner).statusReason).toMatchObject({ kind: 'blocked', text: 'Needs the new installer' });
    expect(() => svc.transition('aos', two.id, { expectedRevision: 1, to: 'cancelled' }, owner)).toThrow(/why it is cancelled/);
    expect(() => svc.transition('aos', two.id, { expectedRevision: 1, to: 'cancelled', reason: 'no longer wanted' }, agent())).toThrow(/Only the owner/);
    expect(() => svc.transition('aos', two.id, { expectedRevision: 1, to: 'closed', resolution: 'duplicate', reason: 'same' }, owner)).toThrow(/Name the issue/);
    const dup = svc.transition('aos', two.id, { expectedRevision: 1, to: 'closed', resolution: 'duplicate', duplicateOf: three.id, reason: 'Same drop-down' }, owner);
    expect(dup).toMatchObject({ status: 'closed', resolution: 'duplicate', duplicateOf: three.id, statusReason: { kind: 'duplicate' } });
    expect(svc.get('aos', three.id).links.find((l) => l.relation === 'duplicated-by')?.ref.issueId).toBe(two.id);

    // a resolved issue reopened as a regression: attempt 1, its verification and evidence stay; attempt 2 starts
    svc.reportFix('aos', three.id, { expectedRevision: rev(svc, three.id), idempotencyKey: key(), source: A, changes: [], checks: [], taskIds: [] }, agent());
    svc.addEvidenceText('aos', three.id, { idempotencyKey: key(), kind: 'test-output', name: 'run.txt', text: 'ok' }, agent());
    svc.transition('aos', three.id, { expectedRevision: rev(svc, three.id), to: 'closed', resolution: 'resolved', accept: { kind: 'waiver', scope: 'UI only' } }, owner);
    expect(() => svc.transition('aos', three.id, { expectedRevision: rev(svc, three.id), to: 'ready' }, owner)).toThrow(/why it is reopened/);
    const reopened = svc.transition('aos', three.id, { expectedRevision: rev(svc, three.id), to: 'ready', reason: 'It broke again in B106', regression: true }, owner);
    expect(reopened.attempts.map((a) => [a.number, a.state, !!a.closedAt])).toEqual([[1, 'reported', true], [2, 'open', false]]);
    expect(reopened.attempts[1]).toMatchObject({ regression: true, reason: 'It broke again in B106', previousAttemptId: reopened.attempts[0]!.id });
    expect(reopened.verifications.map((v) => v.kind)).toEqual(['waiver']);
    expect(reopened.evidence).toHaveLength(1);
    expect(reopened).toMatchObject({ status: 'ready', statusReason: { kind: 'reopened' } });
    expect(reopened.resolution).toBeUndefined();
    expect(svc.detail('aos', three.id).verification.state).toBe('unverified');
  });

  it('links between issues (2026-11-21): a link already live changes nothing; the opposite blocking link is refused naming both keys, read on either side; longer cycles are not checked', () => {
    const f = issuesApp(), svc = f.h.ctx.issues!;
    const a = capture(svc, 'Ship the dialog'), b = capture(svc, 'Fix the API'), c = capture(svc, 'Write the docs');
    const ka = svc.keyOf(a), kb = svc.keyOf(b);
    const blocked = (id: string, other: string, relation: 'blocks' | 'blocked-by' | 'related', who = owner) => svc.link('aos', id, { kind: 'issue', expectedRevision: rev(svc, id), issueId: other, relation }, who);
    expect(blocked(a.id, b.id, 'blocked-by').revision).toBe(2);
    expect(svc.get('aos', b.id).links.map((l) => [l.relation, l.ref.issueId, !!l.removedAt])).toEqual([['blocks', a.id, false]]);
    // the same link again, by anyone: nothing is written on either issue
    const bRev = rev(svc, b.id), activity = svc.activity('aos').events.length;
    expect(blocked(a.id, b.id, 'blocked-by', agent()).revision).toBe(2);
    expect([svc.get('aos', a.id).links.length, rev(svc, b.id), svc.get('aos', b.id).links.length, svc.activity('aos').events.length]).toEqual([1, bRev, 1, activity]);
    // the opposite, asked from either issue and either way round: refused in plain words, nothing changed
    expect(() => blocked(b.id, a.id, 'blocked-by')).toThrow(`${kb} cannot be blocked by ${ka}: ${ka} is already blocked by ${kb}. Nothing was linked.`);
    expect(() => blocked(a.id, b.id, 'blocks')).toThrow(`${ka} cannot block ${kb}: ${kb} already blocks ${ka}. Nothing was linked.`);
    expect([rev(svc, a.id), rev(svc, b.id)]).toEqual([2, bRev]);
    // with B's side of the link removed, A's side still refuses it
    const back = svc.get('aos', b.id).links[0]!;
    svc.unlink('aos', b.id, back.id, bRev, owner);
    expect(() => blocked(b.id, a.id, 'blocked-by')).toThrow(/cannot be blocked by/);
    // a related link beside a blocking one is its own link, on both sides
    expect(blocked(a.id, b.id, 'related').links.filter((l) => !l.removedAt).map((l) => l.relation)).toEqual(['blocked-by', 'related']);
    expect(svc.get('aos', b.id).links.filter((l) => !l.removedAt).map((l) => l.relation)).toEqual(['related']);
    // a cycle through a third issue is not looked for
    blocked(b.id, c.id, 'blocked-by');
    expect(() => blocked(c.id, a.id, 'blocked-by')).not.toThrow();
    expect(() => blocked(a.id, a.id, 'blocks')).toThrow(/cannot link to itself/);
  });

  it('a blocks link reads back on both sides, by anyone, the import actor too; an import actor still cannot edit or move an issue', () => {
    const f = issuesApp(), svc = f.h.ctx.issues!;
    const a = capture(svc, 'Fix the API'), b = capture(svc, 'Ship the dialog');
    const made = svc.link('aos', a.id, { kind: 'issue', expectedRevision: 1, issueId: b.id, relation: 'blocks' }, importer);
    expect([made.revision, made.links]).toEqual([2, [expect.objectContaining({ kind: 'issue', relation: 'blocks', ref: { issueId: b.id, projectId: 'aos' }, addedBy: expect.objectContaining({ kind: 'import', claimedAuthor: { label: 'Codex on another PC' } }) })]]);
    expect(svc.get('aos', b.id).links).toEqual([expect.objectContaining({ relation: 'blocked-by', ref: { issueId: a.id, projectId: 'aos' } })]);
    expect(svc.linkedIssues(svc.get('aos', a.id)).map((l) => [l.key, l.relation, l.status])).toEqual([[svc.keyOf(b), 'blocks', 'inbox']]);
    expect(svc.linkedIssues(svc.get('aos', b.id)).map((l) => [l.key, l.relation, l.status])).toEqual([[svc.keyOf(a), 'blocked-by', 'inbox']]);
    expect(() => svc.update('aos', b.id, { expectedRevision: rev(svc, b.id), title: 'Changed' }, importer)).toThrow(/An import changes an issue only/);
    expect(() => svc.transition('aos', b.id, { expectedRevision: rev(svc, b.id), to: 'ready' }, importer)).toThrow(/An import changes an issue's status only/);
  });

  it('the other issue\'s side respects the links limit: a full issue refuses a new link naming its key; one that holds the link back already does not', () => {
    const f = issuesApp(), svc = f.h.ctx.issues!;
    const a = capture(svc, 'Ship the dialog'), hub = capture(svc, 'The hub'), c = capture(svc, 'Write the docs');
    svc.link('aos', c.id, { kind: 'issue', expectedRevision: 1, issueId: hub.id, relation: 'blocked-by' }, owner);
    // the hub filled to the limit with other links (its side of c's link among them)
    const full = svc.get('aos', hub.id), at = new Date().toISOString();
    const filler = Array.from({ length: ISSUE_LIMITS.links - full.links.length }, (_, n) => ({ id: `lnk_fill_${n}`, kind: 'run' as const, ref: { teamId: 'team_x', runId: `run_${n}` }, summary: { title: 'A Team Run' }, addedAt: at, addedBy: owner }));
    svc.store.writeIssue({ ...full, links: [...full.links, ...filler] }, svc.keyOf(full));
    const hubRev = rev(svc, hub.id);
    expect(() => svc.link('aos', a.id, { kind: 'issue', expectedRevision: 1, issueId: hub.id, relation: 'blocked-by' }, agent())).toThrow(`${svc.keyOf(hub)} already keeps ${ISSUE_LIMITS.links} links, the most an issue keeps. Nothing was linked.`);
    expect([svc.get('aos', a.id).links, rev(svc, a.id), rev(svc, hub.id)]).toEqual([[], 1, hubRev]);
    // c's link, whose other side the hub already holds, is the same link again: not refused, nothing written
    expect(svc.link('aos', c.id, { kind: 'issue', expectedRevision: 2, issueId: hub.id, relation: 'blocked-by' }, owner).revision).toBe(2);
    expect([rev(svc, hub.id), svc.get('aos', hub.id).links.filter((l) => !l.removedAt).length]).toEqual([hubRev, ISSUE_LIMITS.links]);
  });

  it('a link whose other side was never written is repaired by making the same link again from the same side; this side gets no new revision', () => {
    const f = issuesApp(), svc = f.h.ctx.issues!;
    const a = capture(svc, 'Ship the dialog'), b = capture(svc, 'Fix the API');
    const write = svc.store.writeIssue.bind(svc.store);
    let n = 0;
    // the second write of the link (the other issue's side) fails once, as a crash between the two writes would leave it
    const spy = vi.spyOn(svc.store, 'writeIssue').mockImplementation((issue, key) => { if (++n === 2) throw new Error('Disk went away.'); write(issue, key); });
    expect(svc.link('aos', a.id, { kind: 'issue', expectedRevision: 1, issueId: b.id, relation: 'blocked-by' }, owner).revision).toBe(2);
    spy.mockRestore();
    expect([svc.get('aos', a.id).links.length, svc.get('aos', b.id).links, rev(svc, b.id)]).toEqual([1, [], 1]);
    expect(svc.linkedIssues(svc.get('aos', b.id))).toEqual([]);
    const again = svc.link('aos', a.id, { kind: 'issue', expectedRevision: 2, issueId: b.id, relation: 'blocked-by' }, owner);
    expect([again.revision, again.links.length]).toEqual([2, 1]);
    expect(svc.get('aos', b.id).links).toEqual([expect.objectContaining({ relation: 'blocks', ref: { issueId: a.id, projectId: 'aos' } })]);
    expect(svc.linkedIssues(svc.get('aos', b.id)).map((l) => [l.key, l.relation])).toEqual([[svc.keyOf(a), 'blocks']]);
    // once both sides are there, the same link again writes nothing anywhere
    const bRev = rev(svc, b.id);
    svc.link('aos', a.id, { kind: 'issue', expectedRevision: 2, issueId: b.id, relation: 'blocked-by' }, owner);
    expect([rev(svc, a.id), rev(svc, b.id)]).toEqual([2, bRev]);
  });

  it('linkedIssues leaves out a link whose other issue, or whose project\'s issue data, is not there', () => {
    const f = issuesApp(), svc = f.h.ctx.issues!;
    const a = capture(svc, 'Ship the dialog'), b = capture(svc, 'Fix the API');
    const linked = svc.link('aos', a.id, { kind: 'issue', expectedRevision: 1, issueId: b.id, relation: 'blocked-by' }, owner);
    const at = new Date().toISOString(), base = { kind: 'issue' as const, relation: 'blocked-by' as const, summary: { title: 'Gone' }, addedAt: at, addedBy: owner };
    const withGone = { ...linked, links: [...linked.links, { ...base, id: 'lnk_g1', ref: { issueId: 'iss_not_there', projectId: 'aos' } }, { ...base, id: 'lnk_g2', ref: { issueId: b.id, projectId: 'lod' } }, { ...base, id: 'lnk_g3', ref: { issueId: b.id, projectId: 'nowhere' } }] };
    expect(svc.linkedIssues(withGone).map((l) => l.key)).toEqual([svc.keyOf(b)]);
  });

  it('the board route refuses the opposite blocking link in plain words, and changes nothing', async () => {
    const f = issuesApp(), svc = f.h.ctx.issues!;
    const a = capture(svc, 'Ship the dialog'), b = capture(svc, 'Fix the API');
    const ok = await f.req('POST', `/api/issues/aos/${a.id}/links`, { kind: 'issue', expectedRevision: 1, issueId: b.id, projectId: 'aos', relation: 'blocked-by' });
    expect(ok.status).toBe(200);
    const opposite = await f.req('POST', `/api/issues/aos/${b.id}/links`, { kind: 'issue', expectedRevision: rev(svc, b.id), issueId: a.id, projectId: 'aos', relation: 'blocked-by' });
    expect([opposite.status, opposite.json.code, opposite.json.error]).toEqual([400, 'BAD_REQUEST', `${svc.keyOf(b)} cannot be blocked by ${svc.keyOf(a)}: ${svc.keyOf(a)} is already blocked by ${svc.keyOf(b)}. Nothing was linked.`]);
    expect(svc.get('aos', b.id).links.map((l) => l.relation)).toEqual(['blocks']);
  });

  it('a retried fix report is one report; the same key with a different report fails', () => {
    const f = issuesApp(), svc = f.h.ctx.issues!;
    const issue = capture(svc);
    const input = { expectedRevision: 1, idempotencyKey: 'report-retry-0001', cause: 'x', changes: [], checks: [{ command: 'npm test', result: 'ok', passed: true }], taskIds: [] };
    const a = svc.reportFix('aos', issue.id, input, agent());
    const b = svc.reportFix('aos', issue.id, input, agent());
    expect([a.replayed, b.replayed]).toEqual([false, true]);
    expect(svc.get('aos', issue.id).verifications).toHaveLength(1);
    expect(() => svc.reportFix('aos', issue.id, { ...input, cause: 'y' }, agent())).toThrow(/already used for a different request/);
    // another agent's key is its own
    expect(svc.reportFix('aos', issue.id, { ...input, expectedRevision: rev(svc, issue.id) }, agent('reviewer')).replayed).toBe(false);
  });
});
