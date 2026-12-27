import { vi, afterEach, expect, it } from 'vitest';
const fixture = vi.hoisted(() => ({ workers: [] as any[] }));
vi.mock('node:worker_threads', async () => {
  const { EventEmitter } = await import('node:events');
  return { Worker: class extends EventEmitter { jobs: any[] = []; constructor() { super(); fixture.workers.push(this); } ref() {} unref() {} postMessage(job: any) { this.jobs.push(job); } } };
});
afterEach(() => { vi.useRealTimers(); vi.resetModules(); fixture.workers.length = 0; });
const answer = (worker: any, result: unknown) => worker.emit('message', { id: worker.jobs.at(-1).id, result });
it('coalesces only in-flight background observations and reserves a worker for fresh control', async () => {
  const { evidenceJob } = await import('../lib/evidence.js');
  const poll = evidenceJob({ kind: 'tree', root: 'synthetic-poll' }, { lane: 'background' });
  expect(evidenceJob({ kind: 'tree', root: 'synthetic-poll' }, { lane: 'background' })).toBe(poll);
  const second = evidenceJob({ kind: 'tree', root: 'synthetic-second' }, { lane: 'background' });
  expect(fixture.workers).toHaveLength(1);
  const launch = evidenceJob({ kind: 'tree', root: 'synthetic-poll' }); expect(fixture.workers).toHaveLength(2);
  answer(fixture.workers[1], { tree: 'fresh-control' }); expect(await launch).toEqual({ tree: 'fresh-control' });
  answer(fixture.workers[0], { tree: 'background' }); await poll; answer(fixture.workers.find(w => w.jobs.at(-1).job.root === 'synthetic-second'), {}); await second;
  const later = evidenceJob({ kind: 'tree', root: 'synthetic-poll' }, { lane: 'background' }); expect(later).not.toBe(poll); answer(fixture.workers[0], { tree: 'new' }); await later;
});
it('cancellation and deadlines reject bounded waits without publishing late results', async () => {
  vi.useFakeTimers(); const { evidenceJob } = await import('../lib/evidence.js'), abort = new AbortController();
  const first = evidenceJob({ kind: 'tree', root: 'synthetic' }, { signal: abort.signal }).catch(e => e); abort.abort(); expect(await first).toMatchObject({ code: 'CANCELLED' });
  const second = evidenceJob({ kind: 'tree', root: 'synthetic-2' }, { timeoutMs: 30 }).catch(e => e); await vi.advanceTimersByTimeAsync(31); expect(await second).toMatchObject({ code: 'EVIDENCE_UNAVAILABLE' });
  for (const worker of fixture.workers) answer(worker, { late: true });
});
it('worker death and queue refusal remain explicit unavailability, while subsequent observations recover', async () => {
  const { evidenceJob } = await import('../lib/evidence.js');
  const pending = Array.from({ length: 51 }, (_, i) => evidenceJob({ kind: 'tree', root: `synthetic-${i}` }, { lane: 'background' }).catch(e => e));
  expect(await pending[50]).toMatchObject({ code: 'EVIDENCE_UNAVAILABLE' });
  const first = fixture.workers[0]; first.emit('exit', 1); expect(await pending[0]).toMatchObject({ code: 'EVIDENCE_UNAVAILABLE' });
  for (let i = 1; i < 49; i++) { const worker = fixture.workers.at(-1); answer(worker, { observed: i }); }
  await Promise.all(pending);
});
