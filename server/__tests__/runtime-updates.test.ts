import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { call, createApp, submitLikeARuntime, testApp, tmpDir, waitFor } from './helpers.js';
import { holdProgram, npmPackageOf, releaseIn, runUpdater, RuntimeUpdates, updaterOf, type UpdateDeps, type UpdatableKey } from '../agents/managed/runtime-updates.js';
import { ManagedSessions } from '../agents/managed/service.js';
import type { RuntimeAdapter, RuntimeHandle, RuntimeSink, RuntimeSpec } from '../agents/managed/contract.js';
import type { CliResult } from '../providers/common.js';

/**
 * Checking for updates of the agent programs and asking one to update itself (the owner, 2026-12-23). Every program and every
 * release address here is a stand-in: nothing real is asked, run or updated.
 */
const answer = (stdout: string, ok = true, stderr = ''): CliResult => ({ ok, code: ok ? 0 : 1, stdout, stderr, timedOut: false, command: 'x' });
const NEWEST: Record<string, string> = {
  'https://downloads.claude.ai/claude-code-releases/latest': '2.1.357\n', 'https://downloads.claude.ai/claude-code-releases/stable': '2.1.352\n',
  'https://registry.npmjs.org/-/package/@openai/codex/dist-tags': JSON.stringify({ beta: '9.9.9', latest: '0.180.0' }),
  'https://registry.npmjs.org/-/package/@opencode/cli/dist-tags': JSON.stringify({ latest: '2.6.7' }),
};
/** Stand-in programs: each one's version line, changed by its own update command when `updates` says so. */
function programs(versions: Partial<Record<UpdatableKey, string>>, extra: Partial<UpdateDeps> & { updates?: Partial<Record<UpdatableKey, string>> } = {}) {
  const dir = tmpDir(), ran: string[] = [], asked: string[] = [], lines = { ...versions };
  const file = (key: string) => path.join(dir, `${key}.exe`);
  for (const key of Object.keys(lines)) fs.writeFileSync(file(key), 'one');
  const { updates, ...deps } = extra;
  const u = new RuntimeUpdates({
    locate: async (key) => (key in lines ? { bin: { path: file(key), needsShell: false } } : {}),
    run: async (bin, args) => {
      const key = path.basename(bin.path, '.exe') as UpdatableKey; ran.push(`${key} ${args.join(' ')}`);
      if (args[0] === '--version') return answer(lines[key]!);
      if (args.includes('--json')) return answer(JSON.stringify({ currentVersion: '1.0.112', latestVersion: '1.0.116', updateAvailable: true }));
      if (args.includes('--check')) return answer('→ Update channel: stable\n→ Selected release available: stable v1.1.0 (064c0c9df2d1)\n  Run `hermes update` to install it.');
      if (updates?.[key]) { lines[key] = updates[key]!; fs.writeFileSync(file(key), 'a newer build'); return answer('Update ran successfully!'); }
      return answer('', false, '\u001b[31mError: the download was refused\u001b[0m\nnpm warn cleanup');
    },
    read: async (url) => { asked.push(url); if (!(url in NEWEST)) throw new Error('no answer'); return NEWEST[url]!; },
    claudeChannel: () => 'latest', ...deps,
  });
  return { u, ran, asked };
}

describe('what is installed and what is out', () => {
  it('says which programs have a newer version, and leaves out the ones not on this PC', async () => {
    const { u } = programs({ claude: '2.1.332 (Claude Code)', codex: 'codex-cli 0.180.0', grok: 'grok 1.0.112 (87734434fd21) [stable]', opencode: 'opencode v2.4.1', 'local-hermes': 'Hermes Agent v1.0.0 (2026.9.24)' });
    const { programs: found } = await u.report();
    expect(found.map((p) => [p.key, p.installed, p.latest, p.available])).toEqual([
      ['claude', '2.1.332', '2.1.357', true], ['codex', '0.180.0', '0.180.0', false], ['grok', '1.0.112', '1.0.116', true], ['opencode', '2.4.1', '2.6.7', true], ['local-hermes', '1.0.0', '1.1.0', true],
    ]);
    expect(found.find((p) => p.key === 'local-hermes')!.byHand).toMatch(/run it yourself/);
  });
  it('follows Claude Code’s own channel, and never offers an older version than the installed one', async () => {
    const { u, asked } = programs({ claude: '2.1.355 (Claude Code)' }, { claudeChannel: () => 'stable' });
    expect((await u.report()).programs[0]).toMatchObject({ latest: '2.1.352', available: false });
    expect(asked).toEqual(['https://downloads.claude.ai/claude-code-releases/stable']);
  });
  it('keeps the answer six hours, asks again on a press, and says when the newest could not be read', async () => {
    let at = 0;
    const { u, asked, ran } = programs({ codex: 'codex-cli 0.169.0', antigravity: '1.6.3' }, { now: () => at });
    const first = await u.report();
    expect(first.programs.find((p) => p.key === 'antigravity')).toMatchObject({ available: false, problem: 'The newest version of Antigravity CLI could not be read.' });
    const codexAsks = () => asked.filter((a) => a.includes('codex')).length;
    at = 5 * 3_600_000; await u.report(); expect(codexAsks()).toBe(1);
    await u.report(true); expect(codexAsks()).toBe(2);
    at = 12 * 3_600_000; await u.report(); expect(codexAsks()).toBe(3);
    expect(ran.filter((r) => r === 'codex --version')).toHaveLength(1); // its file did not change
  });
  it('a check while the PC is offline is tried again in minutes, and what was known before stays (2026-12-23)', async () => {
    let at = 0, offline = true, asks = 0;
    const { u } = programs({ codex: 'codex-cli 0.169.0' }, { now: () => at, read: async () => { asks++; if (offline) throw new Error('offline'); return JSON.stringify({ latest: '0.180.0' }); } });
    expect((await u.report()).programs[0]).toMatchObject({ available: false, problem: 'The newest version of Codex could not be read.' });
    at += 60_000; await u.report(); expect(asks).toBe(1);
    offline = false; at += 5 * 60_000;
    expect((await u.report()).programs[0]).toMatchObject({ available: true, latest: '0.180.0' });
    offline = true;
    expect((await u.report(true)).programs[0]).toMatchObject({ available: true, latest: '0.180.0', problem: expect.stringContaining('could not be read') });
  });
  it('reads versions and package names as they are written', () => {
    expect(['2.1.332 (Claude Code)', 'opencode v2.4.1', 'none'].map(releaseIn)).toEqual(['2.1.332', '2.4.1', undefined]);
    expect(npmPackageOf('C:\\n\\node_modules\\@opencode\\cli\\bin\\opencode.exe')).toBe('@opencode/cli');
    expect(npmPackageOf('C:\\n\\node_modules\\opencode-ai\\bin\\opencode.exe')).toBe('opencode-ai');
  });
});

describe('asking a program to update itself', () => {
  it('runs its own command once and says the version it is on now', async () => {
    const { u, ran } = programs({ claude: '2.1.332 (Claude Code)' }, { updates: { claude: '2.1.357 (Claude Code)' } });
    const r = await u.update('claude');
    expect(r).toMatchObject({ ok: true, message: 'Claude Code is now 2.1.357.' });
    expect(r.report.programs[0]).toMatchObject({ installed: '2.1.357', available: false });
    expect(ran.filter((x) => x === 'claude update')).toHaveLength(1);
  });
  it('one that did not update says so in its own words, without npm’s warnings or colours', async () => {
    const { u } = programs({ codex: 'codex-cli 0.169.0' });
    expect(await u.update('codex')).toMatchObject({ ok: false, message: 'Codex did not update and is still 0.169.0. It said: Error: the download was refused' });
  });
  it('a program installed by npm is asked through the command the person types', () => {
    const wrapper = 'C:\\Program Files\\nodejs\\codex.cmd';
    expect(updaterOf({ path: 'C:\\x\\codex.exe', needsShell: false, display: 'codex', identityFiles: [wrapper, 'C:\\x\\codex.js'] })).toMatchObject({ bin: { prefixArgs: ['/d', '/c', '.\\codex.cmd'], needsShell: false }, cwd: 'C:\\Program Files\\nodejs' });
    expect(updaterOf({ path: 'C:\\x\\claude.exe', needsShell: false })).toEqual({ bin: { path: 'C:\\x\\claude.exe', needsShell: false } });
  });
  it('Hermes and a program the profile fixes are never run from here', async () => {
    const { u, ran } = programs({ claude: '2.1.332', 'local-hermes': 'v1.0.0' }, { fixed: (key) => (key === 'claude' ? 'Your Claude profile fixes the exact file it runs.' : undefined) });
    await expect(u.update('local-hermes')).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(u.update('claude')).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(ran).toEqual([]);
  });
  it('one stopped at the limit says so, and how to finish it', async () => {
    const { u } = programs({ codex: 'codex-cli 0.169.0' }, { run: async (_b, args) => (args[0] === '--version' ? answer('codex-cli 0.169.0') : { ...answer('', false), timedOut: true }) });
    expect((await u.update('codex')).message).toBe('Codex did not update and is still 0.169.0. It did not finish within ten minutes, so it was stopped. Run “codex update” in a terminal to finish it.');
  });
  // npm's way: a command window that starts Node, in a folder whose name a command window could misread. The stand-in writes a mark every 50 ms for at most 20 s.
  it.runIf(process.platform === 'win32')('at the limit everything the update started ends with it, and one that finishes answers with its words', async () => {
    const dir = path.join(tmpDir(), 'npm & tools (x86)'), marks = path.join(dir, 'marks.txt'), wrapper = path.join(dir, 'codex.cmd');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'codex.mjs'), `import fs from 'node:fs';\nif (process.argv[2] === 'quick') console.log('Updated to 9.9.9');\nelse { const t = setInterval(() => fs.appendFileSync(${JSON.stringify(marks)}, 'x'), 50); setTimeout(() => clearInterval(t), 20_000); }\n`);
    fs.writeFileSync(wrapper, `@echo off\r\n"${process.execPath}" "%~dp0codex.mjs" %*\r\n`);
    const bin = updaterOf({ path: 'C:\\x\\codex.exe', needsShell: false, identityFiles: [wrapper] });
    expect(await runUpdater('codex', bin, ['quick'], 20_000)).toMatchObject({ ok: true, code: 0, timedOut: false, stdout: expect.stringContaining('Updated to 9.9.9') });
    const size = () => fs.statSync(marks, { throwIfNoEntry: false })?.size ?? 0;
    const slow = runUpdater('codex', bin, ['update'], 6000);
    await waitFor(() => size() > 0);
    expect(await slow).toMatchObject({ ok: false, timedOut: true });
    const after = size();
    await new Promise((r) => setTimeout(r, 600));
    expect(size()).toBe(after);
  }, 45_000);
});

class Adapter implements RuntimeAdapter {
  id = 'updates-test';
  calls: Array<{ spec: RuntimeSpec; finish: () => void }> = [];
  models = async () => [{ id: 'one', label: 'One', efforts: [], images: false }];
  start(spec: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
    let finish!: (r: Awaited<RuntimeHandle['done']>) => void;
    const done = new Promise<Awaited<RuntimeHandle['done']>>((r) => { finish = r; });
    this.calls.push({ spec, finish: () => finish({ state: 'finished' }) });
    queueMicrotask(() => {
      sink.binding(spec.nativeId ?? `native-${spec.osId}`, { requested: spec.config.policy, version: 'updates/1', runtime: {}, enforcement: ['fixture'], limitations: [], observedAt: new Date().toISOString() });
      void submitLikeARuntime(sink, () => finish({ state: 'failed' }), () => sink.acknowledged(`turn-${spec.actionId}`));
    });
    return { generation: spec.generation ?? randomUUID(), done, cleanupCause: () => 'cooperative' as const, interrupt: async () => { finish({ state: 'interrupted' }); return 'stopped'; }, close: async () => { finish({ state: 'interrupted' }); } };
  }
}
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0)) await close(); });
function setup() {
  const adapter = new Adapter(), h = testApp({ vault: true });
  const dirs = Object.fromEntries(['claudeProjects', 'codexSessions', 'claudeApp', 'claudeSessions'].map((key) => { const dir = path.join(h.root, 'providers', key); fs.mkdirSync(dir, { recursive: true }); return [key, dir]; }));
  Object.assign(h.ctx.agents, { dirs, claudeLiveFn: async () => [] });
  const managed = new ManagedSessions({ config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, checkWriter: async () => undefined, adapters: { claude: adapter, codex: adapter } } as unknown as ConstructorParameters<typeof ManagedSessions>[0]);
  h.ctx.agents.managed = managed; cleanups.push(() => managed.shutdown());
  const agent = (provider: 'claude' | 'codex') => managed.create({ idempotencyKey: randomUUID(), provider, title: provider, config: { model: 'one', policy: 'review', trustRuntime: true } });
  const send = (id: string, text: string) => managed.send(id, { idempotencyKey: randomUUID(), text });
  return { ...h, adapter, managed, agent, send, app: createApp(h.ctx) };
}

describe('its agents while it updates', () => {
  it('is refused while one is replying; a message sent meanwhile is kept and goes when it finishes; other programs carry on', async () => {
    const h = setup(), codex = h.agent('codex'), claude = h.agent('claude');
    h.send(codex.id, 'first');
    await waitFor(() => h.adapter.calls.length === 1);
    await expect(h.managed.holdForUpdate('codex', 'Codex')).rejects.toMatchObject({ code: 'CONFLICT', message: 'Codex is replying in one chat. Update it when that reply is finished.' });
    await waitFor(() => h.managed.snapshot(codex.id).actions[0]?.delivery === 'acknowledged');
    h.adapter.calls[0]!.finish();
    await waitFor(() => h.managed.get(codex.id).execution === 'finished');
    const release = await h.managed.holdForUpdate('codex', 'Codex');
    h.send(codex.id, 'second');
    await waitFor(() => h.managed.snapshot(codex.id).actions.some((a) => a.delivery === 'pending' && a.failureCode === 'UPDATING' && a.error === 'Codex is updating. This message is sent when it finishes.'));
    h.send(claude.id, 'other');
    await waitFor(() => h.adapter.calls.length === 2);
    expect(h.adapter.calls[1]!.spec.osId).toBe(claude.id);
    release();
    await waitFor(() => h.adapter.calls.length === 3);
    expect(h.adapter.calls[2]!.spec.osId).toBe(codex.id);
    for (const c of h.adapter.calls) c.finish();
  });
  it('is refused during a voice call and while a message to one of its own sessions is being answered (2026-12-23)', async () => {
    const h = setup(), hold = () => holdProgram(h.ctx, 'codex', 'Codex');
    h.ctx.voice = { inCall: () => true } as unknown as typeof h.ctx.voice;
    await expect(hold()).rejects.toMatchObject({ code: 'CONFLICT', message: 'A voice call is running. Update Codex when it ends.' });
    h.ctx.voice = undefined;
    const live = h.ctx.providers.runner.inFlight.bind(h.ctx.providers.runner);
    h.ctx.providers.runner.inFlight = () => [{ turn: { provider: 'codex' }, cooperative: false, stopping: false }] as unknown as ReturnType<typeof live>;
    await expect(hold()).rejects.toMatchObject({ code: 'CONFLICT' });
    h.ctx.providers.runner.inFlight = live;
    const release = await hold();
    // while it updates, neither starts with it
    expect(() => h.ctx.providers.runner.start({ provider: 'codex', kind: 'new', permission: 'read-only', cwd: h.root, message: 'x' } as Parameters<typeof h.ctx.providers.runner.start>[0])).toThrow('Codex is updating. Nothing was sent.');
    expect(await h.managed.warmUp(h.agent('codex').id)).toMatchObject({ state: expect.stringMatching(/cold|off/) });
    expect([h.managed.programUpdating('codex'), h.managed.programUpdating('claude'), h.managed.programUpdating()]).toEqual(['Codex is updating.', undefined, 'Codex is updating.']);
    release();
    expect(h.managed.programUpdating()).toBeUndefined();
  });
  it('turned off in Settings, nothing is looked up by itself (2026-12-23)', async () => {
    const h = setup(), prefs = (toolUpdates: boolean) => call(h.app, 'PATCH', '/api/preferences', { toolUpdates });
    expect((await prefs(false)).status).toBe(200);
    expect(h.ctx.store.state.preferences.toolUpdates).toBe(false);
    expect((await call(h.app, 'GET', '/api/runtimes/updates')).json).toMatchObject({ programs: [] });
    await prefs(true);
    expect('toolUpdates' in h.ctx.store.state.preferences).toBe(false);
  });
  it('only the app’s own page can ask for an update, and only of a program it knows', async () => {
    const h = setup();
    expect((await call(h.app, 'POST', '/api/runtimes/updates/codex', {}, { origin: 'https://example.test' })).status).toBe(403);
    expect((await call(h.app, 'POST', '/api/runtimes/updates/notepad', {})).status).toBe(404);
  });
});
