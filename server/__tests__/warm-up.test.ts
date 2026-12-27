import { describe, it, expect, afterAll, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import type * as ChildProcesses from 'node:child_process';

/**
 * The start's warm-up (package G, item 4; server/agents/managed/warm-up.ts). What it may start is recorded here: every
 * process through node:child_process (the evidence worker's thread loads its own modules; its one job here asks nothing of
 * any repository). Stand-in executables are plain files: nothing is ever run.
 */
const started = vi.hoisted(() => [] as Array<{ file: string; args: string[] }>);
vi.mock('node:child_process', async (original) => {
  const actual = await original<typeof ChildProcesses>();
  const note = (file: unknown, args: unknown) => { started.push({ file: String(file), args: Array.isArray(args) ? args.map(String) : [] }); };
  const spawn = ((file: string, args: string[], ...rest: unknown[]) => { note(file, args); return (actual.spawn as (...a: unknown[]) => unknown)(file, args, ...rest); }) as typeof actual.spawn;
  const spawnSync = ((file: string, args: string[], ...rest: unknown[]) => { note(file, args); return (actual.spawnSync as (...a: unknown[]) => unknown)(file, args, ...rest); }) as typeof actual.spawnSync;
  const execFile = ((file: string, args: string[], ...rest: unknown[]) => { note(file, args); return (actual.execFile as (...a: unknown[]) => unknown)(file, args, ...rest); }) as typeof actual.execFile;
  const execFileSync = ((file: string, args: string[], ...rest: unknown[]) => { note(file, args); return (actual.execFileSync as (...a: unknown[]) => unknown)(file, args, ...rest); }) as typeof actual.execFileSync;
  const mocked = { ...actual, spawn, spawnSync, execFile, execFileSync };
  return { ...mocked, default: mocked };
});

import { tmpDir, testConfig } from './helpers.js';
import { warmUp, type WarmUpDeps } from '../agents/managed/warm-up.js';
import { pinRuntimeBinary } from '../agents/managed/binary-identity.js';
import type { ResolvedBinary } from '../providers/common.js';

const root = tmpDir('aos-warm-up-');
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
afterEach(() => { vi.restoreAllMocks(); started.length = 0; });

let made = 0;
/** A stand-in executable of `mb` megabytes (never run), as each adapter would resolve it. */
function executable(name: string, mb = 1): ResolvedBinary {
  const file = path.join(root, `${++made}-${name}.exe`);
  fs.writeFileSync(file, Buffer.alloc(mb * 1024 * 1024, made));
  return { path: file, needsShell: false };
}
function deps(over: Partial<WarmUpDeps> & { providers?: Partial<WarmUpDeps['config']['providers']> } = {}): WarmUpDeps {
  const { config } = testConfig();
  const { providers, ...rest } = over;
  return { config: { ...config, providers: { ...config.providers, allowManagedSessions: true, claudeManagedAuth: 'api-key-approved', claudeManagedRoute: undefined, claudeProfile: undefined, claudeBinary: 'claude', antigravityBinary: 'agy', grokBinary: 'grok', cursorBinary: 'cursor-agent', ...providers } }, closing: () => false, waitMs: 0, ...rest };
}
/** Opens of these files for reading (a hash reads its file once). */
function opensOf(files: string[]) {
  const seen: string[] = [], open = fs.promises.open.bind(fs.promises);
  vi.spyOn(fs.promises, 'open').mockImplementation(((file: fs.PathLike, ...rest: unknown[]) => { if (files.includes(String(file))) seen.push(String(file)); return (open as (...a: unknown[]) => Promise<fs.promises.FileHandle>)(file, ...rest); }) as typeof fs.promises.open);
  return seen;
}

describe('the warm-up after start', () => {
  it('readies the evidence worker and hashes each installed runtime\'s executable, starting no process', async () => {
    const bins = { claude: executable('claude'), agy: executable('agy'), grok: executable('grok') } as Record<string, ResolvedBinary>;
    const steps = await warmUp(deps({ resolve: async (name) => bins[name] }));
    expect(steps.map(s => [s.step, s.outcome])).toEqual([['evidence worker', 'ready'], ['claude executable', 'ready'], ['antigravity executable', 'ready'], ['grok executable', 'ready']]);
    expect(started).toEqual([]);
    // a turn's pin afterwards reads none of them again
    const opens = opensOf(Object.values(bins).map(b => b.path));
    for (const bin of Object.values(bins)) await pinRuntimeBinary(bin);
    expect(opens).toEqual([]);
  });

  it('a send that pins while the hash is being taken joins it: the file is read once', async () => {
    const big = executable('claude-big', 48);
    const opens = opensOf([big.path]);
    const warming = warmUp(deps({ resolve: async (name) => (name === 'claude' ? big : undefined) }));
    // the turn's own pin, as soon as the warm-up has begun reading it
    await vi.waitFor(() => { if (!opens.length) throw new Error('not reading yet'); }, { timeout: 10_000, interval: 1 });
    const pin = await pinRuntimeBinary(big);
    const steps = await warming;
    expect(opens).toEqual([big.path]);
    expect(steps.find(s => s.step === 'claude executable')?.outcome).toBe('ready');
    expect(() => pin()).not.toThrow();
  });

  it('skips without a word what is not installed, not authorized, a command wrapper, or not allowed to run', async () => {
    const asked: string[] = [];
    const wrapper: ResolvedBinary = { path: path.join(root, 'grok.cmd'), needsShell: true };
    const steps = await warmUp(deps({ providers: { claudeManagedAuth: 'blocked' }, resolve: async (name) => { asked.push(name); return name === 'grok' ? wrapper : undefined; } }));
    expect(steps.map(s => [s.step, s.outcome])).toEqual([['evidence worker', 'ready'], ['claude executable', 'skipped'], ['antigravity executable', 'skipped'], ['grok executable', 'skipped']]);
    // Claude was not even looked for: it may not run without an authorized route
    expect(asked).toEqual(['agy', 'grok']);
    const off = await warmUp(deps({ providers: { allowManagedSessions: false }, resolve: async () => { throw new Error('not asked when managed turns are off'); } }));
    expect(off.map(s => s.step)).toEqual(['evidence worker']);
    expect(started).toEqual([]);
  });

  it('honours Pause everything and the service closing: it stops at the next step', async () => {
    const bin = executable('claude');
    expect(await warmUp(deps({ paused: () => 'Paused by you.', resolve: async () => bin }))).toEqual([]);
    expect(await warmUp(deps({ closing: () => true, resolve: async () => bin }))).toEqual([]);
    let held: string | undefined;
    const steps = await warmUp(deps({ paused: () => held, resolve: async (name) => { held = 'Paused by you.'; return name === 'claude' ? bin : undefined; } }));
    // paused while Claude's executable was being looked for: that step stops before its hash, and nothing follows
    expect(steps.map(s => [s.step, s.outcome])).toEqual([['evidence worker', 'ready'], ['claude executable', 'skipped']]);
  });

  it('moves on from a step past its own limit', async () => {
    const steps = await warmUp(deps({ stepMs: 50, resolve: (name) => (name === 'claude' ? new Promise(() => undefined) : Promise.resolve(undefined)) }));
    expect(steps.map(s => [s.step, s.outcome])).toEqual([['evidence worker', 'ready'], ['claude executable', 'past its limit'], ['antigravity executable', 'skipped'], ['grok executable', 'skipped']]);
  });

  it('with the app\'s own lookup, the only processes it starts are where.exe lookups of executables named without a folder', async () => {
    const grok = executable('grok'), cursor = executable('cursor-agent');
    const steps = await warmUp(deps({ providers: { claudeBinary: 'aos-no-such-claude-cli', antigravityBinary: 'aos-no-such-agy-cli', grokBinary: grok.path, cursorBinary: cursor.path } }));
    expect(steps.find(s => s.step === 'grok executable')?.outcome).toBe('ready');
    expect(started.map(s => [path.basename(s.file).toLowerCase(), ...s.args])).toEqual(process.platform === 'win32'
      ? [['where.exe', '$PATH:aos-no-such-claude-cli'], ['where.exe', '$PATH:aos-no-such-agy-cli']]
      : [['which', 'aos-no-such-claude-cli'], ['which', 'aos-no-such-agy-cli']]);
  });
});
