import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { agent, issuesApp, key, owner, restartService } from './issues-fixture.js';
import { mintCollector } from '../issues/collector.js';
import type { IssueService } from '../issues/service.js';
import type { IssueTeamsPort } from '../issues/teams-port.js';
import { RUNTIME_FRESH_MS, type BuildFact } from '../../shared/issues.js';

/**
 * Issues and Releases, builds, releases and running state (2026-11-19; assignment section 6). Section 12 rows: two dirty
 * builds at one HEAD (distinct, and a later commit cannot relabel one); planned scope changes (builds and finalized notes
 * unchanged); revert or partial integration (uncertain, reconcilable); offline or stale target (unknown, last observation
 * dated); idempotent replay of receipts; a second registered project (scoping and generic recording).
 */
const controller = mintCollector('release-controller', 'scripts/release.mjs');
const HEAD = 'c0ffee'.repeat(6) + 'beef';
const sha = (n: number) => n.toString(16).padStart(2, '0').repeat(20);
const fact = (over: Partial<BuildFact> & { buildId: string }): BuildFact => ({ projectId: 'aos', builtAt: new Date(Date.now() + 1000).toISOString(), source: { commit: HEAD, dirty: false }, components: [], artifacts: [], ancestry: [], ...over });
const capture = (svc: IssueService, title: string, projectId = 'aos') => svc.create({ idempotencyKey: key(), projectId, title, description: '', type: 'bug', priority: 'none', labels: [], status: 'ready', acceptance: [] }, owner).issue;
const rev = (svc: IssueService, id: string, projectId = 'aos') => svc.get(projectId, id).revision;
const read = (file: string) => fs.readFileSync(file, 'utf8');

describe('build identity', () => {
  it('two dirty builds at one HEAD are two builds; a later commit\'s build relabels neither; one build id with other bytes is refused', () => {
    const f = issuesApp(), svc = f.h.ctx.issues!;
    const issue = capture(svc, 'Fix on a dirty tree');
    svc.reportFix('aos', issue.id, { expectedRevision: rev(svc, issue.id), idempotencyKey: key(), changes: [], source: { commit: HEAD, dirty: true, fingerprint: 'fp-dirty-one-0001' }, checks: [], taskIds: [] }, agent());
    const one = svc.ingestBuild(fact({ buildId: 'build-dirty-0001', source: { commit: HEAD, dirty: true, fingerprint: 'fp-dirty-one-0001' }, artifacts: [{ name: 'dist.zip', sha256: 'a'.repeat(64), bytes: 10 }] }), controller).build;
    const two = svc.ingestBuild(fact({ buildId: 'build-dirty-0002', source: { commit: HEAD, dirty: true, fingerprint: 'fp-dirty-two-0002' }, artifacts: [{ name: 'dist.zip', sha256: 'b'.repeat(64), bytes: 11 }] }), controller).build;
    expect([one.label, two.label]).toEqual(['B1', 'B2']);
    expect(one.membership.map((m) => [m.issueKey, m.basis, m.certainty])).toEqual([['AOS-1', 'source-fingerprint', 'candidate']]);
    expect(two.membership).toEqual([]);
    const dir = path.join(f.h.config.dataDir, 'issues', 'projects', 'aos', 'builds');
    const before = new Map(fs.readdirSync(dir).map((n) => [n, read(path.join(dir, n))]));
    svc.ingestBuild(fact({ buildId: 'build-commit-0003', source: { commit: sha(3), dirty: false, fingerprint: 'fp-clean-three-03' }, ancestry: [{ sha: sha(3), issueKeys: ['AOS-1'] }], previousBuildCommit: HEAD }), controller);
    expect(before.size).toBe(2);
    for (const [name, text] of before) expect(read(path.join(dir, name)), name).toBe(text);
    expect(svc.listBuilds('aos').map((b) => b.label)).toEqual(['B3', 'B2', 'B1']);
    // a replay of the same build is one build; different bytes under the same id are refused
    expect(svc.ingestBuild(fact({ buildId: 'build-dirty-0001', builtAt: one.builtAt, source: one.source, artifacts: one.artifacts }), controller).replayed).toBe(true);
    expect(() => svc.ingestBuild(fact({ buildId: 'build-dirty-0001', builtAt: one.builtAt, source: one.source, artifacts: [{ name: 'dist.zip', sha256: 'c'.repeat(64), bytes: 12 }] }), controller)).toThrow(/different contents/);
    expect(svc.listBuilds('aos')).toHaveLength(3);
  });
});

describe('planned scope changes', () => {
  it('moving an issue to another version leaves every build and the finalized notes as they were', () => {
    const f = issuesApp(), svc = f.h.ctx.issues!;
    const v1 = svc.createVersion('aos', { idempotencyKey: key(), label: '0.3.0', notesDraft: '', state: 'planning' }, owner).version;
    const v2 = svc.createVersion('aos', { idempotencyKey: key(), label: '0.4.0', notesDraft: '', state: 'planning' }, owner).version;
    const done = capture(svc, 'Done in 0.3'), open = capture(svc, 'Still open');
    for (const i of [done, open]) svc.update('aos', i.id, { expectedRevision: rev(svc, i.id), targetVersionId: v1.id }, owner);
    svc.reportFix('aos', done.id, { expectedRevision: rev(svc, done.id), idempotencyKey: key(), changes: [{ kind: 'commit', sha: sha(7) }], checks: [], taskIds: [] }, agent());
    const build = svc.ingestBuild(fact({ buildId: 'build-scope-0001', source: { commit: sha(7), dirty: false }, ancestry: [{ sha: sha(7), issueKeys: [] }] }), controller).build;
    const release = svc.createRelease('aos', { idempotencyKey: key(), label: '0.3.0', channel: 'desktop', versionId: v1.id, buildIds: [build.label], notesDraft: '- The drop-down opens again.' }, owner).release;
    const finalized = svc.finalizeRelease('aos', release.id, release.revision, owner);
    const buildFile = path.join(f.h.config.dataDir, 'issues', 'projects', 'aos', 'builds', `${build.id}.json`), buildText = read(buildFile);
    const view = svc.versionView('aos', v1.id);
    expect(view.planned.map((i) => i.title).sort()).toEqual(['Done in 0.3', 'Still open']);
    expect(view.built.map((b) => b.label)).toEqual(['B1']);
    expect(view.releases.map((r) => r.label)).toEqual(['0.3.0']);
    // the done issue is re-planned by hand, the unfinished one moved forward
    svc.update('aos', done.id, { expectedRevision: rev(svc, done.id), targetVersionId: v2.id }, owner);
    expect(svc.moveUnfinished('aos', v1.id, v2.id, owner).moved).toEqual([open.id]);
    expect(read(buildFile)).toBe(buildText);
    expect(svc.build('aos', 'B1').membership.map((m) => m.issueId)).toEqual([done.id]);
    const after = svc.listReleases('aos')[0]!;
    expect(after.notes.finalized).toEqual(finalized.notes.finalized);
    expect(after.notes.finalized).toMatchObject({ text: '- The drop-down opens again.', revision: 1, builds: [{ label: 'B1', buildId: 'build-scope-0001' }] });
    expect(() => svc.updateRelease('aos', release.id, { expectedRevision: after.revision, notesDraft: 'rewritten' }, owner)).toThrow(/frozen/);
    expect(() => svc.updateRelease('aos', release.id, { expectedRevision: after.revision, buildIds: [] }, owner)).toThrow(/frozen/);
    // recording a distribution runs nothing and is kept with its provenance
    const evt = svc.recordReleaseEvent('aos', release.id, { idempotencyKey: key(), kind: 'distributed', target: 'friend PC' }, owner).release.events[0]!;
    expect(evt).toMatchObject({ kind: 'distributed', provenance: 'manual', target: 'friend PC' });
  });
});

describe('revert or partial integration', () => {
  it('a reverted change makes membership uncertain, a partly present integration too; reconciliation is appended and labelled manual', () => {
    const f = issuesApp(), svc = f.h.ctx.issues!;
    const reverted = capture(svc, 'Reverted later'), partial = capture(svc, 'Two of three files');
    svc.reportFix('aos', reverted.id, { expectedRevision: rev(svc, reverted.id), idempotencyKey: key(), changes: [{ kind: 'commit', sha: sha(1) }, { kind: 'commit', sha: sha(2) }], checks: [], taskIds: [] }, agent());
    // the partial issue's change is the team's own integration record, read through the team service
    const port: IssueTeamsPort = {
      teams: () => [], team: () => undefined, taskByKey: () => undefined, createTask: () => { throw new Error('no'); }, linkIssue: () => undefined,
      task: (teamId, taskId) => ({ teamId, teamName: 'Builders', teamArchived: false, taskId, number: 1, title: 'Fix it', status: 'done', kind: 'implement', issues: [], integrations: [{ id: 'int-0001', at: new Date().toISOString(), by: 'user', integrated: [{ path: 'a.ts', status: 'modified', outcome: 'applied', after: 'blob-a' }, { path: 'b.ts', status: 'modified', outcome: 'applied', after: 'blob-b' }, { path: 'c.ts', status: 'added', outcome: 'applied', after: 'blob-c' }], left: [] }] }),
    };
    const s = restartService(f.h, { teams: port });
    s.link('aos', partial.id, { kind: 'task', expectedRevision: rev(s, partial.id), teamId: 'team-x', taskId: 'task-x' }, owner);
    expect(s.syncIntegrations('aos', partial.id, owner).attempts[0]!.changes).toEqual([expect.objectContaining({ kind: 'integration', integrationId: 'int-0001', observed: true })]);
    const build = s.ingestBuild(fact({ buildId: 'build-revert-0001', source: { commit: sha(9), dirty: false }, ancestry: [{ sha: sha(1), issueKeys: [] }, { sha: sha(2), issueKeys: [] }, { sha: sha(9), reverts: [sha(2)], issueKeys: [] }], sourceBlobs: { 'a.ts': 'blob-a', 'b.ts': 'blob-b', 'c.ts': 'something-else' } }), controller).build;
    const byIssue = Object.fromEntries(build.membership.map((m) => [m.issueKey, m]));
    expect(byIssue['AOS-1']).toMatchObject({ certainty: 'uncertain', basis: 'commit' });
    expect(byIssue['AOS-1']!.why).toMatch(/Partly present.*reverted/);
    expect(byIssue['AOS-2']).toMatchObject({ certainty: 'uncertain', basis: 'integration' });
    expect(byIssue['AOS-2']!.why).toMatch(/only 2 of 3 integrated files/);
    expect(s.detail('aos', reverted.id).labels).toContain('Possibly in build B1 (uncertain)');
    // reconciliation: only the owner, appended, "confirmed" kept as asserted; the original membership is untouched
    expect(() => s.reconcileBuild('aos', 'B1', { issueId: reverted.id, certainty: 'confirmed', note: 'checked' }, agent())).toThrow(/Only the owner/);
    const fixed = s.reconcileBuild('aos', 'B1', { issueId: reverted.id, certainty: 'confirmed', note: 'The reverted half was re-applied in sha(9)' }, owner);
    expect(fixed.membership).toEqual(build.membership);
    expect(fixed.corrections).toEqual([expect.objectContaining({ issueId: reverted.id, certainty: 'manual', by: expect.objectContaining({ kind: 'owner' }) })]);
    expect(s.detail('aos', reverted.id).labels).toContain('Included in build B1 (asserted manually)');
    // all three files present: an observed integration confirms
    const full = s.ingestBuild(fact({ buildId: 'build-full-0002', source: { commit: sha(10), dirty: false }, ancestry: [{ sha: sha(10), issueKeys: [] }], sourceBlobs: { 'a.ts': 'blob-a', 'b.ts': 'blob-b', 'c.ts': 'blob-c' } }), controller).build;
    expect(full.membership.find((m) => m.issueId === partial.id)).toMatchObject({ certainty: 'confirmed', basis: 'integration' });
  });
});

describe('running state', () => {
  it('an offline or stale target is unknown, with its last observation dated; receipts replay to one effect, across a restart too', () => {
    const f = issuesApp();
    const t0 = Date.parse('2026-11-19T10:00:00.000Z');
    let now = t0;
    const svc = restartService(f.h, { now: () => now });
    svc.ingestObservation({ observationId: 'obs-0001', projectId: 'aos', instanceId: 'desktop-local', instanceLabel: 'desktop-local', component: 'service', identity: { buildId: 'build-104-0000', verified: true }, source: 'self', at: new Date(t0).toISOString() }, controller);
    expect(svc.runtime('aos').instances[0]).toMatchObject({ freshness: 'fresh', current: { buildId: 'build-104-0000' } });
    now = t0 + RUNTIME_FRESH_MS + 60_000;
    const stale = svc.runtime('aos').instances[0]!;
    expect(stale).toMatchObject({ freshness: 'stale', last: { buildId: 'build-104-0000', at: '2026-11-19T10:00:00.000Z', verified: true } });
    expect(stale.current).toBeUndefined();
    const issue = capture(svc, 'Shown against a stale target');
    expect(svc.detail('aos', issue.id).labels).toEqual(['desktop-local last reported an unrecorded build (build-104-00) at 2026-11-19 10:00 UTC; its current state is unknown']);
    // receipts: a replay records nothing more, and neither does a replay into a restarted service
    const receipt = { receiptId: 'rcpt-0001', projectId: 'aos', attemptId: 'install-0001', stage: 'install-delivered' as const, instance: { id: 'desktop-local', label: 'desktop-local' }, expectedBuildId: 'build-105-0000', at: new Date(now).toISOString() };
    expect(svc.ingestReceipt(receipt, controller).replayed).toBe(false);
    expect(svc.ingestReceipt(receipt, controller).replayed).toBe(true);
    expect(restartService(f.h).ingestReceipt(receipt, controller).replayed).toBe(true);
    expect(svc.runtime('aos').receipts.filter((r) => r.receiptId === 'rcpt-0001')).toHaveLength(1);
    expect(svc.activity('aos').events.filter((e) => e.refs.receiptId === 'rcpt-0001')).toHaveLength(1);
  });
});

describe('a second registered project', () => {
  it('keeps its issues apart, takes manual builds, receipts and observations labelled as manual, and shows in the all-projects list', async () => {
    const f = issuesApp(), svc = f.h.ctx.issues!;
    capture(svc, 'Agentic OS issue');
    const lod = capture(svc, 'Lodestone map tears at the seam', 'lod');
    expect(lod.number).toBe(1);
    expect(svc.list({ projectId: 'lod' }).items.map((i) => i.key)).toEqual(['LOD-1']);
    const all = (await f.req('GET', '/api/issues')).json;
    expect(all.items.map((i: { key: string; projectName: string }) => `${i.key} ${i.projectName}`).sort()).toEqual(['AOS-1 Agentic OS', 'LOD-1 Lodestone']);
    expect(all.counts.byProject).toEqual({ aos: 1, lod: 1 });
    expect(() => svc.get('aos', lod.id)).toThrow(/not found/);
    const at = new Date().toISOString();
    const build = await f.req('POST', '/api/issues/projects/lod/builds', { idempotencyKey: key(), buildId: 'lodestone-web-0042', builtAt: at, source: { commit: sha(42), dirty: false }, artifacts: [{ name: 'lodestone.zip', sha256: 'd'.repeat(64), bytes: 2048 }], issues: [{ issueId: lod.id, note: 'Deployed with the seam fix' }] });
    expect(build.status, JSON.stringify(build.json)).toBe(201);
    expect(build.json.build).toMatchObject({ label: 'B1', projectId: 'lod', provenance: 'manual', membership: [{ issueKey: 'LOD-1', certainty: 'manual', basis: 'manual' }] });
    await f.req('POST', '/api/issues/projects/lod/receipts', { idempotencyKey: key(), receiptId: 'lod-deploy-0001', attemptId: 'deploy-1', stage: 'install-delivered', instance: { id: 'staging', label: 'staging' }, environment: 'staging', expectedBuildId: 'lodestone-web-0042', at });
    await f.req('POST', '/api/issues/projects/lod/observations', { idempotencyKey: key(), observationId: 'lod-obs-0001', instanceId: 'staging', component: 'service', identity: { buildId: 'lodestone-web-0042', verified: false }, source: 'manual', at });
    const d = (await f.req('GET', `/api/issues/lod/${lod.id}`)).json;
    expect(d.labels).toEqual(['Included in build B1 (asserted manually)', 'staging last reported B1 at ' + at.slice(0, 16).replace('T', ' ') + ' UTC (recorded manually)']);
    expect(d.availability.instances[0]).toMatchObject({ instanceId: 'staging', runningFix: 'unknown' });
    expect((await f.req('GET', '/api/issues/projects/aos/builds')).json.builds).toEqual([]);
    // archiving a project's issues keeps everything and refuses new captures
    await f.req('POST', '/api/issues/projects/lod/archive', { reason: 'Project paused' });
    expect((await f.req('POST', '/api/issues', { idempotencyKey: key(), projectId: 'lod', title: 'after archive' })).status).toBe(409);
    expect((await f.req('GET', '/api/issues/projects/lod/builds')).json.builds).toHaveLength(1);
    expect((await f.req('GET', `/api/issues/lod/${lod.id}`)).status).toBe(200);
  });
});
