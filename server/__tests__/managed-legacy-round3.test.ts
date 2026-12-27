import { vi, afterEach, describe, expect, it } from 'vitest';
import type * as ChildProcesses from 'node:child_process';
vi.hoisted(() => { process.kill = (() => { throw Error('Host termination forbidden'); }) as typeof process.kill; globalThis.fetch = (() => { throw Error('Network forbidden'); }) as typeof fetch; });
const unclosed = vi.hoisted(() => new Set<object>());
vi.mock('node:child_process', async original => {
  const actual = await original<typeof ChildProcesses>(), fs = await import('node:fs');
  const forbidden = () => { throw Error('Unapproved child process'); };
  const spawn = (file: string, args: string[], options: any) => {
    if (file !== process.execPath || !args[0]?.endsWith('.fixture.cjs')) return forbidden();
    const child = actual.spawn(file, args, options); unclosed.add(child); child.once('close', () => unclosed.delete(child));
    // Exercise the owned-handle branch without any OS termination: this fixture notices a marker and exits.
    child.kill = () => { fs.writeFileSync(args[0] + '.stop', 'stop'); return true; }; return child;
  };
  // Git never looks above the file's TEMP for a repository (temp-sandbox.ts sets GIT_CEILING_DIRECTORIES, and process.env is passed on).
  const spawnSync = (file: string, args: string[], options: any) => {
    // git only by its absolute path (lib/git-safety.ts; security review 6.3, M1), and only to find a repository
    if (!/^[a-z]:[\\/]/i.test(file) || !/[\\/]git(\.exe)?$/i.test(file) || !args.includes('rev-parse')) return forbidden();
    return actual.spawnSync(file, args, { ...options, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: 'NUL' } });
  };
  return { ...actual, spawn, spawnSync, exec: forbidden, execFile: forbidden, execSync: forbidden, execFileSync: forbidden, fork: forbidden };
});
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TurnRunner } from '../agents/runner.js';
import { RuntimeCustody } from '../agents/managed/custody.js';
import { emptyOrchestration } from '../orchestration/store.js';
import { runCli, resolveBinary } from '../providers/common.js';

const fixtures: string[] = [];
async function until(test: () => boolean) { const until = Date.now() + 6000; while (!test()) { if (Date.now() > until) throw Error('Cooperative fixture deadline'); await new Promise(r => setTimeout(r, 10)); } }
// Both fixture processes have the fixture's folder as their working directory, and Windows will not remove a folder while
// one does. runCli's timeout returns before the launcher has ended, even before it has written .ready, and .descendant-done
// is written before the descendant ends, so neither says the folder is free. A child's close does: it comes only after the
// launcher has exited and the descendant has let go of the stdout it inherited. The wait also keeps this worker alive: its
// exit kills a launcher still inside spawn, before libuv resumes the detached child, which then stays suspended for good.
afterEach(async () => { for (const file of fixtures.splice(0)) { fs.writeFileSync(file + '.stop', 'stop'); fs.writeFileSync(file + '.descendant-stop', 'stop'); } await until(() => unclosed.size === 0); vi.restoreAllMocks(); });
function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-legacy-round3-')), file = path.join(root, 'owned.fixture.cjs'); fixtures.push(file);
  fs.writeFileSync(file, String.raw`
const fs=require('node:fs'),{spawn}=require('node:child_process');
if(process.argv.includes('--descendant')) {
 const until=Date.now()+60000; let ticks=0; const timer=setInterval(()=>{fs.writeFileSync(__filename+'.heartbeat',String(++ticks)); if(fs.existsSync(__filename+'.descendant-stop')||Date.now()>until){clearInterval(timer);fs.writeFileSync(__filename+'.descendant-done','done');}},10);
} else {
 const child=spawn(process.execPath,[__filename,'--descendant'],{detached:true,stdio:['ignore','inherit','inherit'],windowsHide:true});child.unref();
 fs.writeFileSync(__filename+'.ready','ready');let ticks=0;const timer=setInterval(()=>{if(fs.existsSync(__filename+'.stop')||++ticks>=250){clearInterval(timer);process.exit(0);}},10);process.stdin.resume();
}
`);
  const custody = new RuntimeCustody(path.join(root, 'orchestration'), emptyOrchestration().managed);
  const binary = { path: process.execPath, prefixArgs: [file], needsShell: false };
  const runner = new TurnRunner({ resolve: () => binary, dataDir: root, codexDaemon: false, maxRuntimeMs: 2000 });
  runner.executionGuard = cwd => custody.assertWriter(cwd);
  runner.legacyCustody = { reserve: turn => custody.reserveLegacy(turn), notStarted: id => custody.legacyNotStarted(id), exited: (turn, orderly) => custody.legacyExited(turn, orderly), unresolved: () => custody.unresolved().length > 0 };
  return { root, file, custody, binary, runner };
}
describe('legacy ownership and bounded CLI deadlines', () => {
  it.each(['stop', 'runtime-timeout', 'quit'] as const)('%s keeps a descendant fence through restart and exposes explicit attestation', async kind => {
    const h = setup(); if (kind === 'runtime-timeout') (h.runner as any).opts.maxRuntimeMs = 200;
    const turn = await h.runner.start({ provider: 'claude', kind: 'new', cwd: h.root, message: 'synthetic only', permission: 'edits' });
    await until(() => fs.existsSync(h.file + '.heartbeat'));
    if (kind === 'stop') h.runner.stop(turn.id);
    if (kind === 'quit') { const quitting = h.runner.shutdown(); void quitting.catch(() => undefined); fs.writeFileSync(h.file + '.descendant-stop', 'stop'); await expect(quitting).rejects.toThrow(/Some programs it started haven't been confirmed stopped/); }
    else { await until(() => fs.existsSync(h.file + '.stop')); const beat = fs.readFileSync(h.file + '.heartbeat', 'utf8'); await until(() => fs.readFileSync(h.file + '.heartbeat', 'utf8') !== beat); fs.writeFileSync(h.file + '.descendant-stop', 'stop'); }
    await until(() => h.runner.running().length === 0); expect(turn.state).toBe('failed'); expect(turn.error).toMatch(/descendant cleanup remains unconfirmed/);
    expect(() => h.custody.assertWriter(h.root)).toThrow(/may still be working in/);
    for (let boot = 0; boot < 3; boot++) { const next = new RuntimeCustody(path.join(h.root, 'orchestration'), emptyOrchestration().managed); expect(next.unavailable).toBeUndefined(); expect(() => next.assertWriter(h.root)).toThrow(/may still be working in/); }
    const record = h.custody.get(turn.id)!; const inspected = await h.custody.inspect(turn.id, turn.id, record.revision); expect(inspected.processes).toEqual([]);
    await until(() => fs.existsSync(h.file + '.descendant-done')); h.custody.attest(turn.id, turn.id, inspected.revision, 'Synthetic descendant stopped itself and all fixture writes ended.', true);
    expect(() => h.custody.assertWriter(h.root)).not.toThrow(); await h.runner.shutdown();
  });
  // 2026-11-11: this measured 1,500 ms on the wall clock from before the spawn, and came in at 1,802 ms on a busy PC: the
  // spawn itself and a late timer are the test machine's time, not the deadline's. The deadline is now read on the clock it
  // runs on (fake timers, setTimeout only): no answer before 200 ms, the timeout's answer at 200 ms. The child is real, and
  // its descendant holds the inherited stdout until the test lets it go (60 s cap), so the pipe cannot close meanwhile.
  it('a direct CLI timeout resolves before orphaned stdout closes, without claiming descendant cleanup', async () => {
    const h = setup();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let answered = false;
      const answer = runCli(h.binary, ['--fixture'], { cwd: h.root, timeoutMs: 200 }).then(r => { answered = true; return r; });
      await vi.advanceTimersByTimeAsync(199); expect(answered).toBe(false);
      await vi.advanceTimersByTimeAsync(1); expect(answered).toBe(true);
      const result = await answer;
      expect(result).toMatchObject({ ok: false, timedOut: true, code: null }); expect(result.stderr).toMatch(/CLI timed out\. Direct-child cleanup was requested; descendant cleanup is not confirmed\.$/);
      expect(fs.existsSync(h.file + '.descendant-done')).toBe(false);
    } finally { vi.useRealTimers(); }
  });
  it.each(['cmd', 'bat'])('an unrecognized .%s wrapper is refused before it can spawn anything', async extension => {
    const h = setup(), wrapper = path.join(h.root, `unsupported.${extension}`); fs.writeFileSync(wrapper, '@echo fixture');
    const selected = resolveBinary(wrapper)!; expect(selected.needsShell).toBe(true); const result = await runCli(selected, [], { cwd: h.root, timeoutMs: 10 }); expect(result.stderr).toMatch(/wrapper was not started/); expect(fs.existsSync(h.file + '.ready')).toBe(false);
  });
});
