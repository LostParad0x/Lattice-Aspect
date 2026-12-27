import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { tmpDir } from './helpers.js';
import { runtimeFixture } from './managed-runtime-fixture.js';
import { ClaudeManagedAdapter, ownedTransport } from '../agents/managed/claude.js';
import { runtimeJobs } from '../agents/managed/runtime-job.js';
import type { RuntimeSink } from '../agents/managed/contract.js';

/**
 * Herdr H1 (2026-11-06): managed Claude runs in its generation's own Windows job. The stand-in Claude (a node script,
 * managed-runtime-fixture.ts) starts one child as it initialises, as Claude starts a stdio MCP server, and the turn then
 * waits on a permission request. That child must be a member of the job by input, and Stop (a forced end) must end it.
 * Caps: two node processes per test (the stand-in and its child; the installed stand-in, then the bundled one; two
 * stand-in transports), run one at a time; the child ends by itself after 20 s, a transport after 30 s, and afterAll ends a
 * leftover by its exact identity. Nothing here starts the real Claude CLI.
 */
const leftovers: Array<{ pid: number; createdAt: string }> = [];
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
afterAll(async () => { for (const l of leftovers) if (alive(l.pid) && (await runtimeJobs.describe(l.pid))?.createdAt === l.createdAt) { try { process.kill(l.pid); } catch { /* gone */ } } });

function standIn() {
  const root = tmpDir('claude-job-'), script = runtimeFixture(root, 'claude');
  const at = "record({fixture:'argv',args:process.argv.slice(2)});";
  const source = fs.readFileSync(script, 'utf8');
  expect(source).toContain(at);
  // Started during initialisation, before Claude reads any input: an MCP-server-like child holding none of its pipes.
  fs.writeFileSync(script, source.replace(at, at + "{const c=require('child_process').spawn(process.execPath,['-e','setTimeout(()=>{},20000)'],{stdio:'ignore'});c.unref();fs.writeFileSync(path.join(root,'init-child.pid'),String(c.pid));}"));
  const adapter = new ClaudeManagedAdapter({ path: process.execPath, prefixArgs: [script], needsShell: false }, { ...process.env, AOS_FIXTURE_ROOT: root, CLAUDE_CONFIG_DIR: root }, { apiProvider: 'firstParty', apiKeySource: 'none', tokenSource: 'fixture-provider' });
  let ready!: () => void; const isReady = new Promise<void>(resolve => { ready = resolve; });
  const sink: RuntimeSink = { binding() {}, event() {}, resolved() {}, acknowledged() {}, request() { /* left pending: the turn waits */ }, stage: s => { if (s === 'ready') ready(); } };
  return { root, adapter, sink, isReady };
}

describe.runIf(process.platform === 'win32')('managed Claude in its generation\'s job (stand-in)', () => {
  it('cancels during the initial SDK load without starting the stand-in or submitting input', async () => {
    const { root, adapter, sink } = standIn();
    const stages: string[] = [];
    const handle = adapter.start({ osId: randomUUID(), actionId: randomUUID(), cwd: root, text: 'Synthetic', config: { model: 'fixture-model', policy: 'workspace', trustRuntime: true } }, { ...sink, stage: stage => stages.push(stage) });
    try {
      expect(stages).toEqual(['preflight']);
      await handle.interrupt();
      expect(await handle.done).toEqual({ state: 'failed', error: 'Claude was cancelled before submission.' });
      expect(stages).toEqual(['preflight']);
      expect(fs.existsSync(path.join(root, 'init-child.pid'))).toBe(false);
    } finally { await handle.close(); }
  });

  it('a child started during initialisation is a member of the job by input, and Stop ends it with the runtime', async () => {
    const { root, adapter, sink, isReady } = standIn(), generation = randomUUID();
    const handle = adapter.start({ osId: randomUUID(), actionId: randomUUID(), generation, cwd: root, text: 'Synthetic', config: { model: 'fixture-model', policy: 'workspace', trustRuntime: true } }, sink);
    try {
      await Promise.race([isReady, handle.done.then(r => { throw Error(`turn ended before input: ${JSON.stringify(r)}`); })]);
      const pid = Number(fs.readFileSync(path.join(root, 'init-child.pid'), 'utf8'));
      const member = (await runtimeJobs.members(generation)).members.find(m => m.pid === pid);
      expect(member).toMatchObject({ role: 'other', state: 'running' });
      leftovers.push({ pid, createdAt: member!.createdAt });
      // Stop: the service marks the generation forced, then the turn closes; what is left of the job ends with it.
      runtimeJobs.force(generation);
      await handle.close(); await handle.exited;
      expect(alive(pid)).toBe(false);
      expect(handle.tree?.()).toMatchObject({ job: 'attached', atExit: { live: 0 } });
    } finally { await handle.close().catch(() => undefined); }
  }, 60_000);

  // the third review of the spawn package (2): custody's note reads endedJob from the turn's tree, whatever its transports
  it('a turn that moved to the bundled build and was ended by force says it ended the whole job', async () => {
    const root = tmpDir('claude-job-bundled-'), installed = runtimeFixture(root, 'claude', 'missing-hooks'), bundled = runtimeFixture(tmpDir('claude-job-bundled-b-'), 'claude');
    const adapter = new ClaudeManagedAdapter({ path: process.execPath, prefixArgs: [installed], needsShell: false }, { ...process.env, AOS_FIXTURE_ROOT: root, CLAUDE_CONFIG_DIR: root }, { apiProvider: 'firstParty', apiKeySource: 'none', tokenSource: 'fixture-provider' }, undefined, { path: process.execPath, prefixArgs: [bundled], needsShell: false });
    let build: unknown, bound!: () => void; const isBound = new Promise<void>(resolve => { bound = resolve; });
    const sink: RuntimeSink = { binding: (_id, p) => { build = p.runtime.build; bound(); }, event() {}, resolved() {}, acknowledged() {}, request() { /* left pending: the turn waits */ } };
    const generation = randomUUID();
    const handle = adapter.start({ osId: randomUUID(), actionId: randomUUID(), generation, cwd: root, text: 'Synthetic', config: { model: 'fixture-model', policy: 'workspace', trustRuntime: true } }, sink);
    try {
      await Promise.race([isBound, handle.done.then(r => { throw Error(`turn ended before it ran: ${JSON.stringify(r)}`); })]);
      expect(build).toBe('bundled');
      runtimeJobs.force(generation);
      await handle.endOwned!(); await handle.exited;
      expect(handle.tree?.()).toMatchObject({ job: 'attached', endedJob: true });
    } finally { await handle.close().catch(() => undefined); }
  }, 90_000);

  it('a transport set with two runtimes ended by force says it ended the whole job only when it ended the job of each', async () => {
    const root = tmpDir('claude-transports-'), hold = path.join(root, 'hold.cjs'), generation = randomUUID();
    fs.writeFileSync(hold, "process.stdin.resume();setTimeout(()=>process.exit(9),30000).unref();");
    const owned = ownedTransport({ path: process.execPath, prefixArgs: [hold], needsShell: false }, () => ({ ...process.env }), undefined, generation);
    const signal = new AbortController().signal;
    for (let i = 0; i < 2; i++) owned.spawn({ command: process.execPath, args: [], cwd: root, env: {}, signal } as never);
    await owned.identify({ process: () => undefined } as unknown as RuntimeSink);
    runtimeJobs.force(generation);
    await owned.end(); await owned.exited();
    expect(owned.tree()).toMatchObject({ job: 'attached', endedJob: true });
  }, 60_000);
});
