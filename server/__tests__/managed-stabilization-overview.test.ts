import { vi } from 'vitest';
vi.hoisted(() => { process.kill = (() => { throw Error('Host termination forbidden'); }) as typeof process.kill; globalThis.fetch = (() => { throw Error('Network forbidden'); }) as typeof fetch; });
vi.mock('../agents/managed/windows-process.js', () => ({ inspectWindowsProcess: () => { throw Error('Host process inspection forbidden'); } }));
// Counts processes started synchronously on this thread. The evidence workers load their own copy, so theirs never count.
const syncProcesses = vi.hoisted(() => ({ count: 0 }));
vi.mock('node:child_process', async original => { const actual = await original<typeof ChildProcess>(); return { ...actual, spawnSync: (...args: Parameters<typeof actual.spawnSync>) => { syncProcesses.count++; return actual.spawnSync(...args); }, execFileSync: (...args: Parameters<typeof actual.execFileSync>) => { syncProcesses.count++; return actual.execFileSync(...args); }, execSync: (...args: Parameters<typeof actual.execSync>) => { syncProcesses.count++; return actual.execSync(...args); } }; });
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import type * as ChildProcess from 'node:child_process';
import { expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { testApp, call } from './helpers.js';
import { ManagedSessions } from '../agents/managed/service.js';

it('the normal Agents API retains archived recovery records and hides resolved archives', async () => {
  const h = testApp(), managed = new ManagedSessions({ config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, checkWriter: async () => undefined });
  h.ctx.agents.managed = managed;
  const make = (title: string) => managed.create({ provider: 'codex', title, idempotencyKey: randomUUID(), config: { model: 'fixture', policy: 'review', trustRuntime: true } });
  const unresolved = make('Archived recovery fixture'), resolved = make('Resolved archive fixture');
  h.ctx.orchestration.store.mutate(() => { unresolved.execution = 'unknown'; unresolved.archivedAt = new Date().toISOString(); resolved.archivedAt = unresolved.archivedAt; });
  const response = await call(h.app, 'GET', '/api/agents');
  expect(response.status).toBe(200); expect(response.json.agents.map((a: any) => a.key)).toContain(unresolved.key); expect(response.json.agents.map((a: any) => a.key)).not.toContain(resolved.key);
  expect(response.json.agents.find((a: any) => a.key === unresolved.key).send).toEqual([]);
  await managed.shutdown();
});

it.each([10, 20])('actual Overview poll with %s synthetic projects coalesces, preserves unavailable rows and yields to admission', async count => {
  const h = testApp(); h.ctx.store.state.projects = [];
  vi.spyOn(h.ctx.agents, 'list').mockResolvedValue({ agents: [], scannedAt: new Date().toISOString() } as any);
  for (let i = 0; i < count; i++) {
    const root = path.join(h.root, `project-${i}`); fs.mkdirSync(root);
    if (!root.startsWith(os.tmpdir())) throw Error('Git fixture outside isolated TEMP');
    if (i === count - 1) fs.writeFileSync(path.join(root, '.git'), 'malformed synthetic repository');
    else expect(spawnSync('git', ['-c', 'init.templateDir=', 'init', '--quiet'], { cwd: root, windowsHide: true, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: 'NUL' } }).status).toBe(0);
    if (i === 1) { for (let n = 0; n < 800; n++) fs.writeFileSync(path.join(root, `large-observation-${n}.txt`), 'synthetic'); }
    h.ctx.store.state.projects.push({ id: `p${i}`, name: `Synthetic ${i}`, kind: 'code', rootPath: root, tags: [], archived: false, description: '', createdAt: '', updatedAt: '' });
  }
  h.ctx.store.save(); let started = 0, finish!: (value: any) => void;
  const runtime = { id: 'synthetic-overview', start: (spec: any) => { started++; const done = new Promise<any>(resolve => { finish = resolve; }); return { generation: spec.generation, done, interrupt: async () => 'fixture', close: async () => { finish({ state: 'failed', error: 'Fixture closed before input' }); }, cleanupCause: () => 'cooperative' as const }; } };
  const managed = new ManagedSessions({ config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, checkWriter: async () => undefined, adapters: { codex: runtime } });
  const target = managed.create({ provider: 'codex', projectId: 'p0', idempotencyKey: randomUUID(), config: { model: 'fixture', policy: 'review', trustRuntime: true } });
  // What Overview could do to the event loop is run JavaScript or start Git on this thread, and both are measured directly.
  // The wall-clock gap is only logged: a slow fsync in the send path's durable write, or a process Windows did not schedule,
  // lengthens it with neither (553 ms once in 6 suites, 23 to 47 ms in 20 runs beside a suite).
  let ticks = 0, maxGap = 0, maxWork = 0, last = performance.now(), lastCpu = process.cpuUsage(); const timer = setInterval(() => { const at = performance.now(), cpu = process.cpuUsage(lastCpu); maxGap = Math.max(maxGap, at - last); maxWork = Math.max(maxWork, (cpu.user + cpu.system) / 1000); last = at; lastCpu = process.cpuUsage(); ticks++; }, 5), begin = performance.now(); syncProcesses.count = 0;
  try {
    const poll = call(h.app, 'GET', '/api/overview'), same = h.ctx.projects.overview(); expect(h.ctx.projects.overview()).toBe(same);
    const before = performance.now(); await managed.send(target.id, { idempotencyKey: randomUUID(), text: 'synthetic admitted while Overview reads' }); const admissionMs = performance.now() - before;
    const response = await poll; await same; expect(response.status).toBe(200); expect(response.json.projects).toHaveLength(count); expect(response.json.projects.at(-1).evidenceUnavailable ?? response.json.projects.at(-1).evidenceUnchecked).toMatch(/aren’t available|not checked/i); expect(started).toBe(1); expect(ticks).toBeGreaterThan(5); expect(maxWork).toBeLessThan(500); expect(syncProcesses.count).toBe(0);
    console.log(JSON.stringify({ workload: 'actual Overview route', count, durationMs: Math.round(performance.now() - begin), admissionMs: Math.round(admissionMs), maxGapMs: Math.round(maxGap), maxWorkMs: Math.round(maxWork), ticks, unavailable: response.json.projects.filter((p: any) => p.evidenceUnavailable).length, unchecked: response.json.projects.filter((p: any) => p.evidenceUnchecked).length }));
  } finally { clearInterval(timer); await managed.shutdown(); vi.restoreAllMocks(); }
}, 30_000);
