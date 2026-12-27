import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { HermesManagedAdapter, hermesCatalogFile, hermesUsage, parseHermesModels } from '../agents/managed/hermes.js';
import { LocalManagedAdapter, localConfigProblem } from '../agents/managed/local.js';
import { RuntimeNotStarted, type RuntimeControl, type RuntimeSink, type RuntimeSpec } from '../agents/managed/contract.js';
import { hermesUsageRow, LocalUsage } from '../platform/local-usage.js';
import { describeAccess, effectiveAccess, permissionOptions, permissionProblem } from '../../shared/access.js';
import { hermesConfigProblem, localRuntimeOf, modelsForAgent, privateModelUrl } from '../../shared/local-runtimes.js';
import type { ManagedConfig } from '../../shared/unified.js';
import type { VersionReport } from '../agents/managed/runtime-versions.js';
import { call, fakeShim, testApp, tmpDir } from './helpers.js';
import { isTestProviderV3Enabled } from '../native-hosts/flags.js';

/**
 * Local · Hermes (WP11b, 2026-11-04, docs/LOCAL-MODELS.md) with a stand-in `hermes acp` speaking ACP in the shapes Hermes'
 * own adapter uses (fixtures/fake-hermes.cjs): start, stream, the model picker, resume by session/load with a model
 * switch, a permission request answered from the Requests panel, refusals by role, cancel mid-turn, the sub-runtime
 * saved and kept, and the usage row. Nothing here starts the real Hermes, reaches its gateway or any model server.
 */
const STAND_IN = path.join(__dirname, 'fixtures', 'fake-hermes.cjs');
const fixture = (name: string) => fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8');
const freePort = () => new Promise<number>((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => resolve(p)); }); });
const wait = async (ok: () => boolean, ms = 60_000) => { const end = Date.now() + ms; while (!ok()) { if (Date.now() > end) throw new Error('timed out'); await new Promise(r => setTimeout(r, 50)); } };

function setup(mode = 'ok') {
  const root = tmpDir('aos-hermes-'), work = path.join(root, 'work'), data = path.join(root, 'data'); fs.mkdirSync(work); fs.mkdirSync(data);
  const adapter = new HermesManagedAdapter({ bin: { path: process.execPath, prefixArgs: [STAND_IN], needsShell: false }, dataDir: data, modelUrl: 'http://192.168.1.50:8080/v1', env: { ...process.env, AOS_FIXTURE_ROOT: root, AOS_HERMES_MODE: mode } });
  const calls = () => fs.existsSync(path.join(root, 'calls.jsonl')) ? fs.readFileSync(path.join(root, 'calls.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l)) : [];
  return { root, work, data, adapter, calls };
}

function recorder(answer?: (r: RuntimeControl) => Parameters<RuntimeControl['respond']>[0] | undefined) {
  const order: string[] = [], events: Array<{ kind: string; text: string; detail?: unknown }> = [], requests: RuntimeControl[] = [];
  let policy: any;
  const sink: RuntimeSink = {
    identityPending: () => { order.push('pending'); },
    identified: (id) => { order.push(`identified:${id}`); },
    binding: (_id, p) => { policy = p; order.push('binding'); },
    stage: (s) => { order.push(s); },
    acknowledged: () => { order.push('ack'); },
    event: (e) => { events.push({ kind: e.kind, text: e.text, detail: e.detail }); },
    messageCompleted: () => undefined,
    request: (r) => { requests.push(r); const a = answer?.(r); if (a) setTimeout(() => void r.respond(a), 20); },
    resolved: () => undefined,
  };
  return { sink, order, events, requests, policy: () => policy, text: () => events.filter(e => e.kind === 'text').map(e => e.text).join('') };
}

const HERMES: ManagedConfig = { model: 'hermes:default', policy: 'review', access: 'standard', network: 'on', localRuntime: 'hermes', trustRuntime: true };
const spec = (cwd: string, extra: Partial<RuntimeSpec> = {}): RuntimeSpec => ({ osId: randomUUID(), actionId: randomUUID(), cwd, text: 'Please review the README.', config: HERMES, protectedRoots: ['C:\\AgenticOS\\data'], ...extra });

describe('Local · Hermes: the sub-runtime rules', () => {
  it('keeps every existing Local agent on Strata and tells the two apart by their configuration', () => {
    expect(localRuntimeOf({})).toBe('strata');
    expect(localRuntimeOf({ localRuntime: 'hermes' })).toBe('hermes');
    // Strata has Standard Local of its own since 2026-11-11 (its command tool, local-command.test.ts); absent, Project Restricted
    expect(effectiveAccess('local', { access: 'standard' })).toBe('standard');
    expect(effectiveAccess('local', { access: undefined })).toBe('restricted');
    expect(effectiveAccess('local', { access: undefined, localRuntime: 'hermes' })).toBe('standard');
    // Strata's rules are unchanged; Hermes has its own
    expect(localConfigProblem({ model: 'strata:qwen', policy: 'review', trustRuntime: true })).toBeUndefined();
    expect(localConfigProblem(HERMES)).toBeUndefined();
    // a Hermes model without localRuntime is read as Strata (in Standard Local since 2026-11-11), and refused for its model
    expect(localConfigProblem({ ...HERMES, localRuntime: undefined })).toMatch(/Choose one of the models your Strata server lists/);
    expect(hermesConfigProblem({ ...HERMES, access: 'restricted' })).toMatch(/only runs in Standard Local/);
    expect(hermesConfigProblem({ ...HERMES, network: 'off' })).toMatch(/only be shown as On/);
    // Within scope and Trusted since 2026-11-10, answered by Agentic OS; Trusted in any role (a reviewer's edits stay refused)
    expect(hermesConfigProblem({ ...HERMES, approvals: 'scoped' })).toBeUndefined();
    expect(hermesConfigProblem({ ...HERMES, approvals: 'trusted' })).toBeUndefined();
    expect(hermesConfigProblem({ ...HERMES, policy: 'workspace', approvals: 'trusted' })).toBeUndefined();
    expect(hermesConfigProblem({ ...HERMES, role: 'test', policy: 'workspace' })).toMatch(/review or edit/);
    // the owner's MCP servers at Read and act since 2026-11-11 (hermes-mcp.test.ts); Read cannot be held
    expect(hermesConfigProblem({ ...HERMES, mcp: ['github'] })).toBeUndefined();
    expect(hermesConfigProblem({ ...HERMES, mcpRead: ['github'] })).toMatch(/can't limit Hermes to reading/);
    expect(hermesConfigProblem({ ...HERMES, model: 'strata:qwen' })).toMatch(/Hermes lists/);
    expect(permissionProblem('local', HERMES, { provider: 'local', mode: 'standard', available: true })).toBeUndefined();
    expect(permissionProblem('local', { ...HERMES, network: undefined }, { provider: 'local', mode: 'standard', available: true })).toMatch(/On/);
  });

  it('shows plainly what is enforced: network only On, approvals answered by Lattice Aspect, approved locations answered as its folder (2026-11-20), unconfined reads', () => {
    const o = permissionOptions('local', 'standard', { provider: 'local', mode: 'standard', available: true });
    expect(o.network.map(c => [c.value, c.available])).toEqual([['off', false], ['ask', false], ['on', true]]);
    expect(o.approvals.map(c => [c.value, c.available])).toEqual([['ask', true], ['scoped', true], ['trusted', true]]);
    expect(o.approvals.find(c => c.value === 'scoped')!.note).toMatch(/Default mode.*inside its folder.*Never Accept Edits, Don't Ask or --yolo/);
    expect(o.approvals.find(c => c.value === 'trusted')!.note).toMatch(/nothing limiting it.*Never --yolo.*In any role, Review included, its requests are answered like the Edit role's, edits included/);
    const trusted = describeAccess({ provider: 'local', config: { ...HERMES, policy: 'workspace', approvals: 'trusted' }, cwd: 'C:\\w' });
    expect(trusted).toMatchObject({ approvals: 'trusted', approvalsDetail: expect.stringMatching(/The app says yes, once each, to every request Hermes sends/), enforcement: expect.stringMatching(/the app says yes, once each, to every request it sends \(Trusted\)/) });
    expect(describeAccess({ provider: 'local', config: { ...HERMES, policy: 'workspace', approvals: 'scoped' }, cwd: 'C:\\w' }).limits.join(' ')).toMatch(/paths Hermes names.*a move that doesn't say where it goes, waits for you/);
    // review of 2026-11-10: the vault and the protected folders stay refused under both, and a command it runs unasked is not checked
    expect(o.approvals.find(c => c.value === 'trusted')!.note).toMatch(/the app's protected folders is still refused, and in your notes folder too unless you let your agents change your notes/);
    expect(trusted.enforcement).toMatch(/Whatever its approvals, the app refuses any request that names a path in your notes folder or its protected folders/);
    expect(trusted.limits.join(' ')).toMatch(/a command it runs without asking isn't kept out of your notes folder or the protected folders/);
    expect(trusted.network).toBe('on');
    expect(o.locations).toMatchObject({ read: true, write: true, note: expect.stringMatching(/requests in these folders like requests in its own folder/) });
    expect(permissionOptions('local', 'restricted').network.find(c => c.value === 'off')?.available).toBe(true);
    const card = describeAccess({ provider: 'local', config: { ...HERMES, policy: 'workspace' }, cwd: 'C:\\w' });
    expect(card).toMatchObject({ mode: 'standard', reads: 'account', network: 'on' });
    expect(card.limits.join(' ')).toMatch(/Nothing limits it/);
    expect(card.approvalsDetail).toMatch(/Hermes approvals setting/);
  });

  it('accepts a model server on this PC or Robin\'s own LAN only (2026-11-04), never a public host', () => {
    expect(privateModelUrl('http://192.168.1.50:8080/v1/')).toBe('http://192.168.1.50:8080/v1');
    expect(privateModelUrl('http://127.0.0.1:8081/v1')).toBe('http://127.0.0.1:8081/v1');
    expect(privateModelUrl('http://10.0.0.5:8080')).toBe('http://10.0.0.5:8080');
    expect(privateModelUrl('http://172.20.1.1:8080')).toBe('http://172.20.1.1:8080');
    for (const bad of ['http://8.8.8.8:8080', 'https://api.example.com/v1', 'http://172.32.0.1', 'http://user:pw@192.168.1.2', 'file:///c:/x', 42]) expect(privateModelUrl(bad)).toBeUndefined();
  });

  it('reads Hermes\' model picker and usage counters, dropping malformed entries', () => {
    expect(parseHermesModels({ availableModels: [{ modelId: 'custom:a', name: 'A' }, { modelId: 'custom:a' }, { modelId: 'has space' }, { name: 'x' }, { modelId: 'b' }], currentModelId: 'b' })).toEqual({ models: [{ id: 'custom:a', name: 'A' }, { id: 'b', name: 'b' }], current: 'b' });
    expect(parseHermesModels({ models: [] })).toBeUndefined();
    expect(hermesUsage({ inputTokens: 5, outputTokens: 2, thoughtTokens: null, note: 'x' })).toEqual({ inputTokens: 5, outputTokens: 2 });
    expect(hermesUsage(null)).toBeUndefined();
  });
});

describe('Local · Hermes with a stand-in hermes acp', () => {
  it('offers only models for the bound runtime, including legacy Strata conversations', () => {
    const rows = ['strata:ember', 'hermes:default', 'hermes:custom:ember'].map(id => ({ id, label: id, images: false, efforts: [] }));
    expect(modelsForAgent(rows, 'local', localRuntimeOf({ localRuntime: 'hermes' }))).toEqual(rows.slice(1));
    expect(modelsForAgent(rows, 'local', localRuntimeOf({}))).toEqual([rows[0]]);
    expect(modelsForAgent(rows, 'codex', 'strata')).toBe(rows);
  });

  it('keeps the profile default available when the saved list is unreadable or malformed', async () => {
    const { data, adapter } = setup();
    const file = hermesCatalogFile(data);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    for (const broken of ['{', '{}', '{"models":null}', '{"models":{}}', '{"models":[null,{"id":false}]}']) {
      fs.writeFileSync(file, broken);
      expect((await adapter.models()).map(m => m.id)).toEqual(['hermes:default']);
      expect(fs.readFileSync(file, 'utf8')).toBe(broken);
    }
    fs.writeFileSync(file, JSON.stringify({ current: 'old', models: [
      { id: 'default', name: 'Wrong default' }, null, { id: 'has space' }, { id: 'custom:ember', name: ' Ember ' }, { id: 'custom:ember', name: 'Twice' },
    ] }));
    const rows = await adapter.models();
    expect(rows.map(m => m.id)).toEqual(['hermes:default', 'hermes:custom:ember']);
    expect(rows[0].label).toBe('Hermes · your Hermes default model');
    expect(rows[1].label).toBe('Hermes · Ember');
  });

  it('opens a session in Default mode, streams the reply, records the picker, then resumes with session/load and a model switch', async () => {
    const { work, data, adapter, calls } = setup();
    expect(await adapter.models()).toEqual([{ id: 'hermes:default', label: 'Hermes · your Hermes default model', efforts: [], images: false }]);
    const r = recorder();
    const handle = adapter.start(spec(work), r.sink);
    try { expect(await handle.done).toMatchObject({ state: 'finished' }); } finally { await handle.close(); }
    const id = r.order.find(o => o.startsWith('identified:'))!.slice(11);
    expect(id).toMatch(/^20261104_[0-9a-f]{12}$/);
    expect(r.order.slice(0, 6)).toEqual(['preflight', 'pending', `identified:${id}`, 'binding', 'ready', 'submission-begun']);
    expect(r.order).toContain('ack');
    expect(r.policy()).toMatchObject({ runtime: { access: 'standard', localRuntime: 'hermes', reportedMode: 'default', model: 'custom:qwen3.8-27b-q6', modelServer: 'http://192.168.1.50:8080/v1', mcpServers: [] }, verified: 'fixture-tested' });
    expect(r.policy().version).toMatch(/hermes-agent 0\.22\.5/);
    expect(r.text()).toBe('Hermes stand-in: turn 1 on custom:qwen3.8-27b-q6 heard 25 characters.');
    expect(r.events.some(e => e.kind === 'tool' && e.text === 'read_file: README.md')).toBe(true);
    expect(r.events.find(e => e.kind === 'usage' && e.text === 'Hermes usage report')?.detail).toEqual({ inputTokens: 1200, outputTokens: 34, totalTokens: 1234, cachedReadTokens: 1100 });
    const launch = calls()[0];
    expect(launch.args).toEqual(['acp']);
    expect(calls().find(c => c.initialize).initialize.clientCapabilities).toEqual({ fs: { readTextFile: false, writeTextFile: false }, terminal: false });
    expect(calls().find(c => c.new).new).toEqual({ cwd: work, mcpServers: [] });
    // Hermes' own picker is kept for the next catalog (no session is opened just to list models)
    expect(JSON.parse(fs.readFileSync(hermesCatalogFile(data), 'utf8'))).toMatchObject({ current: 'custom:qwen3.8-27b-q6', models: [{ id: 'custom:qwen3.8-27b-q6' }, { id: 'strata-r9700:qwen3.8-flash-next-iq3_xxs' }] });
    expect((await adapter.models()).map(m => m.id)).toEqual(['hermes:default', 'hermes:custom:qwen3.8-27b-q6', 'hermes:strata-r9700:qwen3.8-flash-next-iq3_xxs']);

    // resume: the same session through session/load, switched to the other model; the replayed history is not the reply
    const r2 = recorder();
    const again = adapter.start(spec(work, { nativeId: id, config: { ...HERMES, model: 'hermes:strata-r9700:qwen3.8-flash-next-iq3_xxs', policy: 'workspace' } }), r2.sink);
    try { expect(await again.done).toMatchObject({ state: 'finished' }); } finally { await again.close(); }
    expect(r2.order).not.toContain('pending');
    expect(calls().find(c => c.load).load).toEqual({ sessionId: id, cwd: work, mcpServers: [] });
    expect(calls().find(c => c.setModel).setModel).toEqual({ sessionId: id, modelId: 'strata-r9700:qwen3.8-flash-next-iq3_xxs' });
    expect(r2.text()).toBe('Hermes stand-in: turn 2 on strata-r9700:qwen3.8-flash-next-iq3_xxs heard 25 characters.');
    expect(r2.text()).not.toContain('REPLAYED');

    // a model Hermes does not list is refused before anything is sent
    const r3 = recorder();
    const h3 = adapter.start(spec(work, { nativeId: id, config: { ...HERMES, model: 'hermes:custom:gone' } }), r3.sink);
    const out = await h3.done; await h3.close();
    expect(out).toMatchObject({ state: 'failed' }); expect(out.error).toMatch(/does not list the model custom:gone/);
    expect(r3.order).not.toContain('submission-begun');
  }, 90_000);

  it('puts an edit and a command Hermes asks about in front of the person and passes back one-time answers only', async () => {
    const { work, adapter, calls } = setup();
    const r = recorder(() => ({ decision: 'allow-once' }));
    const handle = adapter.start(spec(work, { text: 'Please [edit] the README and [ask] to run the tests.', config: { ...HERMES, policy: 'workspace' } }), r.sink);
    try { expect(await handle.done).toMatchObject({ state: 'finished' }); } finally { await handle.close(); }
    expect(r.requests.map(q => q.title)).toEqual(['Hermes: Run tests: npm test', 'Hermes: Edit README.md']);
    expect(r.requests[0]).toMatchObject({ kind: 'approval', itemId: 'perm-check-execute', decisions: ['allow-once', 'deny', 'cancel'], scope: work });
    expect(r.requests[0]!.detail).toMatch(/runs as you/);
    // never allow_session or allow_always: those would keep a grant in Hermes
    expect(calls().filter(c => c.permission).map(c => c.answer)).toEqual([{ outcome: { outcome: 'selected', optionId: 'allow_once' } }, { outcome: { outcome: 'selected', optionId: 'allow_once' } }]);
    expect(r.text()).toContain('Edit README.md was approved.');

    const denied = recorder(() => ({ decision: 'deny' }));
    const h2 = adapter.start(spec(work, { text: 'Please [edit] again.', config: { ...HERMES, policy: 'workspace' } }), denied.sink);
    try { await h2.done; } finally { await h2.close(); }
    expect(calls().filter(c => c.permission).pop().answer).toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } });
    expect(denied.text()).toContain('was not approved');
  }, 90_000);

  it('Within scope and Trusted (2026-11-10): Lattice Aspect answers with a one-time yes itself, Hermes staying in its Default mode', async () => {
    const { work, adapter, calls } = setup();
    const scoped = recorder(() => ({ decision: 'deny' }));
    const h1 = adapter.start(spec(work, { text: 'Please [edit] the README and [ask] to run the tests.', config: { ...HERMES, policy: 'workspace', approvals: 'scoped' } }), scoped.sink);
    try { expect(await h1.done).toMatchObject({ state: 'finished' }); } finally { await h1.close(); }
    // the command still reaches the person (denied here); the edit inside its folder is approved by Agentic OS
    expect(scoped.requests.map(q => q.title)).toEqual(['Hermes: Run tests: npm test']);
    expect(calls().filter(c => c.permission).map(c => [c.permission, c.answer.outcome.optionId])).toEqual([['execute', 'deny'], ['edit', 'allow_once']]);
    expect(scoped.policy()).toMatchObject({ runtime: { approvals: 'scoped', reportedMode: 'default' } });
    const trusted = recorder(() => ({ decision: 'deny' }));
    const h2 = adapter.start(spec(work, { text: 'Please [edit] the README and [ask] to run the tests.', config: { ...HERMES, policy: 'workspace', approvals: 'trusted' } }), trusted.sink);
    try { expect(await h2.done).toMatchObject({ state: 'finished' }); } finally { await h2.close(); }
    expect(trusted.requests).toEqual([]);
    // one-time answers only: never allow_session or allow_always, whose grants Hermes would keep
    expect(calls().filter(c => c.permission).slice(-2).map(c => c.answer.outcome.optionId)).toEqual(['allow_once', 'allow_once']);
    expect(trusted.policy()).toMatchObject({ runtime: { approvals: 'trusted', reportedMode: 'default' } });
    // a Trusted reviewer (2026-11-10) is accepted, and since 2026-11-12 it is answered as its Edit role is (the owner: every tool
    // in every role): its edit and its command get the same one-time yes, nothing asks, nothing is refused for its role
    expect(hermesConfigProblem({ ...HERMES, approvals: 'trusted' })).toBeUndefined();
    const reviewer = recorder(() => ({ decision: 'deny' }));
    const h3 = adapter.start(spec(work, { text: 'Please [edit] the README and [ask] to run the tests.', config: { ...HERMES, approvals: 'trusted' } }), reviewer.sink);
    try { expect(await h3.done).toMatchObject({ state: 'finished' }); } finally { await h3.close(); }
    expect(reviewer.requests).toEqual([]);
    expect(calls().filter(c => c.permission).slice(-2).map(c => c.answer.outcome.optionId)).toEqual(['allow_once', 'allow_once']);
    expect(reviewer.policy()).toMatchObject({ runtime: { approvals: 'trusted', editsRefused: false } });
    expect(reviewer.events.some(e => e.kind === 'diagnostic' && /Review role/.test(e.text))).toBe(false);
  }, 90_000);

  it('refuses an edit or a command for a reviewer without asking anyone', async () => {
    const { work, adapter, calls } = setup();
    const r = recorder(() => ({ decision: 'allow-once' }));
    const handle = adapter.start(spec(work, { text: 'Please [edit] the README and [ask] to run the tests.' }), r.sink);
    try { await handle.done; } finally { await handle.close(); }
    expect(r.requests).toEqual([]);
    expect(calls().filter(c => c.permission).map(c => c.answer.outcome.optionId)).toEqual(['deny', 'deny']);
    expect(r.events.some(e => e.kind === 'diagnostic' && /Review role/.test(e.text))).toBe(true);
  }, 90_000);

  it('cancels a running turn with session/cancel and reports it interrupted', async () => {
    const { work, adapter, calls } = setup();
    const r = recorder();
    const handle = adapter.start(spec(work, { text: 'Talk for a while [slow].' }), r.sink);
    try {
      await wait(() => r.text().includes('2 '));
      expect(await handle.interrupt()).toMatch(/stopped the turn/);
      expect(await handle.done).toMatchObject({ state: 'interrupted' });
    } finally { await handle.close(); }
    expect(calls().some(c => c.cancel)).toBe(true);
    expect(r.text()).not.toContain('heard');
  }, 90_000);

  it('a cooperative interrupt (Pause everything\'s cancel level, upgrade plan 1.2) sends session/cancel and answers at once, without the wait that ends its viewer process', async () => {
    const { work, adapter, calls } = setup();
    const r = recorder();
    const handle = adapter.start(spec(work, { text: 'Talk for a while [slow].' }), r.sink);
    try {
      await wait(() => r.text().includes('2 '));
      expect(handle.cooperativeStop).not.toBe(false);
      expect(await handle.interrupt({ cooperative: true })).toMatch(/was asked to stop the turn/);
      expect(await handle.done).toMatchObject({ state: 'interrupted' });
    } finally { await handle.close(); }
    expect(calls().some(c => c.cancel)).toBe(true);
    expect(r.text()).not.toContain('heard');
  }, 90_000);

  it('sends nothing when Hermes reports Don\'t Ask, another protocol or is another program', async () => {
    for (const [mode, why] of [['unsafe', /dont_ask/], ['badproto', /protocol 2/], ['other', /did not identify itself as hermes-agent/]] as const) {
      const { work, adapter, calls } = setup(mode);
      const r = recorder();
      const handle = adapter.start(spec(work), r.sink);
      const result = await handle.done; await handle.close();
      expect(result.state).toBe('failed');
      expect(result.error).toMatch(why);
      expect(r.order).not.toContain('submission-begun');
      expect(calls().filter(c => 'prompt' in c)).toEqual([]);
    }
  }, 90_000);

  it('refuses configurations it cannot enforce before anything starts, and says when Hermes is missing', async () => {
    const { work, adapter, data } = setup();
    expect(() => adapter.start(spec(work, { config: { ...HERMES, access: 'restricted' } }), recorder().sink)).toThrow(RuntimeNotStarted);
    expect(() => adapter.start(spec(work, { images: ['a.png'] }), recorder().sink)).toThrow(/images/);
    expect(() => adapter.start(spec(work, { nativeId: 'bad id!' }), recorder().sink)).toThrow(/not valid/);
    const missing = new HermesManagedAdapter({ bin: path.join(data, 'no-hermes.exe'), dataDir: data });
    expect(await missing.access()).toEqual([{ provider: 'local', mode: 'standard', available: false, reason: expect.stringMatching(/was not found on this PC/) }]);
    await expect(missing.models()).rejects.toThrow(/not found/);
  });
});

describe('Local · Hermes through the service and the usage list', () => {
  it('offers Strata and Hermes in the Local catalog, saves the sub-runtime, runs a turn with a request answered, keeps the sub-runtime and adds the Hermes usage row', async () => {
    const { ctx, app, root, config } = testApp();
    // a closed port: the Strata half must not reach the owner’s real Strata server
    config.local = { strataUrl: `http://127.0.0.1:${await freePort()}`, keyEnv: 'AOS_TEST_NO_KEY', configured: false, hermesModelUrl: 'http://192.168.1.50:8080/v1' };
    config.providers.hermesBinary = fakeShim(path.join(root, 'bin'), 'hermes', fixture('fake-hermes.cjs'));
    const managed = ctx.agents.managed!;
    const catalog = await managed.catalog('local');
    expect(catalog.unavailable).toBeUndefined();
    expect(catalog.subRuntimes).toEqual([{ id: 'strata', label: 'Strata', available: false, reason: expect.stringMatching(/Strata is not running/) }, { id: 'hermes', label: 'Hermes', available: true }]);
    expect(catalog.models.map(m => m.id)).toEqual(['hermes:default']);
    expect((await managed.accessModes('local')).map(m => [m.mode, m.available])).toEqual([['restricted', true], ['standard', true]]);

    const s = managed.create({ idempotencyKey: 'hermes-create-0001', provider: 'local', title: 'Hermes editor', config: { ...HERMES, policy: 'workspace' } });
    expect(managed.get(s.id).config).toMatchObject({ localRuntime: 'hermes', access: 'standard', network: 'on', model: 'hermes:default' });
    await managed.send(s.id, { idempotencyKey: 'hermes-send-0001', text: 'Please [edit] the README.' });
    await wait(() => managed.snapshot(s.id).requests.some(q => q.state === 'pending'));
    const pending = managed.snapshot(s.id).requests.find(q => q.state === 'pending')!;
    expect(pending).toMatchObject({ kind: 'approval', title: 'Hermes: Edit README.md' });
    await managed.answer(pending.id, pending.binding, { decision: 'allow-once' });
    await wait(() => managed.get(s.id).execution === 'finished');
    expect(managed.snapshot(s.id).events.filter(e => e.kind === 'text').map(e => e.text).join('')).toContain('Edit README.md was approved.');
    expect(managed.get(s.id).binding.nativeId).toMatch(/^20261104_/);
    // The ACP response populated the picker during this turn. A cached default-only list must not hide it.
    const discovered = await managed.catalog('local');
    expect(discovered.models.map(m => m.id)).toEqual(['hermes:default', 'hermes:custom:qwen3.8-27b-q6', 'hermes:strata-r9700:qwen3.8-flash-next-iq3_xxs']);
    if (isTestProviderV3Enabled()) {
      expect(managed.providerV3?.getRoutingStats().turnsStarted).toBeGreaterThanOrEqual(1);
      expect(managed.providerV3?.getRoutingStats().byProvider.local?.turnsCompleted).toBeGreaterThanOrEqual(1);
      expect(managed.providerV3?.getRoutingStats().controlsAnswered).toBeGreaterThanOrEqual(1);
      const sendAction = managed.snapshot(s.id).actions.find((a) => a.kind === 'send');
      expect((sendAction as { handledBy?: string } | undefined)?.handledBy).toBe('provider-v3');
    }
    // the sub-runtime is the agent's harness: it never changes on an existing agent
    expect(() => managed.configure(s.id, managed.get(s.id).configVersion, { model: 'strata:x', policy: 'workspace', trustRuntime: true })).toThrow(/stays on Strata or Hermes/);
    // Strata's rules still refuse a Hermes-looking configuration without the field
    expect(() => managed.create({ idempotencyKey: 'hermes-create-0002', provider: 'local', config: { ...HERMES, localRuntime: undefined } })).toThrow();

    const usage = await call(app, 'GET', '/api/platform/usage');
    expect(usage.json.crew.find((r: { id: string }) => r.id === 'local-hermes')).toMatchObject({ name: 'Local · Hermes', state: 'observed', scope: 'Hermes on this PC, calling its model at http://192.168.1.50:8080/v1', notes: ['local · no quota', 'last turn: custom:qwen3.8-27b-q6 · 1,200 input · 34 output · 1,234 total tokens · 1,100 cached'] });
    // no Strata agent and Strata not set up: no Strata row
    expect(usage.json.crew.some((r: { id: string }) => r.id === 'local')).toBe(false);
    const connected = await call(app, 'GET', '/api/platform/usage/connected');
    expect(connected.json.agents.find((a: { id: string }) => a.id === 'local-hermes')).toMatchObject({ name: 'Local · Hermes' });
  }, 120_000);

  it('names each row for its sub-runtime and reports only what was reported', async () => {
    expect(hermesUsageRow(undefined)).toMatchObject({ id: 'local-hermes', name: 'Local · Hermes', state: 'unknown', notes: ['Hermes has not reported a turn yet', 'local · no quota'] });
    const dir = tmpDir('aos-hermes-usage-');
    const off = new LocalUsage(() => ({ strataUrl: 'http://127.0.0.1:1', keyEnv: 'X', configured: false }), () => false, {}, { dataDir: dir, inUse: () => false });
    expect(off.hermesRow()).toBeUndefined();
    const on = new LocalUsage(() => ({ strataUrl: 'http://127.0.0.1:1', keyEnv: 'X', configured: false }), () => false, {}, { dataDir: dir, inUse: () => true });
    expect(on.hermesRow()).toMatchObject({ state: 'unknown' });
    expect(new LocalManagedAdapter({ url: 'http://127.0.0.1:1', keyEnv: 'X', dataDir: dir }).hermes()).toBeInstanceOf(HermesManagedAdapter);
  });
});

describe('Local · Hermes: what it reports, read every turn (2026-11-11)', () => {
  it('reports the release its ACP answer gave once the input has gone, for the shared record of versions seen', async () => {
    const { work, adapter } = setup();
    const r = recorder(), versions: VersionReport[] = [];
    const handle = adapter.start(spec(work), { ...r.sink, runtimeVersion: (v) => { versions.push(v); r.order.push('version'); } });
    try { expect(await handle.done).toMatchObject({ state: 'finished' }); } finally { await handle.close(); }
    expect(versions).toEqual([{ runtime: 'local-hermes', binary: STAND_IN, version: '0.22.5' }]);
    expect(r.order.indexOf('version')).toBeGreaterThan(r.order.indexOf('submission-begun'));
  }, 90_000);

  it('a change to another mode, reported mid-turn, stops the turn', async () => {
    const { work, adapter, calls } = setup();
    const r = recorder();
    const handle = adapter.start(spec(work, { text: 'Please review [switch].' }), r.sink);
    try { expect(await handle.done).toMatchObject({ state: 'interrupted', error: expect.stringMatching(/switched to mode "accept_edits" during the turn; only its Default mode \(ask before edits\) is used here, so the turn was stopped/) }); } finally { await handle.close(); }
    expect(calls().some((c) => c.cancel)).toBe(true);
    expect(r.events.some((e) => e.kind === 'diagnostic' && /switched to mode "accept_edits"/.test(e.text))).toBe(true);
    expect(r.text()).not.toContain('heard');
  }, 90_000);
});
