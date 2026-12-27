import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { runtimeJobs } from '../agents/managed/runtime-job.js';
import { trackHolder, trackProcess } from '../lib/process-scope.js';
import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
vi.mock('../agents/managed/windows-process.js', () => ({ inspectWindowsProcess: () => { throw Error('Host process observation is forbidden in shutdown fixtures'); } }));
vi.mock('../providers/common.js', async original => ({ ...await original<object>(), endOwnedChild: () => { throw Error('Host termination is forbidden in shutdown fixtures'); } }));
import { pageCookieOf, testApp } from './helpers.js';
import { ManagedSessions } from '../agents/managed/service.js';
import { OrchestrationStore, ORCH_SCHEMA } from '../orchestration/store.js';
import { startServer } from '../start.js';
import { lockDataFolder } from '../lib/data-lock.js';
import type { RuntimeAdapter, RuntimeHandle, RuntimeSink } from '../agents/managed/contract.js';

async function port() { const listener = net.createServer(); await new Promise<void>(r => listener.listen(0, '127.0.0.1', r)); const value = (listener.address() as net.AddressInfo).port; await new Promise<void>(r => listener.close(() => r())); return value; }
function setup() {
  const h = testApp(); h.config.appRoot = path.join(h.root, 'application'); fs.mkdirSync(h.config.appRoot); const cwd = path.join(h.root, 'work'); fs.mkdirSync(cwd);
  h.ctx.store.state.projects.push({ id: 'scope', name: 'scope', rootPath: cwd, archived: false } as any);
  let sink!: RuntimeSink, complete!: (value: Awaited<RuntimeHandle['done']>) => void;
  const runtime: RuntimeAdapter = { id: 'synthetic', start: (spec, events) => { sink = events; return { generation: spec.generation!, done: new Promise(r => { complete = r; }), close: async () => { throw Error('synthetic runtime did not exit'); }, interrupt: async () => { complete({ state: 'interrupted' }); return 'synthetic receipt'; } }; } };
  const deps = { config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, adapters: { claude: runtime, codex: runtime }, checkWriter: async () => undefined, inspectProcess: async () => ({ state: 'gone' as const }) };
  const managed = new ManagedSessions(deps); h.ctx.agents.managed = managed;
  const s = managed.create({ provider: 'codex', projectId: 'scope', idempotencyKey: randomUUID(), config: { model: 'fixture', policy: 'workspace', trustRuntime: true } });
  return { ...h, deps, managed, s, begin: async () => { sink.process?.({ pid: 700001, createdAt: '133700000000000001', executable: 'C:\\synthetic.exe' }); await sink.beforeSubmit?.(); sink.stage?.('submission-begun'); sink.identified?.(randomUUID()); sink.acknowledged(randomUUID()); } };
}
describe('round 2 recoverable shutdown and one execution availability authority', () => {
  it('keeps the runtime broker until the service has drained its read-only children on Quit', async () => {
    const h = setup(); h.config.port = await port();
    const brokerStop = vi.spyOn(runtimeJobs, 'stop');
    const observed: number[] = [];
    try {
      const server = await startServer({ config: h.config, seedReal: false, contextFactory: () => {
        // Discovery has no managed action. Its shutdown is requested only when the service drains ProcessScope.
        const reader = new EventEmitter();
        trackProcess(reader as ChildProcess, () => {
          observed.push(brokerStop.mock.calls.length);
          setImmediate(() => { observed.push(brokerStop.mock.calls.length); reader.emit('close', 0); });
        });
        return h.ctx;
      } });
      await Promise.all([server.stop(), server.stop()]);
      expect(observed).toEqual([0, 0]);
      expect(brokerStop).toHaveBeenCalledTimes(1);
    } finally { brokerStop.mockRestore(); }
  });

  it('keeps the broker and the data lock after an unconfirmed process drain until a successful retry', async () => {
    const h = setup(); h.config.port = await port();
    const brokerStop = vi.spyOn(runtimeJobs, 'stop');
    try {
      const server = await startServer({ config: h.config, seedReal: false, contextFactory: () => {
        let fail!: (reason: Error) => void;
        const gone = new Promise<void>((_, reject) => { fail = reject; });
        trackHolder(gone, () => fail(new Error('test reader exit unknown')));
        return h.ctx;
      } });
      try {
        await expect(server.stop()).rejects.toThrow('test reader exit unknown');
        await expect(lockDataFolder(h.config.dataDir)).rejects.toThrow(/owns/);
        expect(brokerStop).not.toHaveBeenCalled();
      } finally { await server.stop(); }
      expect(brokerStop).toHaveBeenCalledTimes(1);
    } finally { brokerStop.mockRestore(); }
  });

  it('failed and repeated Quit retain HTTP recovery/data lock; explicit recorded Quit preserves custody across restart', async () => {
    const h = setup(); h.config.port = await port(); const server = await startServer({ config: h.config, seedReal: false, contextFactory: () => h.ctx });
    const a = await h.managed.send(h.s.id, { text: 'synthetic only', idempotencyKey: randomUUID() }); await h.begin();
    await expect(server.stop()).rejects.toThrow('synthetic runtime did not exit'); await expect(server.stop()).rejects.toThrow('synthetic runtime did not exit');
    const status = await fetch(`${server.url}/api/managed/status`, { headers: { cookie: pageCookieOf(h.ctx) } }); expect(status.status).toBe(200); expect((await status.json() as any).availability.codex).toMatch(/is closing/);
    const headers = { origin: server.url, cookie: pageCookieOf(h.ctx), 'x-agentic-os-approval': h.ctx.orchestration.approvalToken, 'content-type': 'application/json' };
    expect((await fetch(`${server.url}/api/managed/sessions`, { method: 'POST', headers, body: '{}' })).status).toBe(503);
    const r = h.managed.custody.get(h.s.id)!;
    const inspect = await fetch(`${server.url}/api/managed/sessions/${h.s.id}/custody/inspect`, { method: 'POST', headers, body: JSON.stringify({ actionId: a.id, revision: r.revision }) }); expect(inspect.status).toBe(200);
    await expect(lockDataFolder(h.config.dataDir)).rejects.toThrow(/owns/);
    await server.quitAndRecordUnresolved(); const release = await lockDataFolder(h.config.dataDir); await release();
    const restart = new ManagedSessions({ ...h.deps, operations: new OrchestrationStore(h.config.dataDir) });
    expect(restart.custody.get(h.s.id)?.state).toBe('cleanup-pending'); expect(() => restart.assertExecution(h.s.cwd)).toThrow(/Unfinished programs/); await restart.shutdown();
  });
  it('failed custody save during explicit Quit keeps HTTP and lock reachable', async () => {
    const h = setup(); h.config.port = await port(); const server = await startServer({ config: h.config, seedReal: false, contextFactory: () => h.ctx });
    await h.managed.send(h.s.id, { text: 'synthetic only', idempotencyKey: randomUUID() }); await h.begin(); await expect(server.stop()).rejects.toThrow();
    const spy = vi.spyOn(h.managed.custody, 'persistUnresolvedForQuit').mockImplementation(() => { throw Error('injected custody disk failure'); });
    await expect(server.quitAndRecordUnresolved()).rejects.toThrow('injected custody disk failure'); expect((await fetch(`${server.url}/api/managed/status`, { headers: { cookie: pageCookieOf(h.ctx) } })).status).toBe(200); await expect(lockDataFolder(h.config.dataDir)).rejects.toThrow(/owns/);
    spy.mockRestore(); await server.quitAndRecordUnresolved();
  });
  it.each(['missing', 'corrupt', 'newer'] as const)('%s operational snapshots cannot unlock managed native aliases through any legacy writer', async damage => {
    const h = setup(), native = randomUUID(); h.deps.operations.mutate(() => { h.s.binding.nativeId = native; }); h.deps.operations.save();
    const file = h.deps.operations.file;
    if (damage === 'missing') { fs.mkdirSync(h.deps.operations.managedHistory.dir, { recursive: true }); fs.rmSync(file); fs.rmSync(`${file}.bak`); }
    if (damage === 'corrupt') { fs.writeFileSync(file, '{broken'); fs.writeFileSync(`${file}.bak`, '{broken'); }
    if (damage === 'newer') { const value = JSON.parse(fs.readFileSync(file, 'utf8')); value.schemaVersion = ORCH_SCHEMA + 1; fs.writeFileSync(file, JSON.stringify(value)); }
    const operations = new OrchestrationStore(h.config.dataDir), managed = new ManagedSessions({ ...h.deps, operations }); h.ctx.agents.managed = managed;
    const start = vi.spyOn(h.ctx.providers.runner, 'start'); const provider = vi.spyOn(h.ctx.providers, 'resolve');
    for (const mode of ['continue', 'queue', 'fork'] as const) await expect(h.ctx.agents.send('claude', native, { mode, text: 'must never transmit', permission: 'read-only', confirmed: true })).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    await expect(h.ctx.agents.openTerminal('codex', native)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    expect(() => h.ctx.providers.runner.reserveManaged({ id: 'another', cwd: h.s.cwd, permission: 'edits', provider: 'codex' } as any)).toThrow();
    expect(start).not.toHaveBeenCalled(); expect(provider).not.toHaveBeenCalled(); if (damage === 'newer') expect(managed.find('codex', native)?.id).toBe(h.s.id);
    start.mockRestore(); provider.mockRestore(); await managed.shutdown();
  });
});
