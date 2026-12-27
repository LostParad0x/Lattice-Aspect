import { vi } from 'vitest';
import type * as ChildProcesses from 'node:child_process';
vi.hoisted(() => { process.kill = (() => { throw Error('Host termination forbidden'); }) as typeof process.kill; globalThis.fetch = (() => { throw Error('Network forbidden'); }) as typeof fetch; });
vi.mock('../agents/managed/windows-process.js', () => ({ inspectWindowsProcess: async (pid: number) => ({ state: 'same', identity: { pid, executable: process.execPath, createdAt: '133700000000000000', observedAt: new Date().toISOString(), observed: 'same' } }) }));
vi.mock('node:child_process', async original => {
  const actual = await original<typeof ChildProcesses>();
  return { ...actual, spawn: (...args: Parameters<typeof actual.spawn>) => { if (args[0] !== process.execPath) throw Error('Only fixture Node children allowed'); const child = actual.spawn(...args); child.kill = () => { throw Error('Termination forbidden'); }; return child; } };
});
import { afterEach, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { testApp, waitFor, tmpDir } from './helpers.js';
import { runtimeFixture } from './managed-runtime-fixture.js';
import { CodexManagedAdapter } from '../agents/managed/codex.js';
import { ManagedSessions } from '../agents/managed/service.js';
import { OrchestrationStore } from '../orchestration/store.js';
import { trialOverrides, TRIAL_CONFIG_DEFAULTS } from '../agents/managed/codex-trial.js';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });
function fixture(mode: 'refuse' | 'lost' | 'malformed' | 'created-error' | 'delay') {
  const h = testApp(), root = path.join(h.root, 'runtime'); fs.mkdirSync(root);
  const script = runtimeFixture(root, 'codex', 'first-use');
  const flag = path.join(root, 'refuse'); fs.writeFileSync(flag, mode);
  const env = { ...process.env, HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, CODEX_HOME: root, AOS_FIXTURE_ROOT: root };
  const adapter = new CodexManagedAdapter({ path: process.execPath, prefixArgs: [script], needsShell: false }, env, { account: 'chatgpt', modelProvider: 'openai' });
  const deps = { config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, checkWriter: async () => undefined, adapters: { codex: adapter } };
  let managed = new ManagedSessions(deps);
  const session = managed.create({ provider: 'codex', idempotencyKey: randomUUID(), config: { model: 'fixture-model', policy: 'workspace', trustRuntime: true } });
  const calls = () => fs.existsSync(path.join(root, 'calls.jsonl')) ? fs.readFileSync(path.join(root, 'calls.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  const idle = () => waitFor(() => !(managed as any).handles.size && !(managed as any).finalizations.size && !(managed as any).starting.size);
  cleanup.push(async () => { await managed.shutdown(); managed.detachForQuit(false); });
  return { session, calls, idle, flag, get managed() { return managed; }, send: () => managed.send(session.id, { idempotencyKey: randomUUID(), text: 'Synthetic first-use lifecycle' }), reboot: async () => { await managed.shutdown(); managed.detachForQuit(false); managed = new ManagedSessions({ ...deps, operations: new OrchestrationStore(h.config.dataDir) }); } };
}
it('R4-A1 explicit attached thread/fork refusal permits a deliberate retry after three restarts, then resumes the exact native identity', async () => {
  const h = fixture('refuse'); await h.send(); await h.idle();
  expect(h.managed.get(h.session.id).binding.nativeIdentityRequired).toBe(false); expect(h.calls().some(c => c.method === 'turn/start')).toBe(false);
  for (let i = 0; i < 3; i++) { await h.reboot(); expect(h.managed.get(h.session.id).binding.nativeIdentityRequired).toBe(false); }
  fs.unlinkSync(h.flag); await h.send(); await h.idle(); const native = h.managed.get(h.session.id).binding.nativeId;
  expect(native).toBeTruthy(); expect(h.managed.get(h.session.id).execution).toBe('finished');
  await h.reboot(); await h.send(); await h.idle(); expect(h.managed.get(h.session.id).binding.nativeId).toBe(native);
  const methods = h.calls().map(c => c.method).filter(m => m?.startsWith('thread/') || m === 'turn/start');
  const create = ['thread/start', 'thread/name/set', 'thread/unsubscribe', 'thread/fork'];
  expect(methods.filter(m => [...create, 'turn/start', 'thread/resume'].includes(m))).toEqual([...create, ...create, 'turn/start', 'thread/resume', 'turn/start']);
  const forks = h.calls().filter(c => c.method === 'thread/fork');
  for (const fork of forks) expect(fork.params).toMatchObject({ threadId: 'fixture-fork', attachToSource: true, excludeTurns: true });
  expect(native).not.toBe('fixture-fork');
  expect(h.calls().filter(c => c.method === 'thread/resume').map(c => c.params.threadId)).toEqual([native]);
  expect(h.calls().filter(c => c.method === 'turn/start').map(c => c.params.threadId)).toEqual([native, native]);
}, 30000);
it.each(['lost', 'malformed', 'created-error'] as const)('R4-A1 keeps the native fence for %s creation evidence across restart', async mode => {
  const h = fixture(mode); await h.send(); await h.idle(); expect(h.managed.get(h.session.id).binding.nativeIdentityRequired).toBe(true);
  expect(h.calls().filter(c => c.fixture === 'creation-pending')).toHaveLength(1);
  await h.reboot();
  const guidance = h.managed.snapshot(h.session.id).availability;
  expect(guidance).toMatch(/Not delivered.*New agent.*separate conversation/);
  expect(guidance).toMatch(/uncertain.*provider.*history.*before sending/i);
  expect(guidance).not.toMatch(/preserve both ledgers/i);
  await expect(h.send()).rejects.toThrow(/native session/);
  expect(h.calls().some(c => c.method === 'turn/start')).toBe(false);
}, 20000);
it.each(['ready', 'configuration', 'skills', 'unapproved-origin', 'unapproved-default', 'missing-origin', 'missing-default', 'missing-alias'] as const)('actual trial adapter launch and config gate: %s', async mode => {
  const root = path.join(tmpDir('trial-rpc-'), 'AOS-Codex-Trial'), home = path.join(root, 'codex-home'), workDir = path.join(root, 'work');
  fs.mkdirSync(home, { recursive: true }); fs.mkdirSync(workDir);
  const script = runtimeFixture(home, 'codex', 'trial-contract'), flags = trialOverrides();
  const flatten = (v: any, key = ''): string[] => Array.isArray(v) && !v.length ? [] : v !== null && typeof v === 'object' && Object.keys(v).length ? Object.entries(v).flatMap(([k, child]) => flatten(child, key ? `${key}.${k}` : k)) : [key === 'features.sleep_tool' ? 'features.sleep_tool.enabled' : key];
  const config = { config: { ...structuredClone(TRIAL_CONFIG_DEFAULTS), ...structuredClone(flags) }, origins: Object.fromEntries([...flatten(flags), 'features.network_proxy.enabled'].map(key => [key, { name: { type: 'sessionFlags' }, version: '1' }])), layers: [{ name: { type: 'sessionFlags' }, version: '1', config: flags, disabledReason: null }] };
  if (mode === 'configuration') (config.config as any).notify = ['synthetic-unexpected-helper'];
  if (mode === 'unapproved-origin') { (config.config as any).mcp_oauth_callback_url = 'https://example.invalid'; config.origins.mcp_oauth_callback_url = { name: { type: 'sessionFlags' }, version: '1' }; }
  if (mode === 'unapproved-default') (config.config as any).mcp_oauth_callback_url = 'https://example.invalid';
  if (mode === 'missing-origin') delete config.origins.model_provider;
  if (mode === 'missing-default') delete (config.config as any).browser_use;
  if (mode === 'missing-alias') delete config.origins['features.network_proxy.enabled'];
  const features = Object.entries(flags.features).filter(([name]) => !['collab', 'codex_hooks'].includes(name)).map(([name, enabled]) => ({ name, enabled, stage: 'stable' }));
  let source = fs.readFileSync(script, 'utf8').replace('process.env.AOS_FIXTURE_ROOT', 'process.env.CODEX_HOME');
  source = source.replace("if(m.method === 'initialize')", `if(m.method === 'config/read') rpc(m.id,${JSON.stringify(config)});\n  else if(m.method === 'configRequirements/read') rpc(m.id,{requirements:null});\n  else if(m.method === 'experimentalFeature/list') rpc(m.id,${JSON.stringify({ data: features, nextCursor: null })});\n  else if(m.method === 'initialize')`);
  source = source.replace("skills:mode==='enabled-skill'?", `skills:${mode === 'skills'}?`).replace("note('future/notification',{threadId:native});", 'finish();return;');
  fs.writeFileSync(script, source);
  const profile = { home, workDir, executableSha256: createHash('sha256').update(fs.readFileSync(process.execPath)).digest('hex') };
  const adapter = new CodexManagedAdapter({ path: process.execPath, prefixArgs: [script], needsShell: false }, { ...process.env, CODEX_HOME: 'wrong-inherited-home', OPENAI_API_KEY: 'synthetic-never-pass' }, { account: 'chatgpt', modelProvider: 'openai' }, profile);
  const handle = adapter.start({ osId: randomUUID(), actionId: randomUUID(), cwd: workDir, config: { model: 'fixture-model', policy: 'workspace', trustRuntime: true }, text: 'synthetic' }, { binding() {}, acknowledged() {}, event() {}, request() { throw Error('Unexpected permission'); }, resolved() {} });
  try {
    const outcome = await handle.done;
    expect(outcome.state).toBe(mode === 'ready' ? 'finished' : 'failed');
    const calls = fs.readFileSync(path.join(home, 'calls.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const argv = calls.find(c => c.fixture === 'argv').args; expect(argv.indexOf('notify=[]')).toBeLessThan(argv.indexOf('app-server')); expect(argv).toContain('features.daemon_auto_start=false');
    expect(calls.find(c => c.fixture === 'environment').injectionPresent).toEqual([]);
    expect(calls.filter(c => c.method === 'config/read').map(c => c.params)).toEqual([{ cwd: workDir, includeLayers: true }]);
    expect(calls.filter(c => c.method === 'configRequirements/read')).toHaveLength(1);
    expect(calls.filter(c => c.method === 'thread/start')).toHaveLength(mode === 'ready' ? 1 : 0);
    expect(calls.filter(c => c.method === 'turn/start')).toHaveLength(mode === 'ready' ? 1 : 0);
  } finally { await handle.close(); await handle.exited; }
}, 20000);
it('R4-A1 Cancel during unanswered creation does not pretend the thread was never created', async () => {
  const h = fixture('delay'), action = await h.send(); await waitFor(() => h.calls().some(c => c.fixture === 'creation-pending'));
  h.managed.cancel(action.id); await h.idle(); await h.reboot(); await expect(h.send()).rejects.toThrow(/native session/); expect(h.calls().some(c => c.method === 'turn/start')).toBe(false);
}, 20000);
