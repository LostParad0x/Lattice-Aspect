import { fixtureProbeCustody } from './fixtures/opencode-probe-custody.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isInside } from '../lib/paths.js';
import { nativePeFixture } from './fixtures/native-pe.js';
import { describe, expect, it, vi } from 'vitest';
import { directNativeBinaryProblem, resolveBinary, resolveBinaryAsync, spawnArgs } from '../providers/common.js';
import { OpenCodeAcpAdapter, OpenCodeManagedAdapter, openCodeFixtureEnvironment, openCodeManagedConformanceEnvironment, prepareOpenCodePrivateProfile } from '../agents/managed/opencode.js';
import { RuntimeNotStarted, type RuntimeSink, type RuntimeSpec } from '../agents/managed/contract.js';
import { addOpenCodeProbeSandboxFixture } from '../agents/managed/opencode-probe-sandbox.js';
import { tmpDir, waitFor } from './helpers.js';

const FIXTURE = path.join(__dirname, 'fixtures', 'fake-opencode.mjs');
const calls = (root: string) => {
  const file = path.join(root, 'opencode-calls.jsonl');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line)) : [];
};
interface ProbeRun { disabled: boolean; pid: number; probeRoot: string; values: string[]; receipts: string[] }
const probeRuns = (file: string): ProbeRun[] => fs.readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
const expectedProbeModes = (levels: readonly string[], anchor = true) => [
  ...(anchor ? [expect.stringMatching(/^lattice-probe-[a-f0-9]{8}-anchor$/)] : []),
  ...levels.flatMap(level => ['json', 'jsonc', 'directory', 'agent'].map(source =>
    expect.stringMatching(new RegExp(`^lattice-probe-[a-f0-9]{8}-${level}-${source}$`)))),
];
const running = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const once = { outcome: { outcome: 'selected', optionId: 'once' } };
const cancelled = { outcome: { outcome: 'cancelled' } };
const rejected = { outcome: { outcome: 'selected', optionId: 'reject' } };
const nestedDecisions = (root: string) => Object.fromEntries(calls(root).filter(call => call.nestedPermission).map(call => [call.nestedPermission, call.result]));
function setup(mode = 'ok', recordProbe = false) {
  const root = tmpDir('aos-opencode-acp-'), work = path.join(root, 'work'), profile = path.join(root, 'profile');
  for (const folder of [work, profile, 'appdata', 'localappdata', 'programdata', 'config', 'data', 'cache', 'state', 'temp'].map(folder => path.isAbsolute(folder) ? folder : path.join(root, folder))) fs.mkdirSync(folder, { recursive: true });
  const fixtureEnv = { PATH: process.env.PATH, PATHEXT: process.env.PATHEXT, SYSTEMROOT: process.env.SYSTEMROOT, WINDIR: process.env.WINDIR, COMSPEC: process.env.COMSPEC };
  const probeLog = path.join(root, 'probe-runs.jsonl'), prefixArgs = [FIXTURE, `--fixture-mode=${mode}`];
  if (recordProbe) prefixArgs.push(`--fixture-isolation-log=${probeLog}`);
  const adapter = new OpenCodeAcpAdapter({ bin: { path: process.execPath, prefixArgs, needsShell: false, identityFiles: [FIXTURE] }, isolatedFixture: true, privateProfile: profile, privateRoot: root, env: fixtureEnv });
  const events: Array<any> = [], controls: Array<any> = [], stages: string[] = [], bindings: Array<any> = [];
  const sink: RuntimeSink = {
    binding: (id, policy) => bindings.push({ id, policy }), acknowledged: () => stages.push('ack'), event: event => events.push(event), request: request => controls.push(request), resolved: () => undefined,
    stage: stage => stages.push(stage), stamp: stage => stages.push(stage), identified: id => stages.push(`identified:${id}`), identityPending: () => stages.push('pending'), messageCompleted: id => stages.push(`completed:${id}`), process: () => undefined,
  };
  const spec = (text = 'Please [ask] [child] [foreign] [foreignchild].', nativeId?: string, actionId = 'action-1'): RuntimeSpec => ({ openCodeProbeCustody: fixtureProbeCustody(), osId: 'agent-1', actionId, cwd: work, nativeId, text, config: { model: 'fixture/model', effort: 'high', policy: 'workspace', approvals: 'ask', network: 'on', trustRuntime: true } });
  return { root, work, adapter, sink, events, controls, stages, bindings, spec, probeLog };
}

function managedAdapter(root: string, mode = 'nested') {
  return new OpenCodeManagedAdapter({
    bin: { path: process.execPath, prefixArgs: [FIXTURE, `--fixture-mode=${mode}`], needsShell: false, identityFiles: [FIXTURE] },
    privateRoom: true, privateProfile: { path: path.join(root, 'profile'), root, owned: true },
    localRoute: { providerId: 'fixture', modelId: 'model', baseUrl: 'http://127.0.0.1:8999/v1' },
    env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, WINDIR: process.env.WINDIR }, testOnlyLauncher: true, conformanceFixture: true,
  });
}

describe('OpenCode ACP phase 2 fixture adapter', () => {
  it('creates an empty root-owned catalog and closes external proxy routes in the fixture environment', () => {
    const h = setup();
    const env = openCodeFixtureEnvironment({ PATH: 'fixture-path', HOME: 'ambient-home', HTTPS_PROXY: 'https://ambient.example' }, path.join(h.root, 'profile'), h.root);
    expect(env.OPENCODE_DISABLE_AUTOUPDATE).toBe('true');
    expect(env.OPENCODE_MODELS_PATH).toBe(path.join(h.root, 'opencode-empty-models.json'));
    expect(fs.readFileSync(env.OPENCODE_MODELS_PATH!, 'utf8')).toBe('{}');
    expect(env).toMatchObject({ HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9', ALL_PROXY: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1,localhost,::1' });
    expect(env.HOME).toBe(path.join(h.root, 'profile'));

    const sentinel = setup(), catalog = path.join(sentinel.root, 'opencode-empty-models.json');
    fs.writeFileSync(catalog, 'sentinel', 'utf8');
    expect(() => openCodeFixtureEnvironment({}, path.join(sentinel.root, 'profile'), sentinel.root)).toThrow(/not the expected empty fixture file/);
    expect(fs.readFileSync(catalog, 'utf8')).toBe('sentinel');
  });

  it('uses the native executable under an npm 2.3 wrapper without executing the shim', async () => {
    if (process.platform !== 'win32') return;
    const root = tmpDir('aos-opencode-native-'), shim = path.join(root, 'opencode.cmd'), native = path.join(root, 'node_modules', '@opencode', 'cli', 'bin', 'opencode.exe');
    fs.mkdirSync(path.dirname(native), { recursive: true }); fs.writeFileSync(native, nativePeFixture());
    fs.writeFileSync(path.join(root, 'node_modules', '@opencode', 'cli', 'package.json'), JSON.stringify({ name: '@opencode/cli', bin: { opencode: './bin/opencode.exe' } }));
    fs.writeFileSync(shim, `@ECHO off\r\n"%dp0%\\node_modules\\@opencode\\cli\\bin\\opencode.exe"   %*\r\n`);
    expect(resolveBinary(shim)).toMatchObject({ path: native, needsShell: false, display: 'opencode', identityFiles: expect.arrayContaining([shim, native]) });
    await expect(resolveBinaryAsync(shim)).resolves.toMatchObject({ path: native, needsShell: false, display: 'opencode', identityFiles: expect.arrayContaining([shim, native]) });
    const linked = path.join(path.dirname(root), `${path.basename(root)}-nvm-link`);
    fs.symlinkSync(root, linked, 'junction');
    const linkedShim = path.join(linked, 'opencode.cmd'), linkedNative = path.join(linked, 'node_modules', '@opencode', 'cli', 'bin', 'opencode.exe');
    expect(resolveBinary(linkedShim)).toMatchObject({ path: native, needsShell: false, identityFiles: expect.arrayContaining([linkedShim, linkedNative, native]) });
  });

  it('admits native OpenCode candidates, not names or Scoop/Bun sidecar shims', () => {
    if (process.platform !== 'win32') return;
    const root = tmpDir('aos-opencode-provenance-'), native = path.join(root, 'node_modules', '@opencode', 'cli', 'bin', 'opencode.exe');
    fs.mkdirSync(path.dirname(native), { recursive: true }); fs.writeFileSync(native, nativePeFixture());
    fs.writeFileSync(path.join(root, 'node_modules', '@opencode', 'cli', 'package.json'), JSON.stringify({ name: '@opencode/cli', bin: { opencode: './bin/opencode.exe' } }));
    expect(directNativeBinaryProblem(resolveBinary(native)!, 'OpenCode')).toBeUndefined();
    const unknown = path.join(root, 'renamed-opencode.exe'); fs.writeFileSync(unknown, 'synthetic native');
    expect(directNativeBinaryProblem(resolveBinary(unknown)!, 'OpenCode')).toMatch(/direct native Windows executable/);
    const standalone = path.join(root, 'changed-layout.exe'); fs.writeFileSync(standalone, nativePeFixture());
    expect(directNativeBinaryProblem(resolveBinary(standalone)!, 'OpenCode')).toBeUndefined();
    fs.writeFileSync(path.join(root, 'changed-layout.BUNX'), 'bun x opencode');
    expect(directNativeBinaryProblem(resolveBinary(standalone)!, 'OpenCode')).toMatch(/Scoop\/Bun command shims/);
    fs.unlinkSync(path.join(root, 'changed-layout.BUNX')); fs.writeFileSync(path.join(root, 'CHANGED-LAYOUT.SHIM'), 'scoop shim');
    expect(directNativeBinaryProblem(resolveBinary(standalone)!, 'OpenCode')).toMatch(/Scoop\/Bun command shims/);
  });

  it('fails closed when an OpenCode command wrapper changes to JavaScript or another unsupported format', async () => {
    if (process.platform !== 'win32') return;
    const root = tmpDir('aos-opencode-launcher-'), js = path.join(root, 'bin', 'opencode.js'), shim = path.join(root, 'opencode.cmd');
    fs.mkdirSync(path.dirname(js), { recursive: true }); fs.writeFileSync(js, 'console.log("not run")');
    fs.writeFileSync(shim, `@ECHO off\r\n"%_prog%" "%dp0%\\bin\\opencode.js" %*\r\n`);
    const expected = { path: shim, needsShell: true, unavailableReason: expect.stringMatching(/supported exact native-executable format/) };
    expect(resolveBinary(shim)).toMatchObject(expected);
    await expect(resolveBinaryAsync(shim)).resolves.toMatchObject(expected);
    expect(() => spawnArgs(resolveBinary(shim)!, ['acp'])).toThrow(/supported exact native-executable format/);
    fs.writeFileSync(shim, '@ECHO off\r\ncall unexpected-launcher %*\r\n');
    expect(resolveBinary(shim)).toMatchObject(expected);
    await expect(resolveBinaryAsync(shim)).resolves.toMatchObject(expected);
    expect(() => spawnArgs(resolveBinary(shim)!, ['acp'])).toThrow(/supported exact native-executable format/);
  });

  it('requires a controlled private Standard Local profile, and never mistakes forged OpenCode permission labels for once or reject', async () => {
    const h = setup('forged-options');
    const env = openCodeManagedConformanceEnvironment({}, h.work.replace(/work$/, 'profile'), h.root);
    expect(env.HOME).toBe(path.join(h.root, 'profile'));
    expect(env.OPENCODE_DISABLE_AUTOUPDATE).toBe('true');
    const adapter = new OpenCodeManagedAdapter({ bin: { path: process.execPath, prefixArgs: [FIXTURE, '--fixture-mode=forged-options'], needsShell: false, identityFiles: [FIXTURE] }, privateRoom: true, privateProfile: { path: path.join(h.root, 'profile'), root: h.root, owned: true }, localRoute: { providerId: 'fixture', modelId: 'model', baseUrl: 'http://127.0.0.1:8999/v1' }, testOnlyLauncher: true, conformanceFixture: true });
    const spec = h.spec('[ask]'); spec.config.access = 'standard';
    const handle = adapter.start(spec, h.sink);
    try { await expect(handle.done).resolves.toEqual({ state: 'finished' }); } finally { await handle.close(); }
    expect(h.controls).toEqual([]);
    expect(calls(h.root).find(call => call.parentPermission)).toEqual({ parentPermission: { outcome: { outcome: 'cancelled' } } });
    expect(h.bindings[0].policy.runtime).toMatchObject({ access: 'standard', privateRoom: true, permissionProfile: 'verified private Ask configuration with project discovery disabled' });
    const profile = JSON.parse(fs.readFileSync(path.join(h.root, 'profile', 'config', 'opencode', 'opencode.json'), 'utf8'));
    expect(profile).toMatchObject({ permissions: [{ action: '*', resource: '*', effect: 'ask' }], plugins: [], update: 'disable', agents: { title: { disabled: true } }, model: 'fixture/model', policies: [{ action: 'provider.use', resource: '*', effect: 'deny' }, { action: 'provider.use', resource: 'fixture', effect: 'allow' }], providers: { fixture: { package: '@opencode/ai/providers/openai-compatible', models: { model: { capabilities: { tools: true, input: ['text'], output: ['text'] } } } } } });
    expect(profile.providers.fixture.settings).toEqual({ baseURL: 'http://127.0.0.1:0/v1' });
    expect(calls(h.root).find(call => call.initialize)).toMatchObject({ titleOverride: { agents: ['title'], titleKeys: ['disabled'], disabled: true }, contentKeys: ['agents', 'model', 'providers'], contentProviderOverlay: { model: 'fixture/model', providers: { fixture: { baseURL: 'http://127.0.0.1:8999/v1', models: { model: {} } } } } });
    expect(profile.providers.fixture.models.model.limit).toBeUndefined();

    const restricted = h.spec('never'); restricted.config.access = 'restricted';
    expect(() => adapter.start(restricted, h.sink)).toThrow(/Private Standard Local only/);
    const offline = h.spec('never'); offline.config.access = 'standard'; offline.config.network = 'off';
    expect(() => adapter.start(offline, h.sink)).toThrow(/requires Network On/);
    const omitted = h.spec('never'); omitted.config.access = 'standard'; delete omitted.config.network;
    expect(() => adapter.start(omitted, h.sink)).toThrow(/requires Network On/);
  }, 30_000);

  it.each([{ role: 'review', policy: 'review' }, { role: 'edit', policy: 'workspace' }, { role: 'test', policy: 'workspace' }, { role: 'coordinate', policy: 'review' }] as const)('Trusted allows native tools for the root and verified descendants through the OpenCode adapter in its $role role', async ({ role, policy }) => {
    const h = setup(), profile = path.join(h.root, 'profile');
    const spec = h.spec('[ask] [nested] [foreign]');
    spec.config = { ...spec.config, role, policy, access: 'standard', approvals: 'trusted' };
    const handle = managedAdapter(h.root).start(spec, h.sink);
    try { expect(await handle.done).toMatchObject({ state: 'finished' }); } finally { await handle.close(); }
    expect(calls(h.root)).toEqual(expect.arrayContaining([{ parentPermission: once }, { foreignPermission: cancelled }]));
    expect(nestedDecisions(h.root)).toEqual({ 'Root edit': once, 'Child edit': once, 'Grandchild edit': once });
    const activity = h.events.filter(event => event.detail?.toolKind === 'edit');
    expect(activity.map(event => event.text)).toEqual(['OpenCode edit activity', 'OpenCode child edit activity', 'OpenCode child edit activity', 'OpenCode child edit activity']);
    expect(new Set(activity.map(event => event.itemId)).size).toBe(3);
    expect(activity[3].itemId).toBe(activity[2].itemId);
    expect(h.controls).toEqual([]);
    expect(fs.existsSync(path.join(profile, 'config', 'opencode', 'opencode.json'))).toBe(false);
    expect(JSON.parse(fs.readFileSync(path.join(profile, '.lattice-opencode-profile.json'), 'utf8'))).toMatchObject({ version: 5, mode: 'trusted-owner-home' });
    expect(() => prepareOpenCodePrivateProfile(profile, h.root, h.work)).toThrow(/private-profile record/);
  }, 30_000);

  it('keeps the legacy direct-child projection and requires negotiated lifecycle evidence for deeper calls', async () => {
    const h = setup();
    const spec = h.spec('[child] [legacy-nested]'); spec.config.approvals = 'trusted';
    const handle = managedAdapter(h.root, 'ok').start(spec, h.sink);
    try { await expect(handle.done).resolves.toEqual({ state: 'finished' }); } finally { await handle.close(); }
    expect(calls(h.root)).toContainEqual({ childPermission: once });
    expect(nestedDecisions(h.root)).toEqual({ 'Legacy nested request': cancelled });
    expect(h.events.filter(event => event.text.startsWith('OpenCode child')).map(event => event.text)).toEqual(['OpenCode child search activity']);
  }, 30_000);

  it.each(['ask', 'scoped'] as const)('uses %s for root and descendants, and shows the Code Mode consequence in Requests', async approvals => {
    const h = setup();
    const spec = h.spec('[nested] [code-mode] [out-of-scope]'); spec.config.approvals = approvals;
    const handle = managedAdapter(h.root).start(spec, h.sink);
    let index = 0;
    try {
      if (approvals === 'ask') {
        for (const title of ['Root edit', 'Child edit', 'Grandchild edit']) {
          const request = await waitFor(() => h.controls[index]); index++;
          expect(request.title).toBe(`OpenCode: ${title}`);
          await request.respond({ decision: title === 'Grandchild edit' ? 'deny' : 'allow-once' });
        }
      }
      const code = await waitFor(() => h.controls[index]); index++;
      expect(code).toMatchObject({ title: 'OpenCode: Grandchild Code Mode', detail: expect.stringContaining('One execute approval can run several tools from your MCP servers.'), decisions: ['allow-once', 'deny', 'cancel'] });
      await code.respond({ decision: 'cancel' });
      const outside = await waitFor(() => h.controls[index]); index++;
      expect(outside.title).toBe('OpenCode: Grandchild outside scope');
      await outside.respond({ decision: 'deny' });
      await expect(handle.done).resolves.toEqual({ state: 'finished' });
    } finally { await handle.close(); }
    expect(h.controls).toHaveLength(index);
    expect(nestedDecisions(h.root)).toEqual({ 'Root edit': once, 'Child edit': once, 'Grandchild edit': approvals === 'ask' ? rejected : once, 'Grandchild Code Mode': cancelled, 'Grandchild outside scope': rejected });
    expect(h.events.find(event => event.text === 'OpenCode child edit activity' && event.detail.phase === 'completed')?.detail.refused).toBe(approvals === 'ask' ? true : undefined);
  }, 30_000);

  it('keeps Review read-only below Trusted for the root and verified descendants', async () => {
    const h = setup();
    const spec = h.spec('[nested] [code-mode]'); spec.config.policy = 'review';
    const handle = managedAdapter(h.root).start(spec, h.sink);
    try { await expect(handle.done).resolves.toEqual({ state: 'finished' }); } finally { await handle.close(); }
    expect(nestedDecisions(h.root)).toEqual({ 'Root edit': rejected, 'Child edit': rejected, 'Grandchild edit': rejected, 'Grandchild Code Mode': rejected });
    expect(h.controls).toEqual([]);
  }, 30_000);

  it('asks about opaque root and child tool IDs and tracks their activity separately', async () => {
    const h = setup();
    const handle = managedAdapter(h.root).start(h.spec('[opaque-calls]'), h.sink);
    try {
      for (const [index, title] of ['Root session:1', 'Grandchild session:1', 'Root ses_opaque:2', 'Grandchild ses_opaque:2'].entries()) {
        const request = await waitFor(() => h.controls[index]);
        expect(request.title).toBe(`OpenCode: ${title}`);
        await request.respond({ decision: 'allow-once' });
      }
      await expect(handle.done).resolves.toEqual({ state: 'finished' });
    } finally { await handle.close(); }
    expect(nestedDecisions(h.root)).toEqual({ 'Root session:1': once, 'Grandchild session:1': once, 'Root ses_opaque:2': once, 'Grandchild ses_opaque:2': once });
    const activity = h.events.filter(event => event.detail?.toolKind === 'edit');
    expect(activity.map(event => [event.text, event.detail.phase])).toEqual([
      ['OpenCode edit activity', 'started'], ['OpenCode edit activity', 'completed'],
      ['OpenCode child edit activity', 'started'], ['OpenCode child edit activity', 'completed'],
      ['OpenCode edit activity', 'started'], ['OpenCode edit activity', 'completed'],
      ['OpenCode child edit activity', 'started'], ['OpenCode child edit activity', 'completed'],
    ]);
    expect(new Set(activity.map(event => event.itemId)).size).toBe(4);
  }, 30_000);

  it('requires live rooted ancestry and matching callback fields even under Trusted', async () => {
    const h = setup();
    const spec = h.spec('[nested-invalid]'); spec.config.approvals = 'trusted';
    const handle = managedAdapter(h.root).start(spec, h.sink);
    try { await expect(handle.done).resolves.toEqual({ state: 'finished' }); } finally { await handle.close(); }
    expect(nestedDecisions(h.root)).toEqual({
      'Reordered creation': cancelled, 'Unproven grandchild': cancelled, 'Proven grandchild': once,
      'Foreign ancestry': cancelled, 'Foreign envelope': cancelled, 'Child envelope': cancelled,
      'Conflicting depth': cancelled, 'Conflicting parent': cancelled, 'Wrong call prefix': cancelled,
      'Missing call suffix': cancelled, 'Double call prefix': cancelled, 'Missing child metadata': cancelled,
      'Unannounced native child without metadata': cancelled, 'Double prefix with an unannounced native child': cancelled,
      'Only outer metadata': cancelled, 'Colliding namespace': cancelled, 'Root cycle': cancelled,
      'Reordered terminal': cancelled, 'Colliding creation': cancelled, 'Ancestor collision': cancelled,
      'Duplicate reopening': cancelled, 'Root still owns its call': once,
    });
    expect(h.controls).toEqual([]);
    expect(h.events.filter(event => event.text.startsWith('OpenCode child'))).toEqual([]);
    expect(h.events.filter(event => event.text === 'OpenCode search activity')).toEqual([]);
    expect(calls(h.root).some(call => call.cancel)).toBe(false);
  }, 30_000);

  it('revokes a waiting grandchild approval when its parent closes and leaves the root request live', async () => {
    const h = setup();
    const handle = managedAdapter(h.root).start(h.spec('[nested-close]'), h.sink);
    try {
      const root = await waitFor(() => h.controls[1]);
      const child = h.controls[0];
      expect(child.title).toBe('OpenCode: Grandchild pending at closure');
      await waitFor(() => child.signal.aborted || undefined);
      await expect(child.respond({ decision: 'allow-once' })).rejects.toMatchObject({ code: 'STALE' });
      expect(root.signal.aborted).toBe(false);
      await root.respond({ decision: 'allow-once' });
      await expect(handle.done).resolves.toEqual({ state: 'finished' });
    } finally { await handle.close(); }
    expect(nestedDecisions(h.root)).toEqual({ 'Grandchild pending at closure': cancelled, 'Late grandchild': cancelled, 'Root pending at child closure': once });
    expect(h.events.filter(event => event.text.startsWith('OpenCode child'))).toEqual([]);
  }, 30_000);

  it('drops late child activity and permissions in the stream chunk that ends the prompt', async () => {
    const h = setup();
    const handle = managedAdapter(h.root).start(h.spec('[nested-late]'), h.sink);
    try { await expect(handle.done).resolves.toEqual({ state: 'finished' }); } finally { await handle.close(); }
    expect(h.events.filter(event => event.text.startsWith('OpenCode child') || event.text.includes('late-mode'))).toEqual([]);
    expect(h.controls).toEqual([]);
    expect(calls(h.root).some(call => call.cancel)).toBe(false);
  }, 30_000);

  it.each([false, true])('starts a Trusted Cockpit route with a winning non-secret provider overlay%s a direct bridge', async withBridge => {
    const h = setup(), profile = path.join(h.root, 'profile'), bridgeFolder = path.join(h.root, 'bridge');
    const route = { providerId: 'lattice-local-fixture', modelId: 'fixture-model', baseUrl: 'http://127.0.0.1:8999/v1', contextTokens: 131072 };
    const adapter = new OpenCodeManagedAdapter({
      bin: { path: process.execPath, prefixArgs: [FIXTURE], needsShell: false, identityFiles: [FIXTURE] },
      privateRoom: true, privateProfile: { path: profile, root: h.root, owned: true }, localRoute: route,
      testOnlyLauncher: true, conformanceFixture: true,
    });
    const spec = h.spec('Trusted Cockpit overlay', undefined, withBridge ? 'trusted-bridge' : 'trusted-no-bridge');
    spec.config = { ...spec.config, model: `${route.providerId}/${route.modelId}`, localEndpoint: 'fixture', access: 'standard', approvals: 'trusted' };
    if (withBridge) spec.toolBridge = { name: 'agentic_os_tools', command: process.execPath, args: [FIXTURE], env: { AGENTIC_OS_TURN_TOOLS_TOKEN: 'synthetic-bridge-token' }, folder: bridgeFolder };
    const handle = adapter.start(spec, h.sink);
    try { await expect(handle.done).resolves.toMatchObject({ state: 'finished' }); } finally { await handle.close(); }
    const started = calls(h.root).find(call => call.initialize)!;
    const provider = { model: 'lattice-local-fixture/fixture-model', providers: { 'lattice-local-fixture': { baseURL: 'http://127.0.0.1:8999/v1', models: { 'fixture-model': { contextTokens: 131072 } } } } };
    expect(started.environment).toMatchObject({ configContent: true, turnToken: false, descendant: 'clean', descendantConfigReadable: withBridge });
    expect(started.contentKeys).toEqual(['agents', 'model', 'providers']);
    expect(started.titleOverride).toEqual({ agents: ['title'], titleKeys: ['disabled'], disabled: true });
    expect(started.contentProviderOverlay).toEqual(provider);
    expect(JSON.stringify(started)).not.toContain('synthetic-bridge-token');
    if (withBridge) {
      expect(started.environment.configFile).toBe(true);
      expect(started.bridgeOverlay).toEqual({ name: 'agentic_os_tools', codemode: false, command: 2, environment: ['AGENTIC_OS_TURN_TOOLS_TOKEN'] });
      expect(started.fileProviderOverlay).toEqual({ providers: {} });
    } else {
      expect(started.environment.configFile).toBe(false);
      expect(started.bridgeOverlay).toBeUndefined();
    }
  }, 30_000);

  it('refuses a Cockpit route that disappeared after admission before any OpenCode process starts', () => {
    const h = setup(), adapter = new OpenCodeManagedAdapter({
      bin: { path: process.execPath, prefixArgs: [FIXTURE], needsShell: false, identityFiles: [FIXTURE] },
      privateRoom: true, privateProfile: { path: path.join(h.root, 'profile'), root: h.root, owned: true }, localRoute: () => undefined,
      testOnlyLauncher: true, conformanceFixture: true,
    });
    for (const config of [
      { ...h.spec().config, model: 'lattice-local-fixture/fixture-model', localEndpoint: 'fixture', access: 'standard' as const },
      { ...h.spec().config, model: 'lattice-local-fixture/fixture-model', localEndpoint: 'fixture', approvals: 'trusted' as const, access: 'standard' as const },
      { ...h.spec().config, model: 'owner/model', localEndpoint: 'fixture', approvals: 'trusted' as const, access: 'standard' as const },
    ]) {
      expect(() => adapter.start({ ...h.spec('must not start'), config }, h.sink)).toThrow(RuntimeNotStarted);
    }
    expect(calls(h.root)).toEqual([]);
  });

  it('opens the configured project only after proving isolation, and rechecks a replaced executable chain', async () => {
    const h = setup(), scratch = tmpDir('aos-opencode-isolation-proof-'), fixture = path.join(scratch, 'opencode.mjs');
    fs.copyFileSync(FIXTURE, fixture);
    addOpenCodeProbeSandboxFixture(fixture);
    const profile = path.join(scratch, 'profile'), project = path.join(h.root, 'project'), cwd = path.join(project, 'nested');
    const plugins = path.join(cwd, '.opencode', 'plugins'); fs.mkdirSync(plugins, { recursive: true });
    fs.writeFileSync(path.join(plugins, 'owner.js'), 'throw new Error("this must not load");');
    for (const directory of [project, cwd]) fs.writeFileSync(path.join(directory, 'opencode.json'), '{ owner config belongs here }');
    const probeLog = path.join(scratch, 'opencode-isolation-checks.jsonl');
    const adapter = new OpenCodeManagedAdapter({ bin: { path: process.execPath, prefixArgs: [fixture, `--fixture-isolation-log=${probeLog}`], needsShell: false }, privateRoom: true,
      privateProfile: { path: profile, root: scratch, owned: true }, localRoute: { providerId: 'fixture', modelId: 'model', baseUrl: 'http://127.0.0.1:8999/v1' }, testOnlyLauncher: true, conformanceFixture: true });
    const spec = { ...h.spec('controlled input'), cwd };
    await Promise.all([adapter.preflight(spec), adapter.preflight(spec)]);
    expect(calls(project)).toEqual([]);
    expect(probeRuns(probeLog)).toMatchObject([
      { disabled: false, values: expectedProbeModes(['outer', 'project']), receipts: ['outer-plugin-loaded', 'project-plugin-loaded'] },
      { disabled: true, values: expectedProbeModes([]), receipts: [] },
    ]);
    const handle = adapter.start(spec, h.sink);
    try { await expect(handle.done).resolves.toEqual({ state: 'finished' }); } finally { await handle.close(); }
    expect(calls(project)).toEqual(expect.arrayContaining([expect.objectContaining({ startup: path.join(profile, 'launch') }), expect.objectContaining({ new: expect.objectContaining({ cwd }) }), expect.objectContaining({ prompt: spec.text })]));
    expect(probeRuns(probeLog)).toHaveLength(2);
    expect(probeRuns(probeLog).every(run => !running(run.pid))).toBe(true);
    expect(fs.readFileSync(path.join(cwd, 'opencode.json'), 'utf8')).toBe('{ owner config belongs here }');
    fs.appendFileSync(fixture, '\n// Replacement with a different executable-chain identity.\n');
    await adapter.preflight(spec);
    expect(probeRuns(probeLog).map(run => run.disabled)).toEqual([false, true, false, true]);
    expect(probeRuns(probeLog).every(run => isInside(os.tmpdir(), run.probeRoot) && !fs.existsSync(run.probeRoot))).toBe(true);
  }, 45_000);

  it.each<{ mode: string; disabled: boolean; levels: string[]; plugins: string[]; anchor?: boolean }>([
    { mode: 'missing-outer-modes', disabled: false, levels: ['project'], plugins: ['outer', 'project'] },
    { mode: 'missing-project-modes', disabled: false, levels: ['outer'], plugins: ['outer', 'project'] },
    { mode: 'missing-outer-plugin', disabled: false, levels: ['outer', 'project'], plugins: ['project'] },
    { mode: 'missing-project-plugin', disabled: false, levels: ['outer', 'project'], plugins: ['outer'] },
    { mode: 'same-outer-modes', disabled: false, levels: ['outer', 'outer'], plugins: ['outer', 'project'] },
    { mode: 'same-project-modes', disabled: false, levels: ['project', 'project'], plugins: ['outer', 'project'] },
    { mode: 'missing-control-anchor', disabled: false, levels: ['outer', 'project'], plugins: ['outer', 'project'], anchor: false },
    { mode: 'discover-outer-modes', disabled: true, levels: ['outer'], plugins: [] },
    { mode: 'discover-project-modes', disabled: true, levels: ['project'], plugins: [] },
    { mode: 'discover-outer-plugin', disabled: true, levels: [], plugins: ['outer'] },
    { mode: 'discover-project-plugin', disabled: true, levels: [], plugins: ['project'] },
    { mode: 'missing-isolated-anchor', disabled: true, levels: [], plugins: [], anchor: false },
  ])('withholds the project and input after an isolation check with $mode', async ({ mode, disabled, levels, plugins, anchor }) => {
    const h = setup(mode, true);
    fs.writeFileSync(path.join(h.work, 'opencode.json'), '{ owner config belongs here }');
    const handle = h.adapter.start(h.spec('must not receive this'), h.sink);
    try { await expect(handle.done).resolves.toMatchObject({ state: 'failed', error: expect.stringMatching(/could not verify project configuration isolation.*Nothing was sent/) }); } finally { await handle.close(); }
    const runs = probeRuns(h.probeLog), failed = runs.at(-1)!;
    expect(runs.map(run => run.disabled)).toEqual(disabled ? [false, true] : [false]);
    expect(failed.values).toEqual(expectedProbeModes(levels, anchor));
    expect(failed.receipts).toEqual(plugins.map(level => `${level}-plugin-loaded`));
    expect(runs.every(run => !running(run.pid) && !fs.existsSync(run.probeRoot))).toBe(true);
    expect(calls(h.root)).toEqual([]);
    expect(h.bindings).toEqual([]);
  }, 30_000);

  it('names a non-empty private launch folder and lets the same session resume when its contents are moved aside', async () => {
    const h = setup(), adapter = managedAdapter(h.root, 'launch-folder-recovery');
    const first = adapter.start(h.spec('initial turn'), h.sink);
    try { await expect(first.done).resolves.toEqual({ state: 'finished' }); } finally { await first.close(); }
    const launch = path.join(h.root, 'profile', 'launch'), unexpected = path.join(launch, 'keep.txt');
    fs.writeFileSync(unexpected, 'keep this content');
    const before = calls(h.root);
    const resume = h.spec('resume the same session', h.bindings[0].id, 'action-2');
    expect(() => adapter.start(resume, h.sink)).toThrow(`OpenCode's private launch folder "${launch}" must be empty. Move only its contents to a safe location outside the private profile, then retry. Nothing was sent.`);
    expect(calls(h.root)).toEqual(before);
    const saved = path.join(h.root, 'keep.txt');
    fs.renameSync(unexpected, saved);
    const second = adapter.start(resume, h.sink);
    try { await expect(second.done).resolves.toEqual({ state: 'finished' }); } finally { await second.close(); }
    expect(h.bindings[1].id).toBe(h.bindings[0].id);
    expect(fs.readFileSync(saved, 'utf8')).toBe('keep this content');
  }, 30_000);

  it('skips an in-project temp setting and runs the probe in a separate folder', async () => {
    const h = setup(), project = path.join(h.root, 'owner-project'), root = path.join(project, 'data');
    fs.mkdirSync(root, { recursive: true }); fs.mkdirSync(path.join(project, '.git'));
    const log = path.join(h.root, 'probe-locations.jsonl');
    const adapter = new OpenCodeManagedAdapter({ bin: { path: process.execPath, prefixArgs: [FIXTURE, `--fixture-isolation-log=${log}`], needsShell: false }, privateRoom: true,
      privateProfile: { path: path.join(root, 'profile'), root, owned: true }, localRoute: { providerId: 'fixture', modelId: 'model', baseUrl: 'http://127.0.0.1:8999/v1' }, testOnlyLauncher: true, conformanceFixture: true });
    vi.stubEnv('AGENTIC_OS_TEMP', root);
    try {
      await adapter.preflight({ ...h.spec(), cwd: project });
      const roots = new Set<string>(fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line).probeRoot));
      expect(roots.size).toBe(1);
      for (const stage of roots) {
        expect(isInside(os.tmpdir(), stage)).toBe(true);
        expect(isInside(project, stage)).toBe(false);
      }
    } finally { vi.unstubAllEnvs(); }
    expect(fs.readdirSync(root)).toEqual([]);
  });

  it.each([{ mode: 'ignore-inline', withBridge: true }, { mode: 'ignore-inline', withBridge: false }, { mode: 'ignore-both', withBridge: false }])('routes controlled turns with $mode and bridge=$withBridge', async ({ mode, withBridge }) => {
    const h = setup(), profile = path.join(h.root, 'profile'), bridge = path.join(h.root, 'bridge');
    let route = { providerId: 'fixture', modelId: 'model', baseUrl: 'http://127.0.0.1:8999/v1', contextTokens: 131072 };
    const adapter = new OpenCodeManagedAdapter({ bin: { path: process.execPath, prefixArgs: [FIXTURE, `--fixture-mode=${mode}`], needsShell: false }, privateRoom: true,
      privateProfile: { path: profile, root: h.root, owned: true }, localRoute: () => route, testOnlyLauncher: true, conformanceFixture: true });
    const first = h.spec('first');
    if (withBridge) first.toolBridge = { name: 'agentic_os_tools', command: process.execPath, args: [FIXTURE], env: { AGENTIC_OS_TURN_TOOLS_TOKEN: 'synthetic-bridge-token' }, folder: bridge };
    const outcome = mode === 'ignore-both' ? { state: 'unknown', error: expect.stringContaining('The isolated model route is closed.') } : { state: 'finished' };
    const handle = adapter.start(first, h.sink);
    try { await expect(handle.done).resolves.toMatchObject(outcome); } finally { await handle.close(); }
    route = { ...route, baseUrl: 'http://127.0.0.1:9001/v1', contextTokens: 262144 };
    const second = adapter.start({ ...first, nativeId: h.bindings[0].id, actionId: 'next', text: 'next' }, h.sink);
    try { await expect(second.done).resolves.toMatchObject(outcome); } finally { await second.close(); }
    const starts = calls(h.root).filter(call => call.initialize);
    expect(starts).toHaveLength(2);
    const provider = { model: 'fixture/model', providers: { fixture: { baseURL: 'http://127.0.0.1:9001/v1', models: { model: { contextTokens: 262144 } } } } };
    expect(starts[1]).toMatchObject({ environment: { configFile: true, configContent: true, turnToken: false }, fileProviderOverlay: provider, contentProviderOverlay: provider });
    expect(starts[1].effectiveProvider).toEqual(mode === 'ignore-both' ? { model: 'fixture/model', providers: { fixture: { baseURL: 'http://127.0.0.1:0/v1', models: { model: {} } } } } : provider);
    expect(JSON.parse(fs.readFileSync(path.join(profile, 'config', 'opencode', 'opencode.json'), 'utf8')).policies).toEqual([
      { action: 'provider.use', resource: '*', effect: 'deny' }, { action: 'provider.use', resource: 'fixture', effect: 'allow' },
    ]);
    expect(JSON.stringify(starts)).not.toContain('synthetic-bridge-token');
    expect(fs.readdirSync(withBridge ? bridge : path.join(profile, 'turn-config'))).toEqual([]);
  }, 45_000);

  it('refuses competing managed profile configuration and binds the local route across turns', () => {
    const h = setup(), profile = path.join(h.root, 'new-profile');
    const route = { providerId: 'loopback', modelId: 'fixture-model', baseUrl: 'http://127.0.0.1:8999/v1' };
    prepareOpenCodePrivateProfile(profile, h.root, h.work, route);
    expect(() => prepareOpenCodePrivateProfile(profile, h.root, h.work, { ...route, modelId: 'different' })).toThrow(/bound to a different OpenCode route/);
    fs.writeFileSync(path.join(profile, 'config', 'opencode', 'opencode.jsonc'), '{}');
    expect(() => prepareOpenCodePrivateProfile(profile, h.root, h.work, route)).toThrow(/competing configuration/);

    const ancestorRoot = tmpDir('aos-opencode-workspace-root-'), ancestorWork = path.join(ancestorRoot, 'work'), ancestorProfile = path.join(ancestorRoot, 'profile');
    fs.mkdirSync(path.join(ancestorRoot, '.opencode', 'bin'), { recursive: true });
    fs.mkdirSync(ancestorWork); fs.writeFileSync(path.join(ancestorRoot, 'opencode.json'), '{}');
    expect(() => prepareOpenCodePrivateProfile(ancestorProfile, ancestorRoot, ancestorWork, route)).not.toThrow();
    fs.mkdirSync(path.join(ancestorWork, '.opencode', 'bin'), { recursive: true });
    expect(() => prepareOpenCodePrivateProfile(ancestorProfile, ancestorRoot, ancestorWork, route)).not.toThrow();
    fs.mkdirSync(path.join(ancestorWork, '.opencode', 'plugins'));
    expect(() => prepareOpenCodePrivateProfile(ancestorProfile, ancestorRoot, ancestorWork, route)).toThrow(/competing OpenCode configuration/);
  });

  it('ends both private-server descendants for force stop, cooperative cancellation, provider failure, and adapter close', async () => {
    if (process.platform !== 'win32') return;
    const h = setup();
    const adapter = new OpenCodeManagedAdapter({ bin: { path: process.execPath, prefixArgs: [FIXTURE], needsShell: false, identityFiles: [FIXTURE] }, privateRoom: true, privateProfile: { path: path.join(h.root, 'profile'), root: h.root, owned: true }, localRoute: { providerId: 'fixture', modelId: 'model', baseUrl: 'http://127.0.0.1:8999/v1' }, testOnlyLauncher: true, conformanceFixture: true });
    for (const [actionId, text, stop] of [
      ['force-stop', '[slow][descendant]', async (handle: ReturnType<typeof adapter.start>) => { await handle.endOwned?.(); await handle.done; }],
      ['cancel', '[slow][descendant]', async (handle: ReturnType<typeof adapter.start>) => { await handle.interrupt({ cooperative: true }); await handle.done; }],
      ['failure', '[descendant][root-exit]', async (handle: ReturnType<typeof adapter.start>) => { await handle.done; }],
      ['adapter-close', '[slow][descendant]', async (handle: ReturnType<typeof adapter.start>) => { await handle.close(); await handle.done; }],
    ] as const) {
      const previous = calls(h.root).filter(call => typeof call.descendant === 'number' || typeof call.grandchild === 'number').length;
      const handle = adapter.start({ ...h.spec(text, undefined, actionId), config: { ...h.spec().config, access: 'standard' } }, h.sink);
      await waitFor(() => calls(h.root).filter(call => typeof call.descendant === 'number' || typeof call.grandchild === 'number').length >= previous + 2);
      const recent = calls(h.root).filter(call => typeof call.descendant === 'number' || typeof call.grandchild === 'number').slice(-2);
      const pids = recent.map(call => (call.descendant ?? call.grandchild) as number);
      try { await stop(handle); await waitFor(() => pids.every(pid => !running(pid)), 15_000); } finally { await handle.close().catch(() => undefined); }
    }
  }, 90_000);

  it('serializes the private-session shape, redacts tool payloads, and denies parent, child, and foreign requests', async () => {
    const h = setup();
    const handle = h.adapter.start(h.spec(), h.sink);
    try { expect(await handle.done).toEqual({ state: 'finished' }); } finally { await handle.close(); }
    const opened = calls(h.root).find(call => call.new);
    expect(opened.new).toEqual({ cwd: h.work, mcpServers: [], additionalDirectories: [] });
    expect(calls(h.root).filter(call => call.option).map(call => call.option)).toEqual([{ sessionId: opened.sessionId, configId: 'model', value: 'fixture/model' }, { sessionId: opened.sessionId, configId: 'effort', value: 'high' }]);
    expect(calls(h.root).find(call => call.initialize).initialize.clientCapabilities).toMatchObject({ terminal: false, auth: { terminal: false } });
    expect(calls(h.root).filter(call => call.parentPermission || call.childPermission || call.foreignPermission)).toEqual(expect.arrayContaining([
      { parentPermission: { outcome: { outcome: 'cancelled' } } },
      { childPermission: { outcome: { outcome: 'cancelled' } } },
      { foreignPermission: { outcome: { outcome: 'cancelled' } } },
    ]));
    expect(h.controls).toEqual([]);
    const rendered = JSON.stringify(h.events);
    expect(rendered).toContain('OpenCode child search activity');
    expect(h.events.filter(event => event.text === 'OpenCode child search activity')).toHaveLength(1);
    expect(rendered).toContain('OpenCode read activity');
    expect(rendered).not.toContain('private command argument');
    expect(rendered).not.toContain('private child search');
    expect(rendered).not.toContain('Explore src');
    expect(h.stages.indexOf('pending')).toBeGreaterThan(h.stages.indexOf('initialized'));
    expect(h.bindings[0].policy.runtime).toMatchObject({ sessionOpen: 'session/new', mcpServers: [], additionalDirectories: 'none supplied by Lattice Aspect', approvals: 'ask', model: 'fixture/model', effort: 'high', reportedVersion: '2.3.0-fixture' });
  }, 30_000);

  it('does not render or decide malformed, conflicting, or self-attributed child requests as root activity', async () => {
    const h = setup();
    const handle = h.adapter.start(h.spec('[badchild] [conflictchild] [nullchild]'), h.sink);
    try { await expect(handle.done).resolves.toEqual({ state: 'finished' }); } finally { await handle.close(); }
    expect(calls(h.root)).toEqual(expect.arrayContaining([
      { badChildPermission: { outcome: { outcome: 'cancelled' } } },
      { conflictChildPermission: { outcome: { outcome: 'cancelled' } } },
      { nullChildPermission: { outcome: { outcome: 'cancelled' } } },
    ]));
    expect(JSON.stringify(h.events)).not.toContain('Forged child');
    expect(JSON.stringify(h.events)).not.toContain('OpenCode child search activity');
    expect(h.controls).toEqual([]);
  }, 30_000);

  it('marks a completed tool update refused when the owner denies its actual ACP permission request', async () => {
    const h = setup(), profile = path.join(h.root, 'profile');
    const adapter = new OpenCodeManagedAdapter({
      bin: { path: process.execPath, prefixArgs: [FIXTURE], needsShell: false, identityFiles: [FIXTURE] }, privateRoom: true,
      privateProfile: { path: profile, root: h.root, owned: true }, localRoute: { providerId: 'fixture', modelId: 'model', baseUrl: 'http://127.0.0.1:8999/v1' },
      testOnlyLauncher: true, conformanceFixture: true,
    });
    const spec = h.spec('[ask-update]'); spec.config.access = 'standard';
    const handle = adapter.start(spec, h.sink);
    try {
      const request = await waitFor(() => h.controls[0]);
      await request.respond({ decision: 'deny' });
      await expect(handle.done).resolves.toEqual({ state: 'finished' });
    } finally { await handle.close(); }
    expect(calls(h.root)).toEqual(expect.arrayContaining([{ updatedPermission: { outcome: { outcome: 'selected', optionId: 'reject' } } }]));
    expect(h.events.find(event => event.detail?.toolKind === 'execute')).toMatchObject({ detail: { phase: 'completed', refused: true } });
  }, 30_000);

  it('resumes without replay, cancels cooperatively, and never falls back to a fresh session after protocol failure', async () => {
    const h = setup();
    const first = h.adapter.start(h.spec('first'), h.sink);
    let id = '';
    try { expect(await first.done).toEqual({ state: 'finished' }); id = h.bindings[0].id; } finally { await first.close(); }
    const resumed = h.adapter.start(h.spec('second', id), h.sink);
    try { expect(await resumed.done).toEqual({ state: 'finished' }); } finally { await resumed.close(); }
    expect(calls(h.root).some(call => call.resume?.sessionId === id)).toBe(true);
    expect(calls(h.root).some(call => call.load)).toBe(false);
    expect(h.events.map(event => event.text).join('')).not.toContain('REPLAYED');

    const slow = h.adapter.start(h.spec('[slow]', id, 'action-slow'), h.sink);
    await waitFor(() => h.events.find(event => event.kind === 'text' && event.nativeTurnId === `${id}:action-slow`));
    expect(await slow.interrupt({ cooperative: true })).toMatch(/asked to stop/);
    expect(await slow.done).toEqual({ state: 'interrupted' });
    await slow.close();
    expect(calls(h.root).some(call => call.cancel)).toBe(true);

    const bad = setup('bad-protocol'), failed = bad.adapter.start(bad.spec('never'), bad.sink);
    try { await expect(failed.done).resolves.toMatchObject({ state: 'failed', error: 'OpenCode did not confirm ACP protocol 1. Nothing was sent.' }); } finally { await failed.close(); }
    expect(calls(bad.root).some(call => call.new || call.prompt)).toBe(false);
  }, 45_000);

  it('stops when a configured option drifts and rejects unsafe construction before launch', async () => {
    const h = setup();
    const handle = h.adapter.start(h.spec('[config-drift]'), h.sink);
    try { expect(await handle.done).toEqual({ state: 'unknown', error: 'OpenCode changed a configured option; cancellation was requested but no interrupted receipt was observed. Do not resend automatically.' }); } finally { await handle.close(); }
    expect(calls(h.root).some(call => call.cancel)).toBe(true);
    expect(h.events.some(event => event.kind === 'diagnostic' && /changed a configured option/.test(event.text))).toBe(true);

    const unsafe = new OpenCodeAcpAdapter({ bin: { path: process.execPath, needsShell: false }, isolatedFixture: true, privateProfile: path.join(h.root, 'profile'), privateRoot: path.join(h.root, 'not-work'), env: { ...process.env } });
    expect(() => unsafe.start(h.spec('never'), h.sink)).toThrow(/isolated working directory/);
  }, 30_000);

  it('accepts a partial unchanged config update but stops a changed native mode during the active turn', async () => {
    const partial = setup(), partialHandle = partial.adapter.start(partial.spec('[partial-config]'), partial.sink);
    try { await expect(partialHandle.done).resolves.toEqual({ state: 'finished' }); } finally { await partialHandle.close(); }
    expect(calls(partial.root).some(call => call.cancel)).toBe(false);

    const mode = setup(), modeHandle = mode.adapter.start(mode.spec('[mode-switch][slow]'), mode.sink);
    try { await expect(modeHandle.done).resolves.toEqual({ state: 'interrupted' }); } finally { await modeHandle.close(); }
    expect(calls(mode.root).some(call => call.cancel)).toBe(true);
    expect(mode.events.some(event => /confirmed mode/.test(event.text))).toBe(true);
  }, 30_000);

  it('fails closed for a model readback mismatch, a blocked session, and unconfirmed provider outcomes', async () => {
    const mismatch = setup('model-mismatch'), mismatched = mismatch.adapter.start(mismatch.spec('never'), mismatch.sink);
    try { await expect(mismatched.done).resolves.toMatchObject({ state: 'failed', error: 'OpenCode did not read back the requested model option. Nothing was sent.' }); } finally { await mismatched.close(); }
    expect(calls(mismatch.root).some(call => call.prompt)).toBe(false);

    const blocked = setup();
    blocked.sink.beforeSession = async () => { throw new Error('fixture blocks session'); };
    const blockedHandle = blocked.adapter.start(blocked.spec('never'), blocked.sink);
    try { await expect(blockedHandle.done).resolves.toMatchObject({ state: 'failed', error: 'fixture blocks session' }); } finally { await blockedHandle.close(); }
    expect(calls(blocked.root).some(call => call.new || call.prompt)).toBe(false);

    const prePromptDrift = setup('pre-prompt-drift'), drifted = prePromptDrift.adapter.start(prePromptDrift.spec('never'), prePromptDrift.sink);
    try { await expect(drifted.done).resolves.toMatchObject({ state: 'failed', error: 'OpenCode changed a configured option before the message was submitted. Nothing was sent.' }); } finally { await drifted.close(); }
    expect(calls(prePromptDrift.root).some(call => call.prompt)).toBe(false);
    expect(prePromptDrift.events.some(event => /before the message was submitted/.test(event.text))).toBe(true);

    for (const [text, error] of [['[bad-stop]', 'OpenCode ACP ended without a confirmed stop reason. Do not resend automatically.'], ['[provider-error]', 'The runtime refused the request (-32000): provider private failure detail']] as const) {
      const h = setup(), handle = h.adapter.start(h.spec(text), h.sink);
      try { await expect(handle.done).resolves.toMatchObject({ state: 'unknown', error }); } finally { await handle.close(); }
      expect(JSON.stringify(h.events)).not.toContain('provider private failure detail');
    }

    const refusal = setup(), refused = refusal.adapter.start(refusal.spec('[refusal]'), refusal.sink);
    try { await expect(refused.done).resolves.toEqual({ state: 'finished' }); } finally { await refused.close(); }
    expect(refusal.events.some(event => event.kind === 'diagnostic' && event.text === 'OpenCode ended the turn: refusal.')).toBe(true);
  }, 45_000);
});
