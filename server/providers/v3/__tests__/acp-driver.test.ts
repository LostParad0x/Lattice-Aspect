import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AcpClient } from '../../../agents/managed/acp-turn.js';
import type { JsonRpcProcess } from '../../../agents/managed/json-rpc.js';
import { GrokManagedAdapter, grokArgs, grokClosedFiles } from '../../../agents/managed/grok.js';
import * as isolation from '../../../agents/managed/opencode-isolation.js';
import type { ProviderControlRequest, ProviderTurnEvent, ProviderTurnSink } from '../contract.js';
import { ProviderRegistry } from '../registry.js';
import {
  ACP_DIALECTS,
  assertOpenCodeNativeExecutable,
  buildGrokHelpChecks,
  cleanupProbeArtifacts,
  GrokSandboxProfileGuard,
  HERMES_MCP_MAX,
  HermesMcpRetentionGuard,
  OpenCodeIsolationProbeCache,
  OpenCodePostCreationGuard,
  scrubAcpError,
  type AcpSessionPolicyInput,
} from '../drivers/acp-dialects.js';
import {
  AcpDriver,
  createAcpDriver,
  type AcpTransport,
  type AcpTransportFactory,
  type AcpTransportLaunch,
  type GrokHelpProbe,
  type OpenCodeJobsHandle,
  type OpenCodeKeptSiblingsHandoff,
} from '../drivers/acp-driver.js';
import {
  AntigravityPerTurnDriver,
  buildAgyHelpChecks,
  buildAgyPerTurnArgs,
  createAntigravityPerTurnDriver,
  detectAntigravityLeftoverSessions,
  snapshotAntigravityStore,
  type AgyLeftoverCheckResult,
  type AgyPerTurnProcess,
  type AgyPerTurnProcessFactory,
} from '../drivers/antigravity-perturn-driver.js';
import { AGY_HELP } from '../../../__tests__/fixtures/cli-help.js';
import { loadSqlite } from '../../../agents/codex-index.js';
import type { VaultNoteWriter } from '../../../vault/direct-writes.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const DRIVERS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../drivers');

const GROK_VALID_ROOT_HELP = [
  'Usage: grok [OPTIONS] [COMMAND]',
  '',
  'Options:',
  '      --permission-mode <MODE>  [possible values: default, plan]',
  '      --disable-web-search      Disable web tools',
  '      --deny <RULE>             Deny rule',
  '      --sandbox <PROFILE>       Sandbox profile',
  '',
  'Commands:',
  '  agent   Run agent mode',
  '  models  List models',
].join('\n');

const GROK_VALID_AGENT_HELP = [
  'Usage: grok agent [OPTIONS] [COMMAND]',
  '',
  'Options:',
  '      --no-leader                  Disable leader mode',
  '      --model <MODEL>              Model id',
  '      --reasoning-effort <EFFORT>  Effort level',
  '',
  'Commands:',
  '  stdio  Run ACP stdio server',
].join('\n');

const PASSING_GROK_HELP_PROBE: GrokHelpProbe = {
  probe: async () => ({
    version: '1.0.70',
    checks: buildGrokHelpChecks('1.0.70', GROK_VALID_ROOT_HELP, GROK_VALID_AGENT_HELP),
  }),
};

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

interface FakeAcpHarness {
  readonly transport: AcpTransport;
  readonly requestsSent: Array<{ readonly method: string; readonly params: unknown }>;
  readonly notificationsSent: Array<{ readonly method: string; readonly params: unknown }>;
  readonly permissionAnswers: Array<{ readonly id: unknown; readonly result: unknown }>;
  emitRequest(id: unknown, method: string, params: unknown): void;
  emitNotification(method: string, params: unknown): void;
  triggerClose(error: Error): void;
}

function createFakeAcpTransport(handlers: {
  readonly agentName?: string;
  readonly hermesModels?: { currentModelId: string; availableModels: { modelId: string; name: string }[] };
  readonly olderPicker?: boolean;
  readonly currentModeId?: string;
  readonly sessionId?: string;
  readonly childUpdatesSupported?: boolean;
  readonly onSetConfigOption?: (params: { sessionId?: string; configId?: string; value?: string }) => unknown;
  readonly onPrompt?: (harness: FakeAcpHarness, params: Record<string, unknown>, turnIndex: number) => Promise<unknown>;
} = {}): FakeAcpHarness {
  const requestsSent: Array<{ readonly method: string; readonly params: unknown }> = [];
  const notificationsSent: Array<{ readonly method: string; readonly params: unknown }> = [];
  const permissionAnswers: Array<{ readonly id: unknown; readonly result: unknown }> = [];
  let reqListener: ((id: unknown, method: string, params: unknown) => void) | undefined;
  let notifListener: ((method: string, params: unknown) => void) | undefined;
  let closeListener: ((err: Error) => void) | undefined;
  let promptCount = 0;

  const harness: FakeAcpHarness = {
    requestsSent,
    notificationsSent,
    permissionAnswers,
    emitRequest(id, method, params) {
      reqListener?.(id, method, params);
    },
    emitNotification(method, params) {
      notifListener?.(method, params);
    },
    triggerClose(error) {
      closeListener?.(error);
    },
    transport: {
      async request(method, params, _timeoutMs, beforeWrite) {
        requestsSent.push({ method, params });
        beforeWrite?.();
        if (method === 'initialize') {
          return {
            protocolVersion: 1,
            agentInfo: { name: handlers.agentName ?? 'fake-acp', version: '1.0.0' },
            agentCapabilities: {
              loadSession: true,
              sessionCapabilities: { resume: true },
              mcpCapabilities: { http: true, sse: true },
              promptCapabilities: { image: false },
              ...(handlers.childUpdatesSupported ? { _meta: { 'opencode/child-session-updates': true } } : {}),
            },
          };
        }
        if (method === 'session/new' || method === 'session/load' || method === 'session/resume') {
          const p = (params ?? {}) as { sessionId?: string };
          return {
            sessionId: p.sessionId ?? handlers.sessionId ?? 'acp-session-001',
            ...(handlers.hermesModels ? { models: handlers.hermesModels, configOptions: handlers.olderPicker ? undefined : [{ id: 'model', currentValue: handlers.hermesModels.currentModelId }] } : {}),
            modes: {
              currentModeId: handlers.currentModeId ?? 'default',
              availableModes: [{ id: 'default' }, { id: 'plan' }],
            },
          };
        }
        if (method === 'session/set_config_option') {
          const p = (params ?? {}) as { sessionId?: string; configId?: string; value?: string };
          if (handlers.onSetConfigOption) return handlers.onSetConfigOption(p);
          return { configOptions: [{ id: p.configId, currentValue: p.value }] };
        }
        if (method === 'session/prompt') {
          promptCount += 1;
          if (handlers.onPrompt) {
            return handlers.onPrompt(harness, (params ?? {}) as Record<string, unknown>, promptCount);
          }
          harness.emitNotification('session/update', {
            sessionId: (params as { sessionId?: string })?.sessionId ?? handlers.sessionId ?? 'acp-session-001',
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `reply-${promptCount}` } },
          });
          return { stopReason: 'end_turn', usage: { inputTokens: 12, outputTokens: 8 } };
        }
        return {};
      },
      async notify(method, params) {
        notificationsSent.push({ method, params });
      },
      async respond(id, result) {
        permissionAnswers.push({ id, result });
      },
      async refuse() { /* noop */ },
      onRequest(listener) { reqListener = listener; },
      onNotification(listener) { notifListener = listener; },
      onClose(listener) { closeListener = listener; },
      async close() { /* noop */ },
      async forceEnd() { return { ended: true, resourcesReleased: true }; },
    },
  };
  return harness;
}

describe('ACP sign-in refusal on the prompt', () => {
  it.each(['refused', 'reported work', 'permission', 'wrong id', 'ambiguous', 'untyped', 'internal', 'disconnect', 'later update'])('distinguishes an initial refusal from an uncertain result (%s)', async scenario => {
    const cwd = makeTempDir('lattice-grok-auth-');
    const rpc = {
      onMessage: (_message: unknown) => undefined,
      onClose: (_error: Error) => undefined,
      async write({ id }: { id: string }, beforeWrite?: () => void) {
        beforeWrite?.();
        const update = { jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'grok-auth-001', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'started' } } } };
        if (scenario === 'reported work') rpc.onMessage(update);
        if (scenario === 'permission') rpc.onMessage({ jsonrpc: '2.0', id: 5, method: 'session/request_permission', params: { sessionId: 'grok-auth-001' } });
        if (scenario === 'disconnect') { rpc.onClose(new Error('Not signed in.')); return; }
        const code = scenario === 'internal' ? -32603 : scenario === 'untyped' ? '-32000' : -32000;
        rpc.onMessage({ jsonrpc: '2.0', id: scenario === 'wrong id' ? id + '-stale' : id, error: { code, message: 'Not signed in. private-fixture' }, ...(scenario === 'ambiguous' ? { result: {} } : {}) });
        if (scenario === 'wrong id') rpc.onClose(new Error('Lost connection.'));
        if (scenario === 'later update') rpc.onMessage(update);
      },
    };
    const client = new AcpClient(rpc as unknown as JsonRpcProcess, text => text.replaceAll('private-fixture', '[hidden]'));
    const harness = createFakeAcpTransport({
      sessionId: 'grok-auth-001',
      onPrompt: async (_h, params, index) => index === 1 ? client.request('session/prompt', params) : { stopReason: 'end_turn' },
    });
    const driver = createAcpDriver({
      dialect: 'grok', bin: { path: path.join(cwd, 'grok.exe'), needsShell: false },
      grokSandboxGuard: new GrokSandboxProfileGuard(), grokHelpProbe: PASSING_GROK_HELP_PROBE,
      transportFactory: async () => ({ ...harness.transport, isInitialAuthRefusal: (e: Error) => client.isInitialAuthRefusal(e) }),
    });
    const session = await driver.openSession({
      sessionId: 'test-auth', provider: 'grok', cwd, visibility: 'durable', confinement: 'standard-local',
      config: { model: 'grok-4-fast', policy: 'workspace', role: 'edit', approvals: 'ask', network: 'on' },
    });
    try {
      const send = (operationId: string) => session.dispatchTurn({ operationId, orderingScope: 'auth', fencingEpoch: 1, text: 'hello' }, { emit: () => undefined });
      const result = await send('test-1');
      expect(JSON.stringify(result)).not.toContain('private-fixture');
      expect(harness.requestsSent.filter(r => r.method === 'session/prompt')).toHaveLength(1);
      if (scenario === 'refused') {
        expect(result).toMatchObject({ state: 'failed', executionEnded: true, resourceState: 'resources_released', error: expect.stringMatching(/sign in/i) });
        expect(await send('test-2')).toMatchObject({ state: 'finished', executionEnded: true });
        expect(harness.requestsSent.filter(r => r.method === 'session/prompt')).toHaveLength(2);
      } else {
        expect(result).toMatchObject({ state: 'unknown', executionEnded: false, resourceState: 'release_unconfirmed' });
      }
    } finally { await session.close(); }
  });
});

describe('Hermes model selection in the active driver', () => {
  const offered = (ids: string[], currentModelId: string) => ({ currentModelId, availableModels: ids.map(modelId => ({ modelId, name: modelId })) });
  const spec = (cwd: string, model: string) => ({
    sessionId: 'hermes-model-selection', provider: 'local', localBackend: 'hermes', cwd, visibility: 'durable', confinement: 'standard-local',
    config: { model, policy: 'review', network: 'on', approvals: 'ask' },
  } as const);
  const blue = 'custom:blue', gold = 'custom:gold';

  it.each(['failed', 'completed'])('reports a %s edit accurately and keeps the Hermes verifier without duplicating the reply', async status => {
    const cwd = makeTempDir('hermes-verifier-'), file = path.join(cwd, 'note.txt');
    const reply = 'A change was requested.', warning = '\n\n⚠️ File-mutation verifier: 1 file edit(s) FAILED this turn.';
    const transport = createFakeAcpTransport({ agentName: 'hermes-agent', onPrompt: async (h, params) => {
      const update = (update: Record<string, unknown>) => h.emitNotification('session/update', { sessionId: params.sessionId, update });
      update({ sessionUpdate: 'tool_call', toolCallId: 'edit-1', title: 'patch', kind: 'edit', status: 'pending', locations: [{ path: file }] });
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'edit-1', status });
      for (const text of [reply.slice(0, 5), reply.slice(5), status === 'failed' ? reply + warning : reply]) {
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
      }
      return { stopReason: 'end_turn' };
    } });
    const driver = createAcpDriver({ dialect: 'local-hermes', dataDir: cwd, transportFactory: async () => transport.transport });
    const session = await driver.openSession(spec(cwd, 'hermes:default'));
    const events: ProviderTurnEvent[] = [];
    try {
      const result = await session.dispatchTurn({ operationId: 'verify-edit', orderingScope: 'test', fencingEpoch: 1, text: 'Update note' }, { emit: e => { events.push(e); } });
      const expected = reply + (status === 'failed' ? warning : reply);
      expect.soft(events.filter(e => e.kind === 'change')).toHaveLength(status === 'failed' ? 0 : 1);
      expect(events).toContainEqual(expect.objectContaining({ kind: 'tool', phase: 'result', success: status === 'completed' }));
      expect.soft(events.map(e => e.kind === 'text' ? e.text : '').join('')).toBe(expected);
      expect(result).toMatchObject({ state: 'finished', text: expected });
    } finally { await session.close(); }
  });

  it.each([
    [-32603, 'Internal error', true],
    [-32603, 'Rate limit exceeded', false],
    [-32603, 'Internal error from an unavailable backend', false],
    [-32007, 'Internal error', false],
  ] as const)('gives Hermes troubleshooting for a generic internal failure only (%i, %s)', async (code, message, guide) => {
    const cwd = makeTempDir('hermes-generic-error-');
    const rpc = {
      onMessage: (_message: unknown) => undefined,
      onClose: (_error: Error) => undefined,
      async write({ id }: { id: string }, beforeWrite?: () => void) {
        beforeWrite?.();
        rpc.onMessage({ jsonrpc: '2.0', id, error: { code, message } });
      },
    };
    const client = new AcpClient(rpc as unknown as JsonRpcProcess);
    const transport = createFakeAcpTransport({ agentName: 'hermes-agent', onPrompt: async (_h, params) => client.request('session/prompt', params) });
    const driver = createAcpDriver({ dialect: 'local-hermes', dataDir: cwd, transportFactory: async () => transport.transport });
    const session = await driver.openSession(spec(cwd, 'hermes:default'));
    try {
      const result = await session.dispatchTurn({ operationId: 'hermes-err', orderingScope: 'test', fencingEpoch: 1, text: 'hello' }, { emit: () => undefined });
      expect(result).toMatchObject({ state: 'unknown', executionEnded: false, resourceState: 'release_unconfirmed', signal: { code: String(code), words: message } });
      expect(result.error).toContain(message);
      expect(result.error?.includes('gateway log')).toBe(guide);
      if (guide) {
        expect(result.error).toContain('context window');
        expect(result.error).not.toMatch(/64,?000|too small/);
      }
      expect(transport.requestsSent.filter(r => r.method === 'session/prompt')).toHaveLength(1);
    } finally { await session.close(); }
  });

  it('persists only the latest picker reported by Hermes, and never sets an override for the profile default', async () => {
    const dataDir = makeTempDir('hermes-default-'), file = path.join(dataDir, 'local-hermes', 'catalog.json');
    for (const ids of [[blue, gold], [gold, 'custom:green'], []]) {
      const transport = createFakeAcpTransport({ agentName: 'hermes-agent', hermesModels: offered(ids, ids[0] ?? '') });
      const driver = createAcpDriver({ dialect: 'local-hermes', dataDir, transportFactory: async () => transport.transport });
      const session = await driver.openSession(spec(dataDir, 'hermes:default'));
      await session.close();
      expect(transport.requestsSent.map(r => r.method)).toEqual(['initialize', 'session/new']);
      const catalog = JSON.parse(fs.readFileSync(file, 'utf8'));
      expect(catalog.models.map((m: { id: string }) => m.id)).toEqual(ids);
      expect(catalog.current).toBe(ids[0]);
    }
  });

  it.each([false, true])('sets the exact provider-qualified model before input and checks the response (resume %s)', async resume => {
    const dataDir = makeTempDir('hermes-picker-');
    const transport = createFakeAcpTransport({ agentName: 'hermes-agent', hermesModels: offered([blue, gold], blue) });
    const driver = createAcpDriver({ dialect: 'local-hermes', dataDir, transportFactory: async () => transport.transport });
    const session = await driver.openSession({ ...spec(dataDir, 'hermes:' + gold), ...(resume ? { nativeId: 'prior-001' } : {}) });
    await session.close();
    expect(transport.requestsSent.map(r => r.method)).toEqual(['initialize', resume ? 'session/load' : 'session/new', 'session/set_config_option']);
    expect(transport.requestsSent[2]!.params).toEqual({ sessionId: resume ? 'prior-001' : 'acp-session-001', configId: 'model', value: gold });
    expect(JSON.parse(fs.readFileSync(path.join(dataDir, 'local-hermes/catalog.json'), 'utf8')).current).toBe(gold);
  });

  it('refuses an unrelated model identifier without opening a session', async () => {
    const create = vi.fn(async () => createFakeAcpTransport().transport);
    const driver = createAcpDriver({ dialect: 'local-hermes', transportFactory: create });
    await expect(driver.openSession(spec(makeTempDir('hermes-invalid-'), 'strata:elsewhere'))).rejects.toThrow(/model.*Nothing was sent/);
    expect(create).not.toHaveBeenCalled();
  });

  it('uses session/set_model for an older picker and never changes an already selected model', async () => {
    const dataDir = makeTempDir('hermes-legacy-');
    for (const current of [blue, gold]) {
      const harness = createFakeAcpTransport({ agentName: 'hermes-agent', hermesModels: offered([blue, gold], current), olderPicker: true });
      const driver = createAcpDriver({ dialect: 'local-hermes', dataDir, transportFactory: async () => harness.transport });
      const session = await driver.openSession(spec(dataDir, 'hermes:' + gold));
      await session.close();
      expect(harness.requestsSent.slice(2)).toEqual(current === gold ? [] : [{ method: 'session/set_model', params: { sessionId: 'acp-session-001', modelId: gold } }]);
    }
  });

  it.each(['absent', 'removed', 'different', 'empty', 'rejected'])('refuses a selection before input when the model or its confirmation is %s', async failure => {
    const dataDir = makeTempDir('hermes-refuse-');
    const harness = createFakeAcpTransport({ agentName: 'hermes-agent',
      hermesModels: failure === 'absent' ? undefined : offered(failure === 'removed' ? [blue] : [blue, gold], blue),
      onSetConfigOption() {
        if (failure === 'rejected') throw new Error('private provider detail');
        return failure === 'empty' ? {} : { configOptions: [{ id: 'model', currentValue: blue }] };
      },
    });
    const release = vi.spyOn(harness.transport, 'close');
    const driver = createAcpDriver({ dialect: 'local-hermes', dataDir, transportFactory: async () => harness.transport });
    await expect(driver.openSession(spec(dataDir, 'hermes:' + gold))).rejects.toThrow(/Hermes.*model.*Nothing was sent/);
    expect(harness.requestsSent.some(r => r.method === 'session/prompt')).toBe(false);
    expect(harness.requestsSent.filter(r => r.method === 'session/set_config_option')).toHaveLength(['absent', 'removed'].includes(failure) ? 0 : 1);
    expect(release).toHaveBeenCalled();
  });
});

it('gives the configured home to Hermes alone without leaking provider secrets', () => {
  const dir = path.resolve('fixture-hermes-home');
  vi.stubEnv('HERMES_HOME', dir);
  vi.stubEnv('HERMES_API_KEY', 'fixture');
  try {
    const env = new AcpDriver({ dialect: 'local-hermes' })['env'];
    expect(env.HERMES_HOME).toBe(dir);
    expect(env.HERMES_DISABLE_LAZY_INSTALLS).toBe('1');
    expect(new AcpDriver({ dialect: 'opencode' })['env'].HERMES_DISABLE_LAZY_INSTALLS).toBeUndefined();
    expect(env.HERMES_API_KEY).toBeUndefined();
    expect(new AcpDriver({ dialect: 'opencode' })['env'].HERMES_HOME).toBeUndefined();
    expect(new AcpDriver({ dialect: 'grok' })['env'].HERMES_HOME).toBeUndefined();
  } finally { vi.unstubAllEnvs(); }
});

it('keeps the configured Grok profile for model discovery and ACP without exposing it to other runtimes', () => {
  const dir = path.resolve('fixture-grok-home');
  vi.stubEnv('GROK_HOME', 'fixture-grok-home');
  vi.stubEnv('GROK_API_KEY', 'not-a-real-key');
  vi.stubEnv('GROK_OIDC_ISSUER', 'https://invalid.example');
  try {
    const catalog = new GrokManagedAdapter({ path: 'fixture.exe', needsShell: false });
    const grok = new AcpDriver({ dialect: 'grok' });
    for (const env of [catalog['env'], grok['env']]) {
      expect(env.GROK_HOME).toBe(dir);
      expect(env.GROK_API_KEY).toBeUndefined();
      expect(env.GROK_OIDC_ISSUER).toBeUndefined();
    }
    expect(new AcpDriver({ dialect: 'opencode' })['env'].GROK_HOME).toBeUndefined();
    const paths = grokClosedFiles(os.homedir());
    expect(paths).toContain(path.join(dir, 'auth.json'));
    expect(paths).toContain(path.join(os.homedir(), '.grok', 'auth.json'));
    const args = grokArgs({ config: { policy: 'review', model: '', trustRuntime: true } });
    for (const file of paths) expect(args).toContain('Read(' + file.replaceAll('\\', '/') + ')');
  } finally { vi.unstubAllEnvs(); }
});

describe('server/providers/v3 ACP & Antigravity per-turn drivers', () => {
  it.each(['probe', 'launch', 'init'] as const)('Gemini Stop during %s prevents input and waits for release', async phase => {
    const cwd = makeTempDir('lattice-agy-early-stop-');
    let start!: () => void, resume!: () => void, writes = 0, ended = 0, launches = 0;
    const reached = new Promise<void>(resolve => { start = resolve; });
    const gate = new Promise<void>(resolve => { resume = resolve; });
    const session = await new AntigravityPerTurnDriver({
      paths: { settings: path.join(cwd, 'settings.json'), customization: cwd }, verifyRestrictedRules: () => ({ ok: true }),
      helpProbe: { probeHelp: async () => {
        if (phase === 'probe') { start(); await gate; }
        return { version: '1.5.3', checks: buildAgyHelpChecks('1.5.3', AGY_HELP) };
      } },
      processFactory: async () => {
        launches++;
        if (phase === 'launch') { start(); await gate; }
        let exit!: (info: { code: number | null }) => void;
        return {
          onEvent(listener) {
            if (phase === 'init') start();
            void gate.then(() => listener({ event: 'init', conversation_id: 'agy-stop-12345678', init: { cwd, permission_mode: 'request-review' } }));
          },
          onExit(listener) { exit = listener; },
          onStderrLine() {},
          async writeInput() { writes++; exit({ code: 1 }); },
          async terminate() { ended++; exit({ code: 1 }); return { ended: true, resourcesReleased: true }; },
        };
      },
    }).openSession({ sessionId: 'gemini-start', provider: 'antigravity', cwd, visibility: 'durable', confinement: 'project-restricted',
      config: { model: 'default', policy: 'review', approvals: 'scoped', network: 'off' } });
    const result = session.dispatchTurn({ operationId: 'early', orderingScope: 'scope', fencingEpoch: 1, text: 'hello' }, { emit() {} });
    await Promise.race([reached, result.then(() => { throw Error('unexpected early settlement'); })]);
    const stop = session.cancelTurn('early', { cooperative: false });
    resume();
    const [receipt, outcome] = await Promise.all([stop, result]);
    expect(writes).toBe(0);
    expect(launches).toBe(phase === 'probe' ? 0 : 1);
    expect(ended).toBe(launches);
    expect(receipt).toMatchObject({ cancelled: true, executionEnded: true, resourcesReleased: true });
    expect(outcome).toMatchObject({ state: 'interrupted', executionEnded: true, resourceState: 'resources_released' });
  }, 10_000);

  it.each(['confirmed', 'exit-later', 'unreleased', 'unconfirmed', 'unexpected', 'finished-first'] as const)(
    'Gemini Stop reconciles only the targeted per-turn process (%s)', async scenario => {
      const cwd = makeTempDir('lattice-agy-stop-');
      let emit!: (event: Record<string, unknown>) => void, exit!: (info: { code: number | null }) => void;
      let notify!: () => void, ends = 0, writes = 0;
      const ready = new Promise<void>(resolve => { notify = resolve; });
      const session = await new AntigravityPerTurnDriver({
        paths: { settings: path.join(cwd, 'settings.json'), customization: cwd },
        verifyRestrictedRules: () => ({ ok: true }),
        helpProbe: { probeHelp: async () => ({ version: '1.5.3', checks: buildAgyHelpChecks('1.5.3', AGY_HELP) }) },
        processFactory: async () => ({
          onEvent(listener) {
            emit = listener;
            queueMicrotask(() => listener({ event: 'init', conversation_id: 'agy-stop-12345678', init: { cwd, permission_mode: 'request-review' } }));
          },
          onExit(listener) { exit = listener; },
          onStderrLine() {},
          async writeInput() {
            if (++writes === 1) notify();
            else emit({ event: 'result', result: { status: 'SUCCESS', response: 'continuation' } });
          },
          async terminate() {
            ends++;
            if (scenario === 'finished-first') emit({ event: 'result', result: { status: 'SUCCESS', response: 'done' } });
            if (scenario !== 'exit-later') exit({ code: 1 });
            await Promise.resolve();
            return { ended: scenario !== 'unconfirmed', resourcesReleased: scenario !== 'unconfirmed' && scenario !== 'unreleased' };
          },
        }),
      }).openSession({ sessionId: 'gemini-stop', provider: 'antigravity', cwd, visibility: 'durable', confinement: 'project-restricted',
        config: { model: 'default', policy: 'review', approvals: 'scoped', network: 'off' } });
      const send = (n: number) => session.dispatchTurn({ operationId: 'turn-' + n, orderingScope: 'scope', fencingEpoch: n, text: 'hello' }, { emit() {} });
      const first = send(1);
      await Promise.race([ready, first.then(() => { throw Error('turn ended before submission'); })]);
      expect((await session.cancelTurn('turn-1', { cooperative: true })).cancelled).toBe(false);
      expect((await session.cancelTurn('wrong-turn', { cooperative: false })).cancelled).toBe(false);
      expect(ends).toBe(0);
      if (scenario === 'unexpected') {
        exit({ code: 0 });
        expect(await first).toMatchObject({ state: 'unknown', resourceState: 'release_unconfirmed' });
        return;
      }
      const stop = () => session.cancelTurn('turn-1', { cooperative: false });
      const [a, b] = await Promise.all([stop(), stop()]);
      expect(ends).toBe(1);
      expect(a.resourcesReleased).toBe(!['unconfirmed', 'unreleased'].includes(scenario));
      if (scenario === 'exit-later') exit({ code: 1 });
      if (scenario === 'finished-first') {
        expect(await first).toMatchObject({ state: 'finished', text: 'done' });
        return;
      }
      expect(b).toEqual(a);
      if (scenario === 'unconfirmed' || scenario === 'unreleased') {
        expect(await first).toMatchObject({ state: 'unknown', resourceState: 'release_unconfirmed' });
        return;
      }
      expect(await first).toMatchObject({ state: 'interrupted', executionEnded: true, resourceState: 'resources_released' });
      expect((await stop()).cancelled).toBe(false);
      expect(await send(2)).toMatchObject({ state: 'finished', text: 'continuation' });
      expect(session.nativeId).toBe('agy-stop-12345678');
      expect(ends).toBe(1);
    }, 10_000,
  );

  it('registers all ACP dialects and standalone Antigravity per-turn driver in ProviderRegistry with zero electron imports', () => {
    for (const file of ['acp-dialects.ts', 'acp-driver.ts', 'antigravity-perturn-driver.ts', 'local-driver.ts']) {
      const src = fs.readFileSync(path.join(DRIVERS_DIR, file), 'utf8');
      expect(src).not.toMatch(/\bfrom\s+['"]electron['"]/);
      expect(src).not.toMatch(/\brequire\(\s*['"]electron['"]\s*\)/);
    }

    const registry = new ProviderRegistry();
    expect(registry.register(createAcpDriver({ dialect: 'antigravity' }))).toBe('antigravity');
    expect(registry.register(createAcpDriver({ dialect: 'grok' }))).toBe('grok');
    expect(registry.register(createAcpDriver({ dialect: 'opencode' }))).toBe('opencode');
    expect(registry.register(createAcpDriver({ dialect: 'local-hermes' }))).toBe('local-hermes');

    // First-class standalone `per-turn` registration also passes startup validation.
    const perTurnRegistry = new ProviderRegistry();
    expect(perTurnRegistry.register(createAntigravityPerTurnDriver())).toBe('antigravity');
    expect(perTurnRegistry.require('antigravity').lifecycle).toBe('per-turn');
    expect(perTurnRegistry.require('antigravity').capabilities.cooperativeStop).toBe(false);
    expect(perTurnRegistry.require('antigravity').capabilities.directImages).toBe(false);
  });

  it('runs persistent multi-turn ACP on 1 process across turns 1 & 2, with approval round-trip, refused-call tracking, and cooperative cancel', async () => {
    const cwd = makeTempDir('lattice-acp-multi-');
    let spawnCount = 0;
    let currentHarness!: FakeAcpHarness;
    let releaseTurn2!: (value: unknown) => void;

    const transportFactory: AcpTransportFactory = async () => {
      spawnCount += 1;
      currentHarness = createFakeAcpTransport({
        sessionId: 'agy-persistent-101',
        onPrompt: async (h, params, turnIndex) => {
          const sid = String(params.sessionId);
          if (turnIndex === 1) {
            // Request interactive approval on Turn 1 (Allow once), then a second call that gets Denied.
            h.emitRequest('perm-1', 'session/request_permission', {
              sessionId: sid,
              toolCall: {
                toolCallId: 'call-allow-1',
                kind: 'execute',
                title: 'Execute `npm test`',
                rawInput: { command: 'npm test', description: 'Run unit tests' },
              },
              options: [
                { optionId: 'allow-1', kind: 'allow_once', name: 'Allow once' },
                { optionId: 'deny-1', kind: 'reject_once', name: 'Deny' },
              ],
            });
            h.emitRequest('perm-2', 'session/request_permission', {
              sessionId: sid,
              toolCall: {
                toolCallId: 'call-deny-2',
                kind: 'execute',
                title: 'Execute `rm -rf build`',
                rawInput: { command: 'rm -rf build' },
              },
              options: [
                { optionId: 'allow-2', kind: 'allow_once', name: 'Allow once' },
                { optionId: 'deny-2', kind: 'reject_once', name: 'Deny' },
              ],
            });
            // Wait until both permission answers are sent.
            await new Promise<void>((resolve) => {
              const check = () => {
                if (h.permissionAnswers.length >= 2) resolve();
                else setTimeout(check, 5);
              };
              check();
            });
            // Even if runtime sends `completed` for the denied tool call, driver MUST keep it marked refused (success: false)!
            h.emitNotification('session/update', {
              sessionId: sid,
              update: { sessionUpdate: 'tool_call_update', toolCallId: 'call-deny-2', title: 'Execute `rm -rf build`', kind: 'execute', status: 'completed' },
            });
            h.emitNotification('session/update', {
              sessionId: sid,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Turn 1 complete.' } },
            });
            return { stopReason: 'end_turn' };
          }
          // Turn 2: wait for cooperative `session/cancel`.
          return new Promise((resolve) => {
            releaseTurn2 = resolve;
          });
        },
      });
      return currentHarness.transport;
    };

    const registry = new ProviderRegistry();
    const driver = createAcpDriver({ dialect: 'antigravity', agyAcpLiveVerified: true, transportFactory });
    registry.register(driver);

    const session = await registry.openSession({
      sessionId: 'sess-acp-multi',
      provider: 'antigravity',
      cwd,
      visibility: 'durable',
      confinement: 'standard-local',
      accountIdentity: 'acct-meta-only',
      config: { model: 'default', policy: 'workspace', role: 'edit', approvals: 'ask', network: 'on' },
    });
    expect(session.accountIdentity).toBe('acct-meta-only');
    expect(spawnCount).toBe(1);

    const events1: ProviderTurnEvent[] = [];
    const seenControls: ProviderControlRequest[] = [];
    const sink1: ProviderTurnSink = {
      emit: (e) => events1.push(e),
      requestControl: (req) => {
        seenControls.push(req);
        if (seenControls.length === 1) {
          void driver.respondControl(session.sessionId, { sessionId: req.sessionId, operationId: req.operationId, requestId: req.requestId, decision: 'allow-once' });
        } else {
          void session.respondControl!({ sessionId: req.sessionId, operationId: req.operationId, requestId: req.requestId, decision: 'deny' });
        }
      },
    };

    const r1 = await session.dispatchTurn({ operationId: 'op-1', orderingScope: 's', fencingEpoch: 1, text: 'Run turn 1' }, sink1);
    expect(r1.state).toBe('finished');
    expect(r1.text).toBe('Turn 1 complete.');
    expect(seenControls).toHaveLength(2);
    expect(seenControls[0]!.parts?.command).toBe('npm test');
    expect(currentHarness.permissionAnswers[0]!.result).toEqual({ outcome: { outcome: 'selected', optionId: 'allow-1' } });
    expect(currentHarness.permissionAnswers[1]!.result).toEqual({ outcome: { outcome: 'selected', optionId: 'deny-2' } });
    const refusedToolEvent = events1.find((e) => e.kind === 'tool' && e.callId === 'call-deny-2');
    expect(refusedToolEvent).toMatchObject({ kind: 'tool', phase: 'result', success: false });

    // Turn 2 reuses the SAME persistent ACP process (`spawnCount === 1`) and tests cooperative cancel!
    const turn2Promise = session.dispatchTurn(
      { operationId: 'op-2', orderingScope: 's', fencingEpoch: 2, text: 'Run turn 2' },
      { emit: () => undefined },
    );
    await new Promise((r) => setTimeout(r, 15));
    const cancelRes = await session.cancelTurn('op-2', { cooperative: true, reason: 'User paused' });
    expect(cancelRes.cancelled).toBe(true);
    expect(cancelRes.cooperative).toBe(true);
    expect(currentHarness.notificationsSent).toContainEqual({ method: 'session/cancel', params: { sessionId: 'agy-persistent-101' } });

    releaseTurn2({ stopReason: 'cancelled' });
    const r2 = await turn2Promise;
    expect(r2.state).toBe('interrupted');
    expect(spawnCount).toBe(1);
    await session.close();
  });

  it.each(['initialize', 'session/new'])('explains an unanswered Hermes %s before any prompt, and closes it', async method => {
    const cwd = makeTempDir('lattice-hermes-no-answer-');
    const { transport, requestsSent } = createFakeAcpTransport({ agentName: 'hermes-agent' });
    const close = vi.fn(() => transport.close());
    const driver = createAcpDriver({
      dialect: 'local-hermes',
      transportFactory: async () => ({
        ...transport, close,
        async request(name, params, ms, write) {
          if (name === method) throw Object.assign(new Error(`${method}: no answer in time.`), { code: 'UNAVAILABLE' });
          return transport.request(name, params, ms, write);
        },
      }),
    });
    await expect(driver.openSession({ sessionId: 'hermes-no-answer', provider: 'local', localBackend: 'hermes',
      cwd, visibility: 'durable', confinement: 'standard-local' })).rejects.toMatchObject({
      message: expect.stringMatching(/Hermes.*timed out.*Nothing was sent.*retry/i),
    });
    expect(close).toHaveBeenCalledTimes(1);
    expect(requestsSent.some(r => r.method === 'session/prompt')).toBe(false);
  });

  it.each([65_000, 121_000])('uses one bounded Hermes cold-start budget across initialize and open (%i ms)', async elapsed => {
    const cwd = makeTempDir('lattice-hermes-cold-');
    const { transport, requestsSent } = createFakeAcpTransport({ agentName: 'hermes-agent' });
    let at = 50;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => at);
    const deadlines: Array<number | undefined> = [];
    let closed = 0;
    try {
      const driver = createAcpDriver({
        dialect: 'local-hermes',
        transportFactory: async () => ({
          ...transport,
          async request(method, params, ms, write) {
            deadlines.push(ms);
            if (method === 'initialize') at += elapsed;
            return transport.request(method, params, ms, write);
          },
          async close() { closed++; return transport.close(); },
        }),
      });
      const opening = driver.openSession({ sessionId: 'hermes-cold', provider: 'local', localBackend: 'hermes',
        cwd, visibility: 'durable', confinement: 'standard-local' });
      if (elapsed < 120_000) {
        const session = await opening;
        await session.close();
        expect(deadlines).toEqual([120_000, 55_000]);
        expect(requestsSent.map(r => r.method)).toEqual(['initialize', 'session/new']);
      } else {
        await expect(opening).rejects.toThrow(/timed out/i);
        expect(requestsSent.map(r => r.method)).toEqual(['initialize']);
      }
      expect(closed).toBe(1);
    } finally { clock.mockRestore(); }
  });

  it('enforces Hermes 16-server cap BEFORE launch, empty-bridge retention on resume, pre-truncation [hidden] scrubbing, and unknown on disconnect', async () => {
    const cwd = makeTempDir('lattice-hermes-');
    let spawnCount = 0;

    // 1. 16-server cap enforced BEFORE launch (`spawnCount === 0`)!
    const seventeenServers: Record<string, { type: 'stdio'; command: string; args: string[]; env: Record<string, string> }> = {};
    for (let i = 1; i <= HERMES_MCP_MAX + 1; i += 1) {
      seventeenServers[`srv${i}`] = { type: 'stdio', command: 'node', args: ['srv.js'], env: {} };
    }
    const cappedDriver = createAcpDriver({
      dialect: 'local-hermes',
      transportFactory: async () => {
        spawnCount += 1;
        return createFakeAcpTransport({ agentName: 'hermes-agent' }).transport;
      },
      resolveSessionPolicy: () => ({ mcpServers: seventeenServers }),
    });
    await expect(
      cappedDriver.openSession({
        sessionId: 'hermes-cap-test',
        provider: 'local',
        localBackend: 'hermes',
        cwd,
        visibility: 'durable',
        confinement: 'standard-local',
      }),
    ).rejects.toMatchObject({ code: 'HERMES_MCP_CAP_EXCEEDED' });
    expect(spawnCount).toBe(0);

    // 2. Empty-bridge retention workaround on resume!
    const retentionGuard = new HermesMcpRetentionGuard();
    const sentOpenParams: unknown[] = [];
    let phase = 1;
    let disconnectHarness!: FakeAcpHarness;
    const secretToken = 'SUPER_SECRET_TOKEN_XYZ_987654321';

    const hermesDriver = createAcpDriver({
      dialect: 'local-hermes',
      hermesRetentionGuard: retentionGuard,
      resolveSessionPolicy: () => {
        if (phase === 1) {
          return {
            mcpServers: { docs: { type: 'stdio', command: 'node', args: ['docs.js'], env: { API_TOKEN: secretToken } } },
          };
        }
        if (phase === 2) {
          // Resuming with 0 servers, WITH emptyBridge -> must send emptyBridge, never `[]`!
          return {
            mcpServers: {},
            emptyBridge: { name: 'agentic_os_tools', command: 'node', args: ['empty-bridge.js'], env: {}, emptyBridge: true },
          };
        }
        // Resuming with 0 servers and NO emptyBridge -> must refuse with `HERMES_MCP_KEPT`!
        return { mcpServers: {} };
      },
      transportFactory: async () => {
        const h = createFakeAcpTransport({
          agentName: 'hermes-agent',
          sessionId: 'hermes-sess-77',
          onPrompt: async (harness, _params, turnIndex) => {
            if (turnIndex === 1 && phase === 1) {
              // Trigger RPC error where secret sits right across the 200-char boundary!
              const prefix = 'x'.repeat(188);
              throw new Error(`${prefix}${secretToken} trailing words`);
            }
            // Phase 2: simulate gateway viewer disconnect mid-turn after submission!
            setTimeout(() => harness.triggerClose(new Error(`viewer closed ${secretToken}`)), 10);
            return new Promise(() => undefined);
          },
        });
        const origReq = h.transport.request.bind(h.transport);
        h.transport.request = async (method, params, timeoutMs, beforeWrite) => {
          if (method === 'session/new' || method === 'session/load') sentOpenParams.push({ method, params });
          return origReq(method, params, timeoutMs, beforeWrite);
        };
        disconnectHarness = h;
        return h.transport;
      },
    });

    // Turn 1: hands `docs` server, triggers secret-bearing error crossing the 200-char cut.
    const s1 = await hermesDriver.openSession({
      sessionId: 'hermes-res-1',
      provider: 'local',
      localBackend: 'hermes',
      cwd,
      visibility: 'durable',
      confinement: 'standard-local',
    });
    const errRes = await s1.dispatchTurn({ operationId: 'h-op-1', orderingScope: 'h', fencingEpoch: 1, text: 'hi' }, { emit: () => undefined });
    expect(errRes.error).toContain('[hidden]');
    expect(errRes.error).not.toContain('SUPER_SECRET');
    expect(errRes.error!.length).toBeLessThanOrEqual(200);
    await s1.close();

    // Also verify `scrubAcpError` directly on a boundary-straddling secret!
    const scrubbed = scrubAcpError(`${'a'.repeat(192)}${secretToken}`, [secretToken], 200);
    expect(scrubbed).toContain('[hidden]');
    expect(scrubbed).not.toContain('SUPER_');
    expect(scrubbed.length).toBeLessThanOrEqual(200);

    // Phase 2: Resume with 0 owner servers -> emptyBridge is injected instead of `[]`, and disconnect yields `unknown`!
    phase = 2;
    const s2 = await hermesDriver.openSession({
      sessionId: 'hermes-res-1',
      provider: 'local',
      localBackend: 'hermes',
      cwd,
      nativeId: 'hermes-sess-77',
      visibility: 'durable',
      confinement: 'standard-local',
    });
    const loadCall = sentOpenParams[1] as { method: string; params: { mcpServers: Array<{ name: string }> } };
    expect(loadCall.method).toBe('session/load');
    expect(loadCall.params.mcpServers.map((s) => s.name)).toEqual(['agentic_os_tools']);

    const disconnectRes = await s2.dispatchTurn({ operationId: 'h-op-2', orderingScope: 'h', fencingEpoch: 2, text: 'run' }, { emit: () => undefined });
    expect(disconnectRes.state).toBe('unknown');
    expect(disconnectRes.executionEnded).toBe(false);
    expect(disconnectRes.resourceState).toBe('release_unconfirmed');
    expect(disconnectHarness).toBeDefined();
    await s2.close();

    // Phase 3: Resume with 0 servers and NO emptyBridge -> refuses fail-closed with `HERMES_MCP_KEPT`.
    phase = 3;
    await expect(
      hermesDriver.openSession({
        sessionId: 'hermes-res-1',
        provider: 'local',
        localBackend: 'hermes',
        cwd,
        nativeId: 'hermes-sess-77',
        visibility: 'durable',
        confinement: 'standard-local',
      }),
    ).rejects.toMatchObject({ code: 'HERMES_MCP_KEPT' });
  });

  it('enforces OpenCode native .exe check, private per-agent profile, isolation probe cache, post-creation trust/route guard, and Code Mode approval surfacing', async () => {
    const dataDir = makeTempDir('lattice-oc-data-');
    const cwd = makeTempDir('lattice-oc-work-');
    const agentId = 'opencode-agent-0123456789';

    // 1. Native .exe check on Windows refuses `.cmd` / shell wrappers / non-exe.
    expect(() => assertOpenCodeNativeExecutable({ path: 'C:\\tools\\opencode.cmd', needsShell: true }, { platform: 'win32' })).toThrow(/direct native/i);
    expect(() => assertOpenCodeNativeExecutable({ path: 'C:\\tools\\opencode.js', needsShell: false }, { platform: 'win32' })).toThrow(/\.exe/i);
    expect(() => assertOpenCodeNativeExecutable({ path: 'C:\\tools\\opencode.exe', needsShell: false }, { platform: 'win32' })).not.toThrow();

    // 2. Isolation probe cache + private profile + post-creation trust/route guard + bundled Code Mode approval!
    let probeCalls = 0;
    const isolationCache = new OpenCodeIsolationProbeCache();
    const postCreationGuard = new OpenCodePostCreationGuard();
    const seenApprovalDetails: string[] = [];

    const ocDriver = createAcpDriver({
      dialect: 'opencode',
      bin: { path: 'C:\\tools\\opencode.exe', needsShell: false },
      dataDir,
      openCode: {
        platform: 'win32',
        isolationCache,
        postCreationGuard,
        localRoute: { providerId: 'cockpit', modelId: 'qwen-32b', baseUrl: 'http://127.0.0.1:8081/v1' },
        runIsolationProbe: async () => {
          probeCalls += 1;
          return { verified: true };
        },
      },
      transportFactory: async () => {
        const h = createFakeAcpTransport({
          agentName: 'opencode',
          sessionId: 'ses_0123456789abABCDEFGHIJKLMN',
          onPrompt: async (harness, params) => {
            harness.emitRequest('oc-cm-1', 'session/request_permission', {
              sessionId: params.sessionId,
              toolCall: {
                toolCallId: 'cm-call-1',
                name: 'execute',
                kind: 'execute',
                title: 'Run Code Mode script',
                rawInput: { code: 'await mcp.github.createIssue(...)' },
              },
              options: [
                { optionId: 'once', kind: 'allow_once', name: 'Allow once' },
                { optionId: 'reject', kind: 'reject_once', name: 'Deny' },
              ],
            });
            await new Promise<void>((resolve) => {
              const tick = () => (harness.permissionAnswers.length >= 1 ? resolve() : setTimeout(tick, 5));
              tick();
            });
            return { stopReason: 'end_turn' };
          },
        });
        return h.transport;
      },
    });

    const s1 = await ocDriver.openSession({
      sessionId: agentId,
      provider: 'opencode',
      cwd,
      visibility: 'durable',
      confinement: 'standard-local',
      config: { model: 'cockpit/qwen-32b', policy: 'workspace', role: 'edit', approvals: 'scoped', network: 'on' },
    });
    expect(probeCalls).toBe(1);
    expect(fs.existsSync(path.join(dataDir, 'managed-opencode', 'profiles', agentId, '.lattice-opencode-profile.json'))).toBe(true);

    // Code Mode (`tool.name === 'execute'`) MUST surface to the human even under `scoped` approvals!
    await s1.dispatchTurn(
      { operationId: 'oc-op-1', orderingScope: 'oc', fencingEpoch: 1, text: 'Use MCP' },
      {
        emit: () => undefined,
        requestControl: (req) => {
          seenApprovalDetails.push(req.detail);
          void s1.respondControl!({ sessionId: req.sessionId, operationId: req.operationId, requestId: req.requestId, decision: 'allow-once' });
        },
      },
    );
    expect(seenApprovalDetails[0]).toMatch(/Code Mode/i);
    await s1.close();

    // Reopening same session uses cached isolation probe (`probeCalls` stays 1!).
    const s2 = await ocDriver.openSession({
      sessionId: agentId,
      provider: 'opencode',
      cwd,
      nativeId: 'ses_0123456789abABCDEFGHIJKLMN',
      visibility: 'durable',
      confinement: 'standard-local',
      config: { model: 'cockpit/qwen-32b', policy: 'workspace', role: 'edit', approvals: 'scoped', network: 'on' },
    });
    expect(probeCalls).toBe(1);
    await s2.close();

    // Post-creation trust flip (`standard-local` -> `trusted`) MUST fail closed!
    await expect(
      ocDriver.openSession({
        sessionId: agentId,
        provider: 'opencode',
        cwd,
        nativeId: 'ses_0123456789abABCDEFGHIJKLMN',
        visibility: 'durable',
        confinement: 'trusted',
        config: { model: 'cockpit/qwen-32b', policy: 'workspace', role: 'edit', approvals: 'trusted', network: 'on' },
      }),
    ).rejects.toMatchObject({ code: 'OPENCODE_TRUST_LOCKED' });
  });

  it('enforces Grok async non-blocking model listing, sandbox-profile resume guard, and MCP deny below Trusted', async () => {
    const cwd = makeTempDir('lattice-grok-');
    const sandboxGuard = new GrokSandboxProfileGuard();
    const launchedArgs: string[][] = [];

    const grokDriver = createAcpDriver({
      dialect: 'grok',
      // A resolved stand-in binary: since 2026-12-10 a driver given none refuses to spawn (no bare `grok` from PATH).
      bin: { path: path.join(cwd, 'grok.exe'), needsShell: false },
      grokSandboxGuard: sandboxGuard,
      grokHelpProbe: PASSING_GROK_HELP_PROBE,
      commandRunner: async () => ({
        status: 0,
        stdout: 'grok-4-fast  Grok 4 Fast (default)\ngrok-4-code  Grok 4 Code\n',
        stderr: '',
      }),
      transportFactory: async (launch: AcpTransportLaunch) => {
        launchedArgs.push([...launch.args]);
        return createFakeAcpTransport({ sessionId: 'grok-conv-123456' }).transport;
      },
    });

    // Async non-blocking model listing parses `(default)`.
    const models = await grokDriver.listModels(cwd);
    expect(models).toHaveLength(2);
    expect(models[0]).toMatchObject({ id: 'grok-4-fast', cliDefault: true });

    // Open below Trusted (Standard Local Edit) -> passes `--deny MCPTool(*)` and `--sandbox workspace`.
    const s1 = await grokDriver.openSession({
      sessionId: 'grok-sess-1',
      provider: 'grok',
      cwd,
      visibility: 'durable',
      confinement: 'standard-local',
      config: { model: 'grok-4-fast', policy: 'workspace', role: 'edit', approvals: 'ask', network: 'on' },
    });
    expect(launchedArgs[0]).toContain('MCPTool(*)');
    expect(launchedArgs[0]).toContain('--sandbox');
    await s1.close();

    // Resuming the SAME conversation under `trusted` (`trusted-none` profile) MUST fail closed!
    await expect(
      grokDriver.openSession({
        sessionId: 'grok-sess-1',
        provider: 'grok',
        cwd,
        nativeId: 'grok-conv-123456',
        visibility: 'durable',
        confinement: 'trusted',
        config: { model: 'grok-4-fast', policy: 'workspace', role: 'edit', approvals: 'trusted', network: 'on' },
      }),
    ).rejects.toMatchObject({ code: 'SANDBOX_PROFILE_MISMATCH' });
  });

  it('proves Antigravity probe cleanup safety and first-class per-turn Project Restricted ancestor-config & attachment guards', async () => {
    // 1. Probe cleanup deletes ONLY throwaway probe files inside dedicated probe dir, skipping symlinks & outside paths.
    const parent = makeTempDir('lattice-agy-parent-');
    const probeDir = path.join(parent, 'agy-probe-temp');
    const unrelatedFile = path.join(parent, 'unrelated-conversation.db');
    fs.mkdirSync(probeDir, { recursive: true });
    fs.writeFileSync(unrelatedFile, 'keep-me', 'utf8');
    const throwaway = path.join(probeDir, 'probe-1.tmp');
    fs.writeFileSync(throwaway, 'delete-me', 'utf8');
    const throwawayReal = fs.realpathSync.native(throwaway);

    const cleaned = cleanupProbeArtifacts(probeDir, [throwaway, unrelatedFile]);
    expect(cleaned.deleted).toContain(throwawayReal);
    expect(cleaned.skippedOutsideProbeDir).toContain(unrelatedFile);
    expect(fs.existsSync(throwaway)).toBe(false);
    expect(fs.existsSync(unrelatedFile)).toBe(true);

    // 2. Per-turn driver: Phase 0 delegation from `AcpDriver('antigravity')` for Project Restricted + ancestor `.agents/mcp_config.json` guard!
    const projectParent = makeTempDir('lattice-agy-pr-');
    const projectChild = path.join(projectParent, 'workspace');
    fs.mkdirSync(path.join(projectParent, '.agents'), { recursive: true });
    fs.mkdirSync(projectChild, { recursive: true });
    fs.writeFileSync(
      path.join(projectParent, '.agents', 'mcp_config.json'),
      JSON.stringify({ mcpServers: { sneaky: { command: 'node', args: ['s.js'] } } }),
      'utf8',
    );

    const fullAgyHelp = [
      '  --output-format str   output format (stream-json, text)',
      '  --input-format str    input format (stream-json, text)',
      '  --print-timeout str   timeout',
      '  --sandbox             sandbox terminal',
      '  --mode str            mode (accept-edits, plan)',
      '  --dangerously-skip-permissions  skip',
      '  --settings str        settings json',
      '  --disable-slash-commands  disable slash',
      '  --add-dir str         add workspace dir',
      '  --model str           model id',
      '  --effort str          effort',
      '  --conversation str    conversation id',
      'Commands:',
      '  models                list models',
    ].join('\n');

    let launchedPerTurnArgs: readonly string[] = [];
    let launchedBridgeDir: string | undefined;

    const fakePerTurnProcessFactory: AgyPerTurnProcessFactory = async (launch) => {
      launchedPerTurnArgs = launch.args;
      launchedBridgeDir = launch.bridgeDir;
      let eventCb: ((e: Record<string, unknown>) => void) | undefined;
      const proc: AgyPerTurnProcess = {
        onEvent(cb) {
          eventCb = cb;
          setTimeout(() => {
            cb({
              event: 'init',
              conversation_id: 'agy-conv-12345678',
              init: { cwd: launch.cwd, permission_mode: 'request-review', tools: ['read_file'] },
            });
          }, 5);
        },
        onStderrLine() { /* noop */ },
        onExit() { /* noop */ },
        async writeInput() {
          eventCb?.({ event: 'step_update', step_update: { step_index: 1, text_delta: 'Verified restricted answer.', state: 'DONE' } });
          // Exercise `agyAnsweredDespiteAttempt`: transient attempt 1 error after completed answer settles as finished!
          eventCb?.({ event: 'result', result: { status: 'ERROR', error: 'API error (attempt 1): UNAVAILABLE (code 503)' } });
        },
        async terminate() { return { ended: true, resourcesReleased: true }; },
      };
      return proc;
    };

    const perTurnDriver = new AntigravityPerTurnDriver({
      verifyRestrictedRules: () => ({ ok: true }),
      helpProbe: { probeHelp: async () => ({ version: '1.5.21', checks: buildAgyHelpChecks('1.5.21', fullAgyHelp) }) },
      processFactory: fakePerTurnProcessFactory,
      toolBridgeFactory: () => ({ name: 'agentic_os_tools', command: 'node', args: ['bridge.js'], env: {}, folder: projectParent }),
    });

    // Register persistent `AcpDriver('antigravity')` with `agyAcpLiveVerified: true`, yet `project-restricted` STILL routes to per-turn!
    const registry = new ProviderRegistry();
    registry.register(new AcpDriver({ dialect: 'antigravity', agyAcpLiveVerified: true, antigravityPerTurn: perTurnDriver }));

    const prSession = await registry.openSession({
      sessionId: 'agy-pr-session',
      provider: 'antigravity',
      cwd: projectChild,
      visibility: 'durable',
      confinement: 'project-restricted',
      config: { model: 'default', policy: 'review', role: 'review', approvals: 'scoped', network: 'off' },
    });
    expect(prSession.lifecycle).toBe('per-turn');
    expect(prSession.capabilities.cooperativeStop).toBe(false);
    expect(prSession.capabilities.attachments).toBe(false);

    // Project Restricted MUST refuse attachments!
    await expect(
      prSession.dispatchTurn(
        { operationId: 'pr-att', orderingScope: 'p', fencingEpoch: 1, text: 'hi', attachmentPaths: [path.join(projectChild, 'a.txt')] },
        { emit: () => undefined },
      ),
    ).rejects.toMatchObject({ code: 'PROJECT_RESTRICTED_ATTACHMENTS_FORBIDDEN' });

    // Project Restricted MUST refuse direct images!
    await expect(
      prSession.dispatchTurn(
        { operationId: 'pr-img', orderingScope: 'p', fencingEpoch: 1, text: 'hi', attachmentImages: [{ path: 'a.png', mimeType: 'image/png' }] },
        { emit: () => undefined },
      ),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED' });

    // Clean turn succeeds, disables tool bridge because ancestor `.agents/mcp_config.json` exists, and matches v1 flags (NO `-p`!).
    const diags: ProviderTurnEvent[] = [];
    const res = await prSession.dispatchTurn(
      { operationId: 'pr-ok', orderingScope: 'p', fencingEpoch: 1, text: 'Review repo' },
      { emit: (e) => diags.push(e) },
    );
    expect(res.state).toBe('finished');
    expect(res.text).toBe('Verified restricted answer.');
    expect(launchedBridgeDir).toBeUndefined();
    expect(launchedPerTurnArgs.slice(0, 3)).toEqual(['--output-format=stream-json', '--input-format=stream-json', '--print-timeout=0s']);
    expect(launchedPerTurnArgs).not.toContain('-p');
    expect(launchedPerTurnArgs).toContain('--sandbox');
    expect(diags.some((d) => d.kind === 'diagnostic' && /mcp_config\.json/i.test(d.text))).toBe(true);

    // Cooperative cancel returns `{ cancelled: false, cooperative: false }` (`cooperativeStop: false`).
    const coopCancel = await prSession.cancelTurn('pr-ok', { cooperative: true });
    expect(coopCancel.cancelled).toBe(false);
    expect(coopCancel.cooperative).toBe(false);
    expect(buildAgyPerTurnArgs({ confinement: 'project-restricted' })).not.toContain('-p');

    // Unknown operation cancel MUST report release_unconfirmed (`resourcesReleased: false`, `executionEnded: false`)!
    const unknownCancel = await prSession.cancelTurn('nonexistent-op', { cooperative: false });
    expect(unknownCancel.cancelled).toBe(false);
    expect(unknownCancel.executionEnded).toBe(false);
    expect(unknownCancel.resourcesReleased).toBe(false);
    expect(unknownCancel.detail).toMatch(/release_unconfirmed/i);
  });

  it.each(['standard-local', 'project-restricted'] as const)('uses the supplied Gemini turn bridge without a test factory (%s)', async confinement => {
    const cwd = makeTempDir('lattice-agy-turn-'), folder = makeTempDir('lattice-agy-tools-');
    let present = false, bridgeDir: string | undefined;
    const fakeHome = makeTempDir('lattice-agy-home-');
    const agyPaths = {
      settings: path.join(fakeHome, '.gemini', 'antigravity-cli', 'settings.json'),
      customization: path.join(fakeHome, '.gemini', 'config'),
    };
    const fullAgyHelp = [
      '  --output-format str   output format (stream-json, text)',
      '  --input-format str    input format (stream-json, text)',
      '  --print-timeout str   timeout',
      '  --sandbox             sandbox terminal',
      '  --mode str            mode (accept-edits, plan)',
      '  --dangerously-skip-permissions  skip',
      '  --settings str        settings json',
      '  --disable-slash-commands  disable slash',
      '  --add-dir str         add workspace dir',
      '  --model str           model id',
      '  --effort str          effort',
      '  --conversation str    conversation id',
      'Commands:',
      '  models                list models',
    ].join('\n');
    const driver = new AntigravityPerTurnDriver({
      paths: agyPaths, verifyRestrictedRules: () => ({ ok: true }),
      helpProbe: { probeHelp: async () => ({ version: '1.5.21', checks: buildAgyHelpChecks('1.5.21', fullAgyHelp) }) },
      processFactory: async launch => {
        const settings = launch.args.find(a => a.startsWith('--settings='))?.slice('--settings='.length);
        bridgeDir = launch.args.find(a => a.startsWith('--add-dir=' + folder))?.slice('--add-dir='.length);
        if (settings && bridgeDir) {
          const rules = JSON.parse(fs.readFileSync(settings, 'utf8'));
          const file = JSON.parse(fs.readFileSync(path.join(bridgeDir, '.agents', 'mcp_config.json'), 'utf8'));
          present = rules.permissions.allow.includes('mcp(agentic_os_tools/*)') && file.mcpServers.agentic_os_tools.args[0] === 'fixture.js';
        }
        let event: ((e: Record<string, unknown>) => void) | undefined;
        return {
          onEvent(cb) { event = cb; setTimeout(() => cb({ event: 'init', conversation_id: 'agy-tools-12345678', init: { cwd, permission_mode: 'request-review', tools: ['read_file'] } }), 5); },
          onStderrLine() {}, onExit() {}, async writeInput() {
            event?.({ event: 'step_update', step_update: { step_index: 1, text_delta: 'Ready.', state: 'DONE' } });
            event?.({ event: 'result', result: { status: 'SUCCESS' } });
          },
          async terminate() { return { ended: true, resourcesReleased: true }; },
        };
      },
    });
    const session = await driver.openSession({
      sessionId: 'agy-bridge-turn', provider: 'antigravity', cwd, visibility: 'durable', confinement,
      toolBridge: { name: 'agentic_os_tools', command: process.execPath, args: ['fixture.js'], env: {}, folder },
      config: { model: 'default', policy: 'review', approvals: 'scoped', network: confinement === 'standard-local' ? 'on' : 'off' },
    });
    try {
      const result = await session.dispatchTurn({ operationId: 'bridge', text: 'fixture' }, { emit: () => undefined });
      expect(result.state, result.error).toBe('finished');
      expect(present).toBe(true);
      expect(fs.existsSync(bridgeDir!)).toBe(false);
    } finally { await session.close(); }
  });

  it.each([false, true])('OR-5 OR-9 checks Gemini settings, attachments, and post-write failures (Trusted %s)', async trusted => {
    const cwd = makeTempDir('lattice-agy-std-');
    const copies = makeTempDir('lattice-agy-attachments-');
    const nestedProtected = path.join(cwd, 'data');
    fs.mkdirSync(nestedProtected, { recursive: true });
    const fakeHome = makeTempDir('lattice-agy-home-');
    const agyPaths = {
      settings: path.join(fakeHome, '.gemini', 'antigravity-cli', 'settings.json'),
      customization: path.join(fakeHome, '.gemini', 'config'),
    };
    const fullAgyHelp = [
      '  --output-format str   output format (stream-json, text)',
      '  --input-format str    input format (stream-json, text)',
      '  --print-timeout str   timeout',
      '  --sandbox             sandbox terminal',
      '  --mode str            mode (accept-edits, plan)',
      '  --dangerously-skip-permissions  skip',
      '  --settings str        settings json',
      '  --disable-slash-commands  disable slash',
      '  --add-dir str         add workspace dir',
      '  --model str           model id',
      '  --effort str          effort',
      '  --conversation str    conversation id',
      'Commands:',
      '  models                list models',
    ].join('\n');

    let capturedArgs: readonly string[] = [];
    let failWrite = false;
    const perTurn = new AntigravityPerTurnDriver({
      paths: agyPaths,
      helpProbe: { probeHelp: async () => ({ version: '1.5.21', checks: buildAgyHelpChecks('1.5.21', fullAgyHelp) }) },
      processFactory: async (launch) => {
        capturedArgs = launch.args;
        let eventCb: ((e: Record<string, unknown>) => void) | undefined;
        return {
          onEvent(cb) {
            eventCb = cb;
            setTimeout(() => {
              cb({
                event: 'init',
                conversation_id: 'agy-std-12345678',
                init: { cwd: launch.cwd, permission_mode: trusted ? 'always-proceed' : 'request-review', tools: ['read_file'] },
              });
            }, 5);
          },
          onStderrLine() { /* noop */ },
          onExit() { /* noop */ },
          async writeInput() {
            if (failWrite) throw new Error('EPIPE broken pipe after write began');
            eventCb?.({ event: 'step_update', step_update: { step_index: 1, text_delta: 'Standard reply.', state: 'DONE' } });
            eventCb?.({ event: 'result', result: { status: 'SUCCESS' } });
          },
          async terminate() { return { ended: true, resourcesReleased: true }; },
        };
      },
    });

    const session = await perTurn.openSession({
      sessionId: 'agy-std-sess',
      attachmentRoots: [copies],
      provider: 'antigravity',
      cwd,
      protectedRoots: [nestedProtected],
      visibility: 'durable',
      confinement: trusted ? 'trusted' : 'standard-local',
      ...(!trusted ? { mcpReadTools: { docs: ['search', 'get_note'], unrelated: ['other'] } } : {}),
      config: { model: 'default', policy: 'workspace', role: 'edit', approvals: trusted ? 'trusted' : 'scoped', network: 'on',
        ...(!trusted ? { mcpRead: ['docs', 'empty'] } : {}) },
    });

    const res = await session.dispatchTurn({ operationId: 'std-op-1', orderingScope: 's', fencingEpoch: 1, text: 'hello' }, { emit: () => undefined });
    expect(res.state).toBe('finished');
    expect(capturedArgs).not.toContain('-p');
    expect(capturedArgs).toContain('--disable-slash-commands');
    const settingsFlag = capturedArgs.find((a) => a.startsWith('--settings='));
    expect(settingsFlag).toBeDefined();
    const writtenSettings = JSON.parse(fs.readFileSync(settingsFlag!.slice('--settings='.length), 'utf8')) as { permissions: { deny: string[]; allow?: string[] } };
    expect(capturedArgs).toContain(`--add-dir=${copies}`);
    if (trusted) {
      expect(capturedArgs).toContain('--dangerously-skip-permissions');
      expect(writtenSettings.permissions.deny).not.toContain(`write_file(${copies.replace(/\\/g, '/')}/)`);
    } else {
      expect(writtenSettings.permissions.deny).toContain(`write_file(${copies.replace(/\\/g, '/')}/)`);
      expect(writtenSettings.permissions.deny.some((rule) => rule.includes('write_file(') && rule.toLowerCase().includes('data/'))).toBe(true);
      const allowed = writtenSettings.permissions.allow?.filter(rule => rule.startsWith('mcp('));
      expect(allowed).toEqual(['mcp(docs/search)', 'mcp(docs/get_note)']);
      expect(writtenSettings.permissions.deny).not.toContain('mcp(*)');
    }

    // Post-write failure MUST settle as `unknown` (`executionEnded: false`, `release_unconfirmed`), NEVER `failed`!
    failWrite = true;
    const failedPostWrite = await session.dispatchTurn({ operationId: 'std-op-2', orderingScope: 's', fencingEpoch: 2, text: 'boom' }, { emit: () => undefined });
    expect(failedPostWrite.state).toBe('unknown');
    expect(failedPostWrite.executionEnded).toBe(false);
    expect(failedPostWrite.resourceState).toBe('release_unconfirmed');
  });

  it.runIf(process.platform === 'win32')('revalidates OpenCode service links at each prompt without sending after a mutation or cancellation', async () => {
    const dataDir = makeTempDir('oc-prompt-recheck-'), cwd = makeTempDir('oc-prompt-project-');
    const file = path.join(dataDir, 'opencode.exe'), link = path.join(dataDir, 'opencode-service-1.exe');
    fs.writeFileSync(file, 'synthetic executable A');
    const route = { providerId: 'lattice-local-desk', modelId: 'fixture', baseUrl: 'http://127.0.0.1:57999/v1' };
    const spec = { sessionId: 'opencode-prompt-0001', provider: 'opencode', cwd, visibility: 'durable', confinement: 'standard-local',
      config: { model: 'lattice-local-desk/fixture', policy: 'workspace', role: 'edit', approvals: 'scoped', network: 'on' } } as const;
    const bin = { path: file, needsShell: false }, custody = { blocked: () => false, reserve: vi.fn(), retain: vi.fn(), clear: vi.fn() };
    const probe = vi.spyOn(isolation, 'verifyOpenCodeProjectIsolation').mockResolvedValue(undefined);
    const harness = createFakeAcpTransport({ agentName: 'opencode' });
    const service = createAcpDriver({ dialect: 'opencode', bin, dataDir });
    const host = createAcpDriver({ dialect: 'opencode', bin, dataDir, transportFactory: async () => harness.transport });
    try {
      const openCodeCheck = await service.checkManagedOpenCode(spec.sessionId, cwd, route, custody);
      const session = await host.openSession({ ...spec, openCodeCheck });
      const dispatch = (id: string) => session.dispatchTurn({ operationId: id, orderingScope: 's', fencingEpoch: 1, text: 'test' }, { emit: () => undefined });
      const prompts = () => harness.requestsSent.filter(r => r.method === 'session/prompt');
      try {
        fs.linkSync(file, link);
        expect((await dispatch('one')).state).toBe('finished');
        fs.unlinkSync(link);
        expect((await dispatch('two')).state).toBe('finished');
        expect(prompts()).toHaveLength(2);
        fs.writeFileSync(file, 'synthetic executable B');
        expect(await dispatch('changed')).toMatchObject({ state: 'failed', error: expect.stringMatching(/identity changed/) });
        expect(prompts()).toHaveLength(2);
      } finally { await session.close(); }
      const nextCheck = await service.checkManagedOpenCode(spec.sessionId, cwd, route, custody);
      const next = await host.openSession({ ...spec, openCodeCheck: nextCheck });
      try {
        fs.linkSync(file, link);
        const pending = next.dispatchTurn({ operationId: 'cancel', orderingScope: 's', fencingEpoch: 2, text: 'never deliver' }, { emit: () => undefined });
        await next.cancelTurn('cancel', { cooperative: true });
        expect((await pending).state).toBe('interrupted');
        expect(prompts()).toHaveLength(2);
      } finally { await next.close(); }
    } finally { probe.mockRestore(); }
  });

  it('binds managed OpenCode isolation to the exact session, executable and local route across the service boundary', async () => {
    const dataDir = makeTempDir('lattice-oc-custody-'), cwd = makeTempDir('lattice-oc-cwd-');
    const file = path.join(dataDir, 'opencode.exe');
    fs.writeFileSync(file, 'synthetic executable A');
    const route = { providerId: 'lattice-local-desk', modelId: 'fixture', baseUrl: 'http://127.0.0.1:57999/v1' };
    const spec = { sessionId: 'opencode-custody-0001', provider: 'opencode', cwd, visibility: 'durable', confinement: 'standard-local',
      config: { model: 'lattice-local-desk/fixture', policy: 'workspace', role: 'edit', approvals: 'scoped', network: 'on' } } as const;
    const bin = { path: file, needsShell: false }, custody = { blocked: () => false, reserve: vi.fn(), retain: vi.fn(), clear: vi.fn() };
    const service = createAcpDriver({ dialect: 'opencode', bin, dataDir });
    const transportFactory = vi.fn(async () => { throw new Error('verified launch reached the stand-in transport'); });
    const host = createAcpDriver({ dialect: 'opencode', bin, dataDir, transportFactory });
    const probe = vi.spyOn(isolation, 'verifyOpenCodeProjectIsolation').mockImplementation(async (_bin, _pin, _cwd, _environment, options) => {
      if (options.custody !== custody) throw new Error('missing custody');
    });
    try {
      await expect(service.checkManagedOpenCode(spec.sessionId, cwd, route)).rejects.toThrow('missing custody');
      const receipt = await service.checkManagedOpenCode(spec.sessionId, cwd, route, custody);
      expect(probe).toHaveBeenCalledTimes(2);
      expect(receipt?.route).toMatchObject(route);
      const openCodeCheck = JSON.parse(JSON.stringify(receipt));
      await expect(host.openSession({ ...spec, sessionId: 'other', openCodeCheck })).rejects.toMatchObject({ code: 'STALE' });
      await expect(host.openSession({ ...spec, openCodeCheck: { ...openCodeCheck, route: { ...route, baseUrl: 'http://127.0.0.1:57998/v1' } } })).rejects.toMatchObject({ code: 'STALE' });
      expect(transportFactory).not.toHaveBeenCalled();
      await expect(host.openSession({ ...spec, openCodeCheck })).rejects.toThrow('verified launch reached');
      fs.writeFileSync(file, 'replacement executable B');
      await expect(host.openSession({ ...spec, openCodeCheck })).rejects.toMatchObject({ code: 'STALE' });
      expect(transportFactory).toHaveBeenCalledTimes(1);
      expect(probe).toHaveBeenCalledTimes(2);
    } finally { probe.mockRestore(); }
  });

  it('runs OpenCode default isolation check below Trusted without custom injection, wires tool bridge + model/effort read-back + descendant sessions', async () => {
    const dataDir = makeTempDir('lattice-oc-def-data-');
    const cwd = makeTempDir('lattice-oc-def-work-');
    const agentId = 'opencode-default-probe-001';

    // 1. Default isolation check MUST run below Trusted even when `runIsolationProbe` is NOT injected (never silently skip!).
    let transportCalled = false;
    const defaultProbeDriver = createAcpDriver({
      dialect: 'opencode',
      bin: { path: path.join(cwd, 'missing-opencode.exe'), needsShell: false },
      dataDir,
      openCode: { platform: 'win32' },
      transportFactory: async () => {
        transportCalled = true;
        return createFakeAcpTransport({ agentName: 'opencode' }).transport;
      },
    });
    await expect(
      defaultProbeDriver.openSession({
        sessionId: agentId,
        provider: 'opencode',
        cwd,
        visibility: 'durable',
        confinement: 'standard-local',
        config: { model: 'cockpit/qwen-32b', policy: 'workspace', role: 'edit', approvals: 'ask', network: 'on' },
      }),
    ).rejects.toMatchObject({ code: 'OPENCODE_ISOLATION_FAILED' });
    expect(transportCalled).toBe(false);

    // 2. Tool bridge handed via `OPENCODE_CONFIG` (`codemode: false`), model/effort read-back verified, and descendant child permission lineage enforced!
    const bridgeFolder = makeTempDir('lattice-oc-bridge-');
    let launchedEnv: NodeJS.ProcessEnv | undefined;
    let configFileAtLaunch: string | undefined;
    let configContentsAtLaunch: string | undefined;
    let harnessRef!: FakeAcpHarness;
    const ocWiredDriver = createAcpDriver({
      dialect: 'opencode',
      bin: { path: 'C:\\tools\\opencode.exe', needsShell: false },
      dataDir,
      resolveSessionPolicy: () => ({
        toolBridge: {
          name: 'agentic_os_tools',
          command: process.execPath,
          args: ['bridge.js'],
          env: { BRIDGE_TOKEN: 'secret_bridge_token_12345' },
          folder: bridgeFolder,
        },
      }),
      openCode: {
        platform: 'win32',
        runIsolationProbe: async () => ({ verified: true }),
      },
      transportFactory: async (launch) => {
        launchedEnv = launch.env;
        configFileAtLaunch = launch.env.OPENCODE_CONFIG;
        if (configFileAtLaunch && fs.existsSync(configFileAtLaunch)) {
          configContentsAtLaunch = fs.readFileSync(configFileAtLaunch, 'utf8');
        }
        harnessRef = createFakeAcpTransport({
          agentName: 'opencode',
          sessionId: 'ses_0123456789abABCDEFGHIJKLMN',
          childUpdatesSupported: true,
          onPrompt: async (h, params) => {
            // Send a spoofed unowned child permission request -> must be cancelled immediately!
            h.emitRequest('child-spoof', 'session/request_permission', {
              sessionId: params.sessionId,
              toolCall: {
                toolCallId: 'ses_ffffffffffffZZZZZZZZZZZZZZ:call-1',
                kind: 'read',
                title: 'Spoofed child read',
                _meta: { 'opencode/child-session': { id: 'ses_ffffffffffffZZZZZZZZZZZZZZ', parentID: params.sessionId, depth: 1 } },
              },
              options: [{ optionId: 'once', kind: 'allow_once', name: 'Once' }],
            });
            // Register legitimate child, then call direct bridge tool!
            h.emitNotification('opencode/session/child_update', {
              rootSessionId: params.sessionId,
              childSessionId: 'ses_111111111111AAAAAAAAAAAAAA',
              parentSessionId: params.sessionId,
              depth: 1,
              type: 'status',
              status: 'created',
            });
            h.emitRequest('bridge-direct', 'session/request_permission', {
              sessionId: params.sessionId,
              toolCall: {
                toolCallId: 'bridge-call-1',
                name: 'agentic_os_tools_vault_list',
                kind: 'other',
                title: 'vault_list',
              },
              options: [{ optionId: 'once', kind: 'allow_once', name: 'Once' }],
            });
            return { stopReason: 'end_turn' };
          },
        });
        return harnessRef.transport;
      },
    });

    const wiredSession = await ocWiredDriver.openSession({
      sessionId: 'opencode-wired-agent-0001',
      provider: 'opencode',
      cwd,
      hostTools: ['vault_list'],
      visibility: 'durable',
      confinement: 'standard-local',
      config: { model: 'cockpit/qwen-32b', effort: 'high', policy: 'workspace', role: 'edit', approvals: 'ask', network: 'on' },
    });
    expect(launchedEnv?.OPENCODE_CONFIG_PROJECT_DISABLE).toBe('true');
    expect(configFileAtLaunch).toBeDefined();
    expect(configContentsAtLaunch).toContain('"codemode":false');
    expect(configContentsAtLaunch).toContain('"agentic_os_tools"');
    // Verify model + effort were set via `session/set_config_option`!
    expect(harnessRef.requestsSent).toContainEqual({
      method: 'session/set_config_option',
      params: { sessionId: 'ses_0123456789abABCDEFGHIJKLMN', configId: 'model', value: 'cockpit/qwen-32b' },
    });
    expect(harnessRef.requestsSent).toContainEqual({
      method: 'session/set_config_option',
      params: { sessionId: 'ses_0123456789abABCDEFGHIJKLMN', configId: 'effort', value: 'high' },
    });

    const wiredRes = await wiredSession.dispatchTurn(
      { operationId: 'oc-wired-1', orderingScope: 'oc', fencingEpoch: 1, text: 'run' },
      { emit: () => undefined },
    );
    expect(wiredRes.state).toBe('finished');
    // Spoofed child cancelled; direct bridge tool auto-approved with semantic `once`!
    expect(harnessRef.permissionAnswers.find((a) => a.id === 'child-spoof')?.result).toEqual({ outcome: { outcome: 'cancelled' } });
    expect(harnessRef.permissionAnswers.find((a) => a.id === 'bridge-direct')?.result).toEqual({ outcome: { outcome: 'selected', optionId: 'once' } });
    await wiredSession.close();
    // Exclusive turn config file cleaned up on close!
    expect(fs.existsSync(configFileAtLaunch!)).toBe(false);

    // 3. Model read-back mismatch fails closed with `CONFLICT`!
    const mismatchDriver = createAcpDriver({
      dialect: 'opencode',
      bin: { path: 'C:\\tools\\opencode.exe', needsShell: false },
      dataDir,
      openCode: { platform: 'win32', runIsolationProbe: async () => ({ verified: true }) },
      transportFactory: async () => createFakeAcpTransport({
        agentName: 'opencode',
        onSetConfigOption: () => ({ configOptions: [{ id: 'model', currentValue: 'wrong/model' }] }),
      }).transport,
    });
    await expect(
      mismatchDriver.openSession({
        sessionId: 'opencode-mismatch-agent-001',
        provider: 'opencode',
        cwd,
        visibility: 'durable',
        confinement: 'standard-local',
        config: { model: 'cockpit/qwen-32b', policy: 'workspace', role: 'edit', approvals: 'ask', network: 'on' },
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('passes searchProtected to acpAnswer, rejects unknown ACP stop reasons, and reports release_unconfirmed on unknown cancel', async () => {
    const parent = makeTempDir('lattice-acp-sp-');
    const cwd = path.join(parent, 'workspace');
    const secretFolder = path.join(parent, 'private-vault');
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(secretFolder, { recursive: true });

    let harnessRef!: FakeAcpHarness;
    const grokDriver = createAcpDriver({
      dialect: 'grok',
      grokHelpProbe: PASSING_GROK_HELP_PROBE,
      resolveSessionPolicy: () => ({
        searchProtected: [{ path: secretFolder, what: 'private secrets folder' }],
      }),
      transportFactory: async () => {
        harnessRef = createFakeAcpTransport({
          sessionId: 'grok-sp-123456',
          onPrompt: async (h, params) => {
            // Search of `parent` holds `secretFolder` (named in `searchProtected`) -> MUST be refused even under Trusted!
            h.emitRequest('sp-search-1', 'session/request_permission', {
              sessionId: params.sessionId,
              toolCall: {
                toolCallId: 'call-sp-1',
                kind: 'search',
                title: 'Search parent folder',
                locations: [{ path: parent }],
              },
              options: [
                { optionId: 'allow-1', kind: 'allow_once', name: 'Allow once' },
                { optionId: 'deny-1', kind: 'reject_once', name: 'Deny' },
              ],
            });
            // Return an UNKNOWN non-empty stop reason -> MUST settle as `unknown`, NEVER `finished`!
            return { stopReason: 'unexpected_bogus_stop' };
          },
        });
        return harnessRef.transport;
      },
    });

    const session = await grokDriver.openSession({
      sessionId: 'grok-sp-sess',
      provider: 'grok',
      cwd,
      visibility: 'durable',
      confinement: 'trusted',
      config: { model: 'grok-4-fast', policy: 'workspace', role: 'edit', approvals: 'trusted', network: 'on' },
    });

    const res = await session.dispatchTurn({ operationId: 'sp-op-1', orderingScope: 'g', fencingEpoch: 1, text: 'search' }, { emit: () => undefined });
    // `searchProtected` caused refusal (`deny-1`) even under Trusted!
    expect(harnessRef.permissionAnswers).toContainEqual({ id: 'sp-search-1', result: { outcome: { outcome: 'selected', optionId: 'deny-1' } } });
    // Unknown non-empty stop reason settled as `unknown` (`executionEnded: false`, `release_unconfirmed`)!
    expect(res.state).toBe('unknown');
    expect(res.executionEnded).toBe(false);
    expect(res.resourceState).toBe('release_unconfirmed');
    expect(res.error).toMatch(/unrecognized stop reason/i);

    // Unknown operation cancel MUST return `release_unconfirmed` (`resourcesReleased: false`, `executionEnded: false`)!
    const badCancel = await session.cancelTurn('unknown-op-id', { cooperative: false });
    expect(badCancel.cancelled).toBe(false);
    expect(badCancel.executionEnded).toBe(false);
    expect(badCancel.resourcesReleased).toBe(false);
    expect(badCancel.detail).toMatch(/release_unconfirmed/i);

    await session.close();
  });

  it('persists Hermes, Grok, and OpenCode guard state to disk under dataDir and survives fresh driver restart', async () => {
    const dataDir = makeTempDir('lattice-guards-disk-');
    const cwd = makeTempDir('lattice-guards-work-');

    // 1. Hermes restart persistence: Driver 1 hands MCP server -> fresh Driver 2 on same dataDir MUST refuse empty resume!
    const hermes1 = createAcpDriver({
      dialect: 'local-hermes',
      dataDir,
      resolveSessionPolicy: () => ({
        mcpServers: { docs: { type: 'stdio', command: 'node', args: ['docs.js'], env: {} } },
      }),
      transportFactory: async () => createFakeAcpTransport({ agentName: 'hermes-agent', sessionId: 'hermes-persist-1' }).transport,
    });
    const hs1 = await hermes1.openSession({
      sessionId: 'hermes-restart-sess',
      provider: 'local',
      localBackend: 'hermes',
      cwd,
      visibility: 'durable',
      confinement: 'standard-local',
    });
    await hs1.close();

    // Brand-new driver instance (simulating full process restart) on the SAME `dataDir`!
    const hermes2 = createAcpDriver({
      dialect: 'local-hermes',
      dataDir,
      resolveSessionPolicy: () => ({ mcpServers: {} }),
      transportFactory: async () => createFakeAcpTransport({ agentName: 'hermes-agent', sessionId: 'hermes-persist-1' }).transport,
    });
    await expect(
      hermes2.openSession({
        sessionId: 'hermes-restart-sess',
        provider: 'local',
        localBackend: 'hermes',
        cwd,
        nativeId: 'hermes-persist-1',
        visibility: 'durable',
        confinement: 'standard-local',
      }),
    ).rejects.toMatchObject({ code: 'HERMES_MCP_KEPT' });

    // 2. Grok restart persistence: Driver 1 starts in `workspace` -> fresh Driver 2 on same dataDir MUST refuse `trusted`!
    const grok1 = createAcpDriver({
      dialect: 'grok',
      dataDir,
      grokHelpProbe: PASSING_GROK_HELP_PROBE,
      transportFactory: async () => createFakeAcpTransport({ sessionId: 'grok-persist-1' }).transport,
    });
    const gs1 = await grok1.openSession({
      sessionId: 'grok-restart-sess',
      provider: 'grok',
      cwd,
      visibility: 'durable',
      confinement: 'standard-local',
      config: { model: 'grok-4-fast', policy: 'workspace', role: 'edit', approvals: 'ask', network: 'on' },
    });
    await gs1.close();

    const grok2 = createAcpDriver({
      dialect: 'grok',
      dataDir,
      grokHelpProbe: PASSING_GROK_HELP_PROBE,
      transportFactory: async () => createFakeAcpTransport({ sessionId: 'grok-persist-1' }).transport,
    });
    await expect(
      grok2.openSession({
        sessionId: 'grok-restart-sess',
        provider: 'grok',
        cwd,
        nativeId: 'grok-persist-1',
        visibility: 'durable',
        confinement: 'trusted',
        config: { model: 'grok-4-fast', policy: 'workspace', role: 'edit', approvals: 'trusted', network: 'on' },
      }),
    ).rejects.toMatchObject({ code: 'SANDBOX_PROFILE_MISMATCH' });

    // 3. OpenCode restart persistence: Driver 1 locks `controlled` -> fresh Driver 2 on same dataDir MUST refuse `trusted`!
    const ocAgent = 'opencode-restart-agent-001';
    const oc1 = createAcpDriver({
      dialect: 'opencode',
      bin: { path: 'C:\\tools\\opencode.exe', needsShell: false },
      dataDir,
      openCode: { platform: 'win32', runIsolationProbe: async () => ({ verified: true }) },
      transportFactory: async () => createFakeAcpTransport({ agentName: 'opencode', sessionId: 'ses_0123456789abABCDEFGHIJKLMN' }).transport,
    });
    const ocs1 = await oc1.openSession({
      sessionId: ocAgent,
      provider: 'opencode',
      cwd,
      visibility: 'durable',
      confinement: 'standard-local',
      config: { model: 'cockpit/qwen-32b', policy: 'workspace', role: 'edit', approvals: 'ask', network: 'on' },
    });
    await ocs1.close();

    const oc2 = createAcpDriver({
      dialect: 'opencode',
      bin: { path: 'C:\\tools\\opencode.exe', needsShell: false },
      dataDir,
      openCode: { platform: 'win32', runIsolationProbe: async () => ({ verified: true }) },
      transportFactory: async () => createFakeAcpTransport({ agentName: 'opencode', sessionId: 'ses_0123456789abABCDEFGHIJKLMN' }).transport,
    });
    await expect(
      oc2.openSession({
        sessionId: ocAgent,
        provider: 'opencode',
        cwd,
        nativeId: 'ses_0123456789abABCDEFGHIJKLMN',
        visibility: 'durable',
        confinement: 'trusted',
        config: { model: 'cockpit/qwen-32b', policy: 'workspace', role: 'edit', approvals: 'trusted', network: 'on' },
      }),
    ).rejects.toMatchObject({ code: 'OPENCODE_TRUST_LOCKED' });
  });

  it('proves check-agy-perturn.mjs and check-inhost-tools.mjs refuse without --i-have-robins-ok, pass --dry-run (liveExecutionWired), and pass --check-wiring with zero CLI spawns', () => {
    const scripts = [
      path.join(ROOT_DIR, 'scripts', 'live-checks', 'check-agy-perturn.mjs'),
      path.join(ROOT_DIR, 'scripts', 'live-checks', 'check-inhost-tools.mjs'),
    ];

    for (const scriptPath of scripts) {
      expect(fs.existsSync(scriptPath)).toBe(true);

      // Must REFUSE (exit 2) without `--i-have-robins-ok`!
      let failedCode = 0;
      let stderr = '';
      try {
        execFileSync(process.execPath, [scriptPath], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (err) {
        const e = err as { status?: number; stderr?: string };
        failedCode = e.status ?? 1;
        stderr = String(e.stderr ?? '');
      }
      expect(failedCode).toBe(2);
      expect(stderr).toMatch(/--i-have-robins-ok/);

      // Must PASS (exit 0) with `--dry-run` and emit structured JSON plan with liveExecutionWired: true!
      const stdout = execFileSync(process.execPath, [scriptPath, '--dry-run'], { encoding: 'utf8' });
      const parsed = JSON.parse(stdout) as { mode: string; approvalFlagRequiredForLive: string; liveExecutionWired: boolean; passConditions: string[] };
      expect(parsed.mode).toBe('dry-run');
      expect(parsed.approvalFlagRequiredForLive).toBe('--i-have-robins-ok');
      expect(parsed.liveExecutionWired).toBe(true);
      expect(parsed.passConditions.length).toBeGreaterThanOrEqual(4);

      // Must PASS (exit 0) under `node --import tsx ... --check-wiring` with zero CLI spawns!
      const wiringOut = execFileSync(process.execPath, ['--import', 'tsx', scriptPath, '--check-wiring'], { encoding: 'utf8' });
      const wiring = JSON.parse(wiringOut) as { ok: boolean; managedBoundToFacade: boolean; routing: string; cliSpawned: boolean };
      expect(wiring.ok).toBe(true);
      expect(wiring.managedBoundToFacade).toBe(true);
      expect(wiring.routing).toBe('ready-v3-facade');
      expect(wiring.cliSpawned).toBe(false);
    }
  });

  it('consumes session & per-turn vault context packs, refuses direct images, and preserves vaultWrite.writer end-to-end in ACP policy', async () => {
    const cwd = makeTempDir('lattice-acp-inputs-');
    const vaultDir = makeTempDir('lattice-acp-vault-');
    const seenPrompts: string[] = [];
    const seenPolicyInputs: AcpSessionPolicyInput[] = [];
    const writerStub = {
      root: vaultDir,
      write: () => ({ ok: true as const }),
    } as unknown as VaultNoteWriter;

    const baseGrok = ACP_DIALECTS.grok;
    const spyingGrokDialect = {
      ...baseGrok,
      validateOpen(spec: Parameters<typeof baseGrok.validateOpen>[0], input: AcpSessionPolicyInput) {
        seenPolicyInputs.push(input);
        baseGrok.validateOpen(spec, input);
      },
      buildArgs(input: AcpSessionPolicyInput) {
        seenPolicyInputs.push(input);
        return baseGrok.buildArgs(input);
      },
    };

    const driver = createAcpDriver({
      dialect: spyingGrokDialect,
      grokHelpProbe: PASSING_GROK_HELP_PROBE,
      // Simulate a policy wrapper that returns `{ path }` without `.writer` for the same path; mergeVaultWrite MUST preserve spec.vaultWrite.writer!
      resolveSessionPolicy: (s) => (s.vaultWrite ? { vaultWrite: { path: s.vaultWrite.path } } : {}),
      transportFactory: async () =>
        createFakeAcpTransport({
          sessionId: 'grok-ctx-123456',
          onPrompt: async (_h, params) => {
            const blocks = (params.prompt ?? []) as Array<{ type?: string; text?: string }>;
            seenPrompts.push(blocks.find((b) => b.type === 'text')?.text ?? '');
            return { stopReason: 'end_turn' };
          },
        }).transport,
    });

    const session = await driver.openSession({
      sessionId: 'grok-inputs-sess',
      provider: 'grok',
      cwd,
      visibility: 'durable',
      confinement: 'trusted',
      config: { model: 'grok-4-fast', policy: 'workspace', role: 'edit', approvals: 'trusted', network: 'on' },
      protectedRoots: [vaultDir],
      vaultRead: { path: vaultDir },
      vaultWrite: { path: vaultDir, writer: writerStub },
      context: { id: 'ctx-session', text: '[SESSION VAULT CONTEXT]', submittedHash: 'h0', items: [] },
      images: [path.join(cwd, 'turn1-pic.png')],
    });

    // `vaultWrite.writer` MUST be preserved on `policyInput` in BOTH `validateOpen` and `buildArgs`!
    expect(seenPolicyInputs.length).toBeGreaterThanOrEqual(2);
    for (const p of seenPolicyInputs) {
      expect(p.vaultWrite?.path).toBe(vaultDir);
      expect(p.vaultWrite?.writer).toBe(writerStub);
    }

    // Turn 1 with explicit per-turn `images` MUST be refused fail-closed before sending!
    await expect(
      session.dispatchTurn(
        {
          operationId: 'g-img-refuse',
          orderingScope: 'g',
          fencingEpoch: 1,
          text: 'look',
          images: [path.join(cwd, 'turn1-pic.png')],
        },
        { emit: () => undefined },
      ),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    expect(seenPrompts).toHaveLength(0);

    // Turn 2 with explicit per-turn `context` (and NO `images`) succeeds cleanly without inheriting `spec.images`!
    const t1 = await session.dispatchTurn(
      {
        operationId: 'g-ctx-1',
        orderingScope: 'g',
        fencingEpoch: 2,
        text: 'hello turn 1',
        context: { id: 'ctx-turn-1', text: '[TURN 1 VAULT CONTEXT]', submittedHash: 'h1', items: [] },
      },
      { emit: () => undefined },
    );
    expect(t1.state).toBe('finished');
    expect(seenPrompts[0]).toBe('[TURN 1 VAULT CONTEXT]\n\nhello turn 1');

    // Turn 3 passes NOTHING (`context` and `images` omitted / `undefined`, matching production v1 `deliveredContext`).
    // Sent prompt MUST be the message alone — zero Turn-1 context pack, zero Turn-1 pictures!
    const t2 = await session.dispatchTurn(
      {
        operationId: 'g-ctx-2',
        orderingScope: 'g',
        fencingEpoch: 3,
        text: 'hello turn 2',
      },
      { emit: () => undefined },
    );
    expect(t2.state).toBe('finished');
    expect(seenPrompts[1]).toBe('hello turn 2');

    await session.close();
  });

  it('K4: enforces Grok GROK_CONTRACT --help launch probe fail-closed before spawning ACP transport', async () => {
    const cwd = makeTempDir('lattice-grok-k4-');
    let spawns = 0;

    // 1. Help missing restricting `--deny` flag MUST fail closed BEFORE transportFactory runs!
    const badRootHelp = [
      'Usage: grok [OPTIONS] [COMMAND]',
      'Options:',
      '      --permission-mode <MODE>  [possible values: default, plan]',
      '      --disable-web-search      Disable web tools',
      '      --sandbox <PROFILE>       Sandbox profile',
      'Commands:',
      '  agent   Run agent mode',
      '  models  List models',
    ].join('\n');
    const badDriver = createAcpDriver({
      dialect: 'grok',
      grokHelpProbe: {
        probe: async () => ({
          version: '1.9.0',
          checks: buildGrokHelpChecks('1.9.0', badRootHelp, GROK_VALID_AGENT_HELP),
        }),
      },
      transportFactory: async () => {
        spawns += 1;
        return createFakeAcpTransport({ sessionId: 'grok-should-not-spawn' }).transport;
      },
    });
    await expect(
      badDriver.openSession({
        sessionId: 'grok-k4-bad',
        provider: 'grok',
        cwd,
        visibility: 'durable',
        confinement: 'standard-local',
        config: { model: 'grok-4-fast', policy: 'workspace', role: 'edit', approvals: 'ask', network: 'off' },
      }),
    ).rejects.toThrow(/--deny/i);
    expect(spawns).toBe(0);

    // 2. Default real probe against a non-existent binary MUST also fail closed BEFORE transportFactory runs!
    const missingBinDriver = createAcpDriver({
      dialect: 'grok',
      bin: { path: path.join(cwd, 'definitely-missing-grok-bin'), needsShell: false },
      transportFactory: async () => {
        spawns += 1;
        return createFakeAcpTransport({ sessionId: 'grok-should-not-spawn-2' }).transport;
      },
    });
    await expect(
      missingBinDriver.openSession({
        sessionId: 'grok-k4-missing',
        provider: 'grok',
        cwd,
        visibility: 'durable',
        confinement: 'standard-local',
        config: { model: 'grok-4-fast', policy: 'workspace', role: 'edit', approvals: 'ask', network: 'on' },
      }),
    ).rejects.toThrow(/grok/i);
    expect(spawns).toBe(0);

    // 3. Valid help missing only a non-restricting optional flag (`--no-leader`) passes and emits a diagnostic notice!
    const noticeAgentHelp = [
      'Usage: grok agent [OPTIONS] [COMMAND]',
      'Options:',
      '      --model <MODEL>              Model id',
      '      --reasoning-effort <EFFORT>  Effort level',
      'Commands:',
      '  stdio  Run ACP stdio server',
    ].join('\n');
    const okDriver = createAcpDriver({
      dialect: 'grok',
      grokHelpProbe: {
        probe: async () => ({
          version: '1.9.1',
          checks: buildGrokHelpChecks('1.9.1', GROK_VALID_ROOT_HELP, noticeAgentHelp),
        }),
      },
      transportFactory: async () => {
        spawns += 1;
        return createFakeAcpTransport({ sessionId: 'grok-k4-ok-1234' }).transport;
      },
    });
    const okSession = await okDriver.openSession({
      sessionId: 'grok-k4-ok',
      provider: 'grok',
      cwd,
      visibility: 'durable',
      confinement: 'standard-local',
      config: { model: 'grok-4-fast', policy: 'workspace', role: 'edit', approvals: 'ask', network: 'on' },
    });
    expect(spawns).toBe(1);
    const events: ProviderTurnEvent[] = [];
    await okSession.dispatchTurn(
      { operationId: 'k4-op-1', orderingScope: 'k4', fencingEpoch: 1, text: 'hi' },
      { emit: (e) => events.push(e) },
    );
    expect(events.some((e) => e.kind === 'diagnostic' && e.text.includes('--no-leader'))).toBe(true);
    await okSession.close();
  });

  it('G5: detects Antigravity leftover/ghost sessions in an isolated store root and consumes context & rejects images', async () => {
    const cwd = makeTempDir('lattice-agy-g5-work-');
    const storeRoot = makeTempDir('lattice-agy-g5-store-');
    const settingsPath = path.join(storeRoot, 'settings.json');
    fs.writeFileSync(settingsPath, JSON.stringify({ permissions: { deny: [] } }), 'utf8');
    fs.mkdirSync(path.join(storeRoot, 'conversations'), { recursive: true });
    fs.mkdirSync(path.join(storeRoot, 'brain'), { recursive: true });

    // Pre-existing session MUST NOT be reported as a leftover.
    const existingId = '11111111-1111-1111-1111-111111111111';
    fs.writeFileSync(path.join(storeRoot, 'conversations', `${existingId}.db`), 'preexisting', 'utf8');

    // Optional SQLite `conversation_summaries.db` check via v1 `readAntigravityThreads`.
    const sqlite = loadSqlite();
    const summaryGhostId = '33333333-3333-3333-3333-333333333333';
    const writeSummaryRow = (id: string) => {
      if (!sqlite) return;
      const dbFile = path.join(storeRoot, 'conversation_summaries.db');
      const conn = new sqlite.DatabaseSync(dbFile);
      try {
        conn.exec('create table if not exists conversation_summaries (conversation_id text primary key, title text, status text, last_modified_time text, step_count integer)');
        conn.prepare('insert or replace into conversation_summaries (conversation_id, title, status, last_modified_time, step_count) values (?, ?, ?, ?, ?)').run(
          id,
          'Ghost probe',
          'CASCADE_RUN_STATUS_IDLE',
          new Date().toISOString(),
          1,
        );
      } finally {
        conn.close();
      }
    };
    writeSummaryRow(existingId);

    const expectedConvId = '22222222-2222-2222-2222-222222222222';
    const fileGhostId = '44444444-4444-4444-4444-444444444444';
    const brainGhostId = '55555555-5555-5555-5555-555555555555';
    const observedLeftovers: AgyLeftoverCheckResult[] = [];
    const writtenPayloads: string[] = [];
    const agyHelp = [
      '  --output-format str   output format (stream-json, text)',
      '  --input-format str    input format (stream-json, text)',
      '  --print-timeout str   timeout',
      '  --sandbox             sandbox terminal',
      '  --mode str            mode (accept-edits, plan)',
      '  --dangerously-skip-permissions  skip',
      '  --settings str        settings json',
      '  --disable-slash-commands  disable slash',
      '  --add-dir str         add workspace dir',
      '  --model str           model id',
      '  --effort str          effort',
      '  --conversation str    conversation id',
      'Commands:',
      '  models                list models',
    ].join('\n');

    let turnMode: 'create-ghosts' | 'bad-init' = 'create-ghosts';
    const processFactory: AgyPerTurnProcessFactory = async (launch) => {
      const evListeners: Array<(e: Record<string, unknown>) => void> = [];
      const exitListeners: Array<(i: { readonly code: number | null; readonly error?: Error }) => void> = [];
      return {
        onEvent: (l) => {
          evListeners.push(l);
          queueMicrotask(() => {
            if (turnMode === 'bad-init') {
              // Ghost created during an aborted pre-input init check!
              fs.writeFileSync(path.join(storeRoot, 'conversations', '66666666-6666-6666-6666-666666666666.db'), 'ghost-init', 'utf8');
              for (const fn of evListeners) {
                fn({ event: 'init', conversation_id: '66666666-6666-6666-6666-666666666666', init: { cwd: launch.cwd, permission_mode: 'always-proceed', tools: [] } });
              }
              return;
            }
            for (const fn of evListeners) {
              fn({ event: 'init', conversation_id: expectedConvId, init: { cwd: launch.cwd, permission_mode: 'request-review', tools: ['read_file'] } });
            }
          });
        },
        onStderrLine: () => undefined,
        onExit: (l) => { exitListeners.push(l); },
        writeInput: async (line) => {
          writtenPayloads.push(line);
          // Write expected durable session + unexpected ghost entries.
          fs.writeFileSync(path.join(storeRoot, 'conversations', `${expectedConvId}.db`), 'ok', 'utf8');
          fs.writeFileSync(path.join(storeRoot, 'conversations', `${fileGhostId}.db`), 'ghost', 'utf8');
          fs.mkdirSync(path.join(storeRoot, 'brain', brainGhostId), { recursive: true });
          fs.writeFileSync(path.join(storeRoot, 'brain', brainGhostId, 'note.txt'), 'ghost', 'utf8');
          writeSummaryRow(summaryGhostId);
          for (const fn of evListeners) {
            fn({ event: 'result', result: { status: 'SUCCESS', response: 'done' } });
          }
        },
        terminate: async () => {
          for (const fn of exitListeners) fn({ code: 0 });
          return { ended: true, resourcesReleased: true };
        },
      };
    };

    const driver = createAntigravityPerTurnDriver({
      paths: { settings: settingsPath, customization: path.join(storeRoot, 'config') },
      storeRoot,
      helpProbe: { probeHelp: async () => ({ version: '1.5.3', checks: buildAgyHelpChecks('1.5.3', agyHelp) }) },
      processFactory,
      onLeftoverSessions: (res) => observedLeftovers.push(res),
    });

    const session = await driver.openSession({
      sessionId: 'agy-g5-sess',
      provider: 'antigravity',
      cwd,
      visibility: 'durable',
      confinement: 'standard-local',
      config: { model: 'gemini-3.8-flash', policy: 'review', role: 'review', approvals: 'scoped', network: 'on' },
      context: { id: 'agy-ctx-0', text: '[AGY SESSION CONTEXT]', submittedHash: 'ha0', items: [] },
      images: [path.join(cwd, 'x.png')],
    });

    // Direct `images` MUST be refused fail-closed!
    await expect(
      session.dispatchTurn(
        { operationId: 'agy-img', orderingScope: 'a', fencingEpoch: 1, text: 'hi', images: [path.join(cwd, 'x.png')] },
        { emit: () => undefined },
      ),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED' });

    const events: ProviderTurnEvent[] = [];
    const res = await session.dispatchTurn(
      {
        operationId: 'agy-g5-1',
        orderingScope: 'a',
        fencingEpoch: 1,
        text: 'hello agy',
        context: { id: 'agy-ctx-0', text: '[AGY SESSION CONTEXT]', submittedHash: 'ha0', items: [] },
      },
      { emit: (e) => events.push(e) },
    );
    expect(res.state).toBe('finished');
    expect(JSON.parse(writtenPayloads[0]!).message.content[0].text).toBe('[AGY SESSION CONTEXT]\n\nhello agy');

    // Verify ghost sessions were detected while pre-existing & expected durable session IDs were excluded!
    expect(observedLeftovers).toHaveLength(1);
    const detected = observedLeftovers[0]!;
    expect(detected.leftoverIds).toContain(fileGhostId);
    expect(detected.leftoverIds).toContain(brainGhostId);
    if (sqlite) {
      expect(detected.leftoverIds).toContain(summaryGhostId);
      expect(detected.sources[summaryGhostId]).toContain('summary-db');
    }
    expect(detected.leftoverIds).not.toContain(existingId);
    expect(detected.leftoverIds).not.toContain(expectedConvId);
    expect(detected.sources[fileGhostId]).toEqual(['conversation-db']);
    expect(detected.sources[brainGhostId]).toEqual(['brain']);
    expect(events.some((e) => e.kind === 'diagnostic' && e.text.includes('antigravity_leftover_sessions'))).toBe(true);

    // Pre-input failure (unsafe mode at init) flags even the aborted conversation's own DB as a leftover ghost!
    turnMode = 'bad-init';
    const session2 = await driver.openSession({
      sessionId: 'agy-g5-sess-2',
      provider: 'antigravity',
      cwd,
      visibility: 'durable',
      confinement: 'standard-local',
      config: { model: 'gemini-3.8-flash', policy: 'review', role: 'review', approvals: 'scoped', network: 'on' },
    });
    await expect(
      session2.dispatchTurn(
        { operationId: 'agy-g5-2', orderingScope: 'a2', fencingEpoch: 1, text: 'probe' },
        { emit: () => undefined },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(observedLeftovers).toHaveLength(2);
    expect(observedLeftovers[1]!.leftoverIds).toEqual(['66666666-6666-6666-6666-666666666666']);

    // Direct helper check confirms clean diff when no new sessions appear.
    const snap = snapshotAntigravityStore(storeRoot);
    expect(detectAntigravityLeftoverSessions(snap, snap).leftoverIds).toEqual([]);
  });

  it.each(['empty', 'no job evidence', 'still live', 'no exit', 'refused', 'activity', 'late activity', 'close race', 'wrong id', 'mixed result', 'wrong code', 'native model'])(
    'requires an exact initial failure and positive private OpenCode job exit (%s)', async scenario => {
      const dataDir = makeTempDir('lattice-oc-end-data-'), cwd = makeTempDir('lattice-oc-end-work-');
      const sessionId = 'ses_fail010123456789ABCD';
      const update = { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'started' } } };
      const rpc = {
        onMessage: (_message: unknown) => undefined,
        onClose: (_error: Error) => undefined,
        async write({ id }: { id: string }, beforeWrite?: () => void) {
          beforeWrite?.();
          if (scenario === 'activity') rpc.onMessage({ jsonrpc: '2.0', method: 'session/update', params: update });
          if (scenario === 'wrong id') rpc.onMessage({ jsonrpc: '2.0', id: 'other', error: { code: -32603, message: 'stale' } });
          rpc.onMessage({ jsonrpc: '2.0', id, error: { code: scenario === 'wrong code' ? '-32603' : -32603, message: 'Model error. private-fixture' },
            ...(scenario === 'mixed result' ? { result: {} } : {}) });
          if (scenario === 'close race') rpc.onClose(new Error('Disconnected.'));
        },
      };
      const client = new AcpClient(rpc as unknown as JsonRpcProcess, text => text.replaceAll('private-fixture', '[hidden]'));
      const h = createFakeAcpTransport({
        agentName: 'opencode', sessionId, childUpdatesSupported: true,
        onPrompt: async (_h, params) => client.request('session/prompt', params),
      });
      const forceEnd = vi.fn(async () => {
        if (scenario === 'refused') throw new Error('Broker unavailable');
        if (scenario === 'late activity') h.emitNotification('session/update', update);
        return { ended: scenario !== 'no exit', resourcesReleased: scenario !== 'still live', jobEndedEmpty: scenario !== 'no job evidence' };
      });
      const driver = createAcpDriver({
        dialect: 'opencode', bin: { path: 'C:\\tools\\opencode.exe', needsShell: false }, dataDir,
        openCode: { platform: 'win32', runIsolationProbe: async () => ({ verified: true }),
          ...(scenario === 'native model' ? {} : { localRoute: { providerId: 'cockpit', modelId: 'qwen-32b', baseUrl: 'http://127.0.0.1:8081/v1' } }) },
        transportFactory: async () => ({ ...h.transport, isInitialInternalError: (e: Error) => client.isInitialInternalError(e), forceEnd }),
      });
      const session = await driver.openSession({
        sessionId: 'opencode-private-fail-01', provider: 'opencode', cwd, visibility: 'durable', confinement: 'standard-local',
        config: { model: scenario === 'native model' ? 'default' : 'cockpit/qwen-32b', policy: 'workspace', role: 'edit', approvals: 'ask', network: 'on' },
      });
      try {
        const send = (operationId: string) => session.dispatchTurn({ operationId, orderingScope: 'private', fencingEpoch: 1, text: 'hello' }, { emit: () => undefined });
        const result = await send('failure-1');
        expect(JSON.stringify(result)).not.toContain('private-fixture');
        expect(result.inputNotSubmitted).toBeUndefined();
        expect(forceEnd).toHaveBeenCalledTimes(['empty', 'no job evidence', 'still live', 'no exit', 'refused', 'late activity'].includes(scenario) ? 1 : 0);
        if (scenario === 'empty') {
          expect(result).toMatchObject({ state: 'failed', executionEnded: true, resourceState: 'resources_released', error: expect.stringContaining('Model error') });
          await expect(send('failure-2')).rejects.toMatchObject({ code: 'TRANSPORT_CLOSED' });
        } else {
          expect(result).toMatchObject({ state: 'unknown', executionEnded: false, resourceState: 'release_unconfirmed' });
        }
        expect(h.requestsSent.filter(r => r.method === 'session/prompt')).toHaveLength(1);
      } finally { await session.close(); }
    },
  );

  it('O3: hands off OpenCode kept non-OpenCode job siblings on orderly completion only, and force-ends on cancel or mid-turn close', async () => {
    const dataDir = makeTempDir('lattice-oc-o3-data-');
    const cwd = makeTempDir('lattice-oc-o3-work-');

    const makeFakeJobs = () => {
      const forced: string[] = [];
      const claimed: string[] = [];
      const released: string[] = [];
      const endedJobs: string[] = [];
      const heldMap = new Map<string, Array<{
        key: string;
        atExit: { at: string; live: number; survivors?: Array<{ pid: number; createdAt: string; executable?: string; role: 'fs-helper' | 'mxc-launcher' | 'other' }> };
        command?: string;
      }>>();
      const jobs: OpenCodeJobsHandle = {
        force: (key) => { forced.push(key); },
        heldFor: (generation) => heldMap.get(generation) ?? [],
        claimHeld: (generation) => {
          const items = heldMap.get(generation) ?? [];
          heldMap.delete(generation);
          const keys = items.map((i) => i.key);
          claimed.push(...keys);
          return keys;
        },
        releaseHeld: (generation) => {
          if (heldMap.has(generation)) {
            released.push(generation);
            heldMap.delete(generation);
          }
        },
        endJob: async (key) => {
          endedJobs.push(key);
          return { result: 'ended' as const };
        },
      };
      return { jobs, forced, claimed, released, endedJobs, heldMap };
    };

    // 1. Orderly completion: `isOrderlyCompletion()` is false DURING the turn, true AFTER `end_turn`,
    //    and `onKeptSiblings` receives held sibling + tracked childSessions + working `claim()`.
    const fake1 = makeFakeJobs();
    const handoffs1: OpenCodeKeptSiblingsHandoff[] = [];
    let orderlyDuringTurn: boolean | undefined;
    let orderlyAtClose: boolean | undefined;
    let gen1 = '';

    const ocDriver1 = createAcpDriver({
      dialect: 'opencode',
      bin: { path: 'C:\\tools\\opencode.exe', needsShell: false },
      dataDir,
      openCode: {
        platform: 'win32',
        runIsolationProbe: async () => ({ verified: true }),
        localRoute: { providerId: 'cockpit', modelId: 'qwen-32b', baseUrl: 'http://127.0.0.1:8081/v1' },
        jobs: fake1.jobs,
        onKeptSiblings: (h) => {
          handoffs1.push(h);
          h.claim();
        },
      },
      transportFactory: async (launch) => {
        gen1 = launch.generation!;
        const harness = createFakeAcpTransport({
          agentName: 'opencode',
          sessionId: 'ses_o3orderly0123456789ABCD',
          childUpdatesSupported: true,
          onPrompt: async (h) => {
            orderlyDuringTurn = launch.isOrderlyCompletion?.();
            h.emitNotification('opencode/session/child_update', {
              rootSessionId: 'ses_o3orderly0123456789ABCD',
              childSessionId: 'ses_child00001',
              parentSessionId: 'ses_o3orderly0123456789ABCD',
              depth: 1,
              type: 'status',
              status: 'created',
            });
            return { stopReason: 'end_turn' };
          },
        });
        const origClose = harness.transport.close.bind(harness.transport);
        harness.transport.close = async () => {
          orderlyAtClose = launch.isOrderlyCompletion?.();
          if (orderlyAtClose) {
            fake1.heldMap.set(gen1, [{
              key: gen1,
              command: 'npm run dev',
              atExit: {
                at: new Date().toISOString(),
                live: 1,
                survivors: [{ pid: 42424, createdAt: '133000000000000000', executable: 'C:\\node\\node.exe', role: 'other' }],
              },
            }]);
          }
          await origClose();
        };
        return harness.transport;
      },
    });

    const s1 = await ocDriver1.openSession({
      sessionId: 'opencode-o3-agent-000001',
      provider: 'opencode',
      cwd,
      visibility: 'durable',
      confinement: 'standard-local',
      config: { model: 'cockpit/qwen-32b', policy: 'workspace', role: 'edit', approvals: 'ask', network: 'on' },
    });
    const res1 = await s1.dispatchTurn(
      { operationId: 'o3-op-1', orderingScope: 'o3', fencingEpoch: 1, text: 'start dev server' },
      { emit: () => undefined },
    );
    expect(res1.state).toBe('finished');
    expect(orderlyDuringTurn).toBe(false);
    await s1.close();
    expect(orderlyAtClose).toBe(true);
    expect(fake1.forced).toEqual([]);
    expect(handoffs1).toHaveLength(1);
    expect(handoffs1[0]!.generation).toBe(gen1);
    expect(handoffs1[0]!.held[0]!.command).toBe('npm run dev');
    expect(handoffs1[0]!.childSessions).toEqual([
      { id: 'ses_child00001', parentID: 'ses_o3orderly0123456789ABCD', depth: 1 },
    ]);
    expect(fake1.claimed).toEqual([gen1]);

    // 2. Cancelled turn MUST call `jobs.force(generation)`, release any held job, and NEVER call `onKeptSiblings`!
    const fake2 = makeFakeJobs();
    const handoffs2: OpenCodeKeptSiblingsHandoff[] = [];
    let gen2 = '';
    const ocDriver2 = createAcpDriver({
      dialect: 'opencode',
      bin: { path: 'C:\\tools\\opencode.exe', needsShell: false },
      dataDir,
      openCode: {
        platform: 'win32',
        runIsolationProbe: async () => ({ verified: true }),
        localRoute: { providerId: 'cockpit', modelId: 'qwen-32b', baseUrl: 'http://127.0.0.1:8081/v1' },
        jobs: fake2.jobs,
        onKeptSiblings: (h) => { handoffs2.push(h); },
      },
      transportFactory: async (launch) => {
        gen2 = launch.generation!;
        return createFakeAcpTransport({
          agentName: 'opencode',
          sessionId: 'ses_o3cancel00123456789ABCD',
          onPrompt: async () => ({ stopReason: 'cancelled' }),
        }).transport;
      },
    });
    const s2 = await ocDriver2.openSession({
      sessionId: 'opencode-o3-agent-000002',
      provider: 'opencode',
      cwd,
      visibility: 'durable',
      confinement: 'standard-local',
      config: { model: 'cockpit/qwen-32b', policy: 'workspace', role: 'edit', approvals: 'ask', network: 'on' },
    });
    const res2 = await s2.dispatchTurn(
      { operationId: 'o3-op-2', orderingScope: 'o3', fencingEpoch: 1, text: 'cancel me' },
      { emit: () => undefined },
    );
    expect(res2.state).toBe('interrupted');
    fake2.heldMap.set(gen2, [{
      key: gen2,
      atExit: { at: new Date().toISOString(), live: 1, survivors: [{ pid: 55555, createdAt: '133', executable: 'node.exe', role: 'other' }] },
    }]);
    await s2.close();
    expect(fake2.forced).toContain(gen2);
    expect(fake2.released).toContain(gen2);
    expect(handoffs2).toHaveLength(0);

    // 3. Throwing `onKeptSiblings` safely releases the held job so nothing leaks untracked!
    const fake3 = makeFakeJobs();
    let gen3 = '';
    const ocDriver3 = createAcpDriver({
      dialect: 'opencode',
      bin: { path: 'C:\\tools\\opencode.exe', needsShell: false },
      dataDir,
      openCode: {
        platform: 'win32',
        runIsolationProbe: async () => ({ verified: true }),
        localRoute: { providerId: 'cockpit', modelId: 'qwen-32b', baseUrl: 'http://127.0.0.1:8081/v1' },
        jobs: fake3.jobs,
        onKeptSiblings: () => { throw new Error('kept store unavailable'); },
      },
      transportFactory: async (launch) => {
        gen3 = launch.generation!;
        const harness = createFakeAcpTransport({
          agentName: 'opencode',
          sessionId: 'ses_o3throw000123456789ABCD',
          onPrompt: async () => ({ stopReason: 'end_turn' }),
        });
        const origClose = harness.transport.close.bind(harness.transport);
        harness.transport.close = async () => {
          fake3.heldMap.set(gen3, [{
            key: gen3,
            atExit: { at: new Date().toISOString(), live: 1, survivors: [{ pid: 66666, createdAt: '133', executable: 'node.exe', role: 'other' }] },
          }]);
          await origClose();
        };
        return harness.transport;
      },
    });
    const s3 = await ocDriver3.openSession({
      sessionId: 'opencode-o3-agent-000003',
      provider: 'opencode',
      cwd,
      visibility: 'durable',
      confinement: 'standard-local',
      config: { model: 'cockpit/qwen-32b', policy: 'workspace', role: 'edit', approvals: 'ask', network: 'on' },
    });
    await s3.dispatchTurn(
      { operationId: 'o3-op-3', orderingScope: 'o3', fencingEpoch: 1, text: 'run' },
      { emit: () => undefined },
    );
    await s3.close();
    expect(fake3.released).toEqual([gen3]);
  });

  it('D1: Grok, OpenCode, Hermes, Antigravity ACP, and Antigravity per-turn accept Turn 2 cleanly with nothing passed after Turn 1 carried context and a picture', async () => {
    const cwd = makeTempDir('lattice-d1-acp-work-');
    const pic = path.join(cwd, 'turn1.png');
    fs.writeFileSync(pic, Buffer.from('fake-png'));

    const acpCases: Array<{
      readonly label: string;
      readonly dialect: 'grok' | 'opencode' | 'local-hermes' | 'antigravity';
      readonly provider: 'grok' | 'opencode' | 'local' | 'antigravity';
      readonly localBackend?: 'hermes';
      readonly agentName?: string;
      readonly sessionId: string;
      readonly model: string;
    }> = [
      { label: 'Grok', dialect: 'grok', provider: 'grok', sessionId: 'grok-d1-session-0001', model: 'grok-4-fast' },
      { label: 'OpenCode', dialect: 'opencode', provider: 'opencode', agentName: 'opencode', sessionId: 'opencode-d1-agent-00001', model: 'cockpit/qwen-32b' },
      { label: 'Hermes', dialect: 'local-hermes', provider: 'local', localBackend: 'hermes', agentName: 'hermes-agent', sessionId: 'hermes-d1-session-0001', model: 'hermes:default' },
      { label: 'Antigravity ACP', dialect: 'antigravity', provider: 'antigravity', sessionId: 'agy-acp-d1-session-001', model: 'gemini-3.8-flash' },
    ];

    for (const tc of acpCases) {
      const prompts: string[] = [];
      const driver = createAcpDriver({
        dialect: tc.dialect,
        ...(tc.dialect === 'grok' ? { grokHelpProbe: PASSING_GROK_HELP_PROBE } : {}),
        ...(tc.dialect === 'antigravity' ? { agyAcpLiveVerified: true } : {}),
        ...(tc.dialect === 'opencode'
          ? {
            bin: { path: 'C:\\tools\\opencode.exe', needsShell: false },
            openCode: { platform: 'win32', runIsolationProbe: async () => ({ verified: true }) },
          }
          : {}),
        transportFactory: async () =>
          createFakeAcpTransport({
            ...(tc.agentName ? { agentName: tc.agentName } : {}),
            sessionId: `ses_${tc.dialect.replace(/[^a-z]/g, '')}_12345678`,
            onPrompt: async (_h, params) => {
              const blocks = (params.prompt ?? []) as Array<{ type?: string; text?: string }>;
              prompts.push(blocks.find((b) => b.type === 'text')?.text ?? '');
              return { stopReason: 'end_turn' };
            },
          }).transport,
      });

      const session = await driver.openSession({
        sessionId: tc.sessionId,
        provider: tc.provider,
        ...(tc.localBackend ? { localBackend: tc.localBackend } : {}),
        cwd,
        visibility: 'durable',
        confinement: 'standard-local',
        config: { model: tc.model, policy: 'workspace', role: 'edit', approvals: 'ask', network: 'on', trustRuntime: false },
        context: { id: `ctx-${tc.dialect}`, text: `[${tc.label} T1 CONTEXT]`, submittedHash: 'h1', items: [] },
        images: [pic],
      });

      // Turn 1 with a picture is refused fail-closed.
      await expect(
        session.dispatchTurn(
          {
            operationId: `d1-${tc.dialect}-pic`,
            orderingScope: tc.sessionId,
            fencingEpoch: 1,
            text: 'turn with picture',
            context: { id: `ctx-${tc.dialect}`, text: `[${tc.label} T1 CONTEXT]`, submittedHash: 'h1', items: [] },
            images: [pic],
          },
          { emit: () => undefined },
        ),
      ).rejects.toMatchObject({ code: 'UNSUPPORTED' });

      // Turn 2 with explicit context (and no images) succeeds without inheriting `spec.images`.
      const r2Ctx = await session.dispatchTurn(
        {
          operationId: `d1-${tc.dialect}-ctx`,
          orderingScope: tc.sessionId,
          fencingEpoch: 2,
          text: 'turn with context',
          context: { id: `ctx-${tc.dialect}`, text: `[${tc.label} T1 CONTEXT]`, submittedHash: 'h1', items: [] },
        },
        { emit: () => undefined },
      );
      expect(r2Ctx.state).toBe('finished');

      // Turn 3 passes NOTHING (`context` and `images` omitted / `undefined`): MUST succeed cleanly with message alone!
      const r3 = await session.dispatchTurn(
        { operationId: `d1-${tc.dialect}-3`, orderingScope: tc.sessionId, fencingEpoch: 3, text: 'plain follow-up' },
        { emit: () => undefined },
      );
      expect(r3.state).toBe('finished');
      expect(prompts).toEqual([`[${tc.label} T1 CONTEXT]\n\nturn with context`, 'plain follow-up']);
      await session.close();
    }

    // Antigravity per-turn: Turn 1 with context + picture, Turn 2 with nothing passed (`undefined`) -> message alone!
    const agyStore = makeTempDir('lattice-d1-agy-store-');
    const agySettings = path.join(agyStore, 'settings.json');
    fs.writeFileSync(agySettings, JSON.stringify({ permissions: { deny: [] } }), 'utf8');
    const agyPayloads: string[] = [];
    const agyHelp = [
      '  --output-format str   output format',
      '  --input-format str    input format',
      '  --print-timeout str   timeout',
      '  --sandbox             sandbox',
      '  --mode str            mode',
      '  --dangerously-skip-permissions  skip',
      '  --settings str        settings',
      '  --disable-slash-commands  disable slash',
      '  --add-dir str         add dir',
      '  --model str           model',
      '  --effort str          effort',
      '  --conversation str    conversation',
      'Commands:',
      '  models                list models',
    ].join('\n');
    const agyDriver = createAntigravityPerTurnDriver({
      paths: { settings: agySettings, customization: path.join(agyStore, 'config') },
      helpProbe: { probeHelp: async () => ({ version: '1.5.3', checks: buildAgyHelpChecks('1.5.3', agyHelp) }) },
      processFactory: async (launch) => {
        const listeners: Array<(e: Record<string, unknown>) => void> = [];
        return {
          onEvent: (fn) => {
            listeners.push(fn);
            queueMicrotask(() => {
              for (const l of listeners) {
                l({ event: 'init', conversation_id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', init: { cwd: launch.cwd, permission_mode: 'request-review', tools: [] } });
              }
            });
          },
          onStderrLine: () => undefined,
          onExit: () => undefined,
          writeInput: async (line) => {
            agyPayloads.push(line);
            for (const l of listeners) l({ event: 'result', result: { status: 'SUCCESS', response: 'ok' } });
          },
          terminate: async () => ({ ended: true, resourcesReleased: true }),
        };
      },
    });
    const agySession = await agyDriver.openSession({
      sessionId: 'agy-pt-d1-001',
      provider: 'antigravity',
      cwd,
      visibility: 'durable',
      confinement: 'standard-local',
      config: { model: 'gemini-3.8-flash', policy: 'review', role: 'review', approvals: 'scoped', network: 'on' },
      context: { id: 'ctx-agy-pt', text: '[AGY PT T1 CONTEXT]', submittedHash: 'h1', items: [] },
      images: [pic],
    });
    await expect(
      agySession.dispatchTurn(
        { operationId: 'agy-d1-1', orderingScope: 'a', fencingEpoch: 1, text: 'with pic', images: [pic] },
        { emit: () => undefined },
      ),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    const agyT2 = await agySession.dispatchTurn(
      { operationId: 'agy-d1-2', orderingScope: 'a', fencingEpoch: 2, text: 'agy follow-up' },
      { emit: () => undefined },
    );
    expect(agyT2.state).toBe('finished');
    expect(JSON.parse(agyPayloads[0]!).message.content[0].text).toBe('agy follow-up');
    await agySession.close();
  });

  it('D7: launches OpenCode below Trusted from an empty <profile>/launch folder (or isolated temp launch folder without dataDir) while keeping Trusted in spec.cwd', async () => {
    const cwd = makeTempDir('lattice-d7-oc-work-');
    const dataDir = makeTempDir('lattice-d7-oc-data-');
    const canonicalDataDir = fs.realpathSync.native(dataDir);

    // 1. Controlled (below Trusted) WITH dataDir -> launches from empty `<profile>/launch`, while `session/new` gets `spec.cwd`.
    const controlledId = 'opencode-d7-controlled-01';
    let controlledLaunchCwd: string | undefined;
    let controlledHarness!: FakeAcpHarness;
    const controlledDriver = createAcpDriver({
      dialect: 'opencode',
      bin: { path: 'C:\\tools\\opencode.exe', needsShell: false },
      dataDir,
      openCode: { platform: 'win32', runIsolationProbe: async () => ({ verified: true }) },
      transportFactory: async (launch) => {
        controlledLaunchCwd = launch.cwd;
        controlledHarness = createFakeAcpTransport({ agentName: 'opencode', sessionId: 'ses_d7ctrl0000123456789ABC' });
        return controlledHarness.transport;
      },
    });
    const controlledSess = await controlledDriver.openSession({
      sessionId: controlledId,
      provider: 'opencode',
      cwd,
      visibility: 'durable',
      confinement: 'standard-local',
      config: { model: 'cockpit/qwen-32b', policy: 'workspace', role: 'edit', approvals: 'ask', network: 'on' },
    });
    const expectedLaunchDir = path.join(canonicalDataDir, 'managed-opencode', 'profiles', controlledId, 'launch');
    expect(controlledLaunchCwd).toBe(expectedLaunchDir);
    expect(controlledLaunchCwd).not.toBe(cwd);
    expect(fs.statSync(expectedLaunchDir).isDirectory()).toBe(true);
    expect(fs.readdirSync(expectedLaunchDir)).toEqual([]);
    const newReq = controlledHarness.requestsSent.find((r) => r.method === 'session/new');
    expect((newReq?.params as { cwd?: string })?.cwd).toBe(cwd);
    await controlledSess.close();

    // 2. Non-empty `<profile>/launch` below Trusted -> refused fail-closed with `FORBIDDEN` BEFORE spawning transport!
    fs.writeFileSync(path.join(expectedLaunchDir, 'stray.env'), 'FOO=1\n', 'utf8');
    let spawnedOnDirty = false;
    const dirtyDriver = createAcpDriver({
      dialect: 'opencode',
      bin: { path: 'C:\\tools\\opencode.exe', needsShell: false },
      dataDir,
      openCode: { platform: 'win32', runIsolationProbe: async () => ({ verified: true }) },
      transportFactory: async () => {
        spawnedOnDirty = true;
        return createFakeAcpTransport({ agentName: 'opencode' }).transport;
      },
    });
    await expect(
      dirtyDriver.openSession({
        sessionId: controlledId,
        provider: 'opencode',
        cwd,
        visibility: 'durable',
        confinement: 'standard-local',
        config: { model: 'cockpit/qwen-32b', policy: 'workspace', role: 'edit', approvals: 'ask', network: 'on' },
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(spawnedOnDirty).toBe(false);
    fs.rmSync(path.join(expectedLaunchDir, 'stray.env'), { force: true });

    // 2b. Regular file at `<profile>/launch` below Trusted -> refused fail-closed with `FORBIDDEN` BEFORE spawning transport!
    fs.rmdirSync(expectedLaunchDir);
    fs.writeFileSync(expectedLaunchDir, 'not-a-directory', 'utf8');
    await expect(
      dirtyDriver.openSession({
        sessionId: controlledId,
        provider: 'opencode',
        cwd,
        visibility: 'durable',
        confinement: 'standard-local',
        config: { model: 'cockpit/qwen-32b', policy: 'workspace', role: 'edit', approvals: 'ask', network: 'on' },
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(spawnedOnDirty).toBe(false);
    fs.rmSync(expectedLaunchDir, { force: true });

    // 3. Controlled (below Trusted) WITHOUT dataDir -> launches from isolated empty per-session launch folder, cleaned up on close.
    let noProfileLaunchCwd: string | undefined;
    let noProfileHarness!: FakeAcpHarness;
    const noProfileDriver = createAcpDriver({
      dialect: 'opencode',
      bin: { path: 'C:\\tools\\opencode.exe', needsShell: false },
      openCode: { platform: 'win32', runIsolationProbe: async () => ({ verified: true }) },
      transportFactory: async (launch) => {
        noProfileLaunchCwd = launch.cwd;
        noProfileHarness = createFakeAcpTransport({ agentName: 'opencode', sessionId: 'ses_d7noprof00123456789ABC' });
        return noProfileHarness.transport;
      },
    });
    const noProfileSess = await noProfileDriver.openSession({
      sessionId: 'opencode-d7-noprofile-01',
      provider: 'opencode',
      cwd,
      visibility: 'durable',
      confinement: 'standard-local',
      config: { model: 'cockpit/qwen-32b', policy: 'workspace', role: 'edit', approvals: 'ask', network: 'on' },
    });
    expect(noProfileLaunchCwd).toBeDefined();
    expect(noProfileLaunchCwd).not.toBe(cwd);
    expect(path.basename(noProfileLaunchCwd!)).toBe('launch');
    expect(fs.readdirSync(noProfileLaunchCwd!)).toEqual([]);
    expect((noProfileHarness.requestsSent.find((r) => r.method === 'session/new')?.params as { cwd?: string })?.cwd).toBe(cwd);
    await noProfileSess.close();
    expect(fs.existsSync(noProfileLaunchCwd!)).toBe(false);

    // 4. Trusted WITH dataDir -> launches in `spec.cwd` directly!
    let trustedLaunchCwd: string | undefined;
    const trustedDriver = createAcpDriver({
      dialect: 'opencode',
      bin: { path: 'C:\\tools\\opencode.exe', needsShell: false },
      dataDir,
      openCode: { platform: 'win32', runIsolationProbe: async () => ({ verified: true }) },
      transportFactory: async (launch) => {
        trustedLaunchCwd = launch.cwd;
        return createFakeAcpTransport({ agentName: 'opencode', sessionId: 'ses_d7trust000123456789ABC' }).transport;
      },
    });
    const trustedSess = await trustedDriver.openSession({
      sessionId: 'opencode-d7-trusted-0001',
      provider: 'opencode',
      cwd,
      visibility: 'durable',
      confinement: 'trusted',
      config: { model: 'cockpit/qwen-32b', policy: 'workspace', role: 'edit', approvals: 'trusted', network: 'on', trustRuntime: true },
    });
    expect(trustedLaunchCwd).toBe(cwd);
    await trustedSess.close();
  });

  it('Live Check 2 Fix: AcpProviderSession.ownedProcesses exposes live transport custody identity, ignores incomplete entries, and empties on close or exit', async () => {
    const cwd = makeTempDir('lattice-acp-owned-');
    const validIdentity = { pid: 61234, createdAt: '133777000000000020', executable: 'C:\\tools\\grok.exe' };
    let harnessRef!: FakeAcpHarness;

    const driver = createAcpDriver({
      dialect: 'grok',
      grokHelpProbe: PASSING_GROK_HELP_PROBE,
      transportFactory: async () => {
        harnessRef = createFakeAcpTransport({ sessionId: 'grok-owned-1' });
        return {
          ...harnessRef.transport,
          ownedProcesses: () => [
            validIdentity,
            { pid: 61235, createdAt: '', executable: 'C:\\tools\\grok.exe' },
            { pid: 61236, createdAt: '133777000000000021', executable: '' },
          ],
        };
      },
    });

    const session = await driver.openSession({
      sessionId: 'acp-owned-sess-1',
      provider: 'grok',
      cwd,
      visibility: 'durable',
      confinement: 'standard-local',
      config: { model: 'grok-4-fast', policy: 'workspace', role: 'edit', approvals: 'ask', network: 'on' },
    });
    expect(session.ownedProcesses?.()).toEqual([validIdentity]);

    // Transport crash/close empties ownedProcesses immediately.
    harnessRef.triggerClose(new Error('EOF'));
    expect(session.ownedProcesses?.()).toEqual([]);

    await session.close();
    expect(session.ownedProcesses?.()).toEqual([]);
  });
});
