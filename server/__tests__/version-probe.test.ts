import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import * as childProcess from 'node:child_process';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GrokManagedAdapter } from '../agents/managed/grok.js';
import { AntigravityManagedAdapter } from '../agents/managed/antigravity.js';
import { NEBULA_DENY, type AntigravityPaths } from '../agents/managed/antigravity-settings.js';
import { RuntimeNotStarted, type RuntimeAdapter, type RuntimeSink, type RuntimeSpec } from '../agents/managed/contract.js';
import { forgetVersionProbes, probeVersion, WRAPPER_NOT_ASKED } from '../agents/managed/version-probe.js';
import { forgetCliChecks } from '../agents/managed/cli-checks.js';
import type { ResolvedBinary } from '../providers/common.js';
import { AGY_HELP, GROK_AGENT_HELP, GROK_HELP, withoutOption } from './fixtures/cli-help.js';
import { tmpDir } from './helpers.js';

/**
 * Herdr H5 (2026-11-07), and since 2026-11-11 the capability check beside it (cli-checks.ts): the turn-start `--version`
 * of Grok, Cursor and Antigravity and the help pages the turn's options are checked against run asynchronously and are
 * kept per binary identity and release. A release alone never refuses; an option the turn uses that the help does not
 * list does. Stand-ins only: a Node script that prints a version or a help page and exits (one at a time, each within
 * 2 s; the probes' own limits end any that does not). Every turn here is closed before its runtime would start, so no
 * runtime process is started; nothing reaches a real CLI or account.
 */
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof childProcess>();
  return { ...actual, spawn: vi.fn(actual.spawn), spawnSync: vi.fn(actual.spawnSync), execFileSync: vi.fn(actual.execFileSync) };
});
const spawnMock = vi.mocked(childProcess.spawn), spawnSyncMock = vi.mocked(childProcess.spawnSync), execFileSyncMock = vi.mocked(childProcess.execFileSync);
const asked = (flag: string) => spawnMock.mock.calls.filter(([, argv]) => Array.isArray(argv) && argv.includes(flag)).length;
const probes = () => asked('--version'), helps = () => asked('--help');

const sink = (): RuntimeSink => ({ binding: () => undefined, acknowledged: () => undefined, event: () => undefined, request: () => undefined, resolved: () => undefined });

interface Case { name: string; label: string; pages: Record<string, string>; drop: string; restricts: string; timeout: number; make: (bin: ResolvedBinary, env: NodeJS.ProcessEnv, root: string) => RuntimeAdapter; config: RuntimeSpec['config'] }
const CASES: Case[] = [
  { name: 'grok', label: 'grok', pages: { '': GROK_HELP, agent: GROK_AGENT_HELP }, drop: '--deny', restricts: 'its deny rules: Lattice Aspect\'s protected folders, your vault, its sign-in file, and its web or MCP tools when they are off', timeout: 15_000, make: (bin, env, root) => new GrokManagedAdapter(bin, env, path.join(root, 'home')), config: { model: 'grok-4.6', effort: 'high', policy: 'review', access: 'standard', approvals: 'ask', trustRuntime: true } },
  {
    name: 'antigravity', label: 'agy', pages: { '': AGY_HELP }, drop: '--sandbox', restricts: 'the sandbox of its terminal', timeout: 15_000,
    make: (bin, env, root) => {
      const home = path.join(root, 'home'), paths: AntigravityPaths = { settings: path.join(home, '.gemini', 'antigravity-cli', 'settings.json'), customization: path.join(home, '.gemini', 'config') };
      fs.mkdirSync(path.dirname(paths.settings), { recursive: true }); fs.mkdirSync(paths.customization, { recursive: true });
      fs.writeFileSync(paths.settings, JSON.stringify({ permissions: { allow: [], deny: [...NEBULA_DENY] } }));
      return new AntigravityManagedAdapter(bin, paths, env);
    },
    config: { model: 'gemini-fixture-high', policy: 'review', access: 'restricted', trustRuntime: true },
  },
];
const RELEASE = '9.9.0-not-seen';

/** A stand-in CLI: prints AOS_PROBE_VERSION, or for `[page] --help` that page (help.<page>.txt), after AOS_PROBE_DELAY ms. */
function standIn(c: Case, opts: { delay?: number; drop?: string } = {}) {
  const root = tmpDir(`aos-probe-${c.name}-`), work = path.join(root, 'work'); fs.mkdirSync(work);
  for (const [page, text] of Object.entries(c.pages)) fs.writeFileSync(path.join(root, `help.${page || 'root'}.txt`), opts.drop ? withoutOption(text, opts.drop) : text);
  const script = path.join(root, 'cli.cjs');
  fs.writeFileSync(script, "const a=process.argv.slice(2),fs=require('fs'),path=require('path');setTimeout(()=>{if(a.includes('--help')){process.stdout.write(fs.readFileSync(path.join(__dirname,'help.'+(a[0]==='--help'?'root':a[0])+'.txt'),'utf8'));process.exit(0);}process.stdout.write(process.env.AOS_PROBE_VERSION+'\\n');process.exit(0);},Number(process.env.AOS_PROBE_DELAY||0));\n");
  const bin: ResolvedBinary = { path: process.execPath, prefixArgs: [script], needsShell: false };
  const adapter = c.make(bin, { ...process.env, AOS_PROBE_VERSION: RELEASE, AOS_PROBE_DELAY: String(opts.delay ?? 0) }, root);
  const spec = (): RuntimeSpec => ({ osId: randomUUID(), actionId: randomUUID(), cwd: work, text: 'Please review the README.', config: c.config });
  const turn = () => adapter.start(spec(), sink());
  const preflight = () => adapter.preflight!(spec());
  return { root, work, script, adapter, turn, preflight };
}
/** Start a turn and close it at once: the checks still run (and are kept); the runtime itself is never started. */
async function checkOnly(turn: () => ReturnType<RuntimeAdapter['start']>) {
  const handle = turn();
  void handle.close();
  return handle.done;
}
// a confined agent (each case's own) is refused for a missing option that carries one of its restrictions (review of 2026-11-11)
const refusal = (c: Case) => `${c.label} ${RELEASE} does not list ${c.drop} (${c.restricts}), which Lattice Aspect passes to keep this agent's restrictions, so this agent cannot run on it as configured. Nothing was sent.`;

beforeEach(() => { forgetVersionProbes(); forgetCliChecks(); spawnMock.mockClear(); spawnSyncMock.mockClear(); execFileSyncMock.mockClear(); });

describe.each(CASES)('$name: the version and the help at turn start (Herdr H5; 2026-11-11)', (c) => {
  const pages = Object.keys(c.pages).length;
  it('a release it has not seen goes on; no synchronous probe; both answers kept for the same binary and asked again after it changes', async () => {
    const s = standIn(c);
    // a turn closed at once stops after the version (it was cancelled before its help was needed); the version is kept
    expect((await checkOnly(s.turn)).error).toMatch(/Cancelled before/);
    expect([probes(), helps()]).toEqual([1, 0]);
    // the preflight reads the help too, kept for the same binary and release; a turn then decides from both at once
    await expect(s.preflight()).resolves.toBeUndefined();
    expect([probes(), helps()]).toEqual([1, pages]);
    expect((await checkOnly(s.turn)).error).toMatch(/Cancelled before/);
    await expect(s.preflight()).resolves.toBeUndefined();
    expect([probes(), helps()]).toEqual([1, pages]);
    // the binary changes on disk (a self-update): both asked again
    const later = new Date(Date.now() + 60_000);
    fs.utimesSync(s.script, later, later);
    await expect(s.preflight()).resolves.toBeUndefined();
    expect([probes(), helps()]).toEqual([2, 2 * pages]);
    expect(spawnSyncMock).not.toHaveBeenCalled();
    expect(execFileSyncMock).not.toHaveBeenCalled();
  }, 60_000);

  it('a help page that lacks an option the turn uses refuses it, naming the option; once kept, the refusal is synchronous', async () => {
    const s = standIn(c, { drop: c.drop });
    // first time for this binary: decided after the asynchronous reads, before anything else starts
    const handle = s.turn();
    expect(await handle.done).toEqual({ state: 'failed', error: refusal(c) });
    // kept: refused at start, synchronously, with the same words
    let refused: unknown;
    try { s.turn(); } catch (error) { refused = error; }
    expect(refused).toBeInstanceOf(RuntimeNotStarted);
    expect((refused as RuntimeNotStarted).message).toBe(refusal(c));
    expect((refused as RuntimeNotStarted).code).toBe('UNSUPPORTED');
    expect([probes(), helps()]).toEqual([1, pages]);
    expect(spawnSyncMock).not.toHaveBeenCalled();
  }, 60_000);

  it('preflight reads both before start is called; a start after it then refuses synchronously, with no second probe', async () => {
    const s = standIn(c, { drop: c.drop });
    await expect(s.preflight()).resolves.toBeUndefined();
    expect(() => s.turn()).toThrow(refusal(c));
    expect([probes(), helps()]).toEqual([1, pages]);
    expect(spawnSyncMock).not.toHaveBeenCalled();
  }, 60_000);

  it('a passing preflight leaves start unchanged: it decides from the kept answers and goes on as before', async () => {
    const s = standIn(c);
    await expect(s.preflight()).resolves.toBeUndefined();
    expect([probes(), helps()]).toEqual([1, pages]);
    expect((await checkOnly(s.turn)).error).toMatch(/Cancelled before/);
    expect([probes(), helps()]).toEqual([1, pages]);
    expect(spawnSyncMock).not.toHaveBeenCalled();
  }, 60_000);
});

describe('turn start no longer waits for the probe (Herdr H5 measurement)', () => {
  it('a stand-in that answers after 1.5 s: the old synchronous probe held the loop for it; start now returns at once', async () => {
    const c = CASES[0]!, s = standIn(c, { delay: 1500 });
    // before: what the old code did at turn start (spawnSync of the same command under its limit)
    const t0 = performance.now();
    const old = childProcess.spawnSync(process.execPath, [s.script, '--version'], { env: { ...process.env, AOS_PROBE_VERSION: RELEASE, AOS_PROBE_DELAY: '1500' }, windowsHide: true, encoding: 'utf8', timeout: c.timeout });
    const before = performance.now() - t0;
    expect(old.stdout.trim()).toBe(RELEASE);
    spawnSyncMock.mockClear();
    // after, first turn for this binary: start pays only for starting the probe (Windows' CreateProcess); the loop keeps
    // running while the stand-in takes its 1.5 s (the largest gap between 10 ms ticks is measured)
    const t1 = performance.now();
    const handle = s.turn();
    const miss = performance.now() - t1;
    let last = performance.now(), gap = 0;
    const tick = setInterval(() => { const now = performance.now(); gap = Math.max(gap, now - last); last = now; }, 10);
    void handle.close();
    await handle.done;
    clearInterval(tick);
    // after, the same binary again: decided from the kept answers, no process
    const t2 = performance.now();
    const again = s.turn();
    const hit = performance.now() - t2;
    void again.close();
    await again.done;
    console.log(`[H5 probe] before: turn start blocked ${before.toFixed(0)} ms; after: first start ${miss.toFixed(1)} ms (starting the probe), largest loop gap ${gap.toFixed(1)} ms while it ran; kept answer ${hit.toFixed(1)} ms`);
    expect(before).toBeGreaterThan(1400);
    expect(miss).toBeLessThan(before / 2);
    expect(gap).toBeLessThan(250);
    expect(hit).toBeLessThan(200);
    expect(probes()).toBe(1);
    expect(spawnSyncMock).not.toHaveBeenCalled();
  }, 60_000);
});

describe('what the version probe reads (review of 2026-11-11)', () => {
  it('a CLI that prints its version on stderr is read from there; one that prints nothing is not kept', async () => {
    const root = tmpDir('aos-probe-stderr-'), script = path.join(root, 'cli.cjs');
    fs.writeFileSync(script, "process.stderr.write(process.env.AOS_PROBE_SAY||'');process.exit(0);\n");
    const bin: ResolvedBinary = { path: process.execPath, prefixArgs: [script], needsShell: false };
    expect(await probeVersion(undefined, bin, { ...process.env, AOS_PROBE_SAY: '3.2.1\n' }, 15_000)).toEqual({ stdout: '3.2.1\n', definitive: true });
    expect(await probeVersion(undefined, bin, { ...process.env, AOS_PROBE_SAY: '' }, 15_000)).toEqual({ stdout: '', definitive: false });
  }, 30_000);

  it('a command wrapper (.cmd or .bat) is never started for its version, and says why', async () => {
    const root = tmpDir('aos-probe-wrapper-'), file = path.join(root, 'tool.cmd');
    fs.writeFileSync(file, '@echo 1.0.0\r\n');
    expect(await probeVersion(undefined, { path: file, needsShell: true }, process.env, 15_000)).toEqual({ stdout: '', definitive: false, reason: WRAPPER_NOT_ASKED });
    expect(spawnMock).not.toHaveBeenCalled();
  });
});
