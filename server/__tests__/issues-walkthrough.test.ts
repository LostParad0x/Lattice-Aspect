import { describe, expect, it } from 'vitest';
import { PNG, agent, issuesApp, key, makeTeam, owner, restartService } from './issues-fixture.js';
import { mintCollector } from '../issues/collector.js';
import { teamsPort, type IssueTeamsPort } from '../issues/teams-port.js';
import type { BuildFact, SourceIdentity } from '../../shared/issues.js';

/**
 * The assignment's vertical walkthrough (section 12), at service level on fixture inputs: AOS-142 on desktop-local at
 * B104; a linked team workflow, a fix, an observed integration and an observed check bound to the fix's exact source;
 * B105 with traceable inclusion; "verified, included in B105" while the instance still reports B104; an identity-confirmed
 * receipt for B105; a rollback to B104 that keeps B105's history; a regression reopened with a new attempt and nothing
 * rewritten. The release controller's facts are fixtures handed to the restricted ingestion with a minted collector.
 */
const C104 = '104'.padEnd(40, 'a'), C105 = '105'.padEnd(40, 'b');
const FIX: SourceIdentity = { commit: C105, dirty: false, fingerprint: 'fp-aos-fix-0105' };
const base = Date.now();
const t = (s: number) => new Date(base + s * 1000).toISOString();

describe('walkthrough: capture to a confirmed install, a rollback and a regression', () => {
  it('keeps the six facts apart at every step', async () => {
    const f = issuesApp();
    const controller = mintCollector('release-controller', 'scripts/release.mjs'), checks = mintCollector('check-isolated', 'npm run check:isolated'), self = mintCollector('desktop-local', 'the app itself');
    const team = makeTeam(f.h, 'aos', 'Lattice Aspect builders');
    // the team's own integration record for the task, as the team service writes it after integrating (a fixture: no worktree here)
    const real = teamsPort(() => f.h.ctx.rooms.teams), integrated: { taskId?: string } = {};
    const port: IssueTeamsPort = { ...real, task: (teamId, taskId) => { const s = real.task(teamId, taskId); return s && taskId === integrated.taskId ? { ...s, integrations: [{ id: 'int-aos-142', at: t(20), by: 'user', integrated: [{ path: 'client/src/voice/Dropdown.tsx', status: 'modified', outcome: 'applied', after: 'blob-fix' }], left: [] }].map((r) => ({ ...r })) } : s; } };
    const svc = restartService(f.h, { teams: port });
    // fixture: the project already numbers its issues to 141 and its builds to 103
    svc.projects();
    svc.store.writeMeta({ projectId: 'aos', prefix: 'AOS', aliases: [], nextNumber: 142, nextBuildNumber: 104, revision: 1, createdAt: t(0), updatedAt: t(0) });

    // 1. desktop-local runs B104; AOS-142 is captured with a screenshot
    const b104 = svc.ingestBuild({ buildId: 'aos-build-0104', projectId: 'aos', builtAt: t(1), source: { commit: C104, dirty: false, fingerprint: 'fp-aos-0104' }, components: [{ name: 'service', identity: 'stamp-104', verified: true }], artifacts: [{ name: 'dist', sha256: '4'.repeat(64), bytes: 100 }], ancestry: [{ sha: C104, issueKeys: [] }] } as BuildFact, controller).build;
    svc.ingestObservation({ observationId: 'obs-104-a', projectId: 'aos', instanceId: 'desktop-local', instanceLabel: 'desktop-local', component: 'service', identity: { buildId: 'aos-build-0104', verified: true }, source: 'self', at: t(2) }, self);
    const captured = svc.create({ idempotencyKey: key(), projectId: 'aos', title: 'The voice drop-down does not open', description: 'Clicking the voice menu in the top bar does nothing.', type: 'bug', priority: 'high', labels: ['voice'], status: 'inbox', affected: { buildId: 'aos-build-0104', buildLabel: 'B104', instanceId: 'desktop-local' }, acceptance: ['The drop-down opens on the first click'], releaseNote: 'The voice drop-down opens again.' }, owner).issue;
    const id = captured.id, rev = () => svc.get('aos', id).revision;
    expect([b104.label, svc.keyOf(captured)]).toEqual(['B104', 'AOS-142']);
    const shot = await svc.addEvidenceUpload('aos', id, { name: 'dropdown.png', body: new Uint8Array(PNG), idempotencyKey: key() }, owner);
    expect(shot.evidence.kind).toBe('screenshot');
    expect(svc.detail('aos', id).labels).toEqual(['desktop-local reports B104']);

    // 2. an existing team workflow is linked; the fix is reported, integrated by the team and checked on its exact source
    const task = f.h.ctx.rooms.teams.createTask(team, { key: key(), title: 'Fix the voice drop-down', kind: 'implement' });
    integrated.taskId = task.id;
    svc.link('aos', id, { kind: 'task', expectedRevision: rev(), teamId: team, taskId: task.id }, owner);
    expect(svc.detail('aos', id).labels).toEqual(['desktop-local reports B104']);
    svc.reportFix('aos', id, { expectedRevision: rev(), idempotencyKey: key(), cause: 'The top bar\'s drag region swallowed the click.', changes: [{ kind: 'commit', sha: C105 }], source: FIX, checks: [{ command: 'npx vitest run dropdown', result: '4 passed', passed: true }], taskIds: [] }, agent());
    expect(svc.detail('aos', id).labels).toEqual(['Fix reported', 'Agent says checks passed. Needs verifying', 'desktop-local reports B104; the fix is not in it']);
    // the report already read the team's integration record: an observed change of attempt 1
    expect(svc.get('aos', id).attempts[0]!.changes.find((c) => c.kind === 'integration')).toMatchObject({ observed: true, integrationId: 'int-aos-142' });
    svc.ingestObservedCheck({ checkId: 'check-aos-0105', command: 'npm run check:isolated', exitCode: 0, result: 'passed', startedAt: t(25), endedAt: t(30), source: FIX, collector: 'check-isolated', projectId: 'aos' }, checks);
    expect(svc.detail('aos', id).labels).toEqual(['Fix reported', 'Verified by an observed check', 'Verified, waiting for a build', 'desktop-local reports B104; the fix is not in it']);

    // 3. B105 is built from a frozen tree holding the integrated file; its membership traces to the attempt and the change
    const b105 = svc.ingestBuild({ buildId: 'aos-build-0105', projectId: 'aos', builtAt: t(40), source: { commit: C105, dirty: false, fingerprint: 'fp-aos-fix-0105' }, components: [{ name: 'service', identity: 'stamp-105', verified: true }], artifacts: [{ name: 'dist', sha256: '5'.repeat(64), bytes: 101 }], ancestry: [{ sha: C105, issueKeys: ['AOS-142'] }], previousBuildCommit: C104, sourceBlobs: { 'client/src/voice/Dropdown.tsx': 'blob-fix' } } as BuildFact, controller).build;
    expect(b105.label).toBe('B105');
    expect(b105.membership).toEqual([expect.objectContaining({ issueKey: 'AOS-142', attemptNumber: 1, basis: 'integration', certainty: 'confirmed', change: expect.objectContaining({ integrationId: 'int-aos-142', observed: true }) })]);
    expect(b105.verification).toEqual([{ issueId: id, attemptId: svc.get('aos', id).attempts[0]!.id, state: 'passed', provenance: 'observed-check' }]);
    const release = svc.createRelease('aos', { idempotencyKey: key(), label: '0.2.1', channel: 'desktop', buildIds: ['B105'], notesDraft: `- ${svc.get('aos', id).releaseNote}` }, owner).release;

    // 4. verified and included in B105, while desktop-local still reports B104: not shown as running there
    let d = svc.detail('aos', id);
    expect(d.labels).toEqual(['Fix reported', 'Verified by an observed check', 'Included in build B105', 'desktop-local reports B104; the fix is not in it']);
    expect(d.availability.instances[0]).toMatchObject({ runningFix: 'no', last: { buildLabel: 'B104' } });

    // 5. the install: an old process answering health does not confirm; the identity B105 observed does
    const receipt = (receiptId: string, stage: 'install-delivered' | 'restart-attempted' | 'health-observed' | 'identity-confirmed' | 'failed' | 'rolled-back', at: string, observed?: string, attemptId = 'install-0105', expected = 'aos-build-0105') => svc.ingestReceipt({ receiptId, projectId: 'aos', attemptId, stage, instance: { id: 'desktop-local', label: 'desktop-local' }, expectedBuildId: expected, ...(observed ? { observed: { buildId: observed } } : {}), at }, controller);
    receipt('r-0105-1', 'install-delivered', t(50));
    receipt('r-0105-2', 'restart-attempted', t(51));
    receipt('r-0105-3', 'health-observed', t(52), 'aos-build-0104');
    expect(svc.runtime('aos').instances[0]).toMatchObject({ install: { outcome: 'in-progress' }, current: { buildId: 'aos-build-0104' } });
    expect(svc.detail('aos', id).availability.instances[0]!.runningFix).toBe('no');
    receipt('r-0105-4', 'identity-confirmed', t(55), 'aos-build-0105');
    svc.ingestObservation({ observationId: 'obs-105-a', projectId: 'aos', instanceId: 'desktop-local', component: 'service', identity: { buildId: 'aos-build-0105', verified: true }, source: 'self', at: t(56) }, self);
    d = svc.detail('aos', id);
    expect(svc.runtime('aos').instances[0]).toMatchObject({ current: { buildId: 'aos-build-0105' }, install: { outcome: 'confirmed', stages: [{ stage: 'install-delivered' }, { stage: 'restart-attempted' }, { stage: 'health-observed' }, { stage: 'identity-confirmed' }] } });
    expect(d.labels).toEqual(['Fix reported', 'Verified by an observed check', 'Included in build B105', 'Running on desktop-local (B105)']);
    svc.transition('aos', id, { expectedRevision: rev(), to: 'closed', resolution: 'resolved', reason: 'Verified and running.' }, owner);

    // 6. a rollback to B104: current availability changes; B105's history, membership and the earlier attempt stay
    const b105Before = JSON.stringify(svc.build('aos', 'B105'));
    receipt('r-rollback-1', 'failed', t(60), undefined, 'install-0106', 'aos-build-0106');
    receipt('r-rollback-2', 'rolled-back', t(61), 'aos-build-0104', 'install-0106', 'aos-build-0106');
    const inst = svc.runtime('aos').instances[0]!;
    expect(inst).toMatchObject({ current: { buildId: 'aos-build-0104' }, install: { attemptId: 'install-0106', outcome: 'rolled-back' } });
    expect(svc.runtime('aos').receipts.map((r) => r.receiptId).sort()).toEqual(['r-0105-1', 'r-0105-2', 'r-0105-3', 'r-0105-4', 'r-rollback-1', 'r-rollback-2']);
    expect(JSON.stringify(svc.build('aos', 'B105'))).toBe(b105Before);
    d = svc.detail('aos', id);
    expect(d.labels).toEqual(['Fix reported', 'Verified by an observed check', 'Included in build B105', 'desktop-local reports B104; the fix is not in it']);

    // 7. a regression: reopened with a new attempt; the first fix, its verification, B105 and the release are not rewritten
    const before = svc.get('aos', id), releaseBefore = JSON.stringify(svc.listReleases('aos')[0]);
    const reopened = svc.transition('aos', id, { expectedRevision: rev(), to: 'ready', reason: 'The drop-down fails again after waking from sleep', regression: true }, owner);
    expect(reopened.attempts.map((a) => [a.number, a.state])).toEqual([[1, 'reported'], [2, 'open']]);
    expect(reopened.attempts[0]).toEqual({ ...before.attempts[0], closedAt: before.attempts[0]!.closedAt });
    expect(reopened.verifications).toEqual(before.verifications);
    expect(reopened.evidence).toEqual(before.evidence);
    expect(JSON.stringify(svc.build('aos', 'B105'))).toBe(b105Before);
    expect(JSON.stringify(svc.listReleases('aos')[0])).toBe(releaseBefore);
    expect(release.buildIds).toEqual(['aos-build-0105']);
    d = svc.detail('aos', id);
    expect(d.verification.state).toBe('unverified');
    expect(d.availability.builds).toEqual([expect.objectContaining({ label: 'B105', attemptNumber: 1, current: false, certainty: 'confirmed' })]);
    expect(d.labels).toEqual(['desktop-local reports B104']);
    expect(d.issue.status).toBe('ready');
    // the reopened issue's history says what happened, in order
    expect(svc.activity('aos', { issueId: id, limit: 200 }).events.map((e) => e.op).reverse().filter((op, i, all) => op !== all[i - 1])).toEqual(['issue.create', 'evidence.add', 'issue.link', 'attempt.report', 'attempt.integration', 'verification.observed', 'build.member', 'issue.transition']);
  });
});
