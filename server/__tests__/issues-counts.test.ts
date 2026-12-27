import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NO_PAGE_KEY, call } from './helpers.js';
import { issuesApp, key, owner, restartService } from './issues-fixture.js';
import type { IssueCounts, IssueStatus } from '../../shared/issues.js';

/**
 * The count cards' read (2026-11-20; docs/ISSUES-RELEASES.md "The count cards"): GET /api/issues/counts. Open means every
 * status but closed and cancelled; by status counts every status, by type and priority the open issues; worked out from
 * each project's index (no issue file is opened), cached, and dropped by the service's own change events.
 */

type App = ReturnType<typeof issuesApp>;
async function file(f: App, projectId: string, title: string, extra: Record<string, unknown> = {}) {
  const r = await f.req('POST', '/api/issues', { idempotencyKey: key(), projectId, title, ...extra });
  expect(r.status).toBe(201);
  return r.json.detail.issue as { id: string; revision: number };
}
function move(f: App, projectId: string, issue: { id: string; revision: number }, to: IssueStatus) {
  const svc = f.h.ctx.issues!;
  const input = to === 'closed' ? { resolution: 'resolved' as const, accept: { kind: 'acceptance' as const, scope: 'the test' } } : to === 'blocked' || to === 'cancelled' ? { reason: 'for the test' } : {};
  return svc.transition(projectId, issue.id, { expectedRevision: svc.get(projectId, issue.id).revision, to, ...input }, owner);
}
const counts = async (f: App, q = '') => (await f.req('GET', `/api/issues/counts${q}`)).json as IssueCounts;

afterEach(() => { vi.restoreAllMocks(); });

describe('the count cards: GET /api/issues/counts', () => {
  it('open is every status but closed and cancelled; by status counts every status, by type and priority only the open ones', async () => {
    const f = issuesApp();
    await file(f, 'aos', 'An inbox bug', { type: 'bug', priority: 'urgent' });
    await file(f, 'aos', 'A backlog idea', { type: 'idea', status: 'backlog', priority: 'high' });
    await file(f, 'aos', 'A ready improvement', { type: 'improvement', status: 'ready', priority: 'medium' });
    move(f, 'aos', await file(f, 'aos', 'Started', { status: 'ready', priority: 'urgent' }), 'in-progress');
    move(f, 'aos', await file(f, 'aos', 'Stuck', { status: 'ready', type: 'bug' }), 'blocked');
    move(f, 'aos', await file(f, 'aos', 'Checking', { status: 'ready', priority: 'low' }), 'testing');
    move(f, 'aos', await file(f, 'aos', 'Done', { type: 'bug', priority: 'urgent' }), 'closed');
    move(f, 'aos', await file(f, 'aos', 'Not wanted', { type: 'idea' }), 'cancelled');
    const c = await counts(f);
    expect(c.projects.map((p) => p.projectId)).toEqual(['aos']);
    const aos = c.projects[0]!;
    expect(aos).toMatchObject({ name: 'Agentic OS', prefix: 'AOS', archived: false, total: 8, open: 6 });
    expect(aos.byStatus).toEqual({ inbox: 1, backlog: 1, ready: 1, 'in-progress': 1, blocked: 1, testing: 1, closed: 1, cancelled: 1 });
    // the closed urgent bug and the cancelled idea are not counted by type or priority
    expect(aos.byType).toEqual({ bug: 2, idea: 1, improvement: 1, general: 2 });
    expect(aos.byPriority).toEqual({ none: 1, low: 1, medium: 1, high: 1, urgent: 2 });
    expect(aos.facts).toMatchObject({ urgentBugs: 1, urgentInProgress: 1, highNotStarted: 1 });
    expect(typeof aos.facts.oldestOpenBugAt).toBe('string');
    expect(c.totals).toMatchObject({ total: 8, open: 6, byStatus: aos.byStatus });
    expect(Date.parse(c.at)).toBeGreaterThan(0);
  });

  it('each project apart, and ?projectId= names one; a project with no issue data is left out, a bad id refused', async () => {
    const f = issuesApp();
    await file(f, 'aos', 'One');
    await file(f, 'lod', 'Two', { type: 'bug' });
    await file(f, 'lod', 'Three', { status: 'backlog' });
    const all = await counts(f);
    expect(all.projects.map((p) => [p.projectId, p.open])).toEqual([['aos', 1], ['lod', 2]]);
    expect(all.totals.open).toBe(3);
    expect(all.totals.byStatus).toMatchObject({ inbox: 2, backlog: 1 });
    const one = await counts(f, '?projectId=lod');
    expect(one.projects.map((p) => p.projectId)).toEqual(['lod']);
    expect(one.totals).toMatchObject({ open: 2, byType: { bug: 1, general: 1 } });
    // a registered project with no issue data, and an id that is no project, give no rows
    const fresh = issuesApp();
    expect((await counts(fresh)).projects).toEqual([]);
    expect((await counts(f, '?projectId=nope')).projects).toEqual([]);
    expect((await f.req('GET', '/api/issues/counts?projectId=../x')).status).toBe(400);
  });

  it('cached, and worked out again after a create, a transition and an edit, from the service\'s own change events', async () => {
    const f = issuesApp();
    const svc = f.h.ctx.issues!;
    const a = await file(f, 'aos', 'First');
    expect((await counts(f)).totals.byStatus.inbox).toBe(1);
    // a second read with nothing changed is answered from the cache: the index is not walked again
    const index = vi.spyOn(svc.store, 'index');
    await counts(f);
    expect(index).not.toHaveBeenCalled();
    await file(f, 'aos', 'Second');
    expect((await counts(f)).totals.byStatus.inbox).toBe(2);
    move(f, 'aos', a, 'backlog');
    expect((await counts(f)).totals.byStatus).toMatchObject({ inbox: 1, backlog: 1 });
    svc.update('aos', a.id, { expectedRevision: svc.get('aos', a.id).revision, type: 'bug', priority: 'high' }, owner);
    expect((await counts(f)).totals).toMatchObject({ byType: { bug: 1 }, byPriority: { high: 1 }, facts: { highNotStarted: 1 } });
  });

  it('bounded: the counts come from the index, and no issue file is opened to make them', async () => {
    const f = issuesApp();
    for (let i = 0; i < 5; i++) await file(f, 'aos', `Issue ${i}`, { type: i % 2 ? 'bug' : 'idea' });
    // a restarted service: nothing in memory, the index on disk
    const svc = restartService(f.h);
    const read = vi.spyOn(fs, 'readFileSync');
    const c = svc.counts();
    const issueDir = path.join(f.h.config.dataDir, 'issues', 'projects', 'aos', 'issues');
    const opened = read.mock.calls.map((args) => String(args[0])).filter((p) => p.startsWith(issueDir));
    expect(opened).toEqual([]);
    expect(c.totals).toMatchObject({ open: 5, byType: { bug: 2, idea: 3 } });
  });

  it('is a read behind the page key, and with the module off it says MODULE_OFF', async () => {
    const f = issuesApp();
    expect((await call(f.h.app, 'GET', '/api/issues/counts', undefined, NO_PAGE_KEY)).status).toBe(403);
    const off = issuesApp({ modulesOff: ['issues'] });
    const r = await off.req('GET', '/api/issues/counts');
    expect(r.status).toBe(404);
    expect(r.json).toMatchObject({ code: 'MODULE_OFF', module: 'issues' });
    expect(fs.existsSync(path.join(off.h.config.dataDir, 'issues'))).toBe(false);
  });

  it('a project whose issues are archived is still counted, and marked archived (Home leaves it out)', async () => {
    const f = issuesApp();
    await file(f, 'aos', 'Kept');
    f.h.ctx.issues!.archiveProject('aos', 'done with it', owner);
    const c = await counts(f);
    expect(c.projects[0]).toMatchObject({ projectId: 'aos', archived: true, open: 1 });
  });
});
