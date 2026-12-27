import { vi, afterEach, expect, it } from 'vitest';
// The evidence workers are stand-ins, so no Git runs: a check that never answers is a worker that stays silent past the real deadline in evidence.ts.
const fixture = vi.hoisted(() => ({ workers: [] as any[] }));
vi.mock('node:worker_threads', async original => {
  const { EventEmitter } = await import('node:events');
  return { ...(await original<typeof WorkerThreads>()), Worker: class extends EventEmitter { jobs: any[] = []; constructor() { super(); fixture.workers.push(this); } ref() {} unref() {} postMessage(job: any) { this.jobs.push(job); } } };
});
import path from 'node:path';
import type * as WorkerThreads from 'node:worker_threads';
import { testApp } from './helpers.js';

const DEADLINE = 8001, HEALTHY = { git: { branch: 'main', head: 'abc1234', dirty: 0 }, commits: [] };
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
/** The one background worker, which evidence.ts keeps between tests: what it was last handed, and its reply. A reply after the deadline only frees it, as the real one does. */
const running = () => fixture.workers[0].jobs.at(-1).job.root as string | undefined;
const reply = (result: unknown) => { const worker = fixture.workers[0]; worker.emit('message', { id: worker.jobs.at(-1).id, result }); };
const started = () => vi.advanceTimersByTimeAsync(0);

function overviewFixture() {
  const h = testApp();
  vi.spyOn(h.ctx.agents, 'list').mockResolvedValue({ agents: [], scannedAt: new Date().toISOString() } as any);
  const roots: Record<string, string> = {};
  h.ctx.store.state.projects = ['healthy', 'not-a-repo', 'slow', 'behind', 'no-folder'].map(id => {
    if (id !== 'no-folder') roots[id] = path.join(h.root, id);
    return { id, name: id, kind: 'code', rootPath: roots[id], tags: [], archived: false, description: '', createdAt: '', updatedAt: '' } as any;
  });
  const row = (overview: { projects: any[] }, id: string) => overview.projects.find(p => p.project.id === id);
  const commits = (overview: { days: Array<{ commits: number }> }) => overview.days.reduce((sum, day) => sum + day.commits, 0);
  return { projects: h.ctx.projects, roots, row, commits };
}

it('a check that ran past its deadline reads as not checked, and only an answered check reads as unavailable', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const { projects, roots, row, commits } = overviewFixture();
  const poll = projects.overview(); await started();
  expect(running()).toBe(roots.healthy);
  reply({ ...HEALTHY, commits: [{ hash: 'abc1234', at: new Date().toISOString(), subject: 'Kept across a slow poll' }] });
  expect(running()).toBe(roots['not-a-repo']);
  reply({ git: undefined, commits: [] });
  expect(running()).toBe(roots.slow); // stays silent, so "slow" and everything queued behind it run out of time
  await vi.advanceTimersByTimeAsync(DEADLINE);
  const overview = await poll;

  expect(row(overview, 'healthy').evidenceUnavailable).toBeUndefined(); expect(row(overview, 'healthy').evidenceUnchecked).toBeUndefined();
  expect(row(overview, 'not-a-repo').evidenceUnavailable).toMatch(/aren’t available for this project folder/); expect(row(overview, 'not-a-repo').evidenceUnchecked).toBeUndefined();
  for (const id of ['slow', 'behind']) { expect(row(overview, id).evidenceUnavailable).toBeUndefined(); expect(row(overview, id).evidenceUnchecked).toMatch(/not checked/i); }
  // No folder means no repository to ask about, and nothing to time out.
  expect(row(overview, 'no-folder').evidenceUnavailable).toBeUndefined(); expect(row(overview, 'no-folder').evidenceUnchecked).toBeUndefined();
  expect(fixture.workers[0].jobs.some((sent: any) => sent.job.root === undefined)).toBe(false);
  expect(commits(overview)).toBe(1);
  reply({ late: true });
});

it('the next poll asks first about what went unanswered, keeps the last answer for a little while, then stops vouching for it', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const { projects, roots, row, commits } = overviewFixture();
  const first = projects.overview(); await started();
  reply({ ...HEALTHY, commits: [{ hash: 'abc1234', at: new Date().toISOString(), subject: 'Kept across a slow poll' }] });
  reply({ git: undefined, commits: [] });
  await vi.advanceTimersByTimeAsync(DEADLINE); await first;
  reply({ late: true });

  // Same list order would run the same two projects again and starve the same two every time.
  const second = projects.overview(); await started();
  expect(running()).toBe(roots.slow); reply(HEALTHY);
  expect(running()).toBe(roots.behind); reply(HEALTHY);
  // "healthy" and "not-a-repo" answered within the last minute, so git is not asked about them again: their answers
  // stand for this poll (upgrade plan 0.3, 2026-11-10). The last job handed out is still "behind".
  expect(running()).toBe(roots.behind);
  await vi.advanceTimersByTimeAsync(DEADLINE);
  const overview = await second;
  for (const id of ['slow', 'behind']) expect(row(overview, id).evidenceUnchecked).toBeUndefined();
  expect(row(overview, 'healthy').evidenceUnavailable).toBeUndefined(); expect(row(overview, 'healthy').evidenceUnchecked).toBeUndefined();
  expect(row(overview, 'not-a-repo').evidenceUnavailable).toMatch(/aren’t available for this project folder/);
  expect(commits(overview)).toBe(1);
  reply({ late: true });

  // A repository that has stopped answering must not look fine for ever on the strength of an old answer.
  await vi.advanceTimersByTimeAsync(5 * 60_000);
  const later = projects.overview(); await started();
  expect(running()).toBe(roots.healthy);
  await vi.advanceTimersByTimeAsync(DEADLINE);
  const stale = await later;
  expect(row(stale, 'healthy').evidenceUnchecked).toMatch(/not checked/i); expect(row(stale, 'healthy').evidenceUnavailable).toBeUndefined();
  expect(row(stale, 'not-a-repo').evidenceUnchecked).toMatch(/not checked/i); expect(row(stale, 'not-a-repo').evidenceUnavailable).toBeUndefined();
  expect(commits(stale)).toBe(1); // a commit that was seen still happened
});
