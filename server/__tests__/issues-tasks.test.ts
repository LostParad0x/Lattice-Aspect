import { describe, expect, it } from 'vitest';
import { agent, issuesApp, key, makeTeam, owner, restartService } from './issues-fixture.js';
import type { IssueService } from '../issues/service.js';
import type { IssueTeamsPort } from '../issues/teams-port.js';

/**
 * Issues and Releases, the link to existing execution (2026-11-19; assignment section 5). Section 12 rows: multiple task
 * attempts across teams (and archiving a team keeps the issue and its evidence); interrupted cross-store write (recovery
 * without a duplicate task, a lost link or a false success); plus Work on this never starting anything.
 */
function capture(svc: IssueService) {
  return svc.create({ idempotencyKey: key(), projectId: 'aos', title: 'Builds forget the gateway', description: 'The gateway keeps running old code.', type: 'bug', priority: 'high', labels: [], status: 'backlog', acceptance: ['The gateway reports the build it runs', 'A stale gateway is named'] }, owner).issue;
}
const rev = (svc: IssueService, id: string) => svc.get('aos', id).revision;

describe('multiple task attempts across teams', () => {
  it('one issue links implement, review and verify tasks of two teams across two attempts, each task carrying the issue back', () => {
    const f = issuesApp(), svc = f.h.ctx.issues!, teams = f.h.ctx.rooms.teams;
    const issue = capture(svc);
    const build = makeTeam(f.h, 'aos', 'Builders'), review = makeTeam(f.h, 'aos', 'Reviewers', 'reviewer');
    const impl = teams.createTask(build, { key: key(), title: 'Report the gateway build', kind: 'implement' });
    svc.link('aos', issue.id, { kind: 'task', expectedRevision: 1, teamId: build, taskId: impl.id }, owner);
    // Work on this, for the review: previewed (nothing made), then created and linked (nothing started)
    const preview = svc.workPreview('aos', issue.id, { teamId: review, kind: 'review', evidenceIds: [] });
    expect(preview).toMatchObject({ team: { id: review, name: 'Reviewers' }, kind: 'review', paused: false, acceptance: ['The gateway reports the build it runs', 'A stale gateway is named'] });
    expect(preview.brief).toMatch(/^Issue AOS-1 \(id iss_/);
    expect(preview.brief).toContain('Report back with: root cause');
    expect(preview.existing.map((t) => t.title)).toEqual(['Report the gateway build']);
    expect(teams.snapshot(review).tasks).toHaveLength(0);
    const made = svc.workCreate('aos', issue.id, { teamId: review, kind: 'review', evidenceIds: [], idempotencyKey: key(), expectedRevision: rev(svc, issue.id) }, owner);
    expect(made.task).toMatchObject({ teamName: 'Reviewers', kind: 'review', status: 'todo', gone: false });
    const snap = teams.snapshot(review);
    expect(snap.tasks).toHaveLength(1);
    expect(snap.tasks[0]).toMatchObject({ title: 'AOS-1: Builds forget the gateway', kind: 'review', status: 'todo', rounds: 0, issues: [{ issueId: issue.id, projectId: 'aos', key: 'AOS-1' }] });
    expect(snap.tasks[0]!.detail).toContain('Acceptance criteria:');
    expect(snap.busy).toBe(false);
    expect(made.issue.status).toBe('in-progress');
    // a second attempt, verified by a task of the first team
    svc.startAttempt('aos', issue.id, { expectedRevision: rev(svc, issue.id), reason: 'The first approach missed the shell' }, owner);
    const verify = teams.createTask(build, { key: key(), title: 'Verify the gateway build on a fresh start', kind: 'verify' });
    const attempt2 = svc.get('aos', issue.id).currentAttemptId!;
    svc.link('aos', issue.id, { kind: 'task', expectedRevision: rev(svc, issue.id), teamId: build, taskId: verify.id, attemptId: attempt2 }, owner);
    const d = svc.detail('aos', issue.id);
    expect(d.tasks.map((t) => [t.teamName, t.kind, t.attemptId === attempt2 ? 2 : 1])).toEqual([['Builders', 'implement', 1], ['Reviewers', 'review', 1], ['Builders', 'verify', 2]]);
    expect(teams.snapshot(build).tasks.map((t) => t.issues?.[0]?.key)).toEqual(['AOS-1', 'AOS-1']);
    expect(svc.list({ teamId: review }).items.map((i) => i.key)).toEqual(['AOS-1']);
  });

  it('archiving a team keeps the issue, its links (with their kept summary) and its evidence', () => {
    const f = issuesApp(), svc = f.h.ctx.issues!, teams = f.h.ctx.rooms.teams;
    const issue = capture(svc);
    const team = makeTeam(f.h, 'aos', 'Short-lived team');
    const task = teams.createTask(team, { key: key(), title: 'Try a fix', kind: 'implement' });
    svc.link('aos', issue.id, { kind: 'task', expectedRevision: 1, teamId: team, taskId: task.id }, owner);
    svc.addEvidenceText('aos', issue.id, { idempotencyKey: key(), kind: 'log-excerpt', name: 'gateway.log', text: 'loaded build 1234' }, owner);
    teams.archive(team);
    const d = svc.detail('aos', issue.id);
    expect(d.tasks[0]).toMatchObject({ title: 'Try a fix', teamName: 'Short-lived team', teamArchived: true, gone: false });
    expect(d.issue.evidence.map((e) => e.name)).toEqual(['gateway.log']);
    expect(() => svc.workPreview('aos', issue.id, { teamId: team, kind: 'implement', evidenceIds: [] })).toThrow(/archived/);
    // a team that is gone entirely leaves the summary kept at link time
    const port: IssueTeamsPort = { teams: () => [], team: () => undefined, task: () => undefined, taskByKey: () => undefined, createTask: () => { throw new Error('no'); }, linkIssue: () => undefined };
    const after = restartService(f.h, { teams: port }).detail('aos', issue.id);
    expect(after.tasks[0]).toMatchObject({ title: 'Try a fix', teamName: 'Short-lived team', gone: true, status: 'todo' });
  });

  it('a team with a Team Run running gets the task paused, so nothing picks it up', () => {
    const f = issuesApp(), svc = f.h.ctx.issues!;
    const issue = capture(svc);
    let created: { paused: boolean } | undefined;
    const port: IssueTeamsPort = {
      teams: () => [{ id: 'team-run', name: 'Running team', projectId: 'aos', archived: false, running: true }],
      team: () => ({ id: 'team-run', name: 'Running team', projectId: 'aos', archived: false, running: true }),
      task: (teamId, taskId) => (created ? { teamId, teamName: 'Running team', teamArchived: false, taskId, number: 1, title: 't', status: 'paused', kind: 'implement', integrations: [], issues: [] } : undefined),
      taskByKey: () => undefined,
      createTask: (teamId, input) => { created = { paused: input.paused }; return { teamId, teamName: 'Running team', teamArchived: false, taskId: 't1', number: 1, title: input.title, status: 'paused', kind: input.kind, integrations: [], issues: [] }; },
      linkIssue: () => undefined,
    };
    const s = restartService(f.h, { teams: port });
    expect(s.workPreview('aos', issue.id, { teamId: 'team-run', kind: 'implement', evidenceIds: [] })).toMatchObject({ paused: true, warnings: [expect.stringContaining('created paused')] });
    s.workCreate('aos', issue.id, { teamId: 'team-run', kind: 'implement', evidenceIds: [], idempotencyKey: key(), expectedRevision: 1 }, owner);
    expect(created).toEqual({ paused: true });
  });
});

describe('interrupted cross-store write', () => {
  it('a crash after the task is made: recovery at start links that one task; the retry is a replay; no duplicate, no false success', () => {
    const f = issuesApp(), teams = f.h.ctx.rooms.teams;
    const team = makeTeam(f.h, 'aos', 'Crash team');
    const crashing = restartService(f.h, { faults: { afterTaskCreated: () => { throw new Error('the service stopped here'); } } });
    const issue = capture(crashing);
    const input = { teamId: team, kind: 'implement' as const, evidenceIds: [], idempotencyKey: 'work-crash-0001', expectedRevision: 1 };
    expect(() => crashing.workCreate('aos', issue.id, input, owner)).toThrow(/stopped here/);
    // the task exists, the issue has no link yet: nothing reported success
    expect(teams.snapshot(team).tasks).toHaveLength(1);
    expect(crashing.get('aos', issue.id).links.filter((l) => l.kind === 'task')).toHaveLength(0);
    // the next start
    const restarted = restartService(f.h);
    expect(restarted.recover()).toMatchObject({ finished: 1, abandoned: 0 });
    const linked = restarted.get('aos', issue.id).links.filter((l) => l.kind === 'task');
    expect(linked).toHaveLength(1);
    expect(teams.snapshot(team).tasks).toHaveLength(1);
    expect(teams.snapshot(team).tasks[0]!.issues?.map((r) => r.issueId)).toEqual([issue.id]);
    // the page retries its request after the restart: the same result, still one task
    const retried = restarted.workCreate('aos', issue.id, input, owner);
    expect(retried.replayed).toBe(true);
    expect(retried.task.taskId).toBe(linked[0]!.ref.taskId);
    expect(teams.snapshot(team).tasks).toHaveLength(1);
    expect(restarted.recover()).toMatchObject({ finished: 0, abandoned: 0 });
  });

  it('a crash before the task is made: recovery abandons the entry (nothing made at start), and the retry makes exactly one task', () => {
    const f = issuesApp(), teams = f.h.ctx.rooms.teams;
    const team = makeTeam(f.h, 'aos', 'Early crash team');
    const crashing = restartService(f.h, { faults: { beforeTaskCreated: () => { throw new Error('stopped before the task'); } } });
    const issue = capture(crashing);
    const input = { teamId: team, kind: 'implement' as const, evidenceIds: [], idempotencyKey: 'work-crash-0002', expectedRevision: 1 };
    expect(() => crashing.workCreate('aos', issue.id, input, owner)).toThrow(/stopped before/);
    expect(teams.snapshot(team).tasks).toHaveLength(0);
    const restarted = restartService(f.h);
    expect(restarted.recover()).toMatchObject({ finished: 0, abandoned: 1 });
    expect(teams.snapshot(team).tasks).toHaveLength(0);
    const retried = restarted.workCreate('aos', issue.id, input, owner);
    expect(retried.replayed).toBe(false);
    expect(teams.snapshot(team).tasks).toHaveLength(1);
    expect(restarted.get('aos', issue.id).links.filter((l) => l.kind === 'task')).toHaveLength(1);
  });

  it('a task report alone proves no integration: only the team\'s own integration record becomes an observed change', () => {
    const f = issuesApp(), svc = f.h.ctx.issues!, teams = f.h.ctx.rooms.teams;
    const issue = capture(svc);
    const team = makeTeam(f.h, 'aos', 'Reporting team');
    const task = teams.createTask(team, { key: key(), title: 'Fix it', kind: 'implement' });
    // the agent says it integrated its change: that stays a claim
    svc.reportFix('aos', issue.id, { expectedRevision: 1, idempotencyKey: key(), changes: [{ kind: 'integration', teamId: team, taskId: task.id, integrationId: 'claimed-1', files: [{ path: 'server/a.ts', after: 'abc' }] }], checks: [], taskIds: [{ teamId: team, taskId: task.id }] }, agent());
    const changes = svc.get('aos', issue.id).attempts[0]!.changes;
    expect(changes).toEqual([expect.objectContaining({ kind: 'integration', integrationId: 'claimed-1', observed: false })]);
    expect(svc.syncIntegrations('aos', issue.id, owner).attempts[0]!.changes.filter((c) => c.kind === 'integration' && c.observed)).toHaveLength(0);
  });
});
