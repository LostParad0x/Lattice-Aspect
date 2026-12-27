import { afterAll, describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { tmpDir } from './helpers.js';
import { RuntimeJobs, type StartReply } from '../agents/managed/runtime-job.js';
import { commandLine, environmentBlock, quoteArg, spawnRuntime, StartedChild, starterOn, usesStarter, STARTER_SWITCH } from '../agents/managed/runtime-starter.js';
import { KILL_ON_CLOSE_LINE, setStarterPreference, SPAWN_FALLBACK_LINE, startedVia, starterPreferred, STARTER } from '../agents/managed/runtime-starter.js';
import { ownedProcess } from '../agents/managed/owned-process.js';
import { inspectWindowsProcess } from '../agents/managed/windows-process.js';
import { timingLine } from '../../shared/timing.js';
import { SPAWN_STARTER_DEFAULT } from '../../shared/types.js';
import { starterLine, type RuntimeStart } from '../agents/managed/contract.js';
import type { OwnedProcessIdentity } from '../../shared/unified.js';

/**
 * The runtime starter (spawn package, 2026-11-13; runtime-starter.ts): runtimes created by the job broker on a thread of its
 * own, handed to their adapters as the child process a spawn gives. Stand-ins only: Node scripts run by this test's own
 * node.exe; nothing starts a real CLI. Caps: at most four processes per test, tests one at a time, every stand-in ends by
 * itself within 60 s, and afterAll ends a leftover by its exact identity.
 */
describe('libuv\'s command line and environment, rebuilt', () => {
  it('quotes each argument exactly as libuv does (its own examples)', () => {
    const cases: Array<[string, string]> = [
      ['', '""'], ['plain', 'plain'], ['a b', '"a b"'], ['tab\there', '"tab\there"'],
      ['hello"world', '"hello\\"world"'], ['hello""world', '"hello\\"\\"world"'], ['hello\\world', 'hello\\world'], ['hello\\\\world', 'hello\\\\world'],
      ['hello\\"world', '"hello\\\\\\"world"'], ['hello\\\\"world', '"hello\\\\\\\\\\"world"'], ['hello world\\', '"hello world\\\\"'],
      ['{"mcpServers":{"a":{"command":"C:\\\\x y\\\\z.exe"}}}', '"{\\"mcpServers\\":{\\"a\\":{\\"command\\":\\"C:\\\\x y\\\\z.exe\\"}}}"'],
    ];
    for (const [arg, quoted] of cases) expect(quoteArg(arg), arg).toBe(quoted);
    expect(commandLine('C:\\P F\\node.exe', ['-e', 'x'])).toBe('"C:\\P F\\node.exe" -e x');
  });
  it('builds the environment as Node and libuv do: first name of each case, no undefined, libuv\'s required variables from the parent', () => {
    const block = environmentBlock({ Path: 'b', PATH: 'a', GONE: undefined, zeta: '1', Alpha: '2' }, { SYSTEMROOT: 'C:\\Windows', TEMP: 'C:\\T', PATH: 'parent' });
    expect(block).toEqual(['Alpha=2', 'PATH=a', 'SYSTEMROOT=C:\\Windows', 'TEMP=C:\\T', 'zeta=1']);
    expect(() => environmentBlock({ BAD: 'a\0b' })).toThrow(/null bytes/);
  });
  it('the switch: off (or 0, false, no) means Node\'s own spawn for every runtime; Hermes and Cursor never use the broker', () => {
    expect(starterOn({})).toBe(true);
    for (const v of ['off', '0', 'false', 'no', ' OFF ']) expect(starterOn({ [STARTER_SWITCH]: v })).toBe(false);
    const exe = { file: 'C:\\x\\runtime.exe', shell: false };
    if (process.platform === 'win32') {
      // the switch and the owner's setting (the default for a first install until he chooses: SPAWN_STARTER_DEFAULT) both
      expect(usesStarter('claude', exe)).toBe(starterOn() && starterPreferred());
      expect(usesStarter('hermes', exe)).toBe(false);
      expect(usesStarter('cursor', exe)).toBe(false);
      expect(usesStarter('claude', { file: 'C:\\x\\runtime.cmd', shell: true })).toBe(false);
      expect(usesStarter(undefined, exe)).toBe(false);
    }
  });
});

const windows = process.platform === 'win32';
describe.runIf(windows)('runtimes started by the broker (stand-ins)', () => {
  const jobs = new RuntimeJobs();
  const node = fs.realpathSync.native(process.execPath);
  const dir = tmpDir('runtime-starter-');
  const leftovers: Array<{ pid: number; createdAt: string; executable: string }> = [];
  afterAll(async () => {
    for (const l of leftovers) await inspectWindowsProcess(l.pid, l, true).catch(() => undefined);
    jobs.stop();
  }, 30_000);
  const script = (name: string, source: string) => { const file = path.join(dir, `${name}.cjs`); fs.writeFileSync(file, source); return file; };
  // without a key the start names its own job and lets it go after the exit; with one, its owner (ownedProcess) does
  const start = (file: string, args: string[] = [], env?: NodeJS.ProcessEnv, key?: string) => new StartedChild(node, [file, ...args], { cwd: dir, env: env ?? process.env }, { ...(key ? { key } : {}), executable: node }, jobs);
  // gone: no live process has this exact identity any more (an exited process something still holds a handle to reads as
  // gone since 2026-11-23; one that reads inaccessible is told by its number's absence)
  const gone = async (identity: { pid: number; createdAt: string; executable: string }) => {
    for (let i = 0; i < 40; i++) {
      const seen = await inspectWindowsProcess(identity.pid, identity);
      if (seen.state === 'gone' || seen.state === 'reused') return true;
      if (seen.state === 'inaccessible') { try { process.kill(identity.pid, 0); } catch { return true; } }
      await new Promise((r) => setTimeout(r, 250));
    }
    return false;
  };
  const collect = (s: NodeJS.ReadableStream) => { const chunks: Buffer[] = []; s.on('data', (c: Buffer) => chunks.push(Buffer.from(c))); return () => Buffer.concat(chunks).toString('utf8'); };
  const closed = (c: { once(event: 'close', fn: (code: number | null, signal: NodeJS.Signals | null) => void): unknown }) => new Promise<[number | null, NodeJS.Signals | null]>((resolve) => c.once('close', (code, signal) => resolve([code, signal])));
  const wait = async (check: () => boolean, ms = 10_000) => { for (const until = Date.now() + ms; Date.now() < until; await new Promise((r) => setTimeout(r, 25))) if (check()) return true; return check(); };

  const ARGV = script('argv', "process.stdout.write(JSON.stringify(process.argv.slice(2)));");
  const ENV = script('env', "process.stdout.write(JSON.stringify(Object.entries(process.env).sort((a,b)=>a[0]<b[0]?-1:1)));");
  const ECHO = script('echo', "process.stdin.on('data',d=>process.stdout.write(d));process.stdin.on('end',()=>{process.stderr.write('bye\\n');process.exitCode=3;});setTimeout(()=>process.exit(9),60000).unref();");
  // writes 32 MB to stdout as fast as the pipe takes it, telling stderr how much it has written after each MB
  const FLOOD = script('flood', "const c=Buffer.alloc(65536,120);let w=0;const total=32*1048576;function pump(){while(w<total){const ok=process.stdout.write(c);w+=c.length;if(w%1048576===0)process.stderr.write(w+'\\n');if(!ok){process.stdout.once('drain',pump);return;}}}pump();setTimeout(()=>process.exit(9),60000).unref();");
  // starts a child at its very first instruction (before anything could attach a job to it afterwards), then waits
  const EAGER = script('eager', "const c=require('child_process').spawn(process.execPath,['-e','setTimeout(()=>{},30000)'],{stdio:'ignore'});c.unref();process.stdout.write(c.pid+'\\n');process.stdin.resume();process.stdin.on('end',()=>process.exit(0));setTimeout(()=>process.exit(9),60000).unref();");
  const MARK = script('mark', "require('fs').writeFileSync(process.argv[2],String(process.pid));process.stdin.resume();setTimeout(()=>process.exit(9),60000).unref();");
  const HOLD = script('hold', "process.stdout.write('up\\n');process.stdin.resume();process.stdin.on('end',()=>process.exit(0));setTimeout(()=>process.exit(9),60000).unref();");

  it('arguments and environment reach the runtime exactly as through Node\'s spawn', async () => {
    const tricky = ['', 'plain', 'with space', 'quote"in', 'back\\slash\\', 'both\\"mixed', '{"a":"b c","d":["\\\\x"]}', 'tab\there', 'ünïcödé ✓', '%PATH% & | < > ^'];
    const direct = spawn(process.execPath, [ARGV, ...tricky], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }), directOut = collect(direct.stdout);
    const started = start(ARGV, tricky), startedOut = collect(started.stdout);
    await Promise.all([closed(direct), closed(started)]);
    expect(JSON.parse(startedOut())).toEqual(tricky);
    expect(startedOut()).toBe(directOut());
    // an environment that lacks libuv's required variables gets them from this process, both ways alike
    const env = { AOS_STARTER_TEST: 'yes', Mixed_Case: 'x' };
    const d2 = spawn(process.execPath, [ENV], { env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }), d2Out = collect(d2.stdout);
    const s2 = start(ENV, [], env), s2Out = collect(s2.stdout);
    await Promise.all([closed(d2), closed(s2)]);
    expect(JSON.parse(s2Out())).toEqual(JSON.parse(d2Out()));
    expect(JSON.parse(s2Out()).map((e: [string, string]) => e[0])).toEqual(expect.arrayContaining(['AOS_STARTER_TEST', 'SYSTEMROOT']));
  }, 30_000);

  it('stdin, stdout and stderr in order; the end of stdin is the runtime\'s; its exit code; exit, then close', async () => {
    const child = start(ECHO), out = collect(child.stdout), err = collect(child.stderr);
    const order: string[] = [];
    child.on('spawn', () => order.push('spawn')); child.on('exit', (code) => order.push(`exit ${code}`));
    const done = closed(child).then((r) => { order.push('close'); return r; });
    // written before the runtime exists: kept, then delivered first, in order
    for (let i = 0; i < 200; i++) child.stdin.write(`line ${i}\n`);
    expect(child.pid).toBeUndefined();
    expect(await child.started).toBe(true);
    expect(child.pid).toBeGreaterThan(0);
    for (let i = 200; i < 400; i++) child.stdin.write(`line ${i}\n`);
    child.stdin.end();
    expect(await done).toEqual([3, null]);
    expect(out()).toBe(Array.from({ length: 400 }, (_, i) => `line ${i}\n`).join(''));
    expect(err()).toBe('bye\n');
    expect(order).toEqual(['spawn', 'exit 3', 'close']);
    expect(child.exitCode).toBe(3);
  }, 30_000);

  it('a reader that stops stops the runtime\'s writes, as with a spawned child; then every byte arrives', async () => {
    const run = async (child: { stdout: NodeJS.ReadableStream; stderr: NodeJS.ReadableStream }) => {
      let written = 0;
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (d: string) => { for (const n of d.split('\n')) if (n) written = Number(n); });
      await new Promise((r) => setTimeout(r, 2000)); // nobody reads stdout meanwhile
      const stalled = written;
      const hash = createHash('sha256'); let bytes = 0;
      await new Promise<void>((resolve) => { child.stdout.on('data', (c: Buffer) => { hash.update(c); bytes += c.length; }); child.stdout.on('end', () => resolve()); });
      return { stalled, bytes, digest: hash.digest('hex') };
    };
    const expected = createHash('sha256').update(Buffer.alloc(32 * 1048576, 120)).digest('hex');
    const direct = await run(spawn(process.execPath, [FLOOD], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }));
    const started = await run(start(FLOOD));
    expect(direct.stalled).toBeLessThan(4 * 1048576);
    expect(started.stalled).toBeLessThan(4 * 1048576);
    expect(started).toMatchObject({ bytes: 32 * 1048576, digest: expected });
    expect(direct).toMatchObject({ bytes: 32 * 1048576, digest: expected });
  }, 60_000);

  it('in its job before its first instruction: a child it starts at once is a member, and a forced end ends both', async () => {
    const key = randomUUID(), child = start(EAGER, [], undefined, key), out = collect(child.stdout);
    child.stderr.resume();
    const owned = ownedProcess(child as never, 6000, undefined, { jobs, key, executable: node });
    await owned.own();
    expect(owned.tree()?.job).toBe('attached');
    expect(await wait(() => out().includes('\n'))).toBe(true);
    const grandchild = Number(out().trim());
    const members = (await jobs.members(key)).members;
    expect(members.find((m) => m.pid === child.pid)).toMatchObject({ role: 'runtime' });
    const member = members.find((m) => m.pid === grandchild);
    expect(member).toMatchObject({ role: 'other', state: 'running' });
    leftovers.push({ pid: grandchild, createdAt: member!.createdAt, executable: node });
    // nothing was adopted: it was born in the job
    expect(await owned.adopt()).toEqual({ adopted: 0, missed: 0 });
    let recorded: unknown; await owned.identify((identity) => { recorded = identity; });
    expect(recorded).toEqual(child.identity);
    await owned.end();
    expect(owned.isClosed()).toBe(true);
    expect(owned.cleanupCause()).toBe('forced');
    expect(await gone({ pid: grandchild, createdAt: member!.createdAt, executable: node })).toBe(true);
    expect(await gone(child.identity!)).toBe(true);
  }, 30_000);

  it('a start ended before the runtime ran never runs it (before and while the broker creates it); a started one ends through its own handle', async () => {
    const marker = path.join(dir, `never-${randomUUID()}.txt`);
    const early = start(MARK, [marker]);
    early.stdout.resume(); early.stderr.resume();
    expect(early.kill()).toBe(true);
    expect(await closed(early)).toEqual([null, 'SIGTERM']);
    expect(await early.started).toBe(false);
    // ended while the broker is creating it: either it never ran (cancelled before it was resumed) or, if the end came
    // after that, it is ended through its handle; either way nothing is left
    const during = path.join(dir, `during-${randomUUID()}.txt`);
    const mid = start(MARK, [during]);
    mid.stdout.resume(); mid.stderr.resume();
    await new Promise((r) => setTimeout(r, 30));
    expect(mid.kill()).toBe(true);
    expect((await closed(mid))[1]).toBe('SIGTERM');
    if (!(await mid.started)) { await new Promise((r) => setTimeout(r, 500)); expect(fs.existsSync(during)).toBe(false); }
    else expect(await gone(mid.identity!)).toBe(true);
    await new Promise((r) => setTimeout(r, 500));
    expect(fs.existsSync(marker)).toBe(false);
    const late = start(HOLD), out = collect(late.stdout);
    late.stderr.resume();
    expect(await wait(() => out().includes('up'))).toBe(true);
    const identity = late.identity!;
    expect(late.kill('SIGKILL')).toBe(true);
    expect(await closed(late)).toEqual([null, 'SIGKILL']);
    expect(await gone(identity)).toBe(true);
    expect(late.kill()).toBe(false);
  }, 30_000);

  it('no start hands its pipes to another process: two runtimes and a spawned child at once, each stream ends with its own process', async () => {
    const a = start(HOLD), b = start(HOLD);
    const spawned = spawn(process.execPath, [HOLD], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const all = Promise.all([closed(a), closed(b), closed(spawned)]);
    const outA = collect(a.stdout), outB = collect(b.stdout), outS = collect(spawned.stdout);
    for (const c of [a, b, spawned]) c.stderr.resume();
    expect(await wait(() => outA().includes('up') && outB().includes('up') && outS().includes('up'))).toBe(true);
    const ended = (s: NodeJS.ReadableStream) => new Promise<number>((resolve) => { const at = performance.now(); const t = setTimeout(() => resolve(Infinity), 8000); s.once('end', () => { clearTimeout(t); resolve(performance.now() - at); }); });
    // a's stdin ends: it exits; its stdout must end at once although b and the spawned child (alive) were started beside it
    const aEnd = ended(a.stdout); a.stdin.end();
    expect(await aEnd).toBeLessThan(2000);
    const sEnd = ended(spawned.stdout); spawned.stdin.end();
    expect(await sEnd).toBeLessThan(2000);
    const bEnd = ended(b.stdout); b.stdin.end();
    expect(await bEnd).toBeLessThan(2000);
    await all;
  }, 30_000);

  // docs/DECISIONS.md, "Runtime jobs deliberately have none" (the review of 2026-11-13 restored it for started runtimes):
  // a broker that goes while the service lives costs a running turn nothing
  it('a broker that goes while the service lives ends nothing: the runtime and the child it started run on, the next broker takes the runtime back, and its job, its Stop and its exit work as before', async () => {
    const lost = new RuntimeJobs();
    try {
      const key = randomUUID(), child = new StartedChild(node, [EAGER], { cwd: dir }, { key, executable: node }, lost), out = collect(child.stdout);
      child.stderr.resume();
      const told: string[] = [];
      expect(await wait(() => out().includes('\n'))).toBe(true);
      startedVia(child).onStarter!((what) => told.push(what));
      const grandchild = Number(out().trim()), runtime = child.identity!;
      const member = (await lost.members(key)).members.find((m) => m.pid === grandchild)!;
      const grand = { pid: grandchild, createdAt: member.createdAt, executable: node };
      leftovers.push(grand, runtime);
      const broker = (lost as unknown as { broker?: { pid?: number } }).broker!.pid!;
      process.kill(broker); // the broker this test started, by its pid
      // a new broker takes it back by itself: the turn is told, and neither process ended
      expect(await wait(() => told.length > 0, 20_000)).toBe(true);
      expect(told).toEqual(['back']);
      const now = (lost as unknown as { broker?: { pid?: number } }).broker?.pid;
      expect(now).toBeGreaterThan(0);
      expect(now).not.toBe(broker);
      expect((await inspectWindowsProcess(runtime.pid, runtime)).state).toBe('same');
      expect((await inspectWindowsProcess(grandchild, grand)).state).toBe('same');
      expect(child.exitCode).toBeNull();
      // its job is the new broker's to read and to end (Stop): the child is still its member, and both end with it
      expect((await lost.members(key)).members.find((m) => m.pid === grandchild)).toMatchObject({ state: 'running' });
      const done = closed(child);
      expect(await lost.endJob(key)).toMatchObject({ result: 'ended' });
      // its exit, with the code its job's end gave it, told through the new broker
      expect(await done).toEqual([1, null]);
      expect(await gone(runtime)).toBe(true);
      expect(await gone(grand)).toBe(true);
      lost.detach(key);
    } finally { lost.stop(); }
  }, 60_000);

  it('a service that dies ends its broker, and with it the runtime and what the runtime started', async () => {
    const tsx = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
    const harness = path.join(dir, 'service.mts');
    const at = (p: string) => pathToFileURL(path.resolve(p)).href;
    fs.writeFileSync(harness, [
      `import { RuntimeJobs } from '${at('server/agents/managed/runtime-job.ts')}';`,
      `import { StartedChild } from '${at('server/agents/managed/runtime-starter.ts')}';`,
      'const jobs = new RuntimeJobs();',
      `const child = new StartedChild(process.execPath, [${JSON.stringify(EAGER)}], {}, { key: 'service-crash', executable: ${JSON.stringify(node)} }, jobs);`,
      "let out = ''; child.stderr.resume();",
      "child.stdout.on('data', (d) => { out += d; if (out.includes('\\n')) process.stdout.write(JSON.stringify({ runtime: child.identity, grandchild: Number(out.trim()), broker: jobs.broker.pid }) + '\\n'); });",
      'setTimeout(() => process.exit(9), 60000);',
    ].join('\n'));
    const service = spawn(process.execPath, ['--import', tsx, harness], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], cwd: process.cwd() });
    const out = collect(service.stdout); service.stderr.resume();
    expect(await wait(() => out().includes('\n'), 40_000)).toBe(true);
    const seen = JSON.parse(out().trim()) as { runtime: { pid: number; createdAt: string; executable: string }; grandchild: number; broker: number };
    const grandchild = (await inspectWindowsProcess(seen.grandchild)).identity!;
    leftovers.push(seen.runtime, grandchild);
    service.kill(); // the service this test started
    await closed(service);
    expect(await wait(() => { try { process.kill(seen.broker, 0); return false; } catch { return true; } }, 10_000)).toBe(true);
    expect(await gone(seen.runtime)).toBe(true);
    expect(await gone(grandchild)).toBe(true);
  }, 90_000);

  it('the service\'s thread is held for a moment, not for the creation of the process', async () => {
    // a direct spawn holds this thread for the whole CreateProcess of node.exe; the starter only for building its request
    const t0 = performance.now(); const direct = spawn(process.execPath, [HOLD], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }); const directMs = performance.now() - t0;
    const t1 = performance.now(); const started = start(HOLD); const startedMs = performance.now() - t1;
    // and while the broker creates it, this thread keeps turning: the longest gap between turns of its loop
    let last = performance.now(), gap = 0, spinning = true;
    const spin = () => { const now = performance.now(); gap = Math.max(gap, now - last); last = now; if (spinning) setImmediate(spin); };
    setImmediate(spin);
    const out = collect(started.stdout); started.stderr.resume(); direct.stdout.resume(); direct.stderr.resume();
    expect(await wait(() => out().includes('up'))).toBe(true);
    spinning = false;
    direct.stdin.end(); started.stdin.end();
    await Promise.all([closed(direct), closed(started)]);
    console.log(`[runtime-starter] node.exe: spawn() held the thread ${directMs.toFixed(1)} ms; the starter ${startedMs.toFixed(1)} ms; longest loop gap during the start ${gap.toFixed(1)} ms`);
    expect(startedMs).toBeLessThan(50);
    expect(gap).toBeLessThan(50);
  }, 30_000);

  it('an exit the broker never told: once both pipes have ended, the handle it holds gives the exit and its code', async () => {
    const child = start(ECHO), out = collect(child.stdout);
    child.stderr.resume();
    const done = closed(child);
    expect(await child.started).toBe(true);
    // the exit event is lost (as a finalized wait would lose it): this start's listener is taken away
    const runs = (jobs as unknown as { runs: Map<string, { onExit: (code: number) => void }> }).runs;
    expect(runs.has(child.key)).toBe(true);
    runs.get(child.key)!.onExit = () => undefined;
    const at = performance.now();
    child.stdin.write('last\n'); child.stdin.end();
    expect(await done).toEqual([3, null]);
    expect(out()).toBe('last\n');
    expect(performance.now() - at).toBeLessThan(10_000);
  }, 30_000);

  it('a broker that cannot be started at all: Node\'s spawn starts the runtime instead, and the turn goes on as before', async () => {
    const none = new RuntimeJobs('linux'); // a broker that refuses to start, as one PowerShell cannot run would
    const fallback = new StartedChild(node, [ECHO], { cwd: dir }, { executable: node }, none), out = collect(fallback.stdout), err = collect(fallback.stderr);
    const done = closed(fallback);
    fallback.stdin.write('before\n'); // written before anything started: kept, then first
    expect(await fallback.started).toBe(true);
    expect(fallback.pid).toBeGreaterThan(0);
    expect(fallback.identity).toBeUndefined(); // no broker identity: its owner attaches its job after the start, as before
    fallback.stdin.write('after\n'); fallback.stdin.end();
    expect(await done).toEqual([3, null]);
    expect(out()).toBe('before\nafter\n'); expect(err()).toBe('bye\n');
    expect(none.unavailable).toMatch(/Windows mechanism/);
  }, 30_000);

  it('spawnRuntime: the starter for a runtime it serves, Node\'s spawn otherwise', async () => {
    // with the owner's setting on, whatever the default for a first install is (SPAWN_STARTER_DEFAULT)
    setStarterPreference(() => true);
    try {
      const viaStarter = spawnRuntime('codex', { file: node, argv: [HOLD], shell: false }, { cwd: dir }, { key: randomUUID(), executable: node }, jobs);
      const viaSpawn = spawnRuntime('hermes', { file: node, argv: [HOLD], shell: false }, { cwd: dir }, { key: randomUUID(), executable: node }, jobs);
      expect(viaStarter instanceof StartedChild).toBe(starterOn());
      expect(viaSpawn instanceof StartedChild).toBe(false);
      for (const c of [viaStarter, viaSpawn]) { c.stdout.resume(); c.stderr.resume(); }
      await new Promise((r) => setTimeout(r, 300));
      for (const c of [viaStarter, viaSpawn]) c.stdin.end();
      await Promise.all([closed(viaStarter), closed(viaSpawn)]);
    } finally { setStarterPreference(() => SPAWN_STARTER_DEFAULT); }
  }, 30_000);
});

/**
 * The follow-up of 2026-11-13: the owner turns the starter off from Settings (read at every start, no restart), a turn's
 * record says in one word which way its runtime started and its activity says once when the starter could not be started,
 * and the starter's end is told to the turn it ends before that turn's end, with the next start bringing a new one up.
 */
describe('the owner\'s setting and the turn\'s record (follow-up of 2026-11-13)', () => {
  it('off: no runtime goes through the starter; on again: the next start does; the environment value off wins; a setting that cannot be read is the default', () => {
    const exe = { file: 'C:\\x\\runtime.exe', shell: false };
    const was = process.env[STARTER_SWITCH];
    try {
      delete process.env[STARTER_SWITCH];
      setStarterPreference(() => false);
      expect(starterPreferred()).toBe(false);
      for (const r of STARTER) expect(usesStarter(r, exe), r).toBe(false);
      setStarterPreference(() => true);
      expect(starterPreferred()).toBe(true);
      for (const r of STARTER) expect(usesStarter(r, exe), r).toBe(process.platform === 'win32');
      // the environment value off still wins over the setting on
      process.env[STARTER_SWITCH] = 'off';
      for (const r of STARTER) expect(usesStarter(r, exe), r).toBe(false);
      delete process.env[STARTER_SWITCH];
      // a setting that cannot be read (its store not open yet) is the default for an owner who has not chosen
      setStarterPreference(() => { throw new Error('not open'); });
      expect(starterPreferred()).toBe(SPAWN_STARTER_DEFAULT);
    } finally {
      setStarterPreference(() => SPAWN_STARTER_DEFAULT);
      if (was === undefined) delete process.env[STARTER_SWITCH]; else process.env[STARTER_SWITCH] = was;
    }
  });

  it('the turn\'s Start timing line says in one word which way its runtime\'s process started', () => {
    expect(startedVia({})).toEqual({ via: 'spawn' });
    expect(timingLine({ submitted: 900, starter: 40, spawned: 50 })).toBe('Start timing: submitted 0.90 s after it was recorded; runtime process: starter; runtime spawned 0.05 s.');
    expect(timingLine({ submitted: 900, spawn: 40 })).toBe('Start timing: submitted 0.90 s after it was recorded; runtime process: spawn.');
    // a turn that started two processes says how its first one started
    expect(timingLine({ submitted: 900, spawn: 60, starter: 40 })).toContain('; runtime process: starter.');
    expect(timingLine({ submitted: 900, starter: 60, spawn: 40 })).toContain('; runtime process: spawn.');
    expect(timingLine({ submitted: 900 })).not.toContain('runtime process');
  });
});

/**
 * The review of 2026-11-13 (its items by number): a kill while a start waits for its broker (1); an output a reader paused
 * and let go of before the exit (2); a broker that goes while the service lives ends nothing, and the next takes its
 * runtimes back (3, above and here); a start decided against before its runtime ran goes to Node's spawn, never beside a
 * process of it (4); an exit is its own start's (5); a start is heard through every broker that holds it (6); a process made
 * and not resumed is ended on every way out (7); kill(0) asks only (10). Stand-ins only, a fresh broker per test (some with
 * a fault at one stage of every start, AOS_JOB_FAULT); each stand-in ends itself within 60 s.
 */
describe.runIf(windows)('stops, ends, fallbacks and a broker that goes (the review of 2026-11-13; stand-ins)', () => {
  const node = fs.realpathSync.native(process.execPath);
  const dir = tmpDir('runtime-starter-review-');
  const made: RuntimeJobs[] = [];
  const brokers = (fault?: string) => { const j = new RuntimeJobs(process.platform, 15_000, fault ? { fault } : {}); made.push(j); return j; };
  afterAll(() => { for (const j of made) j.stop(); }, 30_000);
  const script = (name: string, source: string) => { const file = path.join(dir, `${name}.cjs`); fs.writeFileSync(file, source); return file; };
  const HOLD = script('hold', "process.stdout.write('up\\n');process.stdin.resume();process.stdin.on('end',()=>process.exit(0));setTimeout(()=>process.exit(9),60000).unref();");
  // writes its pid to the file it is given, then waits: whether it ever ran
  const MARK = script('mark', "require('fs').writeFileSync(process.argv[2],String(process.pid));process.stdin.resume();setTimeout(()=>process.exit(9),60000).unref();");
  // writes a thousand lines at once, then waits for the end of its input
  const LINES = script('lines', "for(let i=0;i<1000;i++)process.stdout.write('line '+i+'\\n');process.stdin.resume();process.stdin.on('end',()=>process.exit(0));setTimeout(()=>process.exit(9),60000).unref();");
  const brokerOf = (j: RuntimeJobs) => (j as unknown as { broker?: any }).broker;
  const until = async (check: () => boolean, ms = 15_000) => { for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 25))) if (check()) return true; return check(); };
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const up = (c: StartedChild) => { let out = ''; c.stdout.on('data', (d: Buffer) => { out += String(d); }); c.stderr.resume(); return () => out.includes('up'); };
  const closed = (c: { once(event: 'close', fn: (code: number | null, signal: NodeJS.Signals | null) => void): unknown }) => new Promise<[number | null, NodeJS.Signals | null]>((resolve) => c.once('close', (code, signal) => resolve([code, signal])));
  const running = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  /** What startRuntime answered each start of this broker. */
  const answers = (jobs: RuntimeJobs) => { const seen: StartReply[] = [], real = jobs.startRuntime.bind(jobs); vi.spyOn(jobs, 'startRuntime').mockImplementation(async (...a: Parameters<RuntimeJobs['startRuntime']>) => { const r = await real(...a); seen.push(r); return r; }); return seen; };

  it('the identity is recorded with how its process started: the starter (and who is told when its broker goes), Node\'s spawn, or spawn because the starter could not make it (one plain line)', async () => {
    const jobs = brokers();
    const child = new StartedChild(node, [HOLD], { cwd: dir }, { executable: node }, jobs), ok = up(child);
    let told: { identity?: OwnedProcessIdentity; start?: RuntimeStart } = {};
    await ownedProcess(child as never, 6000).identify((identity, start) => { told = { identity, start }; });
    expect(told.identity).toEqual(child.identity);
    expect(told.start).toEqual({ via: 'starter', onStarter: expect.any(Function) });
    expect(await until(ok)).toBe(true);
    child.stdin.end();
    expect(await closed(child)).toEqual([0, null]);
    const spawned = spawn(process.execPath, [HOLD], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let viaSpawn: RuntimeStart | undefined;
    await ownedProcess(spawned, 6000).identify((_identity, start) => { viaSpawn = start; });
    expect(viaSpawn).toEqual({ via: 'spawn' });
    spawned.stdout.resume(); spawned.stderr.resume(); spawned.stdin.end();
    await new Promise((r) => spawned.once('close', r));
    const fallback = new StartedChild(node, [HOLD], { cwd: dir }, { executable: node }, new RuntimeJobs('linux'));
    fallback.stdout.resume(); fallback.stderr.resume();
    expect(await fallback.started).toBe(true);
    expect(startedVia(fallback)).toEqual({ via: 'spawn', note: SPAWN_FALLBACK_LINE });
    expect(SPAWN_FALLBACK_LINE).not.toMatch(/[\\/]|[A-Za-z]:|\n/);
    fallback.stdin.end();
    await closed(fallback);
  }, 30_000);

  it('1: a kill while the start waits for a broker still starting: the broker is never asked, and nothing of it ever runs', async () => {
    const jobs = brokers(); // cold: no broker yet
    const marker = path.join(dir, `cold-${randomUUID()}.txt`);
    const child = new StartedChild(node, [MARK, marker], { cwd: dir }, { executable: node }, jobs);
    child.stdout.resume(); child.stderr.resume();
    const done = closed(child);
    // PowerShell takes some hundreds of milliseconds to be ready: the kill comes while the start waits for it
    expect(await until(() => !!(jobs as unknown as { launching?: unknown }).launching, 5_000)).toBe(true);
    expect(brokerOf(jobs)).toBeUndefined();
    expect(child.kill()).toBe(true);
    expect(await done).toEqual([null, 'SIGTERM']);
    expect(await child.started).toBe(false);
    expect(await until(() => !!brokerOf(jobs), 30_000)).toBe(true);
    await sleep(1500);
    expect(fs.existsSync(marker)).toBe(false);
  }, 60_000);

  it('1: a kill while the start waits for its key: nothing of it runs, and the earlier runtime under that key is left alone', async () => {
    const jobs = brokers(), key = randomUUID();
    const first = new StartedChild(node, [HOLD], { cwd: dir }, { key, executable: node }, jobs), firstUp = up(first);
    expect(await first.started).toBe(true);
    expect(await until(firstUp)).toBe(true);
    const marker = path.join(dir, `key-${randomUUID()}.txt`);
    const second = new StartedChild(node, [MARK, marker], { cwd: dir }, { key, executable: node }, jobs);
    second.stdout.resume(); second.stderr.resume();
    const done = closed(second);
    await sleep(500); // it waits for the first to be let go
    expect(second.kill()).toBe(true);
    expect(await done).toEqual([null, 'SIGTERM']);
    expect(await second.started).toBe(false);
    await sleep(1000);
    expect(fs.existsSync(marker)).toBe(false);
    expect(first.exitCode).toBeNull();
    expect(running(first.pid!)).toBe(true);
    first.stdin.end();
    expect(await closed(first)).toEqual([0, null]);
    jobs.detach(key);
  }, 30_000);

  it('2: an output a reader paused and let go of before the exit (as readline\'s close does) still ends, and close comes, as with a spawned child', async () => {
    const run = async (child: { stdout: NodeJS.ReadableStream; stderr: NodeJS.ReadableStream; stdin: NodeJS.WritableStream; once(event: 'close', fn: (code: number | null, signal: NodeJS.Signals | null) => void): unknown }) => {
      const onData = () => undefined;
      child.stdout.on('data', onData); child.stdout.pause(); child.stdout.removeListener('data', onData);
      child.stderr.resume();
      await sleep(500); // its lines are written meanwhile, and wait there unread
      const done = closed(child); child.stdin.end();
      return Promise.race([done, sleep(8_000).then(() => 'no close')]);
    };
    expect(await run(spawn(process.execPath, [LINES], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }))).toEqual([0, null]);
    expect(await run(new StartedChild(node, [LINES], { cwd: dir }, { executable: node }, brokers()))).toEqual([0, null]);
  }, 30_000);

  it('3 and 6: a start that waited across a broker\'s going is started by the next one and heard through it: taken back when that one goes too, its exit (code 0) told through the third', async () => {
    const jobs = brokers(), key = randomUUID();
    jobs.keyWaitMs = 30_000;
    const first = new StartedChild(node, [HOLD], { cwd: dir }, { key, executable: node }, jobs), firstUp = up(first);
    expect(await first.started).toBe(true);
    expect(await until(firstUp)).toBe(true);
    const firstTold: string[] = []; startedVia(first).onStarter!((what) => firstTold.push(what));
    // the second waits for the first's key; meanwhile the broker goes, and the next takes the first back
    const second = new StartedChild(node, [HOLD], { cwd: dir }, { key, executable: node }, jobs), secondUp = up(second);
    const b1 = brokerOf(jobs).pid as number;
    process.kill(b1); // the broker this test started, by its pid
    expect(await until(() => firstTold.length > 0, 20_000)).toBe(true);
    expect(firstTold).toEqual(['back']);
    // the first ends (its exit told through the second broker) and is let go: the second's start goes on, there
    first.stdin.end();
    expect(await closed(first)).toEqual([0, null]);
    jobs.detach(key);
    expect(await second.started).toBe(true);
    expect(second.fellBack).toBe(false);
    expect(await until(secondUp)).toBe(true);
    const told: string[] = []; startedVia(second).onStarter!((what) => told.push(what));
    const b2 = brokerOf(jobs).pid as number;
    expect(b2).not.toBe(b1);
    process.kill(b2);
    expect(await until(() => told.length > 0, 20_000)).toBe(true);
    expect(told).toEqual(['back']);
    expect(brokerOf(jobs)?.pid).not.toBe(b2);
    second.stdin.end();
    expect(await closed(second)).toEqual([0, null]);
    jobs.detach(key);
  }, 90_000);

  it('4: the image is checked by its file\'s identity: asked for another name of the same file (a hard link), the start runs through the starter', async () => {
    // a private copy of a small program, never node.exe itself: a link to it would change its change time, which the turns of
    // other test files running beside this one pin (binary-identity.ts)
    const program = path.join(dir, `hostname-${randomUUID().slice(0, 8)}.exe`), link = `${program.slice(0, -4)}-link.exe`;
    fs.copyFileSync(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'hostname.exe'), program);
    try { fs.linkSync(program, link); } catch { return; } // a volume without hard links has nothing to check here
    // the image Windows reports is the file's own path; the file asked for is named by the link: two names, one file
    const child = new StartedChild(program, [], { cwd: dir }, { executable: link }, brokers());
    let out = ''; child.stdout.on('data', (d: Buffer) => { out += String(d); }); child.stderr.resume();
    const done = closed(child);
    expect(await child.started).toBe(true);
    expect(child.fellBack).toBe(false);
    expect(await done).toEqual([0, null]);
    expect(out.trim().length).toBeGreaterThan(0);
  }, 30_000);

  it('4 and 7: a start decided against after its process was made, never resumed (an image that is not the one asked for, an exception), goes to Node\'s spawn and says so; that process was ended first, confirmed', async () => {
    for (const fault of ['mismatch', 'throw-after-create']) {
      const jobs = brokers(fault), seen = answers(jobs);
      const child = new StartedChild(node, [HOLD], { cwd: dir }, { executable: node }, jobs), ok = up(child);
      expect(await child.started, fault).toBe(true);
      expect(startedVia(child), fault).toEqual({ via: 'spawn', note: SPAWN_FALLBACK_LINE });
      expect(seen[0], fault).toMatchObject({ result: 'failed', retry: true, made: expect.any(Number) });
      expect(running((seen[0] as { made: number }).made), fault).toBe(false);
      expect(await until(ok)).toBe(true);
      child.stdin.end();
      expect(await closed(child)).toEqual([0, null]);
    }
  }, 60_000);

  it('4: a key still held after its wait: Node\'s spawn starts it and says so, and the earlier runtime under that key is left as it is', async () => {
    const jobs = brokers(), key = randomUUID();
    jobs.keyWaitMs = 300;
    const first = new StartedChild(node, [HOLD], { cwd: dir }, { key, executable: node }, jobs), firstUp = up(first);
    expect(await first.started).toBe(true);
    const second = new StartedChild(node, [HOLD], { cwd: dir }, { key, executable: node }, jobs), secondUp = up(second);
    expect(await second.started).toBe(true);
    expect(startedVia(second)).toEqual({ via: 'spawn', note: SPAWN_FALLBACK_LINE });
    expect(await until(firstUp)).toBe(true);
    expect(await until(secondUp)).toBe(true);
    expect(second.pid).not.toBe(first.pid);
    const both = Promise.all([closed(first), closed(second)]);
    for (const c of [first, second]) c.stdin.end();
    expect(await both).toEqual([[0, null], [0, null]]);
    jobs.detach(key);
  }, 30_000);

  it('4: a broker that goes or is ended as stuck before it opened the start\'s pipe: Node\'s spawn starts it and says so (that broker never made a process for it, and gone, never will)', async () => {
    // ended by the test while it hangs before the pipes
    const killed = brokers('hang-before-pipes');
    const a = new StartedChild(node, [HOLD], { cwd: dir }, { executable: node }, killed), aUp = up(a);
    expect(await until(() => !!brokerOf(killed), 30_000)).toBe(true);
    await sleep(300);
    process.kill(brokerOf(killed).pid); // the broker this test started, by its pid
    expect(await a.started).toBe(true);
    expect(startedVia(a)).toEqual({ via: 'spawn', note: SPAWN_FALLBACK_LINE });
    expect(await until(aUp)).toBe(true);
    a.stdin.end();
    expect(await closed(a)).toEqual([0, null]);
    // unanswered within the start's wait: taken for stuck and ended by the service
    const stuck = brokers('hang-before-pipes');
    stuck.startTimeoutMs = 2_000;
    const b = new StartedChild(node, [HOLD], { cwd: dir }, { executable: node }, stuck), bUp = up(b);
    expect(await until(() => !!brokerOf(stuck), 30_000)).toBe(true);
    const was = brokerOf(stuck).pid as number;
    expect(await b.started).toBe(true);
    expect(startedVia(b)).toEqual({ via: 'spawn', note: SPAWN_FALLBACK_LINE });
    expect(running(was)).toBe(false);
    expect(await until(bUp)).toBe(true);
    b.stdin.end();
    expect(await closed(b)).toEqual([0, null]);
  }, 90_000);

  it('4: a broker that goes or is ended as stuck after it opened the start\'s pipe: the start fails with the starter\'s reason, is never started another way, and nothing of it is left', async () => {
    const cases: Array<[string, (jobs: RuntimeJobs, child: StartedChild) => Promise<void>, string]> = [
      ['broker-lost', async (jobs, child) => { expect(await until(() => (child as unknown as { connections: number }).connections === 3, 30_000)).toBe(true); process.kill(brokerOf(jobs).pid); }, 'The starter stopped while it was starting this agent, and what it had begun to start ended with it. Nothing was sent to the agent.'],
      ['timeout', async (jobs) => { jobs.startTimeoutMs = 3_000; }, 'The starter did not answer, so Lattice Aspect ended it, and what it had begun to start with it. Nothing was sent to the agent.'],
    ];
    for (const [stage, act, words] of cases) {
      const jobs = brokers('hang-after-pipes');
      if (stage === 'timeout') await act(jobs, undefined as never);
      const marker = path.join(dir, `late-${randomUUID()}.txt`);
      const child = new StartedChild(node, [MARK, marker], { cwd: dir }, { executable: node }, jobs);
      child.stdout.resume(); child.stderr.resume();
      const failed = new Promise<Error>((resolve) => child.once('error', resolve)), done = closed(child);
      if (stage !== 'timeout') await act(jobs, child);
      expect(await child.started, stage).toBe(false);
      expect((await failed).message, stage).toBe(`Lattice Aspect could not start node.exe through its runtime starter (${stage}, -1). ${words}`);
      await done;
      expect(child.fellBack, stage).toBe(false);
      await sleep(1000);
      expect(fs.existsSync(marker), stage).toBe(false);
    }
  }, 120_000);

  it('5: an exit told under its key with another start\'s nonce (an earlier runtime\'s, late) is never taken for this start\'s', async () => {
    const jobs = brokers(), key = randomUUID();
    const child = new StartedChild(node, [HOLD], { cwd: dir }, { key, executable: node }, jobs), ok = up(child);
    expect(await child.started).toBe(true);
    let exited = false; child.once('exit', () => { exited = true; });
    // as the broker writes an exit event, under the same key, with an earlier start's nonce
    brokerOf(jobs).stdout.emit('data', JSON.stringify({ event: 'exit', key, nonce: 'f'.repeat(32), code: 0 }) + '\n');
    await sleep(300);
    expect(exited).toBe(false);
    expect(await until(ok)).toBe(true);
    child.stdin.end();
    expect(await closed(child)).toEqual([0, null]);
    jobs.detach(key);
  }, 30_000);

  it('a start written to a broker that had gone (not yet seen) is asked of a new one, once, and runs', async () => {
    const jobs = brokers();
    expect(await jobs.warm()).toBe(true);
    const broker = brokerOf(jobs), was = broker.pid as number;
    // its input reads as closed, as a broker's that has just gone: the request's write fails
    broker.stdin.write = (_chunk: unknown, cb?: (error?: Error | null) => void) => { process.nextTick(() => cb?.(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))); return false; };
    const asked = vi.spyOn(jobs as any, 'ask');
    try {
      const child = new StartedChild(node, [HOLD], { cwd: dir }, { executable: node }, jobs), ok = up(child);
      expect(await child.started).toBe(true);
      expect(child.fellBack).toBe(false);
      expect(asked.mock.calls.filter(([, op]) => op === 'spawn')).toHaveLength(2);
      expect(brokerOf(jobs)?.pid).not.toBe(was);
      expect(await until(ok)).toBe(true);
      child.stdin.end();
      expect(await closed(child)).toEqual([0, null]);
      // the first broker, let go, ended by itself once its input was closed
      expect(await until(() => !running(was), 15_000)).toBe(true);
    } finally { asked.mockRestore(); }
  }, 60_000);

  it('a broker that failed to start is not waited on again for a minute: those starts go to Node\'s spawn at once, and say so; after it, one asks again', async () => {
    const jobs = brokers();
    // as a broker that could not be started a moment ago leaves it (PowerShell refused, or never became ready)
    (jobs as any).startFailedAt = Date.now();
    const at = performance.now();
    expect(await jobs.startRuntime(randomUUID(), {} as never, () => undefined)).toEqual({ result: 'failed', stage: 'unavailable', code: -1, retry: true });
    expect(performance.now() - at).toBeLessThan(50);
    const child = new StartedChild(node, [HOLD], { cwd: dir }, { executable: node }, jobs), ok = up(child);
    expect(await child.started).toBe(true);
    expect(startedVia(child)).toEqual({ via: 'spawn', note: SPAWN_FALLBACK_LINE });
    expect(brokerOf(jobs)).toBeUndefined();
    expect(await until(ok)).toBe(true);
    child.stdin.end();
    expect(await closed(child)).toEqual([0, null]);
    (jobs as any).startFailedAt = Date.now() - 61_000;
    const later = new StartedChild(node, [HOLD], { cwd: dir }, { executable: node }, jobs), ok2 = up(later);
    expect(await later.started).toBe(true);
    expect(startedVia(later).via).toBe('starter');
    expect(await until(ok2)).toBe(true);
    later.stdin.end();
    expect(await closed(later)).toEqual([0, null]);
  }, 60_000);

  // the second review's B3: a runtime no broker could take back stays for any later broker to take back, and until then an
  // end whose code cannot be read is reported with no code (null), never as 1 (the Agent SDK reads 1 as a failure)
  it('3: a broker no new one can replace yet: its runtimes run on and each turn is told; an end whose code cannot be read is reported with no code; Stop ends one by its exact identity; a later broker takes the rest back, real exit code and all', async () => {
    const jobs = brokers();
    const stopped = new StartedChild(node, [HOLD], { cwd: dir }, { executable: node }, jobs), stoppedUp = up(stopped);
    const ending = new StartedChild(node, [HOLD], { cwd: dir }, { executable: node }, jobs), endingUp = up(ending);
    const later = new StartedChild(node, [HOLD], { cwd: dir }, { executable: node }, jobs), laterUp = up(later);
    for (const c of [stopped, ending, later]) expect(await c.started).toBe(true);
    for (const ok of [stoppedUp, endingUp, laterUp]) expect(await until(ok)).toBe(true);
    const told = new Map<StartedChild, string[]>();
    for (const c of [stopped, ending, later]) { const list: string[] = []; told.set(c, list); startedVia(c).onStarter!((what) => list.push(what)); }
    // as when PowerShell cannot be started for a while: no new broker comes up
    (jobs as unknown as { start: () => Promise<boolean> }).start = () => Promise.resolve(false);
    process.kill(brokerOf(jobs).pid); // the broker this test started, by its pid
    expect(await until(() => [...told.values()].every((l) => l.length === 1), 20_000)).toBe(true);
    for (const list of told.values()) expect(list).toEqual(['lost']);
    for (const c of [stopped, ending, later]) expect(running(c.pid!)).toBe(true);
    // its end seen from its identity, its code unreadable: no code, and no signal
    const end = closed(ending);
    ending.stdin.end();
    expect(await end).toEqual([null, null]);
    expect(running(ending.pid!)).toBe(false);
    // Stop: by its exact identity
    const stop = closed(stopped);
    expect(stopped.kill()).toBe(true);
    expect(await stop).toEqual([null, 'SIGTERM']);
    expect(running(stopped.pid!)).toBe(false);
    // a broker can be started again: the next one takes the last back, which restores what it is told and its real exit code
    delete (jobs as unknown as { start?: unknown }).start;
    expect(await jobs.warm()).toBe(true);
    expect(await until(() => told.get(later)!.length === 2, 20_000)).toBe(true);
    expect(told.get(later)).toEqual(['lost', 'back']);
    const last = closed(later);
    later.stdin.end();
    expect(await last).toEqual([0, null]);
  }, 90_000);

  it('second review, B1: a request the broker does not answer in time fails by itself; a start it does not answer while it holds a terminal\'s job, or the job of a runtime Node\'s spawn started, is cancelled, never by ending the broker; the terminal lives on', async () => {
    const term = spawn(process.execPath, ['-e', 'setTimeout(()=>{},60000)'], { stdio: 'ignore', windowsHide: true });
    try {
      // a slow request (an inspect that takes 30 s, here answered within 2 s or not at all), with the starter off as on
      const slow = new RuntimeJobs(process.platform, 2_000, { fault: 'slow-inspect' }); made.push(slow);
      expect(await slow.ownTerminal(`terminal:${randomUUID()}`, term.pid!, node)).toBeDefined();
      const was = brokerOf(slow).pid as number;
      expect(await slow.inspect(term.pid!)).toBeUndefined();
      expect(brokerOf(slow)?.pid).toBe(was);
      expect(running(was)).toBe(true);
      expect(running(term.pid!)).toBe(true);
      // a start that hangs in a broker holding a terminal's job: cancelled after its wait, never ended with the broker; it had
      // not opened its pipe, so Node's spawn starts it, and says so
      const held = brokers('hang-before-pipes');
      held.startTimeoutMs = 2_000;
      const shell = spawn(process.execPath, ['-e', 'setTimeout(()=>{},60000)'], { stdio: 'ignore', windowsHide: true });
      try {
        expect(await held.ownTerminal(`terminal:${randomUUID()}`, shell.pid!, node)).toBeDefined();
        const heldBroker = brokerOf(held).pid as number;
        const child = new StartedChild(node, [HOLD], { cwd: dir }, { executable: node }, held), ok = up(child);
        expect(await child.started).toBe(true);
        expect(startedVia(child)).toEqual({ via: 'spawn', note: SPAWN_FALLBACK_LINE });
        expect(brokerOf(held)?.pid).toBe(heldBroker);
        expect(running(heldBroker)).toBe(true);
        expect(running(shell.pid!)).toBe(true);
        expect(await until(ok)).toBe(true);
        child.stdin.end();
        expect(await closed(child)).toEqual([0, null]);
      } finally { if (shell.exitCode === null) shell.kill(); }
      // the same with only the job of a runtime Node's spawn started (as Hermes's or the voice worker's), which no other broker
      // would take back: that broker is not ended for a start either, and the job stays held
      const alone = brokers('hang-before-pipes');
      alone.startTimeoutMs = 2_000;
      const hermes = spawn(process.execPath, ['-e', 'setTimeout(()=>{},60000)'], { stdio: 'ignore', windowsHide: true });
      try {
        const hermesKey = randomUUID();
        expect(await alone.own(hermesKey, hermes.pid!, node)).toBeDefined();
        const aloneBroker = brokerOf(alone).pid as number;
        const other = new StartedChild(node, [HOLD], { cwd: dir }, { executable: node }, alone), otherUp = up(other);
        expect(await other.started).toBe(true);
        expect(startedVia(other)).toEqual({ via: 'spawn', note: SPAWN_FALLBACK_LINE });
        expect(brokerOf(alone)?.pid).toBe(aloneBroker);
        expect(alone.isAttached(hermesKey)).toBe(true);
        expect(await until(otherUp)).toBe(true);
        other.stdin.end();
        expect(await closed(other)).toEqual([0, null]);
      } finally { if (hermes.exitCode === null) hermes.kill(); }
    } finally { if (term.exitCode === null) term.kill(); }
  }, 120_000);

  it('second review, B2: after its broker goes the tree says the job is unavailable until a new broker takes it back with its job; a forced end says whether it ended the whole job', async () => {
    const jobs = brokers(), key = randomUUID();
    const child = new StartedChild(node, [HOLD], { cwd: dir }, { key, executable: node }, jobs), ok = up(child);
    const owned = ownedProcess(child as never, 6000, undefined, { jobs, key, executable: node });
    await owned.own();
    expect(owned.tree()?.job).toBe('attached');
    expect(await until(ok)).toBe(true);
    const told: string[] = []; startedVia(child).onStarter!((what) => told.push(what));
    // the next broker is held back for a moment: the window in which no broker holds the job
    const real = (jobs as unknown as { start: () => Promise<boolean> }).start.bind(jobs);
    let open!: () => void; const gate = new Promise<void>((r) => { open = r; });
    (jobs as unknown as { start: () => Promise<boolean> }).start = async () => { await gate; return real(); };
    process.kill(brokerOf(jobs).pid); // the broker this test started, by its pid
    expect(await until(() => !brokerOf(jobs), 10_000)).toBe(true);
    expect(owned.tree()?.job).toBe('unavailable');
    open(); delete (jobs as unknown as { start?: unknown }).start;
    expect(await until(() => told.length > 0, 20_000)).toBe(true);
    expect(told).toEqual(['back']);
    expect(owned.tree()?.job).toBe('attached');
    await owned.end();
    expect(owned.tree()).toMatchObject({ job: 'attached', endedJob: true });
    // one taken back without its job (its copy here missing): unavailable, and a forced end ends only the runtime
    const bare = randomUUID(), other = new StartedChild(node, [HOLD], { cwd: dir }, { key: bare, executable: node }, jobs), otherUp = up(other);
    const ownedBare = ownedProcess(other as never, 6000, undefined, { jobs, key: bare, executable: node });
    await ownedBare.own();
    expect(await until(otherUp)).toBe(true);
    (jobs as unknown as { runs: Map<string, { handles: [number, number] }> }).runs.get(bare)!.handles[1] = 0;
    const toldBare: string[] = []; startedVia(other).onStarter!((what) => toldBare.push(what));
    process.kill(brokerOf(jobs).pid);
    expect(await until(() => toldBare.length > 0, 20_000)).toBe(true);
    expect(toldBare).toEqual(['back']);
    expect(ownedBare.tree()?.job).toBe('unavailable');
    await ownedBare.end();
    expect(ownedBare.tree()?.job).toBe('unavailable');
    expect(ownedBare.tree()?.endedJob).toBeUndefined();
    expect(running(other.pid!)).toBe(false);
  }, 90_000);

  it('second review, B5: a runtime that ended normally, its job let go: what it started lives on (its job has no kill-on-close); a clear Windows refused is said, and then what it started ends with its job', async () => {
    // its child is started detached: a Node child that is not is in its parent's own libuv job (kill-on-close), which ends it
    // when that parent exits, whatever our job does; detached, only this runtime's job (inherited) decides
    const EAGER = script('eager-b5', "const c=require('child_process').spawn(process.execPath,['-e','setTimeout(()=>{},60000)'],{stdio:'ignore',detached:true});c.unref();process.stdout.write(c.pid+'\\n');process.stdin.resume();process.stdin.on('end',()=>process.exit(0));setTimeout(()=>process.exit(9),60000).unref();");
    const grand = async (child: StartedChild) => { let out = ''; child.stdout.on('data', (d: Buffer) => { out += String(d); }); child.stderr.resume(); expect(await until(() => out.includes('\n'))).toBe(true); return Number(out.trim()); };
    const leftovers: number[] = [];
    try {
      for (const [fault, survives] of [[undefined, true], ['clear-fails', false]] as const) {
        const jobs = brokers(fault), key = randomUUID();
        const child = new StartedChild(node, [EAGER], { cwd: dir }, { key, executable: node }, jobs);
        const pid = await grand(child); leftovers.push(pid);
        expect(startedVia(child), String(fault)).toEqual({ via: 'starter', ...(survives ? {} : { note: KILL_ON_CLOSE_LINE }), onStarter: expect.any(Function) });
        const done = closed(child); child.stdin.end();
        expect(await done).toEqual([0, null]);
        jobs.detach(key); // the broker's handle and the copy this service holds, both let go
        await sleep(1500);
        expect(running(pid), String(fault)).toBe(survives);
      }
    } finally { for (const pid of leftovers) if (running(pid)) { try { process.kill(pid); } catch { /* gone */ } } }
  }, 60_000);

  it('second review, B6: a broker that goes after it has made and resumed a runtime but before it says so: the start is the runtime\'s, and the next broker takes it back with its job', async () => {
    const jobs = brokers('hang-after-clear'), key = randomUUID();
    const child = new StartedChild(node, [HOLD], { cwd: dir }, { key, executable: node }, jobs), ok = up(child);
    const owned = ownedProcess(child as never, 6000, undefined, { jobs, key, executable: node });
    const runs = (jobs as unknown as { runs: Map<string, { handles?: [number, number] }> }).runs;
    // made, resumed, its job's kill-on-close cleared and that job held here, both told; the broker hangs before it answers
    expect(await until(() => !!runs.get(key)?.handles?.[1], 30_000)).toBe(true);
    process.kill(brokerOf(jobs).pid); // the broker this test started, by its pid
    expect(await child.started).toBe(true);
    expect(child.fellBack).toBe(false);
    await owned.own();
    const told: string[] = []; startedVia(child).onStarter!((what) => told.push(what));
    expect(await until(() => told.length > 0, 20_000)).toBe(true);
    expect(told).toEqual(['back']);
    expect(owned.tree()?.job).toBe('attached');
    expect(await until(ok)).toBe(true);
    const done = closed(child); child.stdin.end();
    expect(await done).toEqual([0, null]);
    await owned.exited;
    expect(owned.tree()).toMatchObject({ job: 'attached', atExit: { live: 0 } });
  }, 60_000);

  it('second review, B9: a start in flight when the broker is stopped (Quit) is stopped, never made another way while that broker may still make it; one it had already made is reported started, so Quit ends it', async () => {
    const jobs = brokers('hang-before-pipes');
    const child = new StartedChild(node, [HOLD], { cwd: dir }, { executable: node }, jobs);
    child.stdout.resume(); child.stderr.resume();
    const failed = new Promise<Error>((resolve) => child.once('error', resolve)), done = closed(child);
    expect(await until(() => !!brokerOf(jobs), 30_000)).toBe(true);
    await sleep(500); // its start is with the broker, which hangs before the pipes
    jobs.stop();
    expect(await child.started).toBe(false);
    expect((await failed).message).toBe('Lattice Aspect could not start node.exe through its runtime starter (stopped, -1). Lattice Aspect was closing, so this start was stopped. Nothing was sent to the agent.');
    await done;
    expect(child.fellBack).toBe(false);
    // made and running when Quit stops its broker, which hangs before it answers: the start is the runtime's, and its Stop
    // (Quit's) ends it through a broker started for that, which takes it back first
    const late = brokers('hang-after-clear'), key = randomUUID();
    const kept = new StartedChild(node, [HOLD], { cwd: dir }, { key, executable: node }, late);
    kept.stdout.resume(); kept.stderr.resume();
    const runs = (late as unknown as { runs: Map<string, { handles?: [number, number] }> }).runs;
    expect(await until(() => !!runs.get(key)?.handles?.[1], 30_000)).toBe(true);
    late.stop();
    expect(await kept.started).toBe(true);
    expect(kept.fellBack).toBe(false);
    const end = closed(kept);
    expect(kept.kill()).toBe(true);
    expect(await end).toEqual([null, 'SIGTERM']);
    expect(running(kept.pid!)).toBe(false);
    late.detach(key);
  }, 90_000);

  it('second review: a Stop whose terminate its broker never answered (it went) is asked again of the one that takes the runtime back; a Stop during the take-back waits for it', async () => {
    for (const when of ['in flight', 'during take-back'] as const) {
      const jobs = brokers(), key = randomUUID();
      const child = new StartedChild(node, [HOLD], { cwd: dir }, { key, executable: node }, jobs), ok = up(child);
      expect(await child.started).toBe(true);
      expect(await until(ok)).toBe(true);
      const broker = brokerOf(jobs), done = closed(child);
      if (when === 'in flight') {
        // the broker goes the moment the terminate is written to it, before it answers
        const write = broker.stdin.write.bind(broker.stdin);
        broker.stdin.write = (chunk: unknown, ...rest: unknown[]) => { const written = write(chunk, ...rest); if (String(chunk).includes('"op":"terminate"')) process.kill(broker.pid); return written; };
        expect(child.kill()).toBe(true);
      } else {
        const real = (jobs as unknown as { start: () => Promise<boolean> }).start.bind(jobs);
        let open!: () => void; const gate = new Promise<void>((r) => { open = r; });
        (jobs as unknown as { start: () => Promise<boolean> }).start = async () => { await gate; return real(); };
        process.kill(broker.pid);
        expect(await until(() => !brokerOf(jobs), 10_000)).toBe(true);
        expect(child.kill()).toBe(true);
        await sleep(300);
        open(); delete (jobs as unknown as { start?: unknown }).start;
      }
      expect(await done, when).toEqual([null, 'SIGTERM']);
      expect(running(child.pid!), when).toBe(false);
      jobs.detach(key);
    }
  }, 90_000);

  it('second review, B8: a runtime that exits while no broker holds it: the next one takes back its job as well, so custody can still read it, and its exit code', async () => {
    const jobs = brokers(), key = randomUUID();
    const child = new StartedChild(node, [HOLD], { cwd: dir }, { key, executable: node }, jobs), ok = up(child);
    const owned = ownedProcess(child as never, 6000, undefined, { jobs, key, executable: node });
    await owned.own();
    expect(await until(ok)).toBe(true);
    const real = (jobs as unknown as { start: () => Promise<boolean> }).start.bind(jobs);
    let open!: () => void; const gate = new Promise<void>((r) => { open = r; });
    (jobs as unknown as { start: () => Promise<boolean> }).start = async () => { await gate; return real(); };
    process.kill(brokerOf(jobs).pid); // the broker this test started, by its pid
    expect(await until(() => !brokerOf(jobs), 10_000)).toBe(true);
    const done = closed(child); child.stdin.end();
    await sleep(1000); // it has exited, with no broker holding it
    open(); delete (jobs as unknown as { start?: unknown }).start;
    expect(await done).toEqual([0, null]);
    await owned.exited;
    expect(owned.tree()).toMatchObject({ job: 'attached', atExit: { live: 0 } });
  }, 60_000);

  it('9: Quit stops the broker: what it started runs on (it ends when the service does), no broker is started to take it back, and one ended after (Stop at Quit) is ended through a broker started for that', async () => {
    const jobs = brokers(), key = randomUUID();
    const child = new StartedChild(node, [HOLD], { cwd: dir }, { key, executable: node }, jobs), ok = up(child);
    expect(await child.started).toBe(true);
    expect(await until(ok)).toBe(true);
    const was = brokerOf(jobs).pid as number;
    jobs.stop();
    expect(await until(() => !running(was), 15_000)).toBe(true);
    await sleep(1000);
    expect(brokerOf(jobs)).toBeUndefined();
    expect(running(child.pid!)).toBe(true);
    expect(child.exitCode).toBeNull();
    const done = closed(child);
    expect(child.kill()).toBe(true);
    expect(await done).toEqual([null, 'SIGTERM']);
    expect(running(child.pid!)).toBe(false);
    jobs.detach(key);
  }, 60_000);

  it('10: kill(0) asks whether it runs, as Node\'s does: it ends nothing', async () => {
    const child = new StartedChild(node, [HOLD], { cwd: dir }, { executable: node }, brokers()), ok = up(child);
    expect(await child.started).toBe(true);
    expect(child.kill(0)).toBe(true);
    await sleep(300);
    expect(await until(ok)).toBe(true);
    expect(running(child.pid!)).toBe(true);
    child.stdin.end();
    expect(await closed(child)).toEqual([0, null]);
    expect(child.kill(0)).toBe(false);
  }, 30_000);

  // the third review (2026-11-14), its fixes by number
  it('third review, 1: a Stop asked while its broker is gone, when no new broker can take the runtime back, ends it by its exact identity', async () => {
    const jobs = brokers(), key = randomUUID();
    const child = new StartedChild(node, [HOLD], { cwd: dir }, { key, executable: node }, jobs), ok = up(child);
    expect(await child.started).toBe(true);
    expect(await until(ok)).toBe(true);
    const told: string[] = []; startedVia(child).onStarter!((what) => told.push(what));
    // no broker can be started for a while: the take-back waits, then fails
    let open!: () => void; const gate = new Promise<void>((r) => { open = r; });
    (jobs as unknown as { start: () => Promise<boolean> }).start = async () => { await gate; return false; };
    process.kill(brokerOf(jobs).pid); // the broker this test started, by its pid
    expect(await until(() => !brokerOf(jobs), 10_000)).toBe(true);
    const done = closed(child);
    expect(child.kill()).toBe(true); // its terminate reaches no broker
    await sleep(300);
    open();
    expect(await done).toEqual([null, 'SIGTERM']);
    expect(told).toEqual(['lost']);
    expect(running(child.pid!)).toBe(false);
    delete (jobs as unknown as { start?: unknown }).start;
    jobs.detach(key);
  }, 60_000);

  it('third review, 3: a start made, then left unanswered by a broker kept for a terminal\'s job, is ended and fails as stuck in true words, never reported started', async () => {
    const jobs = brokers('hang-after-made'), key = randomUUID();
    jobs.startTimeoutMs = 2_000;
    const shell = spawn(process.execPath, ['-e', 'setTimeout(()=>{},60000)'], { stdio: 'ignore', windowsHide: true });
    try {
      expect(await jobs.ownTerminal(`terminal:${randomUUID()}`, shell.pid!, node)).toBeDefined();
      const was = brokerOf(jobs).pid as number;
      const child = new StartedChild(node, [HOLD], { cwd: dir }, { key, executable: node }, jobs);
      child.stdout.resume(); child.stderr.resume();
      const failed = new Promise<Error>((resolve) => child.once('error', resolve)), done = closed(child);
      const runs = (jobs as unknown as { runs: Map<string, { identity?: OwnedProcessIdentity }> }).runs;
      expect(await until(() => !!runs.get(key)?.identity, 30_000)).toBe(true);
      const madePid = runs.get(key)!.identity!.pid;
      expect(await child.started).toBe(false);
      expect((await failed).message).toBe('Lattice Aspect could not start node.exe through its runtime starter (stuck, -1). The starter did not answer in time and was kept running, as it holds other work (a terminal, a command or another agent); Lattice Aspect asked it to stop this start. Nothing was sent to the agent.');
      await done;
      expect(child.fellBack).toBe(false);
      expect(await until(() => !running(madePid), 5_000)).toBe(true);
      expect(brokerOf(jobs)?.pid).toBe(was);
      expect(running(shell.pid!)).toBe(true);
    } finally { if (shell.exitCode === null) shell.kill(); }
  }, 60_000);

  it('third review, 4: a runtime that ended with its broker before it ran (made, never resumed) is told it ended, never that it kept running', async () => {
    const jobs = brokers('hang-after-made'), key = randomUUID();
    const child = new StartedChild(node, [HOLD], { cwd: dir }, { key, executable: node }, jobs);
    child.stdout.resume(); child.stderr.resume();
    const runs = (jobs as unknown as { runs: Map<string, { identity?: OwnedProcessIdentity }> }).runs;
    expect(await until(() => !!runs.get(key)?.identity, 30_000)).toBe(true);
    const madePid = runs.get(key)!.identity!.pid;
    process.kill(brokerOf(jobs).pid); // the broker this test started, by its pid: its own job, still kill-on-close, ends the process
    expect(await child.started).toBe(true);
    const told: string[] = []; startedVia(child).onStarter!((what) => told.push(what));
    const done = closed(child);
    expect(await until(() => told.length > 0, 20_000)).toBe(true);
    expect(told).toEqual(['ended']);
    expect(starterLine('ended')).toBe('Lattice Aspect’s starter stopped while it held this agent, and the agent had ended by the time a new starter took it back.');
    await done;
    expect(running(madePid)).toBe(false);
    jobs.detach(key);
  }, 60_000);

  it('third review, 6: an attach the broker answers too late is let go after it, so the broker holds no job the service does not list: ending that broker leaves the shell running', async () => {
    const jobs = new RuntimeJobs(process.platform, 2_000, { fault: 'slow-attach' }); made.push(jobs);
    const shell = spawn(process.execPath, ['-e', 'setTimeout(()=>{},60000)'], { stdio: 'ignore', windowsHide: true });
    try {
      expect(await jobs.ownTerminal(`terminal:${randomUUID()}`, shell.pid!, node)).toBeUndefined();
      await sleep(4000); // the broker attaches it late (a kill-on-close job), then lets it go, in that order
      process.kill(brokerOf(jobs).pid); // the broker this test started, by its pid
      await sleep(1500);
      expect(running(shell.pid!)).toBe(true);
    } finally { if (shell.exitCode === null) shell.kill(); }
  }, 60_000);

  it('third review, 7: a broker kept after a start it left unanswered sends the next starts straight to Node\'s spawn (only the first waits), and is ended once it holds nothing the next broker would not take back', async () => {
    const jobs = brokers('hang-before-pipes');
    jobs.startTimeoutMs = 2_000;
    const shell = spawn(process.execPath, ['-e', 'setTimeout(()=>{},60000)'], { stdio: 'ignore', windowsHide: true });
    const terminal = `terminal:${randomUUID()}`;
    try {
      expect(await jobs.ownTerminal(terminal, shell.pid!, node)).toBeDefined();
      const broker = brokerOf(jobs), was = broker.pid as number;
      let spawns = 0; const write = broker.stdin.write.bind(broker.stdin);
      broker.stdin.write = (chunk: unknown, ...rest: unknown[]) => { if (String(chunk).includes('"op":"spawn"')) spawns++; return write(chunk, ...rest); };
      const took: number[] = [];
      for (let i = 0; i < 3; i++) {
        const began = performance.now();
        const child = new StartedChild(node, [HOLD], { cwd: dir }, { executable: node }, jobs), ok = up(child);
        expect(await child.started).toBe(true);
        took.push(performance.now() - began);
        expect(startedVia(child)).toEqual({ via: 'spawn', note: SPAWN_FALLBACK_LINE });
        expect(await until(ok)).toBe(true);
        child.stdin.end();
        expect(await closed(child)).toEqual([0, null]);
      }
      expect(spawns).toBe(1);
      expect(took[0]).toBeGreaterThan(1_500);
      expect(took[1]).toBeLessThan(1_500);
      expect(took[2]).toBeLessThan(1_500);
      expect(jobs.wedgedSince()).toEqual(expect.any(String));
      expect(brokerOf(jobs)?.pid).toBe(was);
      // the terminal's job let go (as when its shell ends by itself): nothing it holds is beyond the next broker, so it is ended
      expect(await jobs.release(terminal)).toBe('released');
      expect(await until(() => !running(was), 10_000)).toBe(true);
      expect(await until(() => jobs.wedgedSince() === undefined, 10_000)).toBe(true);
    } finally { if (shell.exitCode === null) shell.kill(); }
  }, 90_000);
});
